import { coverArtUrl } from '@trackport/contracts';
import { Cover } from '@/components/cover';
import { SHOWCASE, type ShowcaseSong } from './showcase';

/**
 * Two rows of album cards drifting in opposite directions on the signed-out home page. Pure
 * CSS (one transform animation per row, on the GPU); hovering pauses it. With "reduce motion"
 * the rows stand still and scroll sideways by hand instead. Each row is drawn twice so the
 * loop is seamless; the copy is hidden from screen readers.
 */
export function AlbumMarquee() {
  return (
    <section aria-labelledby="marquee-title" className="flex flex-col gap-5">
      <div className="px-4 text-center">
        <h2 id="marquee-title" className="text-2xl font-extrabold tracking-tight sm:text-3xl">
          華語、日韓、西洋，一次對齊
        </h2>
        <p className="mt-2 text-sm text-muted">
          不管歌單是文字、截圖還是 YouTube 網址，都能一次變成 YouTube 或 Spotify 播放清單。
        </p>
      </div>
      <div className="marquee-mask flex flex-col gap-4">
        {SHOWCASE.map((row, i) => (
          <div key={i} className="marquee-viewport">
            <ul
              className={`marquee-track ${i % 2 ? 'marquee-reverse' : ''}`}
              aria-label={i === 0 ? '可以轉換的歌曲範例' : undefined}
              aria-hidden={i === 1 ? true : undefined}
            >
              {[...row, ...row].map((song, j) => (
                <AlbumCard key={j} song={song} copy={j >= row.length} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

function AlbumCard({ song, copy }: { song: ShowcaseSong; copy: boolean }) {
  return (
    <li
      aria-hidden={copy || undefined}
      className="group w-36 shrink-0 rounded-lg bg-surface p-2.5 transition-colors hover:bg-surface-2 sm:w-44"
    >
      <Cover
        coverUrl={coverArtUrl(song.releaseGroup)}
        videoId={null}
        seed={song.title}
        small
        className="aspect-square w-full rounded-md shadow-lg shadow-black/50 transition-transform duration-300 group-hover:scale-[1.03]"
      />
      <p className="mt-2.5 truncate text-sm font-bold">{song.title}</p>
      <p className="truncate text-xs text-muted">{song.artist}</p>
    </li>
  );
}
