import { describe, expect, it } from 'vitest';
import { quotaPeriod } from './period.js';

describe('quotaPeriod', () => {
  it('treats the last 8 UTC hours of a month as next month in Taipei', () => {
    expect(quotaPeriod(new Date('2026-11-30T16:00:00Z'))).toEqual({
      period: '2026-12',
      resetsAt: '2027-01-01T00:00:00+08:00',
    });
  });

  it('keeps 23:59 Taipei time on the last day in the current month', () => {
    expect(quotaPeriod(new Date('2026-11-30T15:59:59Z'))).toEqual({
      period: '2026-11',
      resetsAt: '2026-12-01T00:00:00+08:00',
    });
  });
});
