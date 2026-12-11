'use client';

import {
  youtubeThumbnail,
  type JobTrack,
  type ReviewCandidate,
  type ReviewTrackRequest,
} from '@trackport/contracts';
import { motion } from 'motion/react';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Cover } from '@/components/cover';
import { PlayButton } from '@/components/play-button';
import { ambientGradient, useCoverColors } from '@/lib/cover-colors';
import { trackTitle } from './track-card';

/** How the selected video was decided; a user's pick wins over where it was found */
function pickLabel(y: NonNullable<JobTrack['youtube']>): string {
  const pct = Math.round(y.score * 100);
  if (y.decidedBy === 'user') return '人工確認';
  if (y.source === 'mapping') return '對應表';
  if (y.source === 'playlist') return `原清單的影片（規則比對 ${pct}%）`;
  // The stored score is the rule's; Claude's own confidence is not shown
  if (y.decidedBy === 'llm') return '自動判斷';
  if (y.decidedBy === 'rule') return `規則比對 ${pct}%`;
  return `最接近的結果（規則分數 ${pct}%）`;
}

const minutes = (ms: number | null) =>
  ms === null
    ? ''
    : `${Math.floor(ms / 60_000)}:${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}`;

const searchUrl = (t: JobTrack) =>
  `https://www.youtube.com/results?search_query=${encodeURIComponent(
    [t.artist, trackTitle(t)].filter(Boolean).join(' '),
  )}`;

const isTyping = (el: EventTarget) =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

/**
 * One song, opened from its card (the card grows into this panel). Pick a candidate with a
 * click or its number key, paste any YouTube link, tick or untick it, preview it; ← → move
 * to the neighbouring songs and Esc closes. Focus stays inside while it is open and goes back
 * to the card afterwards.
 */
