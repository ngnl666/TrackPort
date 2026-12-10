import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { Suspense } from 'react';
import { fetchJob, fetchSession } from '@/lib/api';
import { JobProgress } from './job-progress';

export const metadata: Metadata = { title: '轉換進度 · TrackPort' };

export default function JobPage({ params, searchParams }: PageProps<'/jobs/[id]'>) {
  return (
    <Suspense fallback={<p className="mx-auto max-w-6xl px-4 pt-10 text-muted">載入中…</p>}>
      <Job params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function Job({
  params,
  searchParams,
}: Pick<PageProps<'/jobs/[id]'>, 'params' | 'searchParams'>) {
  const [{ id }, query, cookieStore] = await Promise.all([params, searchParams, cookies()]);
  const cookieHeader = cookieStore.toString();
  const [job, session] = await Promise.all([
    fetchJob(cookieHeader, id),
    fetchSession(cookieHeader),
  ]);
  if (job === 'unauthorized' || !session) redirect('/');
  if (job === 'not_found') notFound();
  // The server snapshot renders immediately; the client then follows live events over SSE.
  // Candidates (five per song) are needed only when a card is opened: the client loads them
  // after the page is up, which keeps them out of the HTML
  return (
    <JobProgress
      initial={job}
      initialCandidates={null}
      connections={{ youtube: session.me.youtubeConnected, spotify: session.me.spotify }}
      outcomes={{
        youtube: typeof query.youtube === 'string' ? query.youtube : null,
        spotify: typeof query.spotify === 'string' ? query.spotify : null,
      }}
    />
  );
}
