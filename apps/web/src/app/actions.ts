'use server';

import {
  ApiErrorBody,
  CreateJobRequest,
  CreateJobResponse,
  parsePlaylistLink,
} from '@trackport/contracts';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { API_URL } from '@/lib/api';

export interface CreateJobState {
  error: string | null;
}

/**
 * BFF for POST /jobs: forwards the user's cookie and the form's Idempotency-Key to the API.
 * The key is generated once per form, so a double submit or a retried request after a timeout
 * returns the same job instead of charging the quota twice.
 */
export async function createJob(
  _prev: CreateJobState,
  formData: FormData,
): Promise<CreateJobState> {
  const cookieHeader = (await cookies()).toString();
  if (!cookieHeader) return { error: '請先登入' };

  const files = formData.getAll('images').filter((f): f is File => f instanceof File);
  const text = String(formData.get('text') ?? '');
  // Screenshots win; a lone playlist link means "read this playlist"; anything else is text
  const body = CreateJobRequest.safeParse(
    files.length > 0
      ? {
          sourceType: 'screenshot',
          images: await Promise.all(
            files.map(async (f) => ({
              mediaType: f.type,
              data: Buffer.from(await f.arrayBuffer()).toString('base64'),
            })),
          ),
          targetPlatform: 'youtube',
        }
      : parsePlaylistLink(text)
        ? { sourceType: 'youtube_playlist', url: text, targetPlatform: 'youtube' }
        : { sourceType: 'text', text, targetPlatform: 'youtube' },
  );
  if (!body.success) return { error: body.error.issues[0]?.message ?? '內容格式不正確' };

  const key = String(formData.get('idempotencyKey') ?? '');
  const res = await fetch(`${API_URL}/jobs`, {
    method: 'POST',
    headers: { cookie: cookieHeader, 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body.data),
    cache: 'no-store',
  });

  if (res.status === 202) {
    const { jobId } = CreateJobResponse.parse(await res.json());
    redirect(`/jobs/${jobId}`);
  }
  if (res.status === 401) return { error: '登入已過期，請重新登入' };
  const err = ApiErrorBody.safeParse(await res.json().catch(() => null));
  if (err.success && err.data.code === 'quota_exhausted' && err.data.resetsAt) {
    const date = new Date(err.data.resetsAt).toLocaleDateString('zh-TW', {
      timeZone: 'Asia/Taipei',
      month: 'long',
      day: 'numeric',
    });
    return { error: `本月轉換次數已用完，${date}重置` };
  }
  return { error: err.success ? err.data.message : `建立失敗（${res.status}），請稍後再試` };
}
