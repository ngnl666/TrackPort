'use client';

import {
  isTerminalStatus,
  JobEvent,
  type JobResponse,
  type JobStatus,
  type JobTrack,
} from '@trackport/contracts';
import { useEffect, useReducer } from 'react';
import { API_URL, csvUrl } from '@/lib/api';

const STEPS: { status: JobStatus; label: string }[] = [
  { status: 'queued', label: '排隊中' },
  { status: 'parsing', label: 'AI 解析' },
  { status: 'matching', label: '搜尋 YouTube' },
  { status: 'done', label: '完成' },
];

const TRACK_LABEL: Record<JobTrack['status'], string> = {
  pending: '等待中',
  matched: '已找到',
  needs_review: '待確認',
  skipped: '略過',
  failed: '找不到',
};

interface State {
  job: JobResponse;
  connection: 'live' | 'reconnecting' | 'closed';
}

type Action =
  { kind: 'event'; event: JobEvent } | { kind: 'connection'; value: State['connection'] };

function upsertTrack(tracks: JobTrack[], track: JobTrack): JobTrack[] {
  const rest = tracks.filter((t) => t.id !== track.id);
  return [...rest, track].sort((a, b) => a.position - b.position);
}

function reducer(state: State, action: Action): State {
  if (action.kind === 'connection') return { ...state, connection: action.value };
  const { event } = action;
  const job = state.job;
  switch (event.type) {
    case 'status':
      return { ...state, job: { ...job, status: event.status, error: event.error } };
    case 'tracks':
      return { ...state, job: { ...job, tracks: event.tracks.reduce(upsertTrack, job.tracks) } };
    case 'track':
      return { ...state, job: { ...job, tracks: upsertTrack(job.tracks, event.track) } };
  }
}

export function JobProgress({ initial }: { initial: JobResponse }) {
  const [{ job, connection }, dispatch] = useReducer(reducer, {
    job: initial,
    connection: isTerminalStatus(initial.status) ? 'closed' : 'reconnecting',
  });
  const finished = isTerminalStatus(job.status);

  useEffect(() => {
    if (isTerminalStatus(initial.status)) return;
    // Straight to api. (not through Vercel). Events replay from the start, so whatever happened
    // between the server render and this connection is applied on top of the snapshot
    const source = new EventSource(`${API_URL}/jobs/${initial.id}/events`, {
      withCredentials: true,
    });
    const onEvent = (e: MessageEvent<string>) => {
      const parsed = JobEvent.safeParse(JSON.parse(e.data));
      if (!parsed.success) return;
      dispatch({ kind: 'event', event: parsed.data });
      if (parsed.data.type === 'status' && isTerminalStatus(parsed.data.status)) {
        source.close();
        dispatch({ kind: 'connection', value: 'closed' });
      }
    };
    for (const type of ['status', 'tracks', 'track'] as const)
      source.addEventListener(type, onEvent);
    source.onopen = () => dispatch({ kind: 'connection', value: 'live' });
    // EventSource reconnects by itself and sends Last-Event-ID; only reflect it in the UI
    source.onerror = () => dispatch({ kind: 'connection', value: 'reconnecting' });
    return () => source.close();
  }, [initial.id, initial.status]);

  const matched = job.tracks.filter((t) => t.status === 'matched').length;
  const currentStep = STEPS.findIndex((s) => s.status === job.status);

  return (
    <div className="flex flex-col gap-5">
      <ol className="flex flex-wrap gap-2 text-sm" aria-label="處理階段">
        {STEPS.map((step, i) => {
          const done = job.status === 'done' || (currentStep >= 0 && i < currentStep);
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

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <p aria-live="polite">
          {job.tracks.length > 0
            ? `${job.tracks.length} 首歌，已找到 ${matched} 首`
            : finished
              ? '沒有曲目'
              : '正在解析貼上的內容…'}
          {connection === 'reconnecting' && !finished && (
            <span className="text-muted">（連線中…）</span>
          )}
        </p>
        {job.status === 'done' && (
          <a
            href={csvUrl(job.id)}
            className="rounded-md bg-foreground px-4 py-2 font-medium text-background hover:opacity-90"
          >
            下載 CSV
          </a>
        )}
      </div>

      {job.tracks.length > 0 && (
        <ol className="divide-y divide-border rounded-lg border border-border bg-card text-sm">
          {job.tracks.map((t) => (
            <li key={t.id} className="flex items-start gap-3 px-3 py-2">
              <span className="w-6 shrink-0 text-right text-muted">{t.position + 1}</span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {t.title}
                  {t.version && <span className="text-muted">（{t.version}）</span>}
                </p>
                <p className="text-muted">{t.artist ?? '未知歌手'}</p>
                {t.youtube && (
                  <p className="mt-1 truncate">
                    <a href={t.youtube.url} target="_blank" rel="noreferrer" className="underline">
                      {t.youtube.title}
                    </a>
                    {t.songlinkUrl && (
                      <>
                        {' · '}
                        <a
                          href={t.songlinkUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                        >
                          song.link
                        </a>
                      </>
                    )}
                  </p>
                )}
              </div>
              <span
                className={`shrink-0 text-xs ${t.status === 'failed' ? 'text-red-600' : 'text-muted'}`}
              >
                {TRACK_LABEL[t.status]}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
