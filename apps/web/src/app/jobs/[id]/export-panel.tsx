'use client';

import type { JobEvent, JobResponse, PlaylistPrivacy } from '@trackport/contracts';
import { useState, useTransition } from 'react';
import { youtubeConnectUrl } from '@/lib/api';

export type ExportProgress = Extract<JobEvent, { type: 'export' }>;

const OUTCOME: Record<string, { text: string; ok: boolean }> = {
  connected: { text: '已連結 YouTube 帳號，可以匯出了。', ok: true },
  denied: {
    text: '沒有取得 YouTube 權限：可能是取消了授權、沒有勾選 YouTube 權限，或這個帳號不在測試名單上。',
    ok: false,
  },
  wrong_account: { text: '請用登入 TrackPort 的同一個 Google 帳號授權 YouTube。', ok: false },
  failed: { text: '連結 YouTube 失敗，請再試一次。', ok: false },
  unavailable: { text: '伺服器尚未開放 YouTube 匯出。', ok: false },
};

const PRIVACY: { value: PlaylistPrivacy; label: string }[] = [
  { value: 'private', label: '私人' },
  { value: 'unlisted', label: '不公開（知道連結的人可看）' },
  { value: 'public', label: '公開' },
];

const alertClass =
  'rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200';

/**
 * Export to YouTube. The YouTube scope is asked for only here (incremental authorization),
 * so signing in never requires it. Exporting again updates the same playlist.
 */
export function ExportPanel({
  job,
  toReview,
  matched,
  videos,
  repeats,
  youtubeConnected,
  youtubeOutcome,
  progress,
  onExport,
}: {
  job: JobResponse;
  toReview: number;
  matched: number;
  /** Distinct videos among matched tracks: what the playlist will hold */
  videos: number;
  /** 1-based positions of tracks whose video an earlier track already uses */
  repeats: { position: number; sameAs: number }[];
  youtubeConnected: boolean;
  youtubeOutcome: string | null;
  progress: ExportProgress | null;
  onExport: (
    title: string,
    privacy: PlaylistPrivacy,
  ) => Promise<{ message: string; code?: string } | null>;
}) {
  const created = new Date(job.createdAt).toLocaleDateString('zh-TW', {
    timeZone: 'Asia/Taipei',
    month: 'numeric',
    day: 'numeric',
  });
  const [title, setTitle] = useState(`TrackPort 歌單 ${created}`);
  const [privacy, setPrivacy] = useState<PlaylistPrivacy>('private');
  const [error, setError] = useState<{ message: string; code?: string } | null>(null);
  const [starting, startTransition] = useTransition();

  const exporting = job.status === 'exporting';
  const outcome = youtubeOutcome ? OUTCOME[youtubeOutcome] : undefined;
  const reauthorize =
    (progress?.state === 'failed' && progress.reauthorize) ||
    error?.code === 'youtube_not_connected' ||
    /重新連結/.test(job.exportError ?? '');
  const connected = youtubeConnected && !reauthorize;

  return (
    <section
      aria-label="匯出到 YouTube"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-sm"
    >
      <h2 className="font-medium">匯出到 YouTube</h2>

      {outcome && !exporting && (
        <p role="status" className={outcome.ok ? 'text-muted' : alertClass}>
          {outcome.text}
        </p>
      )}

      {job.exportError && !exporting && (
        <p role="alert" className={alertClass}>
          匯出失敗：{job.exportError}
        </p>
      )}

      {job.playlistUrl && (
        <p>
          {exporting ? '正在更新播放清單' : '已匯出'}：
          <a href={job.playlistUrl} target="_blank" rel="noreferrer" className="underline">
            在 YouTube 開啟
          </a>
        </p>
      )}

      {repeats.length > 0 && toReview === 0 && (
        <p className="text-muted">
          {repeats.map((r) => `第 ${r.position} 首和第 ${r.sameAs} 首`).join('、')}
          是同一支影片，播放清單裡只會出現一次。
        </p>
      )}

      {exporting ? (
        <p role="status" aria-live="polite">
          {progress
            ? `正在加入播放清單：${progress.added} / ${progress.total} 支影片`
            : '準備匯出中…'}
          {progress &&
            progress.unavailable > 0 &&
            `（${progress.unavailable} 支影片已無法播放，略過）`}
        </p>
      ) : toReview > 0 ? (
        <p className="text-muted">還有 {toReview} 首待確認，確認或略過後就能匯出。</p>
      ) : matched === 0 ? (
        <p className="text-muted">沒有可以匯出的歌曲。</p>
      ) : !connected ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted">
            匯出前需要授權 TrackPort 在你的 YouTube 帳號建立播放清單。登入時不會要求這個權限； OAuth
            應用程式還在測試階段時，只有測試名單上的帳號能授權。
          </p>
          <a
            href={youtubeConnectUrl(job.id)}
            className="w-fit rounded-md bg-foreground px-4 py-2 font-medium text-background hover:opacity-90"
          >
            {reauthorize ? '重新連結 YouTube 帳號' : '連結 YouTube 帳號'}
          </a>
        </div>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            startTransition(async () => setError(await onExport(title, privacy)));
          }}
        >
          {!job.playlistUrl && (
            <div className="flex flex-wrap gap-3">
              <label className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-muted">播放清單名稱</span>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  maxLength={150}
                  required
                  className="rounded-md border border-border bg-background px-2 py-1"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted">隱私</span>
                <select
                  value={privacy}
                  onChange={(e) => setPrivacy(e.target.value as PlaylistPrivacy)}
                  className="rounded-md border border-border bg-background px-2 py-1"
                >
                  {PRIVACY.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          <button
            type="submit"
            disabled={starting}
            className="w-fit rounded-md bg-foreground px-4 py-2 font-medium text-background hover:opacity-90 disabled:opacity-50"
          >
            {job.playlistUrl
              ? `更新播放清單（只加入還沒有的歌）`
              : `建立 YouTube 播放清單（${videos} 支影片）`}
          </button>
          {error && (
            <p role="alert" className={alertClass}>
              {error.message}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
