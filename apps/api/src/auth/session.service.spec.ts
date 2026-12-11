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

  it('signs and verifies a session token round trip', async () => {
    const token = await svc.signSession({
      userId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      role: 'admin',
    });
    await expect(svc.verifySession(token)).resolves.toEqual({
      userId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      role: 'admin',
    });
  });

  it('rejects an OAuth transaction token as a session (different audience)', async () => {
    const tx = await svc.signOAuthTx({
      state: 's',
      nonce: 'n',
      codeVerifier: 'v',
      purpose: 'login',
    });
    await expect(svc.verifySession(tx)).resolves.toBeNull();
    await expect(svc.verifyOAuthTx(tx)).resolves.toEqual({
      state: 's',
      nonce: 'n',
      codeVerifier: 'v',
      purpose: 'login',
      returnTo: '/',
    });
  });

  it('brings a login back to the page it started from, never off the web app', async () => {
    const sign = (returnTo: string) =>
      svc.signOAuthTx({ state: 's', nonce: 'n', codeVerifier: 'v', purpose: 'login', returnTo });
    await expect(svc.verifyOAuthTx(await sign('/s/AbC_12-xyZ90'))).resolves.toMatchObject({
      purpose: 'login',
      returnTo: '/s/AbC_12-xyZ90',
    });
    await expect(svc.verifyOAuthTx(await sign('//evil.com'))).resolves.toMatchObject({
      returnTo: '/',
    });
  });

  it('keeps the user and a safe return path for a YouTube authorization', async () => {
    const sign = (returnTo: string) =>
      svc.signOAuthTx({
        state: 's',
        nonce: 'n',
        codeVerifier: 'v',
        purpose: 'youtube',
        userId: 'u1',
        returnTo,
      });
    await expect(svc.verifyOAuthTx(await sign('/jobs/abc-123'))).resolves.toMatchObject({
      purpose: 'youtube',
      userId: 'u1',
      returnTo: '/jobs/abc-123',
    });
    // Anything that could leave the web app falls back to its home page
    for (const evil of ['//evil.com', 'https://evil.com', '/\\evil.com', '/jobs?x=1']) {
      await expect(svc.verifyOAuthTx(await sign(evil))).resolves.toMatchObject({ returnTo: '/' });
    }
  });

  it('rejects a token signed with another key', async () => {
    const other = new SessionService({ ...env, SESSION_SECRET: 'b'.repeat(32) });
    const token = await other.signSession({ userId: 'x', role: 'user' });
    await expect(svc.verifySession(token)).resolves.toBeNull();
  });

  it('sets the production cookie on the parent domain with Secure and SameSite=Lax', () => {
    expect(svc.sessionCookie.options).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      domain: 'example.com',
      path: '/',
    });
  });
});
