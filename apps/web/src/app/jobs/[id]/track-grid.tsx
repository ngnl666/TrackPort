'use client';

import type { JobTrack, ReviewCandidate, ReviewTrackRequest } from '@trackport/contracts';
import { AnimatePresence, LayoutGroup } from 'motion/react';
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { useNowPlaying } from '@/lib/preview';
import { PlaceholderCard, TrackCard } from './track-card';
import dynamic from 'next/dynamic';

// Loaded when the first card is opened, not with the page
const TrackDetail = dynamic(() => import('./track-detail').then((m) => m.TrackDetail));

const coarse = () => window.matchMedia('(pointer: coarse)');
/** Touch screens get swiping; mice and trackpads get hover */
function useCoarsePointer() {
  return useSyncExternalStore(
    (cb) => {
      const m = coarse();
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => coarse().matches,
    () => false,
  );
}

/** Cards per row right now, read from where they landed */
function columnsOf(list: HTMLElement | null) {
  const items = list ? [...list.children] : [];
  const top = (items[0] as HTMLElement | undefined)?.offsetTop;
  return Math.max(1, items.filter((el) => (el as HTMLElement).offsetTop === top).length);
}

/**
 * The songs as a grid of cards, and the review screen once the job has settled. Keyboard
 * first, as before: arrows move between cards (a roving tab stop, so Tab leaves the grid),
 * Enter opens a song, Space ticks or unticks it, number keys pick a candidate, `/` opens the
 * paste box, `s` leaves a song out, `n` jumps to the next song waiting for review, `p` plays
 * its preview. Fifty cards at most, so all of them stay in the page (layout animations need
 * them); `content-visibility` skips painting the ones far off screen.
 */
export function TrackGrid({
  tracks,
  placeholders,
  candidates,
  editable,
  error,
  wave,
  hints,
  onReview,
  onActiveCover,
}: {
  tracks: JobTrack[];
  /** Lines just sent, shown as cards until the parser answers */
  placeholders: string[];
  candidates: Record<string, ReviewCandidate[]> | null;
  editable: boolean;
  error: { trackId: string; message: string } | null;
  wave: number;
  /** Keep the keyboard hint's room while an export runs, so the cards do not jump */
  hints: boolean;
  onReview: (track: JobTrack, request: ReviewTrackRequest) => void;
  /** The card in focus or under the pointer, for the page's ambient colour */
  onActiveCover: (track: JobTrack | null) => void;
}) {
  const [active, setActive] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; paste: boolean } | null>(null);
  /**
   * The card the panel grew from. It stays the same while the panel moves between songs:
   * handing the layoutId to another card that is already on the page makes Motion treat the
   * card as the lead and hide the panel, leaving only the backdrop
   */
  const [shared, setShared] = useState<string | null>(null);
  /** Songs already there on the first render: they appear without flying in */
  const [onLoad] = useState(() => new Set(tracks.map((t) => t.id)));
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const list = useRef<HTMLOListElement>(null);
  const swipeable = useCoarsePointer();
  const { key: playingKey } = useNowPlaying();
  const tabStop = active ?? tracks.find((t) => t.status === 'needs_review')?.id ?? tracks[0]?.id;
  const opened = open ? tracks.find((t) => t.id === open.id) : undefined;
  const openedIndex = opened ? tracks.indexOf(opened) : -1;

  // The ambient colour follows the playing song while the list plays
  useEffect(() => {
    if (playingKey) onActiveCover(tracks.find((t) => t.id === playingKey) ?? null);
  }, [playingKey, tracks, onActiveCover]);

  function focusCard(id: string | undefined) {
    if (!id) return;
    setActive(id);
    buttons.current.get(id)?.focus();
  }

  /** Give the card its layoutId first, then mount the panel the next frame */
  function openCard(id: string, paste = false) {
    setShared(id);
    requestAnimationFrame(() => setOpen({ id, paste }));
  }

  function close() {
    const id = open?.id;
    // Moved on to other songs: the panel fades out instead of shrinking into a card that is
    // no longer the one shown (dropped a frame early, so the panel's exit sees it)
    const moved = id !== shared;
    if (moved) setShared(null);
    const finish = () => {
      setOpen(null);
      // Back to the card of the song last shown
      requestAnimationFrame(() => focusCard(id));
    };
    if (moved) requestAnimationFrame(finish);
    else finish();
  }

  /** The next ticked song waiting for review after `fromId`, wrapping around */
  function nextToReview(fromId: string | null | undefined, exclude?: string) {
    const start = tracks.findIndex((t) => t.id === fromId);
    for (let step = 1; step <= tracks.length; step++) {
      const t = tracks[(start + step) % tracks.length]!;
      if (t.status === 'needs_review' && t.included && t.id !== exclude) return t.id;
    }
    return undefined;
  }

  function decide(track: JobTrack, request: ReviewTrackRequest) {
    onReview(track, request);
    // Done with a song that waited for review: on to the next one
    if (track.status === 'needs_review' && request.action !== 'include') {
      const next = nextToReview(track.id, track.id);
      if (open && next) {
        setActive(next);
        setOpen({ id: next, paste: false });
      } else if (next) focusCard(next);
    }
  }

  const include = (track: JobTrack, included: boolean) =>
    onReview(track, { action: 'include', included });

  function onKeyDown(e: KeyboardEvent<HTMLOListElement>) {
    if (!editable || open || e.metaKey || e.ctrlKey || e.altKey) return;
    const index = tracks.findIndex((t) => t.id === (active ?? tabStop));
    const track = tracks[index];
    const cols = columnsOf(list.current);
    const go = (i: number) => focusCard(tracks[Math.max(0, Math.min(tracks.length - 1, i))]?.id);
    let handled = true;
    switch (e.key) {
      case 'ArrowRight':
      case 'j':
        go(index + 1);
        break;
      case 'ArrowLeft':
      case 'k':
        go(index - 1);
        break;
      case 'ArrowDown':
        go(index + cols);
        break;
      case 'ArrowUp':
        go(index - cols);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(tracks.length - 1);
        break;
      case 'n':
        focusCard(nextToReview(track?.id));
        break;
      default:
        handled = false;
    }
    if (!handled && track) {
      handled = true;
      if (e.key === ' ') include(track, !track.included);
      else if (e.key === 'Enter') openCard(track.id);
      else if (e.key === '/') openCard(track.id, true);
      else if (e.key === 's') include(track, false);
      else if (e.key === 'p')
        buttons.current
          .get(track.id)
          ?.closest('li')
          ?.querySelector<HTMLButtonElement>('[aria-pressed]')
          ?.click();
      else if (/^[1-9]$/.test(e.key)) {
        const c = candidates?.[track.id]?.[Number(e.key) - 1];
        if (c) decide(track, { action: 'select', candidateId: c.id });
      } else handled = false;
    }
    if (handled) e.preventDefault();
  }

  return (
    <LayoutGroup>
      <div className="flex flex-col gap-3">
        {(editable || hints) && (
          <p
            aria-hidden={!editable}
            className={`hidden text-xs text-subtle sm:block ${editable ? '' : 'invisible'}`}
          >
            鍵盤：方向鍵換歌 · <kbd>Enter</kbd> 打開 · <kbd>空白鍵</kbd> 勾選 · <kbd>1</kbd>–
            <kbd>9</kbd> 選影片 · <kbd>/</kbd> 貼網址 · <kbd>s</kbd> 不加入 · <kbd>n</kbd>{' '}
            下一首待確認 · <kbd>p</kbd> 試聽
          </p>
        )}
        {swipeable && editable && (
          <p className="text-xs text-subtle">往右滑加入清單、往左滑不加入，點一下看詳細。</p>
        )}
        <ol
          ref={list}
          aria-label="曲目"
          onKeyDown={onKeyDown}
          onMouseLeave={() => onActiveCover(null)}
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5"
        >
          {tracks.length === 0
            ? placeholders.map((text, i) => <PlaceholderCard key={i} text={text} index={i} />)
            : tracks.map((t, i) => (
                <TrackCard
                  key={t.id}
                  track={t}
                  index={i}
                  editable={editable}
                  tabStop={editable && t.id === tabStop}
                  playing={playingKey === t.id}
                  swipeable={swipeable}
                  wave={wave}
                  appear={!onLoad.has(t.id)}
                  shared={shared === t.id}
                  onOpen={() => openCard(t.id)}
                  onInclude={(v) => include(t, v)}
                  onFocusCard={() => {
                    setActive(t.id);
                    onActiveCover(t);
                  }}
                  onHover={() => onActiveCover(t)}
                  registerRef={(el) => {
                    if (el) buttons.current.set(t.id, el);
                    else buttons.current.delete(t.id);
                  }}
                />
              ))}
        </ol>
      </div>

      <AnimatePresence onExitComplete={() => setShared(null)}>
        {opened && (
          <TrackDetail
            key="detail"
            track={opened}
            layoutId={shared ? `card-${shared}` : undefined}
            index={openedIndex}
            total={tracks.length}
            candidates={candidates?.[opened.id] ?? null}
            error={error?.trackId === opened.id ? error.message : null}
            focusPaste={open!.paste}
            onReview={(request) => decide(opened, request)}
            onInclude={(v) => include(opened, v)}
            onMove={(step) => {
              const next = tracks[openedIndex + step];
              if (next) {
                setActive(next.id);
                setOpen({ id: next.id, paste: false });
              }
            }}
            onClose={close}
          />
        )}
      </AnimatePresence>
    </LayoutGroup>
  );
}
