'use client';

import {
  isTerminalStatus,
  JobEvent,
  parseVideoId,
  type ExportTarget,
  type JobResponse,
  type JobStatus,
  type PlaylistPrivacy,
  type JobTrack,
  type ReviewCandidate,
  type ReviewTrackRequest,
} from '@trackport/contracts';
import { startTransition, useEffect, useOptimistic, useReducer, useState } from 'react';
import { API_URL, csvUrl } from '@/lib/api';
import { loadReviewTracks, reviewTrack, startExport } from './actions';
import { ExportPanel, type ExportProgress } from './export-panel';
import { ReviewList } from './review-list';

const STEPS: { status: JobStatus; label: string }[] = [
  { status: 'queued', label: '排隊中' },
  { status: 'parsing', label: 'AI 解析' },
  { status: 'matching', label: '比對歌曲' },
  { status: 'done', label: '完成' },
];

type Candidates = Record<string, ReviewCandidate[]>;

interface State {
  job: JobResponse;
  /** Candidates per track, loaded once the pipeline settles */
  candidates: Candidates | null;
  connection: 'live' | 'reconnecting' | 'closed';
  /** Set while the job waits for the YouTube quota to reset or for Spotify's rate limit */
  waiting: Extract<JobEvent, { type: 'waiting' }> | null;
  /** Open the SSE stream after this event id; null = no stream needed */
  streamAfter: string | null;
  exportProgress: ExportProgress | null;
}

type Action =
  | { kind: 'event'; event: JobEvent }
  | { kind: 'connection'; value: State['connection'] }
  | { kind: 'candidates'; value: Candidates }
  | { kind: 'reviewed'; track: JobTrack; candidates: ReviewCandidate[]; jobStatus: JobStatus }
  | { kind: 'exportStarted'; cursor: string; target: ExportTarget };

function upsertTrack(tracks: JobTrack[], track: JobTrack): JobTrack[] {
  const rest = tracks.filter((t) => t.id !== track.id);
  return [...rest, track].sort((a, b) => a.position - b.position);
}

function reducer(state: State, action: Action): State {
  const job = state.job;
  switch (action.kind) {
    case 'connection':
      return { ...state, connection: action.value };
    case 'candidates':
      return { ...state, candidates: action.value };
    case 'reviewed':
      return {
        ...state,
        job: { ...job, status: action.jobStatus, tracks: upsertTrack(job.tracks, action.track) },
        candidates: { ...state.candidates, [action.track.id]: action.candidates },
      };
    case 'exportStarted': {
      const saved = job.exports[action.target];
      return {
        ...state,
        job: {
          ...job,
          status: 'exporting',
          exports: {
            ...job.exports,
            [action.target]: saved
              ? { ...saved, error: null }
              : { playlistUrl: null, exportedAt: null, error: null, missing: [] },
          },
        },
        streamAfter: action.cursor,
        // The panel knows which platform is running before the first progress event
        exportProgress: {
          type: 'export',
          target: action.target,
          state: 'running',
          added: 0,
          total: 0,
          unavailable: 0,
          missing: [],
          playlistUrl: saved?.playlistUrl ?? null,
          error: null,
          reauthorize: false,
        },
      };
    }
    case 'event':
      break;
  }
  const { event } = action;
  switch (event.type) {
    case 'status': {
      const settled = isTerminalStatus(event.status);
      return {
        ...state,
        waiting: null,
        streamAfter: settled ? null : state.streamAfter,
        connection: settled ? 'closed' : state.connection,
        job: { ...job, status: event.status, error: event.error },
      };
    }
    case 'waiting':
      return { ...state, waiting: event };
    case 'tracks':
      return { ...state, job: { ...job, tracks: event.tracks.reduce(upsertTrack, job.tracks) } };
    case 'track':
      return { ...state, job: { ...job, tracks: upsertTrack(job.tracks, event.track) } };
    case 'export': {
      const saved = job.exports[event.target];
      return {
        ...state,
        exportProgress: event,
        job: {
          ...job,
          exports: {
            ...job.exports,
            [event.target]: {
              playlistUrl: event.playlistUrl ?? saved?.playlistUrl ?? null,
              exportedAt:
                event.state === 'done' ? new Date().toISOString() : (saved?.exportedAt ?? null),
              error: event.state === 'failed' ? event.error : null,
              // A failed export reports what was saved before; running ones the list so far
              missing: event.missing,
            },
          },
        },
      };
    }
  }
}

