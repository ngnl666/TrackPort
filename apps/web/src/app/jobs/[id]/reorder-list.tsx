'use client';

import type { JobTrack } from '@trackport/contracts';
import { Reorder, useDragControls } from 'motion/react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Cover } from '@/components/cover';
import { trackTitle } from './track-card';

/**
 * The playlist order: drag a song by its handle (touch too: only the handle drags, so the
 * list still scrolls), or focus the handle and press ↑ ↓. Saved when a drag ends or after
 * each key move; the export adds songs in this order.
 */
export function ReorderList({
  tracks,
  onCommit,
}: {
  tracks: JobTrack[];
  onCommit: (ids: string[]) => void;
}) {
  const [ids, setIds] = useState(() => tracks.map((t) => t.id));
  // A drag ends after the last onReorder render: commit the order as it stands then
  const latest = useRef(ids);
  latest.current = ids;
  const [announce, setAnnounce] = useState('');
  const handles = useRef(new Map<string, HTMLButtonElement>());
  const byId = new Map(tracks.map((t) => [t.id, t]));

  // A track added or removed meanwhile (not while the pipeline runs, but to be safe)
  useEffect(() => {
    setIds((prev) => {
      const known = new Set(tracks.map((t) => t.id));
      const kept = prev.filter((id) => known.has(id));
      return [...kept, ...tracks.map((t) => t.id).filter((id) => !kept.includes(id))];
    });
  }, [tracks]);

  function move(id: string, step: -1 | 1) {
    const from = ids.indexOf(id);
    const to = from + step;
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, id);
    setIds(next);
    onCommit(next);
    setAnnounce(`${trackTitle(byId.get(id)!)} 移到第 ${to + 1} 首`);
    requestAnimationFrame(() => handles.current.get(id)?.focus());
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-subtle">
        拖曳右邊的把手調整順序，或聚焦把手後按 <kbd>↑</kbd> <kbd>↓</kbd>。匯出時照這個順序加入；
        已建立的清單不會重排，只會把新加入的歌接在後面。
      </p>
      <p aria-live="polite" className="sr-only">
        {announce}
      </p>
      <Reorder.Group
        axis="y"
        values={ids}
        onReorder={setIds}
        className="flex flex-col gap-1"
        aria-label="播放清單順序"
      >
        {ids.map((id, i) => {
          const t = byId.get(id);
          return t ? (
            <Row
              key={id}
              track={t}
              index={i}
              onCommit={() => onCommit(latest.current)}
              onMove={(step) => move(id, step)}
              registerHandle={(el) => {
                if (el) handles.current.set(id, el);
                else handles.current.delete(id);
              }}
            />
          ) : null;
        })}
      </Reorder.Group>
    </div>
  );
}

function Row({
  track,
  index,
  onCommit,
  onMove,
  registerHandle,
}: {
  track: JobTrack;
  index: number;
  onCommit: () => void;
  onMove: (step: -1 | 1) => void;
  registerHandle: (el: HTMLButtonElement | null) => void;
}) {
  const controls = useDragControls();
  const title = trackTitle(track);
  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      onMove(e.key === 'ArrowUp' ? -1 : 1);
    }
  }
  return (
    <Reorder.Item
      value={track.id}
      dragListener={false}
      dragControls={controls}
      onDragEnd={onCommit}
      whileDrag={{ scale: 1.02, boxShadow: '0 16px 40px rgba(0,0,0,.6)' }}
      className={`flex items-center gap-3 rounded-md bg-surface px-3 py-2 ${
        track.included ? '' : 'opacity-45'
      }`}
    >
      <span className="w-6 shrink-0 text-right text-sm text-subtle tabular-nums">{index + 1}</span>
      <Cover
        coverUrl={track.coverUrl}
        videoId={track.youtube?.videoId}
        seed={title}
        small
        className="size-10 shrink-0 rounded"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-bold">{title}</span>
        <span className="block truncate text-sm text-muted">
          {track.artist ?? '未知歌手'}
          {!track.included && ' · 不加入清單'}
        </span>
      </span>
      <button
        ref={registerHandle}
        type="button"
        onPointerDown={(e) => controls.start(e)}
        onKeyDown={onKeyDown}
        aria-label={`移動「${title}」（目前第 ${index + 1} 首）`}
        className="grid size-9 shrink-0 cursor-grab touch-none place-items-center rounded-full text-subtle transition hover:bg-surface-2 hover:text-foreground active:cursor-grabbing"
      >
        <svg viewBox="0 0 24 24" className="size-5" aria-hidden>
          <path
            d="M5 8h14M5 12h14M5 16h14"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </Reorder.Item>
  );
}
