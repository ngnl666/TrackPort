'use client';

import type { SharedPlaylist } from '@trackport/contracts';
import { motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Ambient } from '@/components/ambient';
import { Cover } from '@/components/cover';
import { Equalizer, PlayButton } from '@/components/play-button';
import { stopPreview, togglePlayAll, useNowPlaying } from '@/lib/preview';

/** Shared page: the collage header and the songs, each with a preview and its links */
export function SharedList({ playlist }: { playlist: SharedPlaylist }) {
  const { key: playing, queued } = useNowPlaying();
  const [glow, setGlow] = useState(playlist.tracks[0] ?? null);
  const covers = playlist.tracks.slice(0, playlist.tracks.length >= 4 ? 4 : 1);
  const date = new Date(playlist.createdAt).toLocaleDateString('zh-TW', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  useEffect(() => () => stopPreview(), []);
  useEffect(() => {
    const now = playlist.tracks.find((t) => t.id === playing);
    if (now) setGlow(now);
  }, [playing, playlist.tracks]);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-8 px-4 pt-10 pb-10">
      <Ambient track={glow} />
      <section className="flex flex-col gap-6 sm:flex-row sm:items-end">
        <div
          className={`grid size-44 shrink-0 overflow-hidden rounded-md shadow-2xl shadow-black/60 sm:size-56 ${
            covers.length === 4 ? 'grid-cols-2' : ''
          }`}
        >
          {covers.map((t) => (
            <Cover
              key={t.id}
              coverUrl={t.coverUrl}
              videoId={t.youtube?.videoId}
              seed={t.title}
              eager
              small={covers.length === 4}
              className="size-full"
            />
          ))}
        </div>
        <div>
          <p className="text-xs font-bold">分享的播放清單</p>
          <h1 className="mt-1 text-4xl leading-none font-extrabold tracking-tight sm:text-6xl">
            {playlist.tracks.length} 首歌
          </h1>
          <p className="mt-3 text-sm text-muted">用 TrackPort 整理 · {date}</p>
        </div>
      </section>

      <div>
        <motion.button
          type="button"
          whileHover={{ scale: 1.06 }}
          whileTap={{ scale: 0.94 }}
          onClick={() =>
            togglePlayAll(
              playlist.tracks.map((t) => ({ key: t.id, artist: t.artist, title: t.title })),
            )
          }
          aria-pressed={queued}
          aria-label={queued ? '停止試聽' : '依序試聽'}
          className="grid size-14 place-items-center rounded-full bg-accent text-accent-ink shadow-xl shadow-black/40 hover:bg-accent-hover"
        >
          <svg viewBox="0 0 24 24" className={`size-6 ${queued ? '' : 'ml-1'}`} aria-hidden>
            {queued ? (
              <path d="M6 5h4v14H6zM14 5h4v14h-4z" fill="currentColor" />
            ) : (
              <path d="M7 4.5v15l12.5-7.5z" fill="currentColor" />
            )}
          </svg>
        </motion.button>
      </div>

      <ol className="flex flex-col" aria-label="曲目">
        {playlist.tracks.map((t, i) => (
          <li
            key={t.id}
            className="group flex items-center gap-4 rounded-md px-2 py-2 transition-colors hover:bg-white/5"
          >
            <span className="w-6 text-right text-sm text-subtle tabular-nums">
              {playing === t.id ? <Equalizer className="justify-end" /> : i + 1}
            </span>
            <Cover
              coverUrl={t.coverUrl}
              videoId={t.youtube?.videoId}
              seed={t.title}
              small
              className="size-12 shrink-0 rounded"
            />
            <span className="min-w-0 flex-1">
              <span className={`block truncate font-bold ${playing === t.id ? 'text-accent' : ''}`}>
                {t.title}
              </span>
              <span className="block truncate text-sm text-muted">{t.artist ?? '未知歌手'}</span>
            </span>
            <span className="hidden gap-3 text-sm text-subtle sm:flex">
              {t.youtube && (
                <a
                  href={t.youtube.url}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-foreground"
                >
                  YouTube
                </a>
              )}
              {t.songlinkUrl && (
                <a
                  href={t.songlinkUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:text-foreground"
                >
                  其他平台
                </a>
              )}
            </span>
            <PlayButton
              id={t.id}
              artist={t.artist}
              title={t.title}
              className="size-10! opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
            />
          </li>
        ))}
      </ol>
      <p className="text-[11px] text-subtle">試聽片段來自 Apple Music（iTunes）。</p>
    </div>
  );
}
