'use client';

import { youtubeThumbnail } from '@trackport/contracts';
import { useState } from 'react';

/** The same release's 250 px front cover */
export const smallCover = (url: string) => url.replace(/\/front-500$/, '/front-250');

/**
 * Through Next.js's image optimizer (same origin, WebP, resized and cached). Widths must be
 * among its configured sizes: 256 for thumbnails and collage tiles, 640 for cards
 */
export const optimized = (src: string, width: 256 | 640) =>
  `/_next/image?url=${encodeURIComponent(src)}&w=${width}&q=75`;

/** A stable hue per song, for the placeholder when no picture exists */
function hue(seed: string) {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

/**
 * A song's cover: the album or single art when MusicBrainz knows the release, else the selected
 * video's thumbnail (cropped past its letterbox bars), else a coloured gradient. A source that
 * fails to load (the Cover Art Archive has no art for that release) falls through to the next
 */
export function Cover({
  coverUrl,
  videoId,
  seed,
  className = '',
  eager = false,
  small = false,
}: {
  coverUrl: string | null;
  videoId: string | null | undefined;
  seed: string;
  className?: string;
  /** Collage tiles and list thumbnails: the 250 px art (a fifth of the bytes) */
  eager?: boolean;
  small?: boolean;
}) {
  const sources = [
    coverUrl && {
      src: small ? optimized(smallCover(coverUrl), 256) : optimized(coverUrl, 640),
      thumb: false,
    },
    videoId &&
      (small
        ? { src: optimized(`https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, 256), thumb: false }
        : { src: optimized(youtubeThumbnail(videoId), 640), thumb: true }),
  ].filter((s): s is { src: string; thumb: boolean } => !!s);
  const [failed, setFailed] = useState(0);
  const [loaded, setLoaded] = useState<string | null>(null);
  const source = sources[failed];
  const h = hue(seed);

  return (
    <div
      className={`overflow-hidden ${className}`}
      style={{
        background: `linear-gradient(135deg, hsl(${h} 55% 38%), hsl(${(h + 40) % 360} 60% 14%))`,
      }}
    >
      {source && (
        <img
          key={source.src}
          src={source.src}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          fetchPriority={eager ? 'high' : undefined}
          decoding="async"
          draggable={false}
          // An eager image often finishes before React hydrates, and then onLoad never fires:
          // read its state when the element is attached
          ref={(img) => {
            if (!img?.complete) return;
            if (img.naturalWidth > 0) setLoaded(source.src);
            else setFailed((n) => n + 1);
          }}
          onLoad={() => setLoaded(source.src)}
          onError={() => setFailed((n) => n + 1)}
          // Above-the-fold (eager) art shows as soon as it arrives, even before hydration: it
          // is the page's largest paint. Lazy cards fade in once loaded
          className={`size-full object-cover ${source.thumb ? 'scale-[1.34]' : ''} ${
            eager
              ? ''
              : `transition-opacity duration-500 ${loaded === source.src ? 'opacity-100' : 'opacity-0'}`
          }`}
        />
      )}
    </div>
  );
}
