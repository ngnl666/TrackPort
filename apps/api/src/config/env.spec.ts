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
  it('套用預設值並拆開 ADMIN_GOOGLE_SUBS', () => {
    const env = loadEnv({ ...base, ADMIN_GOOGLE_SUBS: ' 111, 222 ,' });
    expect(env.APP_ROLE).toBe('all');
    expect(env.PORT).toBe(4000);
    expect(env.MIGRATE_ON_BOOT).toBe(false);
    expect(env.ADMIN_GOOGLE_SUBS).toEqual(['111', '222']);
  });

  it('SESSION_SECRET 太短時列出錯誤欄位', () => {
    expect(() => loadEnv({ ...base, SESSION_SECRET: 'short' })).toThrow(/SESSION_SECRET/);
  });

  it('MIGRATE_ON_BOOT 接受 "true"', () => {
    expect(loadEnv({ ...base, MIGRATE_ON_BOOT: 'true' }).MIGRATE_ON_BOOT).toBe(true);
  });
});
