import { setTimeout as sleep } from 'node:timers/promises';
import { describeError } from '../../../common/logging/describe-error';

/** Downloads fail now and then (a Geofabrik download did, 2026-11-24): try again after 1 and 5 minutes. */
export const RETRY_WAITS_MS = [60_000, 300_000];

/** An answer the server gave, not a network failure; only a 5xx is worth trying again. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message = `answered ${status}`,
  ) {
    super(message);
  }
}

/**
 * Runs a download again after a network error (also one in the middle of the
 * body) or a 5xx answer, waiting [waits] between tries. The last failure
 * names the file and why: fetch alone only says "fetch failed".
 */
export async function withRetry<T>(
  url: string,
  download: () => Promise<T>,
  waits: readonly number[] = RETRY_WAITS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await download();
    } catch (error) {
      const reason = describeError(error);
      const wait = waits[attempt];
      if (
        wait === undefined ||
        (error instanceof HttpError && error.status < 500)
      ) {
        throw new Error(`Download of ${url} failed: ${reason}`);
      }
      log(`${url}: ${reason}; trying again in ${wait / 60_000} min`);
      await sleep(wait);
    }
  }
}

export function log(message: string): void {
  process.stdout.write(`[transit-build] ${message}\n`);
}
