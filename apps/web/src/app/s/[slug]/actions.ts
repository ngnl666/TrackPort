'use server';

import { ApiErrorBody, CopySharedResponse } from '@trackport/contracts';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { API_URL } from '@/lib/api';

export type CopyResult = { error: string; login?: boolean } | null;

/**
 * BFF for POST /share/:slug/copy: the shared songs become the viewer's own job, and the
 * viewer lands on its page to export it. Signed-out (or expired) viewers are told to sign in
 */
export async function copyShared(slug: string): Promise<CopyResult> {
  const cookieHeader = (await cookies()).toString();
  if (!cookieHeader) return { error: '請先登入', login: true };
  const res = await fetch(`${API_URL}/share/${encodeURIComponent(slug)}/copy`, {
    method: 'POST',
    headers: { cookie: cookieHeader },
    cache: 'no-store',
  });
  if (res.status === 401) return { error: '登入已過期，請重新登入', login: true };
  if (!res.ok) {
    const err = ApiErrorBody.safeParse(await res.json().catch(() => null));
    return { error: err.success ? err.data.message : `建立失敗（${res.status}），請稍後再試` };
  }
  const { jobId } = CopySharedResponse.parse(await res.json());
  redirect(`/jobs/${jobId}`);
}
