import { z } from 'zod';

/** GET /events/ping 的每一則 SSE 資料，用來驗證跨網域 cookie 與 Caddy 串流 */
export const PingEvent = z.object({
  seq: z.number().int().nonnegative(),
  at: z.iso.datetime(),
  userId: z.uuid(),
});
export type PingEvent = z.infer<typeof PingEvent>;