/** What the row shows right away, before the API confirms (React rolls it back on failure) */
function optimisticTrack(
  track: JobTrack,
  request: ReviewTrackRequest,
  candidates: ReviewCandidate[],
): JobTrack {
  if (request.action === 'skip') return { ...track, status: 'skipped' };
  const picked =
    request.action === 'select'
      ? candidates.find((c) => c.id === request.candidateId)
      : candidates.find((c) => c.videoId === parseVideoId(request.video));
  const videoId = picked?.videoId ?? parseVideoId(request.action === 'video' ? request.video : '');
  if (!videoId) return track;
  return {
    ...track,
    status: 'matched',
    youtube: {
      videoId,
      title: picked?.title ?? '正在讀取影片資訊…',
      channel: picked?.channel ?? null,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      score: picked?.score ?? 0,
      decidedBy: 'user',
      source: 'search',
    },
    songlinkUrl: `https://song.link/y/${videoId}`,
  };
}

export function JobProgress({
  initial,
  initialCandidates,
  connections,
  outcomes,
}: {
  initial: JobResponse;
  initialCandidates: Candidates | null;
  connections: { youtube: boolean; spotify: { available: boolean; connected: boolean } };
  /** ?youtube= / ?spotify= after coming back from authorizing */
  outcomes: Record<ExportTarget, string | null>;
}) {
  const [state, dispatch] = useReducer(reducer, {
    job: initial,
    candidates: initialCandidates,
    connection: isTerminalStatus(initial.status) ? 'closed' : 'reconnecting',
    waiting: null,
    // Only what happened after the server snapshot; '0' when the job had no events yet
    streamAfter: isTerminalStatus(initial.status) ? null : (initial.eventsCursor ?? '0'),
    exportProgress: null,
  });
  const { job, candidates, connection, waiting, streamAfter, exportProgress } = state;
  const [tracks, applyOptimistic] = useOptimistic(job.tracks, upsertTrack);
  const [reviewError, setReviewError] = useState<{ trackId: string; message: string } | null>(null);
  const finished = isTerminalStatus(job.status);
  // reviewing sits after matching: the pipeline is finished, some tracks wait for the user
  const settled = job.status === 'done' || job.status === 'reviewing';

  useEffect(() => {
    if (streamAfter === null) return;
    // Straight to api. (not through Vercel). A reconnect sends Last-Event-ID by itself
    const source = new EventSource(
      `${API_URL}/jobs/${job.id}/events?after=${encodeURIComponent(streamAfter)}`,
      { withCredentials: true },
    );
    const onEvent = (e: MessageEvent<string>) => {
      const parsed = JobEvent.safeParse(JSON.parse(e.data));
      if (!parsed.success) return;
      dispatch({ kind: 'event', event: parsed.data });
      if (parsed.data.type === 'status' && isTerminalStatus(parsed.data.status)) source.close();
    };
    for (const type of ['status', 'tracks', 'track', 'waiting', 'export'] as const)
      source.addEventListener(type, onEvent);
    source.onopen = () => dispatch({ kind: 'connection', value: 'live' });
    // EventSource reconnects by itself and sends Last-Event-ID; only reflect it in the UI
    source.onerror = () => dispatch({ kind: 'connection', value: 'reconnecting' });
    return () => source.close();
  }, [job.id, streamAfter]);

  // The pipeline just finished while the page was open: fetch the candidates to review
  useEffect(() => {
    if (!settled || candidates) return;
    void loadReviewTracks(job.id).then((res) => {
      if (res.ok) {
        dispatch({
          kind: 'candidates',
          value: Object.fromEntries(res.data.map((t) => [t.id, t.candidates])),
        });
      }
    });
  }, [settled, candidates, job.id]);

  function review(track: JobTrack, request: ReviewTrackRequest) {
    if (request.action === 'video' && !parseVideoId(request.video)) {
      setReviewError({ trackId: track.id, message: '請貼上 YouTube 影片網址' });
      return;
    }
    setReviewError(null);
    startTransition(async () => {
      applyOptimistic(optimisticTrack(track, request, candidates?.[track.id] ?? []));
      const res = await reviewTrack(job.id, track.id, request);
      if (!res.ok) {
        setReviewError({ trackId: track.id, message: res.error });
        return; // the optimistic row falls back to the confirmed one
      }
      const { track: confirmed, jobStatus } = res.data;
      startTransition(() =>
        dispatch({
          kind: 'reviewed',
          track: confirmed,
          candidates: confirmed.candidates,
          jobStatus,
        }),
      );
    });
  }

  async function exportPlaylist(target: ExportTarget, title: string, privacy: PlaylistPrivacy) {
    const res = await startExport(job.id, { target, title, privacy });
    if (res.ok) dispatch({ kind: 'exportStarted', cursor: res.data.eventsCursor, target });
    return res.ok ? null : { message: res.error, code: res.code };
  }

  const matched = tracks.filter((t) => t.status === 'matched').length;
  // The export adds each video once (see ExportProcessor), so say which tracks collapse
  const firstWithVideo = new Map<string, number>();
  const repeats: { position: number; sameAs: number }[] = [];
  for (const t of tracks) {
    if (t.status !== 'matched' || !t.youtube) continue;
    const first = firstWithVideo.get(t.youtube.videoId);
    if (first === undefined) firstWithVideo.set(t.youtube.videoId, t.position);
    else repeats.push({ position: t.position + 1, sameAs: first + 1 });
  }
  const toReview = tracks.filter((t) => t.status === 'needs_review').length;
  const fromMapping = tracks.filter((t) => t.youtube?.source === 'mapping').length;
  const fromPlaylist = tracks.filter((t) => t.youtube?.source === 'playlist').length;
  const noSearch = [
    fromMapping > 0 && `${fromMapping} 首來自對應表`,
    fromPlaylist > 0 && `${fromPlaylist} 首直接用原清單的影片`,
  ].filter(Boolean);
  const pipelineDone = settled || job.status === 'exporting';
  const currentStep = STEPS.findIndex((s) => s.status === job.status);

  return (
    <div className="flex flex-col gap-5">
      <ol className="flex flex-wrap gap-2 text-sm" aria-label="處理階段">
        {STEPS.map((step, i) => {
          const done = pipelineDone || (currentStep >= 0 && i < currentStep);
          const active = step.status === job.status && !finished;
          return (
            <li
              key={step.status}
              aria-current={active ? 'step' : undefined}
              className={`rounded-full border px-3 py-1 ${
                active
                  ? 'border-foreground font-medium'
                  : done
                    ? 'border-border bg-card'
                    : 'border-border text-muted'
              }`}
            >
              {done ? '✓ ' : ''}
              {step.label}
            </li>
          );
        })}
      </ol>

      {job.status === 'failed' && (
        <p
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
        >
          轉換失敗：{job.error ?? '未知錯誤'}
        </p>
      )}

      {waiting && !finished && (
        <p role="status" className="rounded-md border border-border bg-card px-3 py-2 text-sm">
          {waiting.reason === 'spotify_rate_limit'
            ? 'Spotify 要求暫停一下（請求太頻繁），已完成的部分都保留著，將在'
            : '今日 YouTube 配額已用完，已完成的部分都保留著，將在'}
          {new Date(waiting.until).toLocaleString('zh-TW', {
            timeZone: 'Asia/Taipei',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })}
          自動繼續。
        </p>
      )}

      {job.status === 'reviewing' && (
        <p role="status" className="rounded-md border border-border bg-card px-3 py-2 text-sm">
          還有 {toReview} 首歌找不到夠有把握的影片，暫時放了最接近的結果，標成「待確認」。
          挑一支正確的影片、貼上網址，或略過，全部處理完就能匯出。
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p aria-live="polite">
          {tracks.length > 0
            ? `${tracks.length} 首歌，已找到 ${matched} 首` +
              (noSearch.length > 0 ? `（${noSearch.join('、')}，未花搜尋配額）` : '')
            : finished
              ? '沒有曲目'
              : job.sourceType === 'youtube_playlist'
                ? '正在讀取 YouTube 播放清單…'
                : job.sourceType === 'screenshot'
                  ? '正在讀取截圖…'
                  : '正在解析貼上的內容…'}
          {connection === 'reconnecting' && !finished && (
            <span className="text-muted">（連線中…）</span>
          )}
        </p>
        {pipelineDone && (
          <a
            href={csvUrl(job.id)}
            className="rounded-md border border-border px-4 py-2 font-medium hover:bg-card"
          >
            下載 CSV
          </a>
        )}
      </div>

      {pipelineDone && (
        <ExportPanel
          job={job}
          toReview={toReview}
          matched={matched}
          videos={firstWithVideo.size}
          repeats={repeats}
          connections={connections}
          outcomes={outcomes}
          progress={exportProgress}
          onExport={exportPlaylist}
        />
      )}

      {tracks.length > 0 && (
        <ReviewList
          tracks={tracks}
          candidates={candidates}
          editable={settled}
          error={reviewError}
          onReview={review}
        />
      )}
    </div>
  );
}
