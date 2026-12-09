import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  API_PUBLIC_URL: 'http://localhost:4000',
  WEB_PUBLIC_URL: 'http://localhost:3000',
  SESSION_SECRET: 'x'.repeat(32),
};

describe('loadEnv', () => {
  it('applies defaults and splits ADMIN_GOOGLE_SUBS', () => {
    const env = loadEnv({ ...base, ADMIN_GOOGLE_SUBS: ' 111, 222 ,' });
    expect(env.APP_ROLE).toBe('all');
    expect(env.PORT).toBe(4000);
    expect(env.MIGRATE_ON_BOOT).toBe(false);
    expect(env.ADMIN_GOOGLE_SUBS).toEqual(['111', '222']);
  });

  it('names the failing field when SESSION_SECRET is too short', () => {
    expect(() => loadEnv({ ...base, SESSION_SECRET: 'short' })).toThrow(/SESSION_SECRET/);
  });

  it('accepts a 32-byte base64 TOKEN_ENCRYPTION_KEY and rejects any other length', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(loadEnv({ ...base, TOKEN_ENCRYPTION_KEY: key }).TOKEN_ENCRYPTION_KEY).toBe(key);
    const short = Buffer.alloc(16).toString('base64');
    expect(() => loadEnv({ ...base, TOKEN_ENCRYPTION_KEY: short })).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });

  it('accepts "true" for MIGRATE_ON_BOOT', () => {
    expect(loadEnv({ ...base, MIGRATE_ON_BOOT: 'true' }).MIGRATE_ON_BOOT).toBe(true);
  });
});
