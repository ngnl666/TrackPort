'use client';

import type {
  ExportTarget,
  JobEvent,
  JobResponse,
  JobTrack,
  PlaylistPrivacy,
} from '@trackport/contracts';
import { useState, useTransition } from 'react';
import { spotifyConnectUrl, youtubeConnectUrl } from '@/lib/api';

export type ExportProgress = Extract<JobEvent, { type: 'export' }>;
export type ExportError = { message: string; code?: string } | null;

interface Platform {
  name: string;
  /** What the playlist holds, in this platform's words */
  unit: string;
  connectUrl: (jobId: string) => string;
  connectHint: string;
  privacy: { value: PlaylistPrivacy; label: string }[];
  outcomes: Record<string, { text: string; ok: boolean }>;
  /** Left-out songs, as the progress line explains them */
  unavailable: (n: number) => string;
  /** Heading of the list of songs the last export left out */
  missingTitle: (n: number) => string;
  /** Where to look for a left-out song by hand */
  searchUrl: (t: JobTrack) => string;
  searchLabel: string;
}

/** "artist title", the query a person would type */
const songQuery = (t: JobTrack) => [t.artist, t.title ?? t.rawText].filter(Boolean).join(' ');

const PLATFORMS: Record<ExportTarget, Platform> = {
  youtube: {
    name: 'YouTube',
    unit: '支影片',
    connectUrl: youtubeConnectUrl,
    connectHint:
      '匯出前需要授權 TrackPort 在你的 YouTube 帳號建立播放清單。登入時不會要求這個權限；OAuth 應用程式還在測試階段時，只有測試名單上的帳號能授權。',
    privacy: [
      { value: 'private', label: '私人' },
      { value: 'unlisted', label: '不公開（知道連結的人可看）' },
      { value: 'public', label: '公開' },
    ],
    outcomes: {
      connected: { text: '已連結 YouTube 帳號，可以匯出了。', ok: true },
      denied: {
        text: '沒有取得 YouTube 權限：可能是取消了授權、沒有勾選 YouTube 權限，或這個帳號不在測試名單上。',
        ok: false,
      },
      wrong_account: { text: '請用登入 TrackPort 的同一個 Google 帳號授權 YouTube。', ok: false },
      failed: { text: '連結 YouTube 失敗，請再試一次。', ok: false },
      unavailable: { text: '伺服器尚未開放 YouTube 匯出。', ok: false },
    },
    unavailable: (n) => `（${n} 支影片已無法播放，略過）`,
    missingTitle: (n) => `${n} 首的影片已無法播放，沒有加入清單：`,
    searchUrl: (t) =>
      `https://www.youtube.com/results?search_query=${encodeURIComponent(songQuery(t))}`,
    searchLabel: '到 YouTube 搜尋',
  },
  spotify: {
    name: 'Spotify',
    unit: '首',
    connectUrl: spotifyConnectUrl,
    connectHint:
      '匯出前需要授權 TrackPort 在你的 Spotify 帳號建立播放清單。Spotify 的個人開發者方案最多只能開放給 5 個帳號，所以只有授權名單上的帳號能用。',
    // Spotify has no "unlisted"
    privacy: [
      { value: 'private', label: '私人' },
      { value: 'public', label: '公開' },
    ],
    outcomes: {
      connected: { text: '已連結 Spotify 帳號，可以匯出了。', ok: true },
      denied: { text: '沒有取得 Spotify 權限：可能是取消了授權。', ok: false },
      wrong_account: {
        text: '完成授權的瀏覽器登入的不是同一個 TrackPort 帳號，請在同一個瀏覽器重新連結。',
        ok: false,
      },
      not_allowed: {
        text: '這個帳號不在 Spotify 匯出的授權名單上（TrackPort 的名單，或 Spotify 開發者後台的使用者名單）。',
        ok: false,
      },
      failed: { text: '連結 Spotify 失敗，請再試一次。', ok: false },
      unavailable: { text: '伺服器尚未開放 Spotify 匯出。', ok: false },
    },
    unavailable: (n) => `（${n} 首在 Spotify 找不到，略過）`,
    missingTitle: (n) => `${n} 首在 Spotify 找不到，沒有加入清單：`,
    searchUrl: (t) => `https://open.spotify.com/search/${encodeURIComponent(songQuery(t))}`,
    searchLabel: '到 Spotify 搜尋',
  },
};

