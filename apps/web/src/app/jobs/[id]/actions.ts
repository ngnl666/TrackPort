'use server';

import {
  ApiErrorBody,
  ExportRequest,
  ExportResponse,
  JobTracksResponse,
  ReorderRequest,
  ReviewTrackRequest,
  ReviewTrackResponse,
  ShareResponse,
} from '@trackport/contracts';
import { cookies } from 'next/headers';
import { API_URL } from '@/lib/api';

export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };

/** BFF: the API call with the user's cookie; errors come back as data for the UI to show */
async function callApi<T>(
  path: string,
  init: { method: 'GET' | 'PATCH' | 'POST' | 'PUT' | 'DELETE'; body?: unknown },
  parse: (json: unknown) => T,
): Promise<ActionResult<T>> {
  const cookieHeader = (await cookies()).toString();
  if (!cookieHeader) return { ok: false, error: '請先登入', code: 'unauthorized' };
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method,
    headers: {
      cookie: cookieHeader,
      ...(init.body !== undefined && { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store',
  });
  if (res.ok) return { ok: true, data: parse(res.status === 204 ? null : await res.json()) };
  if (res.status === 401)
    return { ok: false, error: '登入已過期，請重新登入', code: 'unauthorized' };
  const err = ApiErrorBody.safeParse(await res.json().catch(() => null));
  return err.success
    ? { ok: false, error: err.data.message, code: err.data.code }
    : { ok: false, error: `操作失敗（${res.status}），請稍後再試` };
}

const jobPath = (jobId: string) => `/jobs/${encodeURIComponent(jobId)}`;

export async function loadReviewTracks(jobId: string) {
  return callApi(
    `${jobPath(jobId)}/tracks`,
    { method: 'GET' },
    (j) => JobTracksResponse.parse(j).tracks,
  );
}

export async function reviewTrack(jobId: string, trackId: string, request: ReviewTrackRequest) {
  const body = ReviewTrackRequest.safeParse(request);
  if (!body.success) return { ok: false as const, error: '內容格式不正確' };
  return callApi(
    `${jobPath(jobId)}/tracks/${encodeURIComponent(trackId)}`,
    { method: 'PATCH', body: body.data },
    (j) => ReviewTrackResponse.parse(j),
  );
}

export async function startExport(jobId: string, request: ExportRequest) {
  const body = ExportRequest.safeParse(request);
  if (!body.success) {
    return { ok: false as const, error: body.error.issues[0]?.message ?? '內容格式不正確' };
  }
  return callApi(`${jobPath(jobId)}/export`, { method: 'POST', body: body.data }, (j) =>
    ExportResponse.parse(j),
  );
}

/** The playlist order after a drag; every track id of the job */
export async function reorderTracks(jobId: string, trackIds: string[]) {
  const body = ReorderRequest.safeParse({ trackIds });
  if (!body.success) return { ok: false as const, error: '內容格式不正確' };
  return callApi(`${jobPath(jobId)}/order`, { method: 'PUT', body: body.data }, () => null);
}

/** Turns the public page on (the same link every time) */
export async function shareJob(jobId: string) {
  return callApi(`${jobPath(jobId)}/share`, { method: 'POST' }, (j) => ShareResponse.parse(j));
}

export async function unshareJob(jobId: string) {
  return callApi(`${jobPath(jobId)}/share`, { method: 'DELETE' }, () => null);
}
