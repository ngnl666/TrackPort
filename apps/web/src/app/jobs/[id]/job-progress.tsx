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
import { motion } from 'motion/react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import {
  startTransition,
  useCallback,
  useEffect,
  useOptimistic,
  useReducer,
  useState,
} from 'react';
import { API_URL, csvUrl } from '@/lib/api';
import { readPendingLines } from '@/lib/pending-lines';
import { stopPreview } from '@/lib/preview';
import {
  loadReviewTracks,
  reorderTracks,
  reviewTrack,
  shareJob,
  startExport,
  unshareJob,
} from './actions';
import { ExportPanel, type ExportProgress } from './export-panel';
import { Ambient } from '@/components/ambient';
import { PlaylistHero } from './playlist-hero';
import { TrackGrid } from './track-grid';

// The order view is opened on demand; its drag code stays out of the page's first load
const ReorderList = dynamic(() => import('./reorder-list').then((m) => m.ReorderList));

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
  | { kind: 'exportStarted'; cursor: string; target: ExportTarget }
  | { kind: 'reordered'; ids: string[] }
  | { kind: 'shared'; slug: string | null };

/** Playlist order (where the user dragged it), then the order pasted */
const byOrder = (a: JobTrack, b: JobTrack) => a.order - b.order || a.position - b.position;

function upsertTrack(tracks: JobTrack[], track: JobTrack): JobTrack[] {
  const rest = tracks.filter((t) => t.id !== track.id);
  return [...rest, track].sort(byOrder);
}

function reorder(tracks: JobTrack[], ids: string[]): JobTrack[] {
  const at = new Map(ids.map((id, i) => [id, i]));
  return tracks.map((t) => ({ ...t, order: at.get(t.id) ?? t.order })).sort(byOrder);
}

