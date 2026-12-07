import { LIMITS } from './limits.js';

const monthFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: LIMITS.quotaTimeZone,
  year: 'numeric',
  month: '2-digit',
});
const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: LIMITS.quotaTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Quota months roll over in Taipei time. Taiwan has no DST, so the reset is always
 * 00:00 +08:00 on the 1st of next month. period matches usage_counters.period (YYYY-MM).
 * Shared by the api (charging) and the worker (refunding a job's month).
 */
export function quotaPeriod(now: Date = new Date()): { period: string; resetsAt: string } {
  const parts = Object.fromEntries(monthFmt.formatToParts(now).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
  return {
    period: `${year}-${pad(month)}`,
    resetsAt: `${next.y}-${pad(next.m)}-01T00:00:00+08:00`,
  };
}

/** Taipei calendar day (YYYY-MM-DD); keys the site-wide daily Claude budget */
export function budgetDay(now: Date = new Date()): string {
  return dayFmt.format(now);
}
