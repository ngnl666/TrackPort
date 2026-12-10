'use client';

import type { JobTrack, ReviewCandidate, ReviewTrackRequest } from '@trackport/contracts';
import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { useWindowVirtual } from '@/lib/use-window-virtual';

const TRACK_LABEL: Record<JobTrack['status'], string> = {
  pending: '等待中',
  matched: '已找到',
  needs_review: '待確認',
  skipped: '略過',
  failed: '找不到',
};

/** How the selected video was decided; a user's pick wins over where it was found */
function pickLabel(y: NonNullable<JobTrack['youtube']>): string {
  const pct = Math.round(y.score * 100);
  if (y.decidedBy === 'user') return '人工確認';
  if (y.source === 'mapping') return '對應表';
  if (y.source === 'playlist') return `原清單的影片（規則比對 ${pct}%）`;
  // The stored score is the rule's; Claude's own confidence is not shown
  if (y.decidedBy === 'llm') return 'AI 判斷';
  if (y.decidedBy === 'rule') return `規則比對 ${pct}%`;
  return `最接近的結果（規則分數 ${pct}%）`;
}

const minutes = (ms: number | null) =>
  ms === null
    ? ''
    : `${Math.floor(ms / 60_000)}:${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}`;

const searchUrl = (t: JobTrack) =>
  `https://www.youtube.com/results?search_query=${encodeURIComponent(
    [t.artist, t.title ?? t.rawText].filter(Boolean).join(' '),
  )}`;

/** Lists longer than this render only the rows near the viewport */
const VIRTUALIZE_FROM = 30;
/** A closed row's height before it is measured: title, artist and video line */
const ROW_ESTIMATE = 84;

const isTyping = (el: EventTarget) =>
  el instanceof HTMLInputElement ||
  el instanceof HTMLTextAreaElement ||
  el instanceof HTMLSelectElement;

/**
 * The track list, and the review screen once the job has settled. Keyboard first: the focused
 * row opens its candidates, number keys pick one, `/` pastes a link, `s` skips, `n` jumps to
 * the next track waiting for review. Rows use a roving tabindex, so Tab leaves the list.
 *
 * Long lists are virtualized (useWindowVirtual): moving to a row that is not rendered scrolls
 * there first and focuses it after it renders, and when the tab stop row is off screen the list
 * itself takes focus, so keyboard users never lose their place. aria-setsize / aria-posinset
 * keep "song 37 of 50" right for screen readers.
 */
