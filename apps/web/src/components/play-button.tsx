'use client';

import { motion } from 'motion/react';
import { usePreview } from '@/lib/preview';

/**
 * Spotify-style round play button for a song's 30-second preview, with a ring that fills as
 * it plays. "沒有試聽" when iTunes has no preview of the song
 */
export function PlayButton({
  id,
  artist,
  title,
  size = 'md',
  className = '',
  tabIndex,
}: {
  id: string;
  artist: string | null;
  title: string;
  size?: 'md' | 'lg';
  className?: string;
  tabIndex?: number;
}) {
  const { status, progress, toggle } = usePreview(id, artist, title);
  const playing = status === 'playing';
  const dim = size === 'lg' ? 'size-14' : 'size-11';
  const label =
    status === 'none'
      ? `沒有「${title}」的試聽`
      : playing
        ? `停止試聽「${title}」`
        : `試聽「${title}」30 秒`;
  return (
    <motion.button
      type="button"
      tabIndex={tabIndex}
      whileHover={{ scale: 1.06 }}
      whileTap={{ scale: 0.94 }}
      onClick={(e) => {
        e.stopPropagation();
        toggle();
      }}
      aria-label={label}
      aria-pressed={playing}
      title={status === 'none' ? '沒有試聽' : undefined}
      className={`relative grid ${dim} shrink-0 place-items-center rounded-full bg-accent text-accent-ink shadow-lg shadow-black/50 transition-colors hover:bg-accent-hover ${
        status === 'none' ? 'bg-surface-3! text-muted!' : ''
      } ${className}`}
    >
      {playing && (
        // Inset from the button's edge (r 15 + half the stroke stays inside 18), so the ring
        // never overlaps the circle's own anti-aliased rim, which made it look ragged. Rotated
        // inside the SVG rather than with a CSS transform, which can rasterize it blurry
        <svg
          viewBox="0 0 36 36"
          className="pointer-events-none absolute inset-0 size-full"
          shapeRendering="geometricPrecision"
          aria-hidden
        >
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            stroke="rgba(255,255,255,.3)"
            strokeWidth="2"
          />
          <circle
            cx="18"
            cy="18"
            r="15"
            fill="none"
            stroke="#fff"
            strokeWidth="2"
            pathLength={100}
            strokeDasharray={`${progress * 100} 100`}
            strokeLinecap="round"
            transform="rotate(-90 18 18)"
          />
        </svg>
      )}
      {status === 'loading' ? (
        <span className="size-4 animate-spin rounded-full border-2 border-black/30 border-t-black" />
      ) : status === 'none' ? (
        <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
          <path
            d="M4 9v6h4l5 5V4L8 9H4zm12.5 3 3.5-3.5M20 15.5 16.5 12"
            stroke="currentColor"
            strokeWidth="2"
            fill="none"
            strokeLinecap="round"
          />
        </svg>
      ) : playing ? (
        <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
          <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" />
          <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" className="ml-0.5 size-5" aria-hidden>
          <path d="M7 4.5v15l12.5-7.5z" fill="currentColor" />
        </svg>
      )}
    </motion.button>
  );
}

/** The big play button under a playlist's title: plays every preview in turn, or stops */
export function PlayAllButton({
  playing,
  disabled = false,
  onClick,
}: {
  playing: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <motion.button
      type="button"
      whileHover={disabled ? undefined : { scale: 1.06 }}
      whileTap={disabled ? undefined : { scale: 0.94 }}
      disabled={disabled}
      onClick={onClick}
      aria-pressed={playing}
      aria-label={playing ? '停止試聽' : '依序試聽清單裡的歌'}
      className="grid size-16 shrink-0 place-items-center rounded-full bg-accent text-accent-ink shadow-xl shadow-black/40 transition-colors hover:bg-accent-hover disabled:opacity-40"
    >
      {playing ? (
        <svg viewBox="0 0 24 24" className="size-8" aria-hidden>
          <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" />
          <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" className="ml-1 size-8" aria-hidden>
          <path d="M7 4.5v15l12.5-7.5z" fill="currentColor" />
        </svg>
      )}
    </motion.button>
  );
}

/** Three bouncing bars: this song is the one playing */
export function Equalizer({ className = '' }: { className?: string }) {
  return (
    <span aria-hidden className={`flex h-3.5 items-end gap-0.5 ${className}`}>
      {[0, 0.2, 0.4].map((d) => (
        <motion.span
          key={d}
          className="w-[3px] rounded-sm bg-accent"
          animate={{ height: ['30%', '100%', '45%', '80%', '30%'] }}
          transition={{ duration: 1, repeat: Infinity, delay: d, ease: 'easeInOut' }}
        />
      ))}
    </span>
  );
}
