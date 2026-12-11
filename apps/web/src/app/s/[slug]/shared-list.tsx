'use client';

import type { SharedPlaylist } from '@trackport/contracts';
import { useEffect, useState } from 'react';
import { Ambient } from '@/components/ambient';
import { Cover } from '@/components/cover';
import { Equalizer, PlayAllButton, PlayButton } from '@/components/play-button';
import { stopPreview, togglePlayAll, useNowPlaying } from '@/lib/preview';
import { CopyActions } from './copy-actions';

/** Shared page: the collage header and the songs, each with a preview and its links */
export function SharedList({
  playlist,
  signedIn,
}: {
  playlist: SharedPlaylist;
  signedIn: boolean;
}) {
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
            covers.length === 4 ? 'grid-cols-2 grid-rows-2' : ''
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
              className="size-full min-h-0 min-w-0"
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

      <div className="flex flex-wrap items-center gap-x-5 gap-y-4">
        <PlayAllButton
          playing={queued}
          onClick={() =>
            togglePlayAll(
              playlist.tracks.map((t) => ({ key: t.id, artist: t.artist, title: t.title })),
            )
          }
        />
        <CopyActions
          slug={playlist.slug}
          signedIn={signedIn}
          videoIds={playlist.tracks.flatMap((t) => (t.youtube ? [t.youtube.videoId] : []))}
        />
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
