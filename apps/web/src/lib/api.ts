import { MeResponse, UsageResponse } from '@trackport/contracts';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export const loginUrl = `${API_URL}/auth/google`;

/**
 * BFF：在 Next.js 伺服器端帶著使用者的 cookie 呼叫 API。
 * 登入 cookie 設在上層網域，所以 app. 收得到、也轉送得出去。
 * 回應一律用 contracts 的 Zod schema 驗證，前後端型別不會走樣。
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
