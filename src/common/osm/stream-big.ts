import { setTimeout as sleep } from 'node:timers/promises';

/** Nothing arrived for this long: the connection is dead. */
const SILENT_MS = 120_000;
const WAITS_MS = [10_000, 60_000, 300_000, 300_000];

/**
 * Reads a file of many GB without storing it, going on where a broken
 * connection stopped. "latest" files are replaced in place, so it goes on
 * only in the same version (If-Range): two halves of different versions are a
 * broken file (2026-12-31, Germany's extract).
 */
export async function* streamBig(
  url: string,
  { signal, waits = WAITS_MS }: StreamOptions = {},
): AsyncGenerator<Uint8Array> {
  let version: string | null = null;
  let read = 0;
  let size = Infinity;
  for (let attempt = 0; read < size;) {
    const silence = new AbortController();
    const timer = setTimeout(() => silence.abort(), SILENT_MS);
    try {
      const response: Response = await fetch(url, {
        headers: read
          ? { Range: `bytes=${read}-`, 'If-Range': version ?? '' }
          : {},
        signal: AbortSignal.any([silence.signal, ...(signal ? [signal] : [])]),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`answered ${response.status}`);
      }
      if (read && response.status !== 206) {
        await response.body.cancel();
        throw new ChangedError(`${url} changed while it was read`);
      }
      if (!read) {
        version = response.headers.get('etag');
        size = Number(response.headers.get('content-length')) || Infinity;
      }
      for await (const chunk of response.body) {
        timer.refresh();
        read += chunk.length;
        // It works again, so the next break gets all its tries.
        attempt = 0;
        yield chunk;
        // Whoever reads may have taken longer than SILENT_MS.
        timer.refresh();
      }
      if (size === Infinity) return;
      if (read < size) throw new Error(`${read} of ${size} bytes`);
    } catch (error) {
      const wait = waits[attempt++];
      // A weak etag doesn't promise the same bytes.
      const canGoOn = !read || version?.startsWith('"');
      if (
        signal?.aborted ||
        error instanceof ChangedError ||
        !canGoOn ||
        wait === undefined
      ) {
        throw new Error(`Reading ${url} failed`, { cause: error });
      }
      await sleep(wait, undefined, { signal });
    } finally {
      clearTimeout(timer);
    }
  }
}

interface StreamOptions {
  signal?: AbortSignal;
  waits?: readonly number[];
}

class ChangedError extends Error {}
