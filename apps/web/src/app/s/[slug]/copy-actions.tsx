'use client';

import { useState, useTransition } from 'react';
import { loginUrl } from '@/lib/api';
import { copyShared, type CopyResult } from './actions';

/** YouTube's own "play these videos" link: an untitled playlist, no sign-in (50 at most) */
const youtubeQueue = (videoIds: string[]) =>
  `https://www.youtube.com/watch_videos?video_ids=${[...new Set(videoIds)].slice(0, 50).join(',')}`;

/**
 * The shared page's two ways to get the playlist: copy it into your own TrackPort (then export
 * to your YouTube or Spotify, no quota spent), or play it on YouTube right away
 */
export function CopyActions({
  slug,
  signedIn,
  videoIds,
}: {
  slug: string;
  signedIn: boolean;
  videoIds: string[];
}) {
  const [result, setResult] = useState<CopyResult>(null);
  const [pending, start] = useTransition();
  const login = `${loginUrl}?returnTo=${encodeURIComponent(`/s/${slug}`)}`;
  const button =
    'inline-flex h-11 items-center gap-2 rounded-full px-5 text-sm font-bold transition hover:scale-[1.04]';

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {signedIn && !result?.login ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => start(async () => setResult(await copyShared(slug)))}
            className={`${button} bg-foreground text-black disabled:scale-100 disabled:opacity-60`}
          >
            {pending ? (
              <span className="size-4 animate-spin rounded-full border-2 border-black/30 border-t-black" />
            ) : (
              <PlusIcon />
            )}
            建立我的播放清單
          </button>
        ) : (
          <a href={login} className={`${button} bg-foreground text-black`}>
            <PlusIcon />
            登入並建立我的播放清單
          </a>
        )}
        {videoIds.length > 0 && (
          <a
            href={youtubeQueue(videoIds)}
            target="_blank"
            rel="noreferrer"
            className={`${button} border border-subtle/60 hover:border-foreground`}
          >
            <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
              <rect x="2" y="5" width="20" height="14" rx="4" fill="#ff0033" />
              <path d="M10 9v6l5-3z" fill="#fff" />
            </svg>
            在 YouTube 直接播放
          </a>
        )}
      </div>
      <p className="text-xs text-subtle">
        建立後會存進你的 TrackPort，再一鍵匯出到你自己的 YouTube 或
        Spotify；不需要重新比對，也不佔每月次數。
      </p>
      {result && !result.login && (
        <p role="alert" className="text-sm text-danger">
          {result.error}
        </p>
      )}
    </div>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
      <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}