function reducer(state: State, action: Action): State {
  const job = state.job;
  switch (action.kind) {
    case 'connection':
      return { ...state, connection: action.value };
    case 'candidates':
      return { ...state, candidates: action.value };
    case 'reordered':
      return { ...state, job: { ...job, tracks: reorder(job.tracks, action.ids) } };
    case 'shared':
      return { ...state, job: { ...job, shareSlug: action.slug } };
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
          inserted: 0,
          removed: 0,
          moved: 0,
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
  if (request.action === 'include') return { ...track, included: request.included };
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
  const [view, setView] = useState<'cards' | 'order'>('cards');
  const [activeCover, setActiveCover] = useState<JobTrack | null>(null);
  const [wave, setWave] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  // The lines sent from the home page, as placeholder cards until the parser answers
  const [placeholders] = useState(() =>
    initial.tracks.length === 0 && !isTerminalStatus(initial.status) ? readPendingLines() : [],
  );
  const finished = isTerminalStatus(job.status);
  // reviewing sits after matching: the pipeline is finished, some tracks wait for the user
  const settled = job.status === 'done' || job.status === 'reviewing';
  const onActiveCover = useCallback((t: JobTrack | null) => setActiveCover(t), []);

  // Leaving the page stops a preview that is playing
  useEffect(() => () => stopPreview(), []);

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
    if (res.ok) {
      dispatch({ kind: 'exportStarted', cursor: res.data.eventsCursor, target });
      setWave((n) => n + 1);
    }
    return res.ok ? null : { message: res.error, code: res.code };
  }

  function saveOrder(ids: string[]) {
    const before = job.tracks.map((t) => t.id);
    dispatch({ kind: 'reordered', ids });
    void reorderTracks(job.id, ids).then((res) => {
      if (res.ok) return;
      dispatch({ kind: 'reordered', ids: before });
      setNotice(`順序沒有儲存：${res.error}`);
    });
  }

  async function share() {
    const res = job.shareSlug
      ? { ok: true as const, data: { slug: job.shareSlug } }
      : await shareJob(job.id);
    if (!res.ok) return setNotice(res.error);
    dispatch({ kind: 'shared', slug: res.data.slug });
    const url = `${window.location.origin}/s/${res.data.slug}`;
    // Phones: the system share sheet; elsewhere the clipboard
    if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
      await navigator.share({ title: 'TrackPort 歌單', url }).catch(() => undefined);
      return;
    }
    await navigator.clipboard?.writeText(url).catch(() => undefined);
    setNotice(`已複製分享連結：${url}`);
  }

  async function stopSharing() {
    const res = await unshareJob(job.id);
    if (!res.ok) return setNotice(res.error);
    dispatch({ kind: 'shared', slug: null });
    setNotice('已關閉分享連結，原本的連結不能再開啟。');
  }

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(id);
  }, [notice]);

  const picked = tracks.filter((t) => t.included);
  const matched = picked.filter((t) => t.status === 'matched').length;
  const found = tracks.filter((t) => t.status === 'matched').length;
  // The export adds each video once (see ExportProcessor), so say which tracks collapse
  const firstWithVideo = new Map<string, number>();
  const repeats: { position: number; sameAs: number }[] = [];
  for (const [i, t] of tracks.entries()) {
    if (!t.included || t.status !== 'matched' || !t.youtube) continue;
    const first = firstWithVideo.get(t.youtube.videoId);
    if (first === undefined) firstWithVideo.set(t.youtube.videoId, i);
    else repeats.push({ position: i + 1, sameAs: first + 1 });
  }
  const toReview = picked.filter((t) => t.status === 'needs_review').length;
  const fromMapping = tracks.filter((t) => t.youtube?.source === 'mapping').length;
  const fromPlaylist = tracks.filter((t) => t.youtube?.source === 'playlist').length;
  const noSearch = [
    fromMapping > 0 && `${fromMapping} 首來自對應表`,
    fromPlaylist > 0 && `${fromPlaylist} 首直接用原清單的影片`,
  ].filter(Boolean);
  const pipelineDone = settled || job.status === 'exporting';
  const exported = !!(job.exports.youtube?.playlistUrl || job.exports.spotify?.playlistUrl);
  const artists = [...new Set(picked.map((t) => t.artist).filter((a): a is string => !!a))];
  const title =
    tracks.length === 0 && !finished
      ? job.sourceType === 'youtube_playlist'
        ? '讀取播放清單…'
        : job.sourceType === 'screenshot'
          ? '讀取截圖…'
          : '解析歌單…'
      : '你的歌單';
  const ambient = activeCover ?? picked.find((t) => t.youtube && t.status !== 'failed') ?? null;

  return (
    <div className="relative isolate">
      <Ambient track={ambient} />
      <div className="mx-auto flex max-w-6xl flex-col gap-8 px-4 pt-8 pb-24">
        <PlaylistHero
          title={title}
          status={job.status}
          tracks={tracks}
          exported={exported}
          exporting={job.status === 'exporting'}
          progress={exportProgress}
          summary={
            <p aria-live="polite">
              {tracks.length > 0 ? (
                <>
                  <span className="font-bold text-foreground">TrackPort</span>
                  {` · ${tracks.length} 首歌，已找到 ${found} 首`}
                  {picked.length < tracks.length && ` · 勾選 ${picked.length} 首`}
                  {artists.length > 0 &&
                    ` · ${artists.slice(0, 2).join('、')}${artists.length > 2 ? ` 等 ${artists.length} 位歌手` : ''}`}
                  {noSearch.length > 0 && `（${noSearch.join('、')}，未花搜尋配額）`}
                </>
              ) : finished ? (
                '沒有曲目'
              ) : (
                '正在一行一行認出歌名與歌手…'
              )}
              {connection === 'reconnecting' && !finished && (
                <span className="text-subtle">（連線中…）</span>
              )}
            </p>
          }
          actions={
            pipelineDone && (
              <>
                <PillButton onClick={() => void share()}>
                  {job.shareSlug ? '複製分享連結' : '分享'}
                </PillButton>
                {job.shareSlug && (
                  <button
                    type="button"
                    onClick={() => void stopSharing()}
                    className="text-sm text-subtle transition hover:text-foreground"
                  >
                    停止分享
                  </button>
                )}
                <a
                  href={csvUrl(job.id)}
                  className="rounded-full border border-subtle/60 px-4 py-1.5 text-sm font-bold transition hover:scale-[1.04] hover:border-foreground"
                >
                  下載 CSV
                </a>
                {settled && tracks.length > 1 && (
                  <div
                    role="group"
                    aria-label="檢視方式"
                    className="ml-auto flex rounded-full bg-black/30 p-1 text-sm font-bold"
                  >
                    {(
                      [
                        ['cards', '卡片'],
                        ['order', '調整順序'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={view === value}
                        onClick={() => setView(value)}
                        className="relative rounded-full px-4 py-1.5"
                      >
                        {view === value && (
                          <motion.span
                            layoutId="view-pill"
                            className="absolute inset-0 rounded-full bg-surface-3"
                          />
                        )}
                        <span className="relative">{label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )
          }
        />

        {notice && (
          <motion.p
            role="status"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            className="w-fit rounded-full bg-foreground px-4 py-2 text-sm font-bold text-black"
          >
            {notice}
          </motion.p>
        )}

        {job.status === 'failed' && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg bg-danger/15 px-4 py-3 text-sm text-danger"
          >
            <p>轉換失敗：{job.error ?? '未知錯誤'}</p>
            <Link
              href="/"
              className="shrink-0 rounded-full border border-danger/50 px-4 py-1.5 font-bold transition hover:border-danger hover:bg-danger/10"
            >
              回首頁重新轉換
            </Link>
          </div>
        )}

        {waiting && !finished && (
          <p role="status" className="rounded-lg bg-surface-2 px-4 py-3 text-sm">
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

        {job.status === 'reviewing' && toReview > 0 && (
          <p role="status" className="rounded-lg bg-warning/15 px-4 py-3 text-sm text-warning">
            還有 {toReview} 首找不到夠有把握的影片，暫時放了最接近的結果，標成「待確認」。
            點開卡片挑一支正確的影片、貼上網址，或取消勾選，全部處理完就能匯出。
          </p>
        )}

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

        {view === 'order' && settled ? (
          <ReorderList tracks={tracks} onCommit={saveOrder} />
        ) : (
          (tracks.length > 0 || placeholders.length > 0 || !finished) && (
            <TrackGrid
              tracks={tracks}
              placeholders={
                placeholders.length > 0 ? placeholders : finished ? [] : Array(6).fill('')
              }
              candidates={candidates}
              editable={settled}
              error={reviewError}
              wave={wave}
              hints={pipelineDone}
              onReview={review}
              onActiveCover={onActiveCover}
            />
          )
        )}
      </div>
    </div>
  );
}

function PillButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.95 }}
      onClick={onClick}
      className="rounded-full border border-subtle/60 px-4 py-1.5 text-sm font-bold transition hover:scale-[1.04] hover:border-foreground"
    >
      {children}
    </motion.button>
  );
}
