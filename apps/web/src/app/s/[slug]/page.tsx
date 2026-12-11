import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { Logo } from '@/components/logo';
import { fetchSharedPlaylist } from '@/lib/api';
import { SharedList } from './shared-list';

export async function generateMetadata({ params }: PageProps<'/s/[slug]'>): Promise<Metadata> {
  const playlist = await fetchSharedPlaylist((await params).slug);
  if (!playlist) return { title: '找不到這個歌單 · TrackPort' };
  const names = playlist.tracks.slice(0, 3).map((t) => t.title);
  const description = `${names.join('、')}${playlist.tracks.length > 3 ? ' 等' : ''} ${playlist.tracks.length} 首歌，用 TrackPort 整理`;
  return {
    title: `${playlist.tracks.length} 首歌的歌單 · TrackPort`,
    description,
    openGraph: {
      title: `${playlist.tracks.length} 首歌的歌單`,
      description,
      type: 'music.playlist',
    },
    twitter: { card: 'summary_large_image' },
  };
}

/** The public, read-only page of a shared job: covers, previews and links, no account needed */
export default function SharedPage({ params }: PageProps<'/s/[slug]'>) {
  return (
    <Suspense fallback={<p className="mx-auto max-w-6xl px-4 pt-10 text-muted">載入中…</p>}>
      <Shared params={params} />
    </Suspense>
  );
}

async function Shared({ params }: Pick<PageProps<'/s/[slug]'>, 'params'>) {
  const playlist = await fetchSharedPlaylist((await params).slug);
  if (!playlist) notFound();
  // Only picks which button to show; an expired session is caught when the copy is asked for
  const signedIn = (await cookies()).has('tp_session');
  return (
    <div className="relative isolate">
      <SharedList playlist={playlist} signedIn={signedIn} />
      <div className="mx-auto max-w-6xl px-4 pb-20">
        <Link
          href="/"
          className="inline-flex items-center gap-3 rounded-full bg-surface-2 py-2 pr-5 pl-2 text-sm font-bold transition hover:scale-[1.03]"
        >
          <Logo className="size-8" />
          也用 TrackPort 把你的歌單變成播放清單
        </Link>
      </div>
    </div>
  );
}
