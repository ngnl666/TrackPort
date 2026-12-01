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

  /** Comma-separated Google subs; matching users become admin on login */
  ADMIN_GOOGLE_SUBS: csv,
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
