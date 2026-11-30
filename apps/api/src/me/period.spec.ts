import { describe, expect, it } from 'vitest';
import { quotaPeriod } from './period.js';

describe('quotaPeriod', () => {
  it('UTC 月底最後 8 小時在台北已經是下個月', () => {
    expect(quotaPeriod(new Date('2026-11-30T16:00:00Z'))).toEqual({
      period: '2026-12',
      resetsAt: '2027-01-01T00:00:00+08:00',
    });
  });

  it('台北時間月底 23:59 仍算當月', () => {
    expect(quotaPeriod(new Date('2026-11-30T15:59:59Z'))).toEqual({
      period: '2026-11',
      resetsAt: '2026-12-01T00:00:00+08:00',
    });
  });
});
