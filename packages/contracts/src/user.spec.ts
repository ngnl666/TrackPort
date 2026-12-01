import { describe, expect, it } from 'vitest';
import { UsageResponse } from './user.js';

describe('UsageResponse', () => {
  it('allows null limit and remaining for admins', () => {
    const parsed = UsageResponse.parse({
      period: '2026-11',
      used: 3,
      limit: null,
      remaining: null,
      resetsAt: '2026-12-01T00:00:00+08:00',
    });
    expect(parsed.limit).toBeNull();
  });

  it('rejects a malformed period', () => {
    expect(() =>
      UsageResponse.parse({
        period: '2026/11',
        used: 0,
        limit: 10,
        remaining: 10,
        resetsAt: '2026-12-01T00:00:00+08:00',
      }),
    ).toThrow();
  });
});
