/** Fixed limits from the spec's quota and abuse-protection section, shared by web and api */
export const LIMITS = {
  monthlyJobsPerUser: 10,
  maxTracksPerJob: 50,
  maxScreenshotsPerJob: 3,
  /**
   * Bytes per screenshot after the browser shrinks it (long edge <= 2576 px, Claude's maximum
   * for Sonnet 5.5; JPEG). Three of them stay under Vercel's 4.5 MB request body limit for the
   * server action that forwards them
   */
  maxScreenshotBytes: 1_300_000,
  /** Upper bound for pasted text; 50 lines of messy playlist text fit comfortably */
  maxSourceTextLength: 5_000,
  /** Monthly quota and the daily Claude budget both roll over in Taipei time */
  quotaTimeZone: 'Asia/Taipei',
} as const;
