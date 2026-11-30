/** 規格「額度與濫用防護」的固定上限，前後端共用 */
export const LIMITS = {
  monthlyJobsPerUser: 10,
  maxTracksPerJob: 50,
  maxScreenshotsPerJob: 3,
  /** 每月額度以台北時間換月 */
  quotaTimeZone: 'Asia/Taipei',
} as const;