export function TrackDetail({
  track,
  layoutId,
  index,
  total,
  candidates,
  error,
  focusPaste,
  onReview,
  onInclude,
  onMove,
  onClose,
}: {
  track: JobTrack;
  /** The card it grew from; kept while moving between songs */
  layoutId: string | undefined;
  index: number;
  total: number;
  candidates: ReviewCandidate[] | null;
  error: string | null;
  focusPaste: boolean;
  onReview: (request: ReviewTrackRequest) => void;
  onInclude: (included: boolean) => void;
  onMove: (step: -1 | 1) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const paste = useRef<HTMLInputElement>(null);
  const title = trackTitle(track);
  const tint = useCoverColors(track.coverUrl, track.youtube?.videoId);

  useEffect(() => {
    if (focusPaste) paste.current?.focus();
    else panel.current?.focus();
  }, [track.id, focusPaste]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (isTyping(e.target)) panel.current?.focus();
      else onClose();
      return;
    }
    if (e.key === 'Tab') {
      // Keep Tab inside the panel
      const focusable = [
        ...panel.current!.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled])',
        ),
      ];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (
        e.shiftKey &&
        (document.activeElement === first || document.activeElement === panel.current)
      ) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
      return;
    }
    if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    let handled = true;
    if (e.key === 'ArrowLeft') onMove(-1);
    else if (e.key === 'ArrowRight') onMove(1);
    else if (e.key === '/') paste.current?.focus();
    else if (e.key === ' ' && e.target === panel.current) onInclude(!track.included);
    else if (/^[1-9]$/.test(e.key)) {
      const c = candidates?.[Number(e.key) - 1];
      if (c) onReview({ action: 'select', candidateId: c.id });
    } else handled = false;
    if (handled) e.preventDefault();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-6">
      <motion.div
        aria-hidden
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={onClose}
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
      />
      <motion.div
        ref={panel}
        layoutId={layoutId}
        exit={layoutId ? undefined : { opacity: 0, scale: 0.97 }}
        role="dialog"
        aria-modal="true"
        aria-label={`第 ${index + 1} 首：${title}`}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        transition={{ type: 'spring', stiffness: 320, damping: 32 }}
        className="relative flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-surface shadow-2xl shadow-black outline-none sm:rounded-2xl"
      >
        {/* The cover's colours tint the top of the panel */}
        <div
          aria-hidden
          className="absolute inset-x-0 top-0 h-64 opacity-70 [mask-image:linear-gradient(to_bottom,black,transparent)]"
          style={tint ? { background: ambientGradient(tint) } : undefined}
        />

        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.08 }}
          className="relative flex flex-col gap-5 overflow-y-auto p-5 sm:p-7"
        >
          <div className="flex items-start gap-5">
            <div className="relative shrink-0">
              <Cover
                key={`${track.coverUrl}|${track.youtube?.videoId}`}
                coverUrl={track.coverUrl}
                videoId={track.youtube?.videoId}
                seed={title}
                eager
                className="size-28 rounded-lg shadow-2xl shadow-black/60 sm:size-44"
              />
              {track.youtube && (
                <span className="absolute -right-3 -bottom-3">
                  <PlayButton id={track.id} artist={track.artist} title={title} />
                </span>
              )}
            </div>
            <div className="min-w-0 flex-1 pt-1">
              <p className="text-xs font-bold text-muted">
                第 {index + 1} / {total} 首
              </p>
              <h2 className="mt-1 text-2xl leading-tight font-extrabold tracking-tight text-balance sm:text-4xl">
                {title}
                {track.version && (
                  <span className="text-lg font-medium text-muted">（{track.version}）</span>
                )}
              </h2>
              <p className="mt-1 text-muted">{track.artist ?? '未知歌手'}</p>
              {track.youtube && (
                <p className="mt-2 text-xs text-subtle">
                  {track.status === 'needs_review'
                    ? '最接近的結果，請確認'
                    : pickLabel(track.youtube)}
                  {' · '}
                  <a
                    href={track.youtube.url}
                    target="_blank"
                    rel="noreferrer"
                    className="underline-offset-2 hover:text-foreground hover:underline"
                  >
                    {track.youtube.title}
                  </a>
                  {track.songlinkUrl && (
                    <>
                      {' · '}
                      <a
                        href={track.songlinkUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="underline-offset-2 hover:text-foreground hover:underline"
                      >
                        song.link
                      </a>
                    </>
                  )}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="關閉"
              className="grid size-9 shrink-0 place-items-center rounded-full bg-black/40 text-lg text-muted transition hover:scale-105 hover:text-foreground"
            >
              ✕
            </button>
          </div>

          <label className="flex w-fit cursor-pointer items-center gap-3 rounded-full bg-surface-2 py-1.5 pr-4 pl-1.5 text-sm font-bold">
            <input
              type="checkbox"
              checked={track.included}
              onChange={(e) => onInclude(e.target.checked)}
              className="peer sr-only"
            />
            <span
              aria-hidden
              className="relative h-6 w-11 rounded-full bg-surface-3 transition-colors peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-foreground"
            >
              <motion.span
                className="absolute top-1 left-1 size-4 rounded-full bg-white"
                animate={{ x: track.included ? 20 : 0 }}
              />
            </span>
            加入播放清單
          </label>

          {track.status === 'needs_review' && track.included && (
            <p className="rounded-lg bg-warning/15 px-4 py-2.5 text-sm text-warning">
              找不到夠有把握的影片。挑一支正確的（數字鍵 1–9）、貼上網址，或取消勾選。
            </p>
          )}

          {candidates && candidates.length > 0 && (
            <ul className="flex flex-col gap-1.5" aria-label="候選影片">
              {candidates.slice(0, 9).map((c, i) => {
                const current = track.youtube?.videoId === c.videoId && track.status !== 'skipped';
                return (
                  <motion.li
                    key={c.id}
                    initial={{ opacity: 0, x: -8 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: 0.1 + i * 0.03 }}
                    className="flex items-center gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => onReview({ action: 'select', candidateId: c.id })}
                      aria-current={current ? 'true' : undefined}
                      className={`flex min-w-0 flex-1 items-center gap-3 rounded-lg p-1.5 pr-3 text-left transition-colors ${
                        current ? 'bg-accent/15 ring-1 ring-accent' : 'hover:bg-surface-2'
                      }`}
                    >
                      <span className="relative h-10 w-[71px] shrink-0 overflow-hidden rounded">
                        <img
                          src={youtubeThumbnail(c.videoId)}
                          alt=""
                          loading="lazy"
                          className="size-full scale-[1.34] object-cover"
                        />
                        <kbd className="absolute top-0.5 left-0.5 rounded bg-black/75 px-1 text-[10px] font-bold">
                          {i + 1}
                        </kbd>
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={`block truncate text-sm font-bold ${current ? 'text-accent' : ''}`}
                        >
                          {c.title}
                        </span>
                        <span className="block truncate text-xs text-subtle">
                          {[c.channel, minutes(c.durationMs), `${Math.round(c.score * 100)}%`]
                            .filter(Boolean)
                            .join(' · ')}
                          {current && ' · ✓ 目前選擇'}
                        </span>
                      </span>
                    </button>
                    <a
                      href={c.url}
                      target="_blank"
                      rel="noreferrer"
                      className="shrink-0 text-xs text-subtle hover:text-foreground"
                      aria-label={`在 YouTube 開啟：${c.title}`}
                    >
                      開啟
                    </a>
                  </motion.li>
                );
              })}
            </ul>
          )}
          {candidates === null && <p className="text-sm text-subtle">載入候選影片中…</p>}

          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const value = paste.current?.value.trim();
              if (value) {
                onReview({ action: 'video', video: value });
                paste.current!.value = '';
              }
            }}
          >
            <input
              ref={paste}
              name="video"
              placeholder="貼上 YouTube 影片網址"
              aria-label={`第 ${index + 1} 首：貼上 YouTube 影片網址`}
              className="min-w-0 flex-1 rounded-full border border-transparent bg-surface-2 px-4 py-2 text-sm placeholder:text-subtle focus:border-foreground/40 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-full bg-foreground px-4 py-2 text-sm font-bold text-black transition hover:scale-[1.04]"
            >
              使用這支影片
            </button>
            <a
              href={searchUrl(track)}
              target="_blank"
              rel="noreferrer"
              className="px-2 text-xs text-subtle hover:text-foreground"
            >
              到 YouTube 搜尋
            </a>
          </form>
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between border-t border-white/5 pt-4 text-sm">
            <button
              type="button"
              onClick={() => onMove(-1)}
              disabled={index === 0}
              className="rounded-full px-3 py-1.5 font-bold text-muted transition hover:text-foreground disabled:opacity-30"
            >
              ← 上一首
            </button>
            <p className="hidden text-xs text-subtle sm:block">
              <kbd>1</kbd>–<kbd>9</kbd> 選影片 · <kbd>/</kbd> 貼網址 · <kbd>空白鍵</kbd> 勾選 ·{' '}
              <kbd>Esc</kbd> 關閉
            </p>
            <button
              type="button"
              onClick={() => onMove(1)}
              disabled={index === total - 1}
              className="rounded-full px-3 py-1.5 font-bold text-muted transition hover:text-foreground disabled:opacity-30"
            >
              下一首 →
            </button>
          </div>
          <p className="-mt-3 text-[11px] text-subtle">試聽片段來自 Apple Music（iTunes）。</p>
        </motion.div>
      </motion.div>
    </div>
  );
}
