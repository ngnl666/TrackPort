import { z } from 'zod';

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

export const AppRole = z.enum(['api', 'worker', 'all']);
export type AppRole = z.infer<typeof AppRole>;

export const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ROLE: AppRole.default('all'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  /** Run migrations on boot in production; locally run `pnpm db:migrate` by hand */
  MIGRATE_ON_BOOT: z.stringbool().default(false),

  /** Public API URL: http://localhost:4000 locally, https://api.<domain> in production */
  API_PUBLIC_URL: z.url(),
  /** Frontend URL: http://localhost:3000 locally, https://app.<domain> in production; also the only allowed CORS origin */
  WEB_PUBLIC_URL: z.url(),
  /** Production: the parent domain (e.g. trackport.dev) so app. and api. share the login cookie; leave empty locally */
  COOKIE_DOMAIN: z.string().optional(),

  /** Signs the session JWT; at least 32 characters */
  SESSION_SECRET: z.string().min(32),

  /** When unset, /auth/google returns 503 and everything else still works (no OAuth app needed locally) */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  /**
   * AES-256-GCM key for OAuth tokens at rest: 32 random bytes, base64 (`openssl rand -base64 32`).
   * Unset: connecting YouTube and exporting are off, everything else works
   */
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((v) => !v || Buffer.from(v, 'base64').length === 32, {
      message: 'must be 32 bytes, base64 encoded (openssl rand -base64 32)',
    }),

  /** Comma-separated Google subs; matching users become admin on login */
  ADMIN_GOOGLE_SUBS: csv,

  /**
   * Spotify app (Developer Dashboard, Personal tier). PKCE, so no client secret. Unset: Spotify
   * export is off and everything else works
   */
  SPOTIFY_CLIENT_ID: z.string().optional(),
  /**
   * Must match the Dashboard exactly. Spotify rejects localhost: locally use
   * http://127.0.0.1:4000/auth/spotify/callback, in production https://api.<domain>/auth/spotify/callback
   */
  SPOTIFY_REDIRECT_URI: z
    .url()
    .optional()
    .refine((v) => !v || !new URL(v).hostname.endsWith('localhost'), {
      message: 'Spotify does not accept localhost; use 127.0.0.1',
    }),
  /**
   * Google subs that may connect Spotify, besides admins. Each must also be added to the
   * Spotify app's User Management (at most 5 accounts besides the owner)
   */
  SPOTIFY_ALLOWED_SUBS: csv,

  /** Claude API key for parsing. Unset: jobs fail with parser_not_configured and are refunded */
  ANTHROPIC_API_KEY: z.string().optional(),
  /** YouTube Data API key (Google Cloud Console → APIs & Services → Credentials → API key) */
  YOUTUBE_API_KEY: z.string().optional(),
  /** Site-wide Claude spend per Taipei day; non-admin AI work stops once reached */
  CLAUDE_DAILY_BUDGET_USD: z.coerce.number().positive().default(1),
  /** Conversion jobs processed in parallel by this process */
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  /** BullMQ key prefix; the e2e tests set their own so a running dev server never takes their jobs */
  QUEUE_PREFIX: z.string().min(1).default('bull'),

  /** Contact (email or URL) for the MusicBrainz User-Agent; unset: matching skips MusicBrainz */
  MUSICBRAINZ_CONTACT: z.string().optional(),
  /** live in production; record saves real responses, replay serves them without network */
  EXTERNAL_API_MODE: z.enum(['live', 'record', 'replay', 'fill']).default('live'),
  /** Fixture directory for record/replay; defaults to apps/worker/fixtures/http */
  EXTERNAL_API_FIXTURES: z.string().optional(),
  /** Daily YouTube budget: search.list calls (its own cap is ~100) and total units (10,000) */
  YOUTUBE_SEARCHES_PER_DAY: z.coerce.number().int().positive().default(95),
  YOUTUBE_UNITS_PER_DAY: z.coerce.number().int().positive().default(10_000),

  /**
   * Semantic cache in front of Claude's match arbitration (local embedding model + Redis vector
   * index). off: every unsure match asks Claude, and the ~250 MB model is never loaded
   */
  SEMANTIC_CACHE: z.enum(['on', 'off']).default('on'),
  /** Where the embedding model is stored; the Docker image bakes it into /app/models */
  MODEL_CACHE_DIR: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment variables:\n${issues}`);
  }
  return parsed.data;
}

export const ENV = Symbol.for('trackport.env');
