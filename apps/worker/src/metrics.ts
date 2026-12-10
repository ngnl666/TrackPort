import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
  type LabelValues,
} from 'prom-client';

/** DI token: one Metrics per process (api and worker share it when APP_ROLE=all) */
export const METRICS = Symbol.for('trackport.metrics');

export type CacheLayer = 'mapping' | 'search' | 'semantic' | 'exact_image';
export type ExternalService =
  'youtube' | 'claude' | 'musicbrainz' | 'coverart' | 'spotify' | 'google' | 'other';

/** Readings taken at scrape time (Redis counters, queue sizes), not counted as they happen */
export interface MetricsSources {
  youtubeQuota(): Promise<{ searches: number; units: number }>;
  youtubeLimits: { searchesPerDay: number; unitsPerDay: number };
  claudeSpentTodayUsd(): Promise<number>;
  claudeBudgetUsd: number;
  queueCounts(): Promise<Record<string, Record<string, number>>>;
}

/**
 * Prometheus metrics for GET /metrics (spec: cache hit rates, quota, daily spend, latency).
 * Grafana Alloy scrapes them inside the Docker network and pushes to Grafana Cloud; the
 * dashboard is infra/grafana/dashboards/trackport.json.
 *
 * Each instance has its own registry, so test apps in one process never share counters.
 */
export class Metrics {
  readonly registry = new Registry();

