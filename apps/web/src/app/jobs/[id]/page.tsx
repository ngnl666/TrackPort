import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { Suspense } from 'react';
import { fetchJob } from '@/lib/api';
import { JobProgress } from './job-progress';

export const metadata: Metadata = { title: '轉換進度 · TrackPort' };

export default function JobPage({ params }: PageProps<'/jobs/[id]'>) {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-semibold">轉換進度</h1>
      <Suspense fallback={<p className="text-muted">載入中…</p>}>
        <Job params={params} />
      </Suspense>
    </div>
  );
}

async function Job({ params }: Pick<PageProps<'/jobs/[id]'>, 'params'>) {
  const { id } = await params;
  const job = await fetchJob((await cookies()).toString(), id);
  if (job === 'unauthorized') redirect('/');
  if (job === 'not_found') notFound();
  // The server snapshot renders immediately; the client then follows live events over SSE
  return <JobProgress initial={job} />;
}
