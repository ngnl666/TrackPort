'use client';

import type { JobStatus, JobTrack } from '@trackport/contracts';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { Cover } from '@/components/cover';
import { Logo } from '@/components/logo';
import { PlayAllButton } from '@/components/play-button';
import { togglePlayAll, useNowPlaying } from '@/lib/preview';
import type { ExportProgress } from './export-panel';
import { trackTitle } from './track-card';

const STEPS = ['解析', '比對', '確認', '匯出'] as const;

/** Which step the job is on (0-3), and how far through it (0..1) */
function stageOf(status: JobStatus, tracks: JobTrack[], exported: boolean): [number, number] {
  const settledTracks = tracks.filter((t) => t.status !== 'pending').length;
  switch (status) {
    case 'queued':
      return [0, 0.15];
    case 'parsing':
      return [0, 0.6];
    case 'matching':
      return [1, tracks.length ? settledTracks / tracks.length : 0];
    case 'reviewing':
      return [2, 0.5];
    case 'exporting':
      return [3, 0.5];
    case 'done':
      return exported ? [3, 1] : [2, 1];
    default:
      return [0, 0];
  }
}

/** The four stages as one bar that fills as the job moves along */
export function StageBar({
  status,
  tracks,
  exported,
}: {
  status: JobStatus;
  tracks: JobTrack[];
  exported: boolean;
}) {
  const [step, within] = stageOf(status, tracks, exported);
  const failed = status === 'failed';
  return (
    <ol aria-label="處理階段" className="grid grid-cols-4 gap-1.5">
      {STEPS.map((label, i) => {
        const fill = i < step ? 1 : i === step ? within : 0;
        const current = i === step && !failed && fill < 1;
        return (
          <li
            key={label}
            aria-current={current ? 'step' : undefined}
            className="flex flex-col gap-1.5"
          >
            <span className="h-1 overflow-hidden rounded-full bg-white/10">
              <motion.span
                className={`block h-full rounded-full ${failed ? 'bg-danger' : 'bg-accent'}`}
                initial={false}
                animate={{ width: `${Math.round(fill * 100)}%` }}
                transition={{ type: 'spring', stiffness: 90, damping: 20 }}
              />
            </span>
            <span
              className={`text-xs font-bold ${
                current ? 'text-foreground' : fill === 1 ? 'text-muted' : 'text-subtle'
              }`}
            >
              {fill === 1 ? '✓ ' : ''}
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** A burst of green dots around the collage when the playlist is ready */
function Burst() {
  return (
    <span aria-hidden className="pointer-events-none absolute inset-0">
      {Array.from({ length: 14 }, (_, i) => {
        const angle = (i / 14) * Math.PI * 2;
        return (
          <motion.span
            key={i}
            className="absolute top-1/2 left-1/2 size-2.5 rounded-full"
            style={{ background: i % 3 ? 'var(--accent)' : '#fff' }}
            initial={{ x: 0, y: 0, opacity: 1, scale: 1 }}
            animate={{
              x: Math.cos(angle) * 150,
              y: Math.sin(angle) * 150,
              opacity: 0,
              scale: 0.4,
            }}
            transition={{ duration: 0.9, ease: [0.2, 0.7, 0.3, 1] }}
          />
        );
      })}
    </span>
  );
}

/** Up to four covers of the ticked songs, like a playlist's own cover */
function Collage({
  tracks,
  progress,
  exporting,
}: {
  tracks: JobTrack[];
  progress: ExportProgress | null;
  exporting: boolean;
}) {
  const covers = tracks.slice(0, tracks.length >= 4 ? 4 : 1);
  // Covers that were there when the page loaded appear at once; new ones fly in
  const [onLoad] = useState(() => new Set(covers.map((t) => t.id)));
  const [burst, setBurst] = useState(0);
  const lastState = useRef(progress?.state);
  useEffect(() => {
    if (lastState.current === 'running' && progress?.state === 'done') setBurst((n) => n + 1);
    lastState.current = progress?.state;
  }, [progress?.state]);
  const added = progress?.state === 'running' ? progress.added : null;

  return (
    <div className="relative size-40 shrink-0 sm:size-56">
      {/* The breathing scale wraps the covers and the progress overlay together, so the
          overlay grows and shrinks with the tiles instead of sitting still on top of them */}
      <motion.div
        animate={exporting ? { scale: [1, 1.03, 1] } : { scale: 1 }}
        transition={exporting ? { duration: 1.4, repeat: Infinity } : undefined}
        className="relative size-full"
      >
        <div
          className={`grid size-full overflow-hidden rounded-md shadow-2xl shadow-black/60 ${
            covers.length === 4 ? 'grid-cols-2 grid-rows-2' : ''
          }`}
        >
          {covers.length === 0 ? (
            <div className="grid size-full place-items-center bg-gradient-to-br from-surface-3 to-surface">
              <Logo className="size-16 opacity-80" />
            </div>
          ) : (
            covers.map((t, i) => (
              <motion.div
                key={t.id}
                initial={
                  onLoad.has(t.id) ? false : { opacity: 0, scale: 0.6, rotate: i % 2 ? 8 : -8 }
                }
                animate={{
                  opacity: added === null || added > i || covers.length === 1 ? 1 : 0.35,
                  scale: 1,
                  rotate: 0,
                }}
                transition={{ type: 'spring', stiffness: 200, damping: 18, delay: i * 0.08 }}
                // Each tile fills its quarter whatever the picture's shape (a 16:9 thumbnail
                // would otherwise make its row shorter)
                className="min-h-0 min-w-0 overflow-hidden"
              >
                <Cover
                  key={`${t.coverUrl}|${t.youtube?.videoId}`}
                  coverUrl={t.coverUrl}
                  videoId={t.youtube?.videoId}
                  seed={trackTitle(t)}
                  eager
                  small={covers.length === 4}
                  className="size-full"
                />
              </motion.div>
            ))
          )}
        </div>
        {exporting && progress && progress.total > 0 && (
          <div className="absolute inset-0 grid place-items-center rounded-md bg-black/55 backdrop-blur-[2px]">
            <span className="text-center">
              <span className="block text-3xl font-extrabold tabular-nums">
                {progress.added}
                <span className="text-lg text-muted">/{progress.total}</span>
              </span>
              <span className="text-xs font-bold text-muted">加入中</span>
            </span>
          </div>
        )}
      </motion.div>
      <AnimatePresence>{burst > 0 && <Burst key={burst} />}</AnimatePresence>
    </div>
  );
}

export function PlaylistHero({
  title,
  status,
  tracks,
  exported,
  exporting,
  progress,
  summary,
  actions,
}: {
  title: string;
  status: JobStatus;
  tracks: JobTrack[];
  exported: boolean;
  exporting: boolean;
  progress: ExportProgress | null;
  /** The line under the title: counts, quota saved */
  summary: React.ReactNode;
  /** Buttons after the play button: share, CSV, view switch */
  actions: React.ReactNode;
}) {
  const picked = tracks.filter((t) => t.included && t.youtube && t.status !== 'failed');
  const { queued } = useNowPlaying();
  const playable = picked.map((t) => ({ key: t.id, artist: t.artist, title: trackTitle(t) }));

  return (
    <section className="flex flex-col gap-6">
      <StageBar status={status} tracks={tracks} exported={exported} />
      <div className="flex flex-col gap-6 sm:flex-row sm:items-end">
        <Collage tracks={picked} progress={progress} exporting={exporting} />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold">播放清單</p>
          <h1 className="mt-1 text-4xl leading-none font-extrabold tracking-tight text-balance sm:text-6xl">
            {title}
          </h1>
          <div className="mt-3 text-sm text-muted">{summary}</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <PlayAllButton
          playing={queued}
          disabled={playable.length === 0}
          onClick={() => togglePlayAll(playable)}
        />
        {actions}
      </div>
    </section>
  );
}