  readonly externalCalls = new Counter({
    name: 'trackport_external_calls_total',
    help: 'Calls to external APIs by service and outcome (2xx, 4xx, 429, 5xx, error)',
    labelNames: ['service', 'outcome'],
    registers: [this.registry],
  });
  readonly externalSeconds = new Histogram({
    name: 'trackport_external_call_seconds',
    help: 'External API call latency',
    labelNames: ['service'],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
    registers: [this.registry],
  });
  readonly cacheLookups = new Counter({
    name: 'trackport_cache_lookups_total',
    help: 'Cache lookups by layer (mapping, search, semantic, exact_image) and result (hit, miss)',
    labelNames: ['layer', 'result'],
    registers: [this.registry],
  });
  readonly jobsFinished = new Counter({
    name: 'trackport_jobs_finished_total',
    help: 'Conversion jobs that settled, by status (done, reviewing, failed)',
    labelNames: ['status'],
    registers: [this.registry],
  });
  readonly jobSeconds = new Histogram({
    name: 'trackport_job_duration_seconds',
    help: 'From job creation to settling (parse and match, including quota waits)',
    labelNames: ['status'],
    buckets: [1, 5, 15, 30, 60, 120, 300, 900, 3600, 86_400],
    registers: [this.registry],
  });
  readonly exportsFinished = new Counter({
    name: 'trackport_exports_finished_total',
    help: 'Playlist exports by platform and outcome (done, failed)',
    labelNames: ['platform', 'outcome'],
    registers: [this.registry],
  });
  readonly scrapeErrors = new Counter({
    name: 'trackport_metrics_reading_errors_total',
    help: 'Scrape-time readings that failed (Redis or the queues unreachable)',
    registers: [this.registry],
  });
  readonly httpSeconds = new Histogram({
    name: 'trackport_http_request_seconds',
    help: 'API request latency by route',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  private readonly readings: (() => Promise<void>)[] = [];

  constructor(sources?: MetricsSources) {
    collectDefaultMetrics({ register: this.registry, prefix: 'trackport_' });
    // Known series start at 0: Prometheus' increase() needs a sample before the first event,
    // or the first conversions after a restart never show on the dashboard
    for (const layer of ['mapping', 'search', 'semantic', 'exact_image'] as const) {
      for (const result of ['hit', 'miss']) this.cacheLookups.inc({ layer, result }, 0);
    }
    for (const status of ['done', 'reviewing', 'failed']) this.jobsFinished.inc({ status }, 0);
    for (const platform of ['youtube', 'spotify']) {
      for (const outcome of ['done', 'failed']) this.exportsFinished.inc({ platform, outcome }, 0);
    }
    if (sources) this.registerReadings(sources);
  }

  cache(layer: CacheLayer, hit: boolean) {
    this.cacheLookups.inc({ layer, result: hit ? 'hit' : 'miss' });
  }

  /**
   * Takes the scrape-time readings first, then serializes. A reading that fails (Redis down)
   * leaves its gauge at the last value and counts an error, instead of failing the whole
   * scrape: the dashboard keeps every other metric
   */
  async render(): Promise<string> {
    await Promise.all(this.readings.map((read) => read().catch(() => this.scrapeErrors.inc())));
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  private registerReadings(sources: MetricsSources) {
    const registers = [this.registry];
    const quotaUsed = new Gauge({
      name: 'trackport_youtube_quota_used',
      help: "Today's YouTube budget used (Pacific day), by kind (searches, units)",
      labelNames: ['kind'],
      registers,
    });
    const quotaLimit = new Gauge({
      name: 'trackport_youtube_quota_limit',
      help: 'Daily YouTube budget, by kind (searches, units)',
      labelNames: ['kind'],
      registers,
    });
    quotaLimit.set({ kind: 'searches' }, sources.youtubeLimits.searchesPerDay);
    quotaLimit.set({ kind: 'units' }, sources.youtubeLimits.unitsPerDay);
    const spend = new Gauge({
      name: 'trackport_claude_spend_today_usd',
      help: "Today's site-wide Claude spend (Taipei day)",
      registers,
    });
    new Gauge({
      name: 'trackport_claude_budget_usd',
      help: 'Site-wide daily Claude budget',
      registers,
    }).set(sources.claudeBudgetUsd);
    const queued = new Gauge({
      name: 'trackport_queue_jobs',
      help: 'BullMQ jobs by queue and state (waiting, active, delayed, failed)',
      labelNames: ['queue', 'state'],
      registers,
    });

    this.readings.push(
      async () => {
        const used = await sources.youtubeQuota();
        quotaUsed.set({ kind: 'searches' }, used.searches);
        quotaUsed.set({ kind: 'units' }, used.units);
      },
      async () => spend.set(await sources.claudeSpentTodayUsd()),
      async () => {
        const counts = await sources.queueCounts();
        for (const [queue, states] of Object.entries(counts)) {
          for (const [state, n] of Object.entries(states)) queued.set({ queue, state }, n);
        }
      },
    );
  }
}

/** Which external service a request URL belongs to */
export function serviceOf(url: string): ExternalService {
  const { hostname, pathname } = new URL(url);
  if (hostname === 'api.anthropic.com') return 'claude';
  if (hostname.endsWith('musicbrainz.org')) return 'musicbrainz';
  if (hostname === 'coverartarchive.org') return 'coverart';
  if (hostname.endsWith('spotify.com')) return 'spotify';
  if (hostname === 'www.googleapis.com' && pathname.startsWith('/youtube')) return 'youtube';
  if (hostname.endsWith('google.com') || hostname.endsWith('googleapis.com')) return 'google';
  return 'other';
}

/**
 * A fetch that counts and times every call it makes. Wraps both the record/replay fetch of the
 * read-only clients and the plain fetch the write clients use, so every external call shows up
 */
export function instrumentFetch(fetchFn: typeof fetch, metrics: Metrics | null): typeof fetch {
  if (!metrics) return fetchFn;
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const labels: LabelValues<'service'> = { service: serviceOf(url) };
    const stop = metrics.externalSeconds.startTimer(labels);
    try {
      const res = await fetchFn(input, init);
      const outcome = res.status === 429 ? '429' : `${Math.floor(res.status / 100)}xx`;
      metrics.externalCalls.inc({ ...labels, outcome });
      return res;
    } catch (err) {
      metrics.externalCalls.inc({ ...labels, outcome: 'error' });
      throw err;
    } finally {
      stop();
    }
  };
}
