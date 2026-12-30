import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { describeError } from '../../../common/logging/describe-error';
import { type MvoClient, newestVersions, versionsTag } from './mvo';
import { DownloadError, HttpError, log, withRetry } from './retry';
import type { PackageStore } from './transit-package';
import type { TransitFeed, TransitRegion } from './transit-regions';

export const FEEDS_PREFIX = 'transit/feeds/';
const DAY = 86_400_000;

/** Our own copy of a feed in storage, for the days its source doesn't answer (Shahin, 2026-12-30). */
export interface FeedCopy {
  /** What the files are: a hash, or the versions of an MVO data set. */
  sha256: string;
  etag?: string;
  lastModified?: string;
  /** One file per feed, one per timetable year for MVO data sets; `name` is what MOTIS calls it. */
  files: { name: string; key: string }[];
  /** When the source last answered, with something new or not. */
  answeredAt: string;
}
export type FeedCopies = Record<string, FeedCopy>;
type Fresh = Omit<FeedCopy, 'answeredAt'>;

export interface FeedSources {
  /** Null for a local try-out: nothing is kept. */
  store: Pick<PackageStore, 'upload' | 'download'> | null;
  mvo: Pick<MvoClient, 'dataSet' | 'file'> | undefined;
  /** Files are downloaded here first. */
  work: string;
  /** Between tries; emptied once a source is down, so the rest of the run doesn't wait for each feed. */
  waits: number[];
}

/**
 * Brings our copies up to date. A feed whose source is down keeps the copy it
 * has and is named in `missing`; anything else that fails (a refused login, a
 * renamed data set) is ours to fix and stops the run.
 */
export async function refreshCopies(
  regions: TransitRegion[],
  copies: FeedCopies,
  sources: FeedSources,
  force = false,
): Promise<{ copies: FeedCopies; missing: string[] }> {
  const fresh: FeedCopies = {};
  const missing: string[] = [];
  for (const region of regions) {
    for (const feed of region.feeds) {
      const id = `${region.id}:${feed.id}`;
      const copy: FeedCopy | undefined = copies[id];
      const known = force ? undefined : copy;
      try {
        const found =
          feed.url !== undefined
            ? await fromUrl(region, feed, feed.url, known, sources)
            : await fromMvo(region, feed, feed.mvo, known, sources);
        fresh[id] = { ...found, answeredAt: new Date().toISOString() };
      } catch (error) {
        if (!(error instanceof DownloadError && error.isDown)) throw error;
        log(
          `${describeError(error)}; ${copy ? `keeping the last copy of ${id}` : `no copy of ${id} yet`}`,
        );
        missing.push(id);
        if (copy) {
          fresh[id] = copy;
          // What this run got of it may be broken or only one of its years: feedFiles takes our copy instead.
          for (const { key } of copy.files) {
            await rm(localPath(sources.work, key), { force: true });
          }
        }
        sources.waits.length = 0;
      }
    }
  }
  return { copies: fresh, missing };
}

/** The feeds' files for MOTIS; those not downloaded in this run come from our copies. */
export async function feedFiles(
  copies: FeedCopies,
  { store, work }: Pick<FeedSources, 'store' | 'work'>,
): Promise<{ name: string; path: string }[]> {
  const files: { name: string; path: string }[] = [];
  for (const { name, key } of Object.values(copies).flatMap((c) => c.files)) {
    const path = localPath(work, key);
    const isHere = await access(path).then(
      () => true,
      () => false,
    );
    if (!isHere) await store?.download(key, path);
    files.push({ name, path });
  }
  return files;
}

/** The missing feeds whose source hasn't answered for more than [days]; `since` stands in for one never copied. */
export function staleFeeds(
  missing: string[],
  copies: FeedCopies,
  since: string | undefined,
  days: number,
): string[] {
  return missing.filter((id) => {
    const last = copies[id]?.answeredAt ?? since;
    return last === undefined || Date.now() - Date.parse(last) > days * DAY;
  });
}