export function ReviewList({
  tracks,
  candidates,
  editable,
  error,
  onReview,
}: {
  tracks: JobTrack[];
  candidates: Record<string, ReviewCandidate[]> | null;
  editable: boolean;
  error: { trackId: string; message: string } | null;
  onReview: (track: JobTrack, request: ReviewTrackRequest) => void;
}) {
  const [active, setActive] = useState<string | null>(
    () => tracks.find((t) => t.status === 'needs_review')?.id ?? null,
  );
  const rows = useRef(new Map<string, HTMLLIElement>());
  const pasteInputs = useRef(new Map<string, HTMLInputElement>());
  /** A row to focus once it has rendered (it was scrolled to from off screen) */
  const pendingFocus = useRef<string | null>(null);
  const tabStop = active ?? tracks[0]?.id;
  const virtualized = tracks.length > VIRTUALIZE_FROM;
  const virtual = useWindowVirtual({
    keys: tracks.map((t) => t.id),
    estimate: ROW_ESTIMATE,
    enabled: virtualized,
  });
  const tabStopIndex = tracks.findIndex((t) => t.id === tabStop);
  const tabStopRendered = tabStopIndex === -1 || virtual.isRendered(tabStopIndex);

  // A job opened while it was still running has no tracks on the first render: once it settles,
  // open the first track waiting for review (without moving focus)
  const firstToReview = tracks.find((t) => t.status === 'needs_review')?.id ?? null;
  useEffect(() => {
    if (editable && active === null && firstToReview) setActive(firstToReview);
  }, [editable, active, firstToReview]);

  useEffect(() => {
    const id = pendingFocus.current;
    const row = id ? rows.current.get(id) : undefined;
    if (row) {
      pendingFocus.current = null;
      row.focus();
    }
  });

  function focusRow(id: string | undefined) {
    if (!id) return;
    setActive(id);
    const row = rows.current.get(id);
    if (row) return row.focus();
    // Off screen in a virtualized list: scroll there, focus after it renders
    pendingFocus.current = id;
    virtual.scrollToIndex(tracks.findIndex((t) => t.id === id));
  }

  /** Tab landed on the list itself because the tab stop row is not rendered */
  function onListFocus(e: FocusEvent<HTMLOListElement>) {
    if (e.target === e.currentTarget && editable) focusRow(tabStop);
  }

  /** The next track still waiting for review after `fromId`, wrapping around */
  function nextToReview(fromId: string | null, exclude?: string) {
    const start = tracks.findIndex((t) => t.id === fromId);
    for (let step = 1; step <= tracks.length; step++) {
      const t = tracks[(start + step) % tracks.length]!;
      if (t.status === 'needs_review' && t.id !== exclude) return t.id;
    }
    return undefined;
  }

  function decide(track: JobTrack, request: ReviewTrackRequest) {
    onReview(track, request);
    // Done with a track that waited for review: move on to the next one
    if (track.status === 'needs_review') {
      const next = nextToReview(track.id, track.id);
      if (next) focusRow(next);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLOListElement>) {
    if (!editable || e.metaKey || e.ctrlKey || e.altKey) return;
    if (isTyping(e.target)) {
      if (e.key === 'Escape') focusRow(active ?? undefined);
      return;
    }
    const index = tracks.findIndex((t) => t.id === active);
    const track = tracks[index];
    const key = e.key;
    let handled = true;
    if (key === 'ArrowDown' || key === 'j')
      focusRow(tracks[Math.min(index + 1, tracks.length - 1)]?.id);
    else if (key === 'ArrowUp' || key === 'k') focusRow(tracks[Math.max(index - 1, 0)]?.id);
    else if (key === 'n') focusRow(nextToReview(active));
    else if (key === 'Escape') setActive(null);
    else if (!track) handled = false;
    else if (/^[1-9]$/.test(key)) {
      const candidate = candidates?.[track.id]?.[Number(key) - 1];
      if (candidate) decide(track, { action: 'select', candidateId: candidate.id });
    } else if (key === 's') decide(track, { action: 'skip' });
    else if (key === '/') pasteInputs.current.get(track.id)?.focus();
    else handled = false;
    if (handled) e.preventDefault();
  }

  return (
    <div className="flex flex-col gap-2">
      {editable && (
        <p className="text-xs text-muted">
          鍵盤：<kbd>↑</kbd> <kbd>↓</kbd>（或 j / k）換歌 · <kbd>1</kbd>–<kbd>5</kbd> 選影片 ·{' '}
          <kbd>/</kbd> 貼網址 · <kbd>s</kbd> 略過 · <kbd>n</kbd> 下一首待確認。任何一首都能改。
        </p>
      )}
      <ol
        ref={virtual.listRef}
        aria-label="曲目"
        onKeyDown={onKeyDown}
        onFocus={onListFocus}
        tabIndex={editable && !tabStopRendered ? 0 : undefined}
        className="divide-y divide-border rounded-lg border border-border bg-card text-sm outline-none"
      >
        {virtual.padTop > 0 && (
          <li aria-hidden style={{ height: virtual.padTop, borderWidth: 0 }} />
        )}
        {tracks.slice(virtual.start, virtual.end).map((t) => {
          const open = editable && active === t.id;
          const options = candidates?.[t.id] ?? [];
          return (
            <li
              key={t.id}
              data-key={t.id}
              ref={(el) => {
                // React 19 calls the returned cleanup on unmount (instead of ref(null))
                if (!el) return;
                rows.current.set(t.id, el);
                const stopMeasuring = virtualized ? virtual.measure(el) : undefined;
                return () => {
                  rows.current.delete(t.id);
                  stopMeasuring?.();
                };
              }}
              aria-setsize={virtualized ? tracks.length : undefined}
              aria-posinset={virtualized ? t.position + 1 : undefined}
              tabIndex={editable ? (t.id === tabStop ? 0 : -1) : undefined}
              aria-current={open ? 'true' : undefined}
              onFocus={() => editable && setActive(t.id)}
              className={`flex flex-col gap-2 px-3 py-2 outline-none ${
                open ? 'bg-background ring-2 ring-inset ring-foreground/30' : ''
              } ${editable ? 'cursor-pointer' : ''}`}
            >
              <div className="flex items-start gap-3">
                <span className="w-6 shrink-0 text-right text-muted">{t.position + 1}</span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {t.title ?? t.rawText}
                    {t.version && <span className="text-muted">（{t.version}）</span>}
                  </p>
                  <p className="text-muted">{t.artist ?? '未知歌手'}</p>
                  {t.youtube && (
                    <p className="mt-1 truncate">
                      <a
                        href={t.youtube.url}
                        target="_blank"
                        rel="noreferrer"
                        className="underline"
                        tabIndex={open ? 0 : -1}
                      >
                        {t.youtube.title}
                      </a>
                      <span className="text-muted"> · {pickLabel(t.youtube)}</span>
                      {t.songlinkUrl && (
                        <>
                          {' · '}
                          <a
                            href={t.songlinkUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="underline"
                            tabIndex={open ? 0 : -1}
                          >
                            song.link
                          </a>
                        </>
                      )}
                    </p>
                  )}
                </div>
                <span
                  className={`shrink-0 text-xs ${
                    t.status === 'failed'
                      ? 'text-red-600'
                      : t.status === 'needs_review'
                        ? 'font-medium text-amber-700 dark:text-amber-400'
                        : 'text-muted'
                  }`}
                >
                  {TRACK_LABEL[t.status]}
                </span>
              </div>

              {open && (
                <div className="ml-9 flex flex-col gap-2">
                  {options.length > 0 && (
                    <ul className="flex flex-col gap-1" aria-label="候選影片">
                      {options.slice(0, 9).map((c, i) => {
                        const current = t.youtube?.videoId === c.videoId && t.status !== 'skipped';
                        return (
                          <li key={c.id} className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => decide(t, { action: 'select', candidateId: c.id })}
                              className={`flex min-w-0 flex-1 items-baseline gap-2 rounded-md border px-2 py-1 text-left hover:bg-card ${
                                current ? 'border-foreground' : 'border-border'
                              }`}
                            >
                              <kbd className="shrink-0 text-xs text-muted">{i + 1}</kbd>
                              <span className="min-w-0 flex-1 truncate">{c.title}</span>
                              <span className="shrink-0 text-xs text-muted">
                                {[c.channel, minutes(c.durationMs), `${Math.round(c.score * 100)}%`]
                                  .filter(Boolean)
                                  .join(' · ')}
                                {current && ' · ✓ 目前選擇'}
                              </span>
                            </button>
                            <a
                              href={c.url}
                              target="_blank"
                              rel="noreferrer"
                              className="shrink-0 text-xs underline"
                              aria-label={`在 YouTube 開啟：${c.title}`}
                            >
                              開啟
                            </a>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {candidates === null && <p className="text-xs text-muted">載入候選影片中…</p>}
                  <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const input = pasteInputs.current.get(t.id);
                      if (input?.value.trim()) {
                        decide(t, { action: 'video', video: input.value });
                        input.value = '';
                      }
                    }}
                  >
                    <input
                      ref={(el) => {
                        if (el) pasteInputs.current.set(t.id, el);
                        else pasteInputs.current.delete(t.id);
                      }}
                      name="video"
                      placeholder="貼上 YouTube 影片網址"
                      aria-label={`第 ${t.position + 1} 首：貼上 YouTube 影片網址`}
                      className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1"
                    />
                    <button
                      type="submit"
                      className="rounded-md border border-border px-3 py-1 hover:bg-card"
                    >
                      使用這支影片
                    </button>
                    <button
                      type="button"
                      onClick={() => decide(t, { action: 'skip' })}
                      className="rounded-md px-3 py-1 text-muted hover:text-foreground"
                    >
                      略過這首
                    </button>
                    <a
                      href={searchUrl(t)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs underline"
                    >
                      到 YouTube 搜尋
                    </a>
                  </form>
                  {error?.trackId === t.id && (
                    <p role="alert" className="text-xs text-red-600">
                      {error.message}
                    </p>
                  )}
                </div>
              )}
            </li>
          );
        })}
        {virtual.padBottom > 0 && (
          <li aria-hidden style={{ height: virtual.padBottom, borderWidth: 0 }} />
        )}
      </ol>
    </div>
  );
}
