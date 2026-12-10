import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { Suspense } from 'react';
import { fetchJob, fetchReviewTracks, fetchSession } from '@/lib/api';
import { JobProgress } from './job-progress';

export const metadata: Metadata = { title: '轉換進度 · TrackPort' };

export default function JobPage({ params, searchParams }: PageProps<'/jobs/[id]'>) {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold">轉換進度</h1>
      <Suspense fallback={<p className="text-muted">載入中…</p>}>
        <Job params={params} searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function Job({
  params,
  searchParams,
}: Pick<PageProps<'/jobs/[id]'>, 'params' | 'searchParams'>) {
  const [{ id }, query, cookieStore] = await Promise.all([params, searchParams, cookies()]);
  const cookieHeader = cookieStore.toString();
  const [job, session, reviewTracks] = await Promise.all([
    fetchJob(cookieHeader, id),
    fetchSession(cookieHeader),
    fetchReviewTracks(cookieHeader, id),
  ]);
  if (job === 'unauthorized' || !session) redirect('/');
  if (job === 'not_found') notFound();
  // The server snapshot renders immediately; the client then follows live events over SSE
  return (
    <JobProgress
      initial={job}
      initialCandidates={
        reviewTracks ? Object.fromEntries(reviewTracks.map((t) => [t.id, t.candidates])) : null
      }
      connections={{ youtube: session.me.youtubeConnected, spotify: session.me.spotify }}
      outcomes={{
        youtube: typeof query.youtube === 'string' ? query.youtube : null,
        spotify: typeof query.spotify === 'string' ? query.spotify : null,
      }}
    />
  );
}
