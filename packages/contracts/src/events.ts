import { z } from 'zod';

/** Payload of each GET /events/ping SSE message, used to verify the cross-subdomain cookie and Caddy streaming */
export const PingEvent = z.object({
  seq: z.number().int().nonnegative(),
  at: z.iso.datetime(),
  userId: z.uuid(),
});
export type PingEvent = z.infer<typeof PingEvent>;
