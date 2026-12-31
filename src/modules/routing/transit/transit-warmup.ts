import type { WarmUpSettings } from '../warm-up';
import type { TransitJobEnv } from './transit-package';
import { TRANSIT_REGIONS } from './transit-regions';

export const transitWarmUpSettings = (env: TransitJobEnv): WarmUpSettings => ({
  enabled: env.TRANSIT_WARM_ENABLED,
  checkMinutes: env.TRANSIT_WARM_CHECK_MINUTES,
  keepPercent: env.TRANSIT_WARM_KEEP_PERCENT,
  slowMs: env.TRANSIT_WARM_SLOW_MS,
  startSeconds: env.TRANSIT_WARM_START_SECONDS,
});

/** One route from each town of these regions to the next, tomorrow morning, asked like the api asks. */
export function warmUpPaths(
  regions: readonly string[],
  now = new Date(),
): string[] {
  const time = new Date(now.getTime() + 86_400_000);
  time.setUTCHours(8, 0, 0, 0);
  return regions
    .map((id) => TRANSIT_REGIONS[id]?.warmUpTowns ?? [])
    .flatMap((towns) =>
      towns.map((from, i) => {
        const query = new URLSearchParams({
          fromPlace: from.join(','),
          toPlace: towns[(i + 1) % towns.length]!.join(','),
          time: time.toISOString(),
          maxPreTransitTime: '1800',
          maxPostTransitTime: '1800',
          maxDirectTime: '3600',
        });
        return `/api/v5/plan?${query}`;
      }),
    );
}
