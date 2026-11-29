export const SPOTS_QUEUE = 'spots';

export const SpotJobs = {
  /** Every 15 minutes: new spots whose days ended, today's bar, dead spots (SpotStateService.check). */
  CHECK: 'check',
} as const;