const alertClass =
  'rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200';

/**
 * Export to one platform. The platform's permission is asked for only here (incremental
 * authorization), so signing in never requires it. Exporting again updates the same playlist.
 */
function PlatformExport({
  target,
  job,
  toReview,
  matched,
  count,
  connected: hasGrant,
  outcome: outcomeKey,
  progress,
  onExport,
  children,
}: {
  target: ExportTarget;
  job: JobResponse;
  toReview: number;
  matched: number;
  /** What the new playlist will hold, for the create button */
  count: number;
  connected: boolean;
  outcome: string | null;
  /** The running export's progress, when it is this platform's */
  progress: ExportProgress | null;
  onExport: (target: ExportTarget, title: string, privacy: PlaylistPrivacy) => Promise<ExportError>;
  children?: React.ReactNode;
}) {
  const p = PLATFORMS[target];
  const saved = job.exports[target];
  const created = new Date(job.createdAt).toLocaleDateString('zh-TW', {
    timeZone: 'Asia/Taipei',
    month: 'numeric',
    day: 'numeric',
  });
  const [title, setTitle] = useState(`TrackPort 歌單 ${created}`);
  const [privacy, setPrivacy] = useState<PlaylistPrivacy>('private');
  const [error, setError] = useState<ExportError>(null);
  const [starting, startTransition] = useTransition();

  const exporting = job.status === 'exporting';
  const mine = exporting && progress?.target === target;
  const outcome = outcomeKey ? p.outcomes[outcomeKey] : undefined;
  const reauthorize =
    (progress?.target === target && progress.state === 'failed' && progress.reauthorize) ||
    error?.code === `${target}_not_connected` ||
    /重新連結/.test(saved?.error ?? '');
  const connected = hasGrant && !reauthorize;

  return (
    <section aria-label={`匯出到 ${p.name}`} className="flex flex-col gap-3">
      <h3 className="font-medium">匯出到 {p.name}</h3>

      {outcome && !exporting && (
        <p role="status" className={outcome.ok ? 'text-muted' : alertClass}>
          {outcome.text}
        </p>
      )}
      {saved?.error && !mine && (
        <p role="alert" className={alertClass}>
          匯出失敗：{saved.error}
        </p>
      )}
      {saved?.playlistUrl && (
        <p>
          {mine ? '正在更新播放清單' : '已匯出'}：
          <a href={saved.playlistUrl} target="_blank" rel="noreferrer" className="underline">
            在 {p.name} 開啟
          </a>
        </p>
      )}
      {!mine && saved && saved.missing.length > 0 && (
        <MissingSongs platform={p} tracks={job.tracks} positions={saved.missing} />
      )}
      {children}

      {mine ? (
        <p role="status" aria-live="polite">
          {progress
            ? `正在加入播放清單：${progress.added} / ${progress.total} ${p.unit}`
            : '準備匯出中…'}
          {progress && progress.unavailable > 0 && p.unavailable(progress.unavailable)}
        </p>
      ) : exporting ? (
        <p className="text-muted">另一個匯出正在進行，完成後就能匯出到 {p.name}。</p>
      ) : toReview > 0 ? (
        <p className="text-muted">還有 {toReview} 首待確認，確認或略過後就能匯出。</p>
      ) : matched === 0 ? (
        <p className="text-muted">沒有可以匯出的歌曲。</p>
      ) : !connected ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted">{p.connectHint}</p>
          <a
            href={p.connectUrl(job.id)}
            className="w-fit rounded-md bg-foreground px-4 py-2 font-medium text-background hover:opacity-90"
          >
            {reauthorize ? `重新連結 ${p.name} 帳號` : `連結 ${p.name} 帳號`}
          </a>
        </div>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            startTransition(async () => setError(await onExport(target, title, privacy)));
          }}
        >
          {!saved?.playlistUrl && (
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
                  {p.privacy.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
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
            {saved?.playlistUrl
              ? '更新播放清單（只加入還沒有的歌）'
              : `建立 ${p.name} 播放清單（${count} ${p.unit}）`}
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

/** The songs the last export left out, each with a search link to add it by hand */
function MissingSongs({
  platform,
  tracks,
  positions,
}: {
  platform: Platform;
  tracks: JobTrack[];
  positions: number[];
}) {
  const missing = positions
    .map((position) => tracks.find((t) => t.position === position))
    .filter((t): t is JobTrack => !!t);
  return (
    <div className="flex flex-col gap-1 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-900 dark:bg-amber-950">
      <p className="font-medium">{platform.missingTitle(missing.length)}</p>
      <ul className="flex flex-col gap-1" aria-label={`沒有加入 ${platform.name} 清單的歌`}>
        {missing.map((t) => (
          <li key={t.id} className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-muted">{t.position + 1}.</span>
            <span>
              {t.title ?? t.rawText}
              {t.artist && <span className="text-muted"> · {t.artist}</span>}
            </span>
            <a
              href={platform.searchUrl(t)}
              target="_blank"
              rel="noreferrer"
              className="text-xs underline"
            >
              {platform.searchLabel}
            </a>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">
        可以自己搜尋後加進清單；之後再按一次匯出，TrackPort 只會補上還沒有的歌，不會重複加入。
      </p>
    </div>
  );
}

/** YouTube for everyone; Spotify for the accounts on its allowlist */
export function ExportPanel({
  job,
  toReview,
  matched,
  videos,
  repeats,
  connections,
  outcomes,
  progress,
  onExport,
}: {
  job: JobResponse;
  toReview: number;
  matched: number;
  /** Distinct videos among matched tracks: what the YouTube playlist will hold */
  videos: number;
  /** 1-based positions of tracks whose video an earlier track already uses */
  repeats: { position: number; sameAs: number }[];
  connections: { youtube: boolean; spotify: { available: boolean; connected: boolean } };
  outcomes: Record<ExportTarget, string | null>;
  progress: ExportProgress | null;
  onExport: (target: ExportTarget, title: string, privacy: PlaylistPrivacy) => Promise<ExportError>;
}) {
  const shared = { job, toReview, matched, progress, onExport };
  const showSpotify = connections.spotify.available || !!outcomes.spotify || !!job.exports.spotify;
  return (
    <div className="flex flex-col gap-5 rounded-lg border border-border bg-card p-4 text-sm">
      <PlatformExport
        {...shared}
        target="youtube"
        count={videos}
        connected={connections.youtube}
        outcome={outcomes.youtube}
      >
        {repeats.length > 0 && toReview === 0 && (
          <p className="text-muted">
            {repeats.map((r) => `第 ${r.position} 首和第 ${r.sameAs} 首`).join('、')}
            是同一支影片，播放清單裡只會出現一次。
          </p>
        )}
      </PlatformExport>
      {showSpotify && (
        <>
          <hr className="border-border" />
          <PlatformExport
            {...shared}
            target="spotify"
            count={matched}
            connected={connections.spotify.connected}
            outcome={outcomes.spotify}
          >
            <p className="text-muted">
              每首歌先用 ISRC（錄音的國際編碼）在 Spotify
              找同一個錄音，找不到再用歌名與歌手搜尋；Spotify 沒有的歌會略過。
            </p>
          </PlatformExport>
        </>
      )}
    </div>
  );
}
