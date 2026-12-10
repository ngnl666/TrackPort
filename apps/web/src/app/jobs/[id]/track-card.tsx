'use client';

import type { JobTrack } from '@trackport/contracts';
import { motion, useAnimate, useMotionValue, useTransform, type PanInfo } from 'motion/react';
import { memo, useEffect, useRef } from 'react';
import { Cover } from '@/components/cover';
import { Equalizer, PlayButton } from '@/components/play-button';

/** How far a card is swiped before it counts (px) */
const SWIPE = 90;

const STATUS_CHIP: Partial<Record<JobTrack['status'], { text: string; className: string }>> = {
  needs_review: { text: '待確認', className: 'bg-warning text-black' },
  failed: { text: '找不到', className: 'bg-danger text-black' },
  skipped: { text: '已略過', className: 'bg-surface-3 text-muted' },
};

export const trackTitle = (t: JobTrack) => t.title ?? t.rawText;

/** What a screen reader hears for a card */
export function cardLabel(t: JobTrack, index: number) {
  return [
    `第 ${index + 1} 首：${trackTitle(t)}`,
    t.artist,
    t.included ? '已勾選' : '未勾選',
    STATUS_CHIP[t.status]?.text,
    t.youtube?.decidedBy === 'user' ? '人工確認' : null,
  ]
    .filter(Boolean)
    .join('，');
}

/**
 * One song as a card: its cover fills the card, the title sits on a dark gradient, the
 * checkbox (top right) decides whether it goes into the playlist. On touch screens a swipe
 * right ticks it and a swipe left leaves it out; the cover flips in when the match arrives.
 */
export const TrackCard = memo(TrackCardView, (a, b) =>
  // Callbacks are recreated on every render of the grid; only data changes repaint a card
  (Object.keys(a) as (keyof CardProps)[]).every((k) => typeof a[k] === 'function' || a[k] === b[k]),
);

interface CardProps {
  track: JobTrack;
  index: number;
  editable: boolean;
  tabStop: boolean;
  playing: boolean;
  swipeable: boolean;
  /** Bumped when an export starts: the ticked cards ripple towards the playlist */
  wave: number;
  /** Arrived while the page was open (fly in); cards there on load just appear */
  appear: boolean;
  /**
   * The card the detail panel grows out of. Only this one takes part in the shared layout
   * animation: a layoutId on all fifty would measure every card on every render
   */
  shared: boolean;
  onOpen: () => void;
  onInclude: (included: boolean) => void;
  onFocusCard: () => void;
  onHover: () => void;
  registerRef: (el: HTMLButtonElement | null) => void;
}

