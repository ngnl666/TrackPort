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
  /** 正式環境開機時先跑 migration；本機用 `pnpm db:migrate` 手動跑 */
  MIGRATE_ON_BOOT: z.stringbool().default(false),

  /** 對外網址：本機 http://localhost:4000，正式 https://api.<domain> */
  API_PUBLIC_URL: z.url(),
  /** 前端網址：本機 http://localhost:3000，正式 https://app.<domain>；也是唯一允許的 CORS origin */
  WEB_PUBLIC_URL: z.url(),
  /** 正式環境設成上層網域（例如 trackport.dev），讓 app. 與 api. 共用登入 cookie；本機留空 */
  COOKIE_DOMAIN: z.string().optional(),

  /** 簽 session JWT 用，至少 32 字元 */
  SESSION_SECRET: z.string().min(32),

  /** 沒設定時 /auth/google 回 503，其他功能照常可用（方便本機先不申請 OAuth） */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  /** 逗號分隔的 Google sub；登入時符合者設為 admin */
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
