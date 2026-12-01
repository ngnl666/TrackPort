import { MeResponse, UsageResponse } from '@trackport/contracts';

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