function TrackCardView({
  track,
  index,
  editable,
  tabStop,
  playing,
  swipeable,
  wave,
  appear,
  shared,
  onOpen,
  onInclude,
  onFocusCard,
  onHover,
  registerRef,
}: CardProps) {
  const x = useMotionValue(0);
  const tickHint = useTransform(x, [0, SWIPE], [0, 1]);
  const dropHint = useTransform(x, [-SWIPE, 0], [1, 0]);
  const rotate = useTransform(x, [-200, 200], [-8, 8]);
  const dragged = useRef(false);
  // A cover shown on the first render is just there; a later one (a new pick) flips in
  const firstRender = useRef(true);
  useEffect(() => {
    firstRender.current = false;
  }, []);
  const [scope, animate] = useAnimate<HTMLDivElement>();
  useEffect(() => {
    if (!wave || !scope.current) return;
    void animate(
      scope.current,
      { y: [0, -14, 0], scale: [1, 0.95, 1] },
      { duration: 0.55, delay: Math.min(index, 30) * 0.03, ease: 'easeOut' },
    );
    // Only a new wave starts it, not a card moving to another index
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wave]);
  const chip =
    STATUS_CHIP[track.status] ??
    (track.youtube?.decidedBy === 'user'
      ? { text: '人工確認', className: 'bg-foreground text-black' }
      : null);
  const pending = track.status === 'pending';
  const title = trackTitle(track);

  function onDragEnd(_: unknown, info: PanInfo) {
    if (info.offset.x > SWIPE && !track.included) onInclude(true);
    else if (info.offset.x < -SWIPE && track.included) onInclude(false);
    setTimeout(() => (dragged.current = false), 0);
  }

  return (
    <motion.li
      initial={appear ? { opacity: 0, y: 24, scale: 0.94 } : false}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{
        type: 'spring',
        stiffness: 300,
        damping: 26,
        delay: Math.min(index, 24) * 0.025,
      }}
      onMouseEnter={onHover}
      className="card-cv relative"
    >
      {/* Swipe hints behind the card */}
      {swipeable && (
        <>
          <motion.div
            aria-hidden
            style={{ opacity: tickHint }}
            className="absolute inset-0 grid place-items-center rounded-lg bg-accent/80 text-sm font-extrabold text-black"
          >
            加入清單
          </motion.div>
          <motion.div
            aria-hidden
            style={{ opacity: dropHint }}
            className="absolute inset-0 grid place-items-center rounded-lg bg-surface-3 text-sm font-extrabold text-muted"
          >
            不加入
          </motion.div>
        </>
      )}
      <motion.div
        ref={scope}
        layoutId={shared ? `card-${track.id}` : undefined}
        drag={swipeable && editable ? 'x' : false}
        dragSnapToOrigin
        dragElastic={0.7}
        onDragStart={() => (dragged.current = true)}
        onDragEnd={onDragEnd}
        style={{ x, rotate }}
        whileHover={editable ? { y: -4 } : undefined}
        className={`group relative aspect-square overflow-hidden rounded-lg bg-surface shadow-lg shadow-black/40 transition-[filter,opacity] duration-300 [perspective:800px] ${
          track.included ? '' : 'opacity-45 grayscale'
        } ${track.status === 'needs_review' && track.included ? 'ring-2 ring-warning/80' : ''}`}
      >
        {pending ? (
          <div className="shimmer absolute inset-0" />
        ) : (
          <motion.div
            key={track.youtube?.videoId ?? 'none'}
            initial={firstRender.current && !appear ? false : { rotateY: 90, opacity: 0 }}
            animate={{ rotateY: 0, opacity: 1 }}
            transition={{ type: 'spring', stiffness: 160, damping: 18 }}
            className="absolute inset-0"
          >
            <Cover
              key={`${track.coverUrl}|${track.youtube?.videoId}`}
              coverUrl={track.coverUrl}
              videoId={track.youtube?.videoId}
              seed={title}
              className="size-full transition-transform duration-500 group-hover:scale-105"
            />
          </motion.div>
        )}
        <div
          aria-hidden
          className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/30 to-black/0"
        />

        {/* The whole card opens the song; a roving tab stop across the grid */}
        <button
          ref={registerRef}
          type="button"
          tabIndex={tabStop ? 0 : -1}
          disabled={!editable && pending}
          onClick={() => !dragged.current && editable && onOpen()}
          onFocus={onFocusCard}
          aria-label={cardLabel(track, index)}
          aria-haspopup={editable ? 'dialog' : undefined}
          className={`absolute inset-0 z-10 rounded-lg focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-foreground ${
            editable ? 'cursor-pointer' : 'cursor-default'
          }`}
        />

        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between p-2.5">
          {chip ? (
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-extrabold ${chip.className}`}
            >
              {chip.text}
            </span>
          ) : (
            <span className="rounded-full bg-black/50 px-2 py-0.5 text-[11px] font-bold text-muted backdrop-blur">
              {index + 1}
            </span>
          )}
          {editable && (
            <motion.button
              type="button"
              role="checkbox"
              aria-checked={track.included}
              aria-label={`加入播放清單：${title}`}
              tabIndex={-1}
              whileTap={{ scale: 0.85 }}
              onClick={() => onInclude(!track.included)}
              className={`pointer-events-auto grid size-7 place-items-center rounded-full border-2 transition-colors ${
                track.included
                  ? 'border-accent bg-accent text-black'
                  : 'border-white/70 bg-black/40 text-transparent hover:border-white'
              }`}
            >
              <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
                <motion.path
                  d="M5 12.5l4.5 4.5L19 7.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  initial={false}
                  animate={{ pathLength: track.included ? 1 : 0 }}
                  transition={{ duration: 0.25 }}
                />
              </svg>
            </motion.button>
          )}
        </div>

        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex items-end gap-2 p-3">
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 text-[15px] leading-snug font-extrabold tracking-tight text-white">
              {playing && <Equalizer className="mr-1.5 inline-flex" />}
              {title}
              {track.version && <span className="font-medium text-muted">（{track.version}）</span>}
            </p>
            <p className="mt-0.5 truncate text-[13px] text-muted">{track.artist ?? '未知歌手'}</p>
          </div>
          {track.youtube && track.status !== 'failed' && (
            <PlayButton
              id={track.id}
              artist={track.artist}
              title={title}
              tabIndex={-1}
              className="pointer-events-auto translate-y-2 opacity-0 transition group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100 pointer-coarse:translate-y-0 pointer-coarse:opacity-100"
            />
          )}
        </div>
      </motion.div>
    </motion.li>
  );
}

/** Before the parser answers: the lines just sent, as cards waiting for their songs */
export function PlaceholderCard({ text, index }: { text: string | null; index: number }) {
  return (
    <motion.li
      layout="position"
      initial={{ opacity: 0, y: 24, scale: 0.94 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={{
        type: 'spring',
        stiffness: 300,
        damping: 26,
        delay: Math.min(index, 24) * 0.03,
      }}
      className="relative aspect-square overflow-hidden rounded-lg"
    >
      <div className="shimmer absolute inset-0" />
      {text && (
        <p className="absolute inset-x-0 bottom-0 line-clamp-3 p-3 font-mono text-xs text-muted">
          {text}
        </p>
      )}
    </motion.li>
  );
}
