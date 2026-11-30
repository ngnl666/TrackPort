import { describe, expect, it } from 'vitest';
import { loadEnv } from '../config/env.js';
import { SessionService } from './session.service.js';

const env = loadEnv({
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  API_PUBLIC_URL: 'https://api.example.com',
  WEB_PUBLIC_URL: 'https://app.example.com',
  COOKIE_DOMAIN: 'example.com',
  SESSION_SECRET: 'a'.repeat(32),
});

describe('SessionService', () => {
  const svc = new SessionService(env);

  it('session token 可以來回簽發與驗證', async () => {
    const token = await svc.signSession({
      userId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      role: 'admin',
    });
    await expect(svc.verifySession(token)).resolves.toEqual({
      userId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      role: 'admin',
    });
  });

  it('OAuth 暫存 token 不能拿來當 session（audience 不同）', async () => {
    const tx = await svc.signOAuthTx({ state: 's', nonce: 'n', codeVerifier: 'v' });
    await expect(svc.verifySession(tx)).resolves.toBeNull();
    await expect(svc.verifyOAuthTx(tx)).resolves.toEqual({
      state: 's',
      nonce: 'n',
      codeVerifier: 'v',
    });
  });

  it('別的金鑰簽的 token 會被拒絕', async () => {
    const other = new SessionService({ ...env, SESSION_SECRET: 'b'.repeat(32) });
    const token = await other.signSession({ userId: 'x', role: 'user' });
    await expect(svc.verifySession(token)).resolves.toBeNull();
  });

  it('正式環境的 cookie 設在上層網域、Secure、SameSite=Lax', () => {
    expect(svc.sessionCookie.options).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      domain: 'example.com',
      path: '/',
    });
  });
});
