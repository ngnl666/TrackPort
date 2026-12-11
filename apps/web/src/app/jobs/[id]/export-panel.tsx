'use client';

import type {
  ExportTarget,
  JobEvent,
  JobResponse,
  JobTrack,
  PlaylistPrivacy,
} from '@trackport/contracts';
import { useState, useTransition } from 'react';
import { Select, type SelectOption } from '@/components/select';
import { spotifyConnectUrl, youtubeConnectUrl } from '@/lib/api';

export type ExportProgress = Extract<JobEvent, { type: 'export' }>;
export type ExportError = { message: string; code?: string } | null;

interface Platform {
  name: string;
  /** What the playlist holds, in this platform's words */
  unit: string;
  connectUrl: (jobId: string) => string;
  connectHint: string;
  privacy: SelectOption<PlaylistPrivacy>[];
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
      { value: 'private', label: '私人', hint: '只有你看得到' },
      { value: 'unlisted', label: '不公開', hint: '知道連結的人可以看' },
      { value: 'public', label: '公開', hint: '任何人都搜尋得到' },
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
      { value: 'private', label: '私人', hint: '只有你看得到' },
      { value: 'public', label: '公開', hint: '會顯示在你的 Spotify 個人檔案' },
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

const alertClass = 'rounded-lg bg-danger/15 px-4 py-2.5 text-sm text-danger';

/** Each platform's own button colour: Spotify's green, YouTube on white */
const BUTTON: Record<ExportTarget, string> = {
  spotify: 'bg-spotify text-black hover:bg-spotify-hover',
  youtube: 'bg-foreground text-black',
};

const ICON: Record<ExportTarget, React.ReactNode> = {
  youtube: (
    <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
      <rect x="2" y="5" width="20" height="14" rx="4" fill="#ff0033" />
      <path d="M10 9v6l5-3z" fill="#fff" />
    </svg>
  ),
  spotify: (
    <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
      <circle cx="12" cy="12" r="10" fill="#1db954" />
      <path
        d="M7 9.5c3.5-1 7.5-.6 10.5 1M7.6 12.6c2.9-.8 6-.4 8.5 1M8.3 15.5c2.3-.6 4.6-.3 6.6.8"
        stroke="#000"
        strokeWidth="1.6"
        fill="none"
        strokeLinecap="round"
      />
    </svg>
  ),
};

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
      <h2 className="flex items-center gap-2 text-base font-extrabold">
        {ICON[target]}匯出到 {p.name}
      </h2>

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
          {mine ? '正在同步播放清單' : '已匯出'}：
          <a
            href={saved.playlistUrl}
            target="_blank"
            rel="noreferrer"
            className="font-bold text-accent underline-offset-2 hover:underline"
          >
            在 {p.name} 開啟
          </a>
        </p>
      )}
      {!mine && progress?.target === target && progress.state === 'done' && saved?.playlistUrl && (
        <p role="status" className="text-muted">
          {syncSummary(progress)}
        </p>
      )}
      {!mine && saved && saved.missing.length > 0 && (
        <MissingSongs platform={p} tracks={job.tracks} positions={saved.missing} />
      )}
      {children}

      {mine ? (
        <p role="status" aria-live="polite" className="font-bold">
          {progress
            ? `${saved?.playlistUrl ? '同步中' : '正在加入播放清單'}：${progress.added} / ${progress.total} ${p.unit}`
            : '準備匯出中…'}
          {progress && progress.unavailable > 0 && p.unavailable(progress.unavailable)}
        </p>
      ) : exporting ? (
        <p className="text-muted">另一個匯出正在進行，完成後就能匯出到 {p.name}。</p>
      ) : toReview > 0 ? (
        <p className="text-muted">還有 {toReview} 首待確認，確認、略過或取消勾選後就能匯出。</p>
      ) : matched === 0 ? (
        <p className="text-muted">沒有可以匯出的歌曲。</p>
      ) : !connected ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted">{p.connectHint}</p>
          <a
            href={p.connectUrl(job.id)}
            className={`w-fit rounded-full px-6 py-2.5 font-bold transition hover:scale-[1.04] ${BUTTON[target]}`}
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
                  className="rounded-md border border-transparent bg-surface-2 px-3 py-2 focus:border-foreground/40 focus:outline-none"
                />
              </label>
              <div className="flex flex-col gap-1">
                <span className="text-muted" aria-hidden>
                  隱私
                </span>
                <Select
                  label="隱私"
                  value={privacy}
                  options={p.privacy}
                  onChange={setPrivacy}
                  className="min-w-32"
                />
              </div>
            </div>
          )}
          {saved?.playlistUrl && (
            <p className="text-muted">
              同步會加入新勾選的歌、移除取消勾選的歌，並照 TrackPort 的順序重新排列；你自己在{' '}
              {p.name} 加進這份清單的歌不會被動到。
            </p>
          )}
          <button
            type="submit"
            disabled={starting}
            className={`w-fit rounded-full px-6 py-2.5 font-bold transition hover:scale-[1.04] disabled:scale-100 disabled:opacity-50 ${BUTTON[target]}`}
          >
            {saved?.playlistUrl ? '同步播放清單' : `建立 ${p.name} 播放清單（${count} ${p.unit}）`}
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

/** What the last sync changed, in one line */
function syncSummary(p: ExportProgress) {
  const parts = [
    p.inserted > 0 && `加入 ${p.inserted} 首`,
    p.removed > 0 && `移除 ${p.removed} 首`,
    p.moved > 0 && `調整 ${p.moved} 首的順序`,
  ].filter(Boolean);
  return parts.length > 0 ? `這次同步：${parts.join('、')}。` : '播放清單已經是最新的。';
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
    <div className="flex flex-col gap-1 rounded-lg bg-warning/10 px-4 py-3">
      <p className="font-bold text-warning">{platform.missingTitle(missing.length)}</p>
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
              className="text-xs text-subtle underline-offset-2 hover:text-foreground hover:underline"
            >
              {platform.searchLabel}
            </a>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted">
        可以自己搜尋後加進清單；之後再同步，TrackPort 不會移除你自己加的歌，也不會重複加入。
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
    // Raised above the cards below: the backdrop blur makes this box its own layer, so an
    // open privacy menu would otherwise slip under them
    <div className="relative z-20 grid gap-6 rounded-2xl bg-surface/80 p-5 text-sm ring-1 ring-white/5 backdrop-blur sm:grid-cols-2 sm:p-6">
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
