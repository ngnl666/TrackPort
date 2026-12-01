/** Fixed limits from the spec's quota and abuse-protection section, shared by web and api */
export const LIMITS = {
  monthlyJobsPerUser: 10,
  maxTracksPerJob: 50,
  maxScreenshotsPerJob: 3,
  /** Monthly quota rolls over in Taipei time */
  quotaTimeZone: 'Asia/Taipei',
} as const;
