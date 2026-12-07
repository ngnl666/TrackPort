/** Fixed limits from the spec's quota and abuse-protection section, shared by web and api */
export const LIMITS = {
  monthlyJobsPerUser: 10,
  maxTracksPerJob: 50,
  maxScreenshotsPerJob: 3,
  /** Upper bound for pasted text; 50 lines of messy playlist text fit comfortably */
  maxSourceTextLength: 5_000,
  /** Monthly quota and the daily Claude budget both roll over in Taipei time */
  quotaTimeZone: 'Asia/Taipei',
} as const;
