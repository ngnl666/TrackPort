import { describe, expect, it, vi } from 'vitest';
import { instrumentFetch, Metrics, serviceOf } from './metrics.js';

const sources = (overrides: Partial<ConstructorParameters<typeof Metrics>[0] & object> = {}) => ({
  youtubeQuota: async () => ({ searches: 3, units: 312 }),
  youtubeLimits: { searchesPerDay: 95, unitsPerDay: 10_000 },
  claudeSpentTodayUsd: async () => 0.25,
  claudeBudgetUsd: 1,
  queueCounts: async () => ({ conversion: { waiting: 2, delayed: 1 } }),
  ...overrides,
});

describe('Metrics', () => {
  it('reads quota, budget and queues at scrape time', async () => {
    const text = await new Metrics(sources()).render();
    expect(text).toContain('trackport_youtube_quota_used{kind="units"} 312');
    expect(text).toContain('trackport_youtube_quota_limit{kind="searches"} 95');
    expect(text).toContain('trackport_claude_spend_today_usd 0.25');
    expect(text).toContain('trackport_queue_jobs{queue="conversion",state="delayed"} 1');
  });

  it('keeps serving every other metric when one reading fails', async () => {
    const metrics = new Metrics(
      sources({ youtubeQuota: () => Promise.reject(new Error('Redis down')) }),
    );
    metrics.cache('mapping', true);
    const text = await metrics.render();
    expect(text).toContain('trackport_cache_lookups_total{layer="mapping",result="hit"} 1');
    expect(text).toContain('trackport_claude_spend_today_usd 0.25');
    expect(text).toContain('trackport_metrics_reading_errors_total 1');
  });

  it('counts and times external calls by service and outcome', async () => {
    const metrics = new Metrics();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{}', { status: 429 }))
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    const counted = instrumentFetch(fetchFn, metrics);
    await counted('https://www.googleapis.com/youtube/v3/search?q=x');
    await counted('https://api.spotify.com/v1/search');
    await expect(counted('https://api.anthropic.com/v1/messages')).rejects.toThrow();

    const text = await metrics.render();
    expect(text).toContain('trackport_external_calls_total{service="youtube",outcome="2xx"} 1');
    expect(text).toContain('trackport_external_calls_total{service="spotify",outcome="429"} 1');
    expect(text).toContain('trackport_external_calls_total{service="claude",outcome="error"} 1');
    expect(text).toContain('trackport_external_call_seconds_count{service="youtube"} 1');
  });

  it('names the service of each external host', () => {
    expect(serviceOf('https://musicbrainz.org/ws/2/recording')).toBe('musicbrainz');
    expect(serviceOf('https://oauth2.googleapis.com/token')).toBe('google');
    expect(serviceOf('https://accounts.spotify.com/api/token')).toBe('spotify');
  });
});
