import { JobResponse, JobTracksResponse, MeResponse, UsageResponse } from '@trackport/contracts';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export const loginUrl = `${API_URL}/auth/google`;

/**
 * BFF: call the API from the Next.js server with the user's cookie.
 * The login cookie lives on the parent domain, so app. receives it and can forward it.
 * Responses are validated with the shared Zod contracts so both sides stay in sync.
 */
export async function fetchSession(
  cookieHeader: string,
): Promise<{ me: MeResponse; usage: UsageResponse } | null> {
  if (!cookieHeader) return null;
  const get = (path: string) =>
    fetch(`${API_URL}${path}`, { headers: { cookie: cookieHeader }, cache: 'no-store' });

  const [meRes, usageRes] = await Promise.all([get('/me'), get('/me/usage')]);
  if (meRes.status === 401) return null;
  if (!meRes.ok || !usageRes.ok) {
    throw new Error(`API error: /me ${meRes.status}, /me/usage ${usageRes.status}`);
  }
  return {
    me: MeResponse.parse(await meRes.json()),
    usage: UsageResponse.parse(await usageRes.json()),
  };
}

/** BFF read of GET /jobs/:id; the API answers 404 for jobs that belong to someone else */
export async function fetchJob(
  cookieHeader: string,
  jobId: string,
): Promise<JobResponse | 'unauthorized' | 'not_found'> {
  if (!cookieHeader) return 'unauthorized';
  const res = await fetch(`${API_URL}/jobs/${encodeURIComponent(jobId)}`, {
    headers: { cookie: cookieHeader },
    cache: 'no-store',
  });
  if (res.status === 401) return 'unauthorized';
  if (res.status === 404) return 'not_found';
  if (!res.ok) throw new Error(`API error: /jobs/${jobId} ${res.status}`);
  return JobResponse.parse(await res.json());
}

/** BFF read of GET /jobs/:id/tracks: every track with its candidates, for the review screen */
export async function fetchReviewTracks(
  cookieHeader: string,
  jobId: string,
): Promise<JobTracksResponse['tracks'] | null> {
  if (!cookieHeader) return null;
  const res = await fetch(`${API_URL}/jobs/${encodeURIComponent(jobId)}/tracks`, {
    headers: { cookie: cookieHeader },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return JobTracksResponse.parse(await res.json()).tracks;
}

/**
 * Incremental authorization: a full-page navigation to the API, then Google, then back to
 * this job page with ?youtube=connected (or why it did not work)
 */
export const youtubeConnectUrl = (jobId: string) =>
  `${API_URL}/auth/google/youtube?returnTo=${encodeURIComponent(`/jobs/${jobId}`)}`;

/** Starts connecting Spotify (a browser navigation; the API redirects back with ?spotify=) */
export const spotifyConnectUrl = (jobId: string) =>
  `${API_URL}/auth/spotify?returnTo=${encodeURIComponent(`/jobs/${jobId}`)}`;

/** The browser downloads the CSV straight from the API; the session cookie goes along */
export const csvUrl = (jobId: string) => `${API_URL}/jobs/${jobId}/export/csv`;
