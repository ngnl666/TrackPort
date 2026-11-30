import { z } from 'zod';

const CheckStatus = z.enum(['up', 'down']);

/** GET /health */
export const HealthResponse = z.object({
  status: CheckStatus,
  role: z.enum(['api', 'worker', 'all']),
  checks: z.object({
    postgres: CheckStatus,
    redis: CheckStatus,
  }),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