/** An MVO data set: its timetable years' versions tell whether anything changed. */
async function fromMvo(
  region: TransitRegion,
  feed: TransitFeed,
  dataSetName: string,
  known: FeedCopy | undefined,
  { store, mvo, work, waits }: FeedSources,
): Promise<Fresh> {
  const dataSet = await mvo!.dataSet(dataSetName);
  const versions = newestVersions(dataSet);
  if (versions.length === 0) {
    throw new Error(`MVO data set "${dataSetName}" has no timetable year`);
  }
  const tag = versionsTag(versions);
  if (known?.sha256 === tag) return known;
  const files = versions.map(({ year }) => ({
    year,
    name: `${region.id}${feed.id}${year}`,
    key: `${FEEDS_PREFIX}${region.id}-${feed.id}-${year}.gtfs.zip`,
  }));
  for (const { year, key } of files) {
    await withRetry(
      `MVO ${dataSetName} ${year}`,
      async () => saveZip(await mvo!.file(dataSet, year), localPath(work, key)),
      waits,
    );
  }
  // Kept only once every year is here, so a copy is never half new.
  for (const { key } of files) await keep(store, work, key);
  return {
    sha256: tag,
    files: files.map(({ name, key }) => ({ name, key })),
  };
}

/** A plain file, downloaded unless the server says it is unchanged (ETag or Last-Modified). */
async function fromUrl(
  region: TransitRegion,
  feed: TransitFeed,
  url: string,
  known: FeedCopy | undefined,
  { store, work, waits }: FeedSources,
): Promise<Fresh> {
  const key = `${FEEDS_PREFIX}${region.id}-${feed.id}.gtfs.zip`;
  const path = localPath(work, key);
  const headers: Record<string, string> = {};
  if (known?.etag) headers['If-None-Match'] = known.etag;
  if (known?.lastModified) headers['If-Modified-Since'] = known.lastModified;
  const fresh = await withRetry(
    url,
    async (): Promise<Fresh | null> => {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(10 * 60_000),
      });
      if (response.status === 304 && known) return null;
      await saveZip(response, path);
      return {
        sha256: await hashFile(path),
        etag: response.headers.get('etag') ?? undefined,
        lastModified: response.headers.get('last-modified') ?? undefined,
        files: [{ name: `${region.id}${feed.id}`, key }],
      };
    },
    waits,
  );
  if (!fresh) return known!;
  if (fresh.sha256 !== known?.sha256) await keep(store, work, key);
  return fresh;
}

async function keep(
  store: FeedSources['store'],
  work: string,
  key: string,
): Promise<void> {
  if (!store) return;
  const path = localPath(work, key);
  await store.upload(key, path, 'application/zip');
  const { size } = await stat(path);
  log(`Kept a copy of ${key} (${(size / 1e6).toFixed(1)} MB)`);
}

function localPath(work: string, key: string): string {
  return join(work, 'feeds', key.slice(FEEDS_PREFIX.length));
}

/** Writes an answer's body to a file; an answer that isn't 2xx throws. */
export async function save(response: Response, file: string): Promise<void> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new HttpError(response.status);
  }
  await pipeline(
    Readable.fromWeb(response.body as WebReadableStream),
    createWriteStream(file),
  );
}

/** Also refuses what isn't a whole zip (an error page, a cut download): it would replace a good copy. */
async function saveZip(response: Response, file: string): Promise<void> {
  await save(response, file);
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    const start = Buffer.alloc(4);
    await handle.read(start, 0, 4, 0);
    // The end record: 22 bytes plus a comment of up to 64 KB.
    const end = Buffer.alloc(Math.min(size, 65_557));
    await handle.read(end, 0, end.length, size - end.length);
    if (
      start.toString('latin1') !== 'PK\x03\x04' ||
      !end.includes('PK\x05\x06', 0, 'latin1')
    ) {
      throw new Error('not a whole zip file');
    }
  } finally {
    await handle.close();
  }
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}
