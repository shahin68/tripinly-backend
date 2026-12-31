import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { setTimeout as sleep } from 'node:timers/promises';

/** Nothing arrived for this long: the connection is dead. */
const SILENT_MS = 120_000;

/**
 * Downloads a file of many GB, going on where a broken connection stopped.
 * "latest" files are replaced in place, so it goes on only in the same
 * version (If-Range) and starts again otherwise: two halves of different
 * versions are a broken file (2026-12-31, Germany's extract).
 */
export async function downloadBig(
  url: string,
  file: string,
  waits: readonly number[] = [10_000, 60_000, 300_000, 300_000, 300_000],
): Promise<void> {
  let version: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const start = version
      ? ((await stat(file).catch(() => null))?.size ?? 0)
      : 0;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), SILENT_MS);
    try {
      const response = await fetch(url, {
        headers: start
          ? { Range: `bytes=${start}-`, 'If-Range': version! }
          : {},
        signal: stop.signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`answered ${response.status}`);
      }
      const etag = response.headers.get('etag');
      // A weak one doesn't promise the same bytes.
      version = etag?.startsWith('"') ? etag : undefined;
      const goesOn = response.status === 206;
      const expected =
        Number(response.headers.get('content-length')) + (goesOn ? start : 0);
      const body = Readable.fromWeb(response.body as WebReadableStream);
      body.on('data', () => timer.refresh());
      await pipeline(
        body,
        createWriteStream(file, { flags: goesOn ? 'a' : 'w' }),
      );
      const { size } = await stat(file);
      if (size !== expected) throw new Error(`${size} of ${expected} bytes`);
      return;
    } catch (error) {
      const wait = waits[attempt];
      if (wait === undefined) {
        throw new Error(`Download of ${url} failed`, { cause: error });
      }
      await sleep(wait);
    } finally {
      clearTimeout(timer);
    }
  }
}
