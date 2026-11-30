import { LIMITS } from '@trackport/contracts';

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: LIMITS.quotaTimeZone,
  year: 'numeric',
  month: '2-digit',
});

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * 額度以台北時間換月。台灣沒有日光節約時間，所以重置時間固定是下個月 1 日 00:00 +08:00。
 * period 的格式與 usage_counters.period 相同（YYYY-MM）。
 */
export function quotaPeriod(now: Date = new Date()): { period: string; resetsAt: string } {
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
  return {
    period: `${year}-${pad(month)}`,
    resetsAt: `${next.y}-${pad(next.m)}-01T00:00:00+08:00`,
  };
}
