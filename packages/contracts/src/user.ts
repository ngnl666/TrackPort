import { z } from 'zod';

export const UserRole = z.enum(['admin', 'user']);
export type UserRole = z.infer<typeof UserRole>;

/** GET /me */
export const MeResponse = z.object({
  id: z.uuid(),
  email: z.email(),
  name: z.string().nullable(),
  avatarUrl: z.url().nullable(),
  role: UserRole,
  /** The user granted the YouTube scope (incremental authorization), so export can run */
  youtubeConnected: z.boolean(),
  spotify: z.object({
    /**
     * Spotify export is configured and this account may use it. A Personal-tier Spotify app
     * serves its owner and at most 5 more accounts, so it is an allowlist (admins included)
     */
    available: z.boolean(),
    connected: z.boolean(),
  }),
});
export type MeResponse = z.infer<typeof MeResponse>;

/** GET /me/usage; limit is null for admins (unlimited) */
export const UsageResponse = z.object({
  period: z.string().regex(/^\d{4}-\d{2}$/),
  used: z.number().int().nonnegative(),
  limit: z.number().int().positive().nullable(),
  remaining: z.number().int().nonnegative().nullable(),
  resetsAt: z.iso.datetime({ offset: true }),
});
export type UsageResponse = z.infer<typeof UsageResponse>;
