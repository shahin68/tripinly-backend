import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { describeError } from '../common/logging/describe-error';
import { extractUrls, fromFirstThatWorks } from '../common/osm/osm-extracts';
import {
  MOTIS_LOCAL_PORT,
  PACKAGE_PREFIX,
  PackageStore,
  readTransitJobEnv,
  run,
  type TransitJobEnv,
  type TransitManifest,
} from '../modules/routing/transit/transit-package';
import {
  MvoClient,
  newestVersions,
  versionsTag,
} from '../modules/routing/transit/mvo';
import {
  TRANSIT_REGIONS,
  type TransitFeed,
  type TransitRegion,
} from '../modules/routing/transit/transit-regions';

const OSM_MAX_AGE_DAYS = 30;
/** Downloads fail now and then (a Geofabrik download did, 2026-11-24): try again after 1 and 5 minutes. */
const RETRY_WAITS_MS = [60_000, 300_000];

type FeedState = TransitManifest['feeds'][string] & { downloaded: boolean };
/** A feed's files for MOTIS: one per feed, one per timetable year for MVO data sets. */
type FeedFiles = { name: string; path: string }[];

/**
 * The transit builder (Railway cron service "transit-builder", daily at any
 * hour): downloads each city's timetables, and when one changed (or the
 * cities did, or the streets are 30 days old) builds the MOTIS data,
 * uploads it to R2 and redeploys the transit service, which only downloads
 * it. Nothing changed: it stops after the downloads.
 *
 *   node dist/scripts/transit-build.js            # check, build when needed
 *   node dist/scripts/transit-build.js --force    # build anyway
 *   node dist/scripts/transit-build.js --osm vienna.osm.pbf --no-upload   # local try-out
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  const force = args.includes('--force');
  const upload = !args.includes('--no-upload');
  const localOsm = option('--osm');

  const env = readTransitJobEnv();
  const store = upload ? new PackageStore(env) : null;
  const regions = env.TRANSIT_REGIONS.map((id) => TRANSIT_REGIONS[id]);
  const work = env.TRANSIT_WORK_DIR;
  await rm(work, { recursive: true, force: true });
  await mkdir(join(work, 'feeds'), { recursive: true });

  const previous = (await store?.manifest()) ?? null;
  const mvo = mvoClient(env, regions);
  const feeds: Record<string, FeedState> = {};
  const files: Record<string, FeedFiles> = {};
  let feedChanged = false;
  for (const region of regions) {
    for (const feed of region.feeds) {
      const id = `${region.id}:${feed.id}`;
      const result = await fetchFeed(
        region,
        feed,
        work,
        force ? undefined : previous?.feeds[id],
        mvo,
      );
      feeds[id] = result.state;
      files[id] = result.files;
      if (result.changed) feedChanged = true;
    }
  }
  const regionsChanged =
    previous?.regions.join(',') !== env.TRANSIT_REGIONS.join(',');
  const osmOld =
    !previous ||
    Date.now() - Date.parse(previous.osmAt) > OSM_MAX_AGE_DAYS * 86_400_000;
  if (!force && !feedChanged && !regionsChanged && !osmOld) {
    log('Timetables unchanged; nothing to build');
    return;
  }
  log(
    `Building ${env.TRANSIT_REGIONS.join(', ')}: ${
      force
        ? 'forced'
        : [
            feedChanged && 'timetables changed',
            regionsChanged && 'cities changed',
            osmOld && 'streets due',
          ]
            .filter(Boolean)
            .join(', ')
    }`,
  );
  // Unchanged feeds were not downloaded (304, or the same MVO versions): get them now.
  for (const region of regions) {
    for (const feed of region.feeds) {
      const id = `${region.id}:${feed.id}`;
      if (!feeds[id].downloaded) {
        files[id] = (await fetchFeed(region, feed, work, undefined, mvo)).files;
      }
    }
  }

  const osm = localOsm ?? (await streets(env, regions, work));
  await writeFile(
    join(work, 'config.yml'),
    motisConfig(osm, Object.values(files).flat()),
  );
  const data = join(work, 'data');
  const started = Date.now();
  await run('motis', ['import', '-c', join(work, 'config.yml'), '-d', data]);
  log(`MOTIS import took ${Math.round((Date.now() - started) / 1000)} s`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archive = join(work, 'package.tar.gz');
  await run('tar', ['-czf', archive, '-C', data, '.']);
  if (!store) {
    log(`Built ${archive} (not uploaded)`);
    return;
  }
  const key = `${PACKAGE_PREFIX}${stamp}.tar.gz`;
  await store.upload(key, archive);
  await store.saveManifest({
    package: key,
    builtAt: new Date().toISOString(),
    regions: env.TRANSIT_REGIONS,
    feeds: Object.fromEntries(
      Object.entries(feeds).map(([id, { sha256, etag, lastModified }]) => [
        id,
        { sha256, etag, lastModified },
      ]),
    ),
    osmAt:
      osmOld || regionsChanged || force || !previous
        ? new Date().toISOString()
        : previous.osmAt,
  });
  await store.prune([key, previous?.package].filter((k) => k !== undefined));
  log(`Uploaded ${key}`);
  await redeploy(env);
  await rm(work, { recursive: true, force: true });
}

/** The MVO login, when a region needs it; missing it stops the build with what to set. */
function mvoClient(
  env: TransitJobEnv,
  regions: TransitRegion[],
): MvoClient | undefined {
  if (!regions.some((region) => region.feeds.some((feed) => feed.mvo))) {
    return undefined;
  }
  if (!env.MVO_USERNAME || !env.MVO_PASSWORD) {
    throw new Error(
      'MVO_USERNAME and MVO_PASSWORD must be set on the builder for these regions (data.mobilitaetsverbuende.at login)',
    );
  }
  return new MvoClient(env.MVO_USERNAME, env.MVO_PASSWORD);
}

/** Downloads one feed (unless unchanged since [previous]) and names its files for MOTIS. */
async function fetchFeed(
  region: TransitRegion,
  feed: TransitFeed,
  work: string,
  previous: TransitManifest['feeds'][string] | undefined,
  mvo: MvoClient | undefined,
): Promise<{ changed: boolean; state: FeedState; files: FeedFiles }> {
  const name = `${region.id}${feed.id}`;
  const path = (suffix = '') =>
    join(work, 'feeds', `${region.id}-${feed.id}${suffix}.gtfs.zip`);
  if (feed.url !== undefined) {
    return {
      ...(await downloadFeed(feed.url, path(), previous)),
      files: [{ name, path: path() }],
    };
  }
  // An MVO data set: its timetable years' versions tell whether anything changed.
  const dataSet = await mvo!.dataSet(feed.mvo);
  const versions = newestVersions(dataSet);
  if (versions.length === 0) {
    throw new Error(`MVO data set "${feed.mvo}" has no timetable year`);
  }
  const tag = versionsTag(versions);
  const files = versions.map(({ year }) => ({
    name: `${name}${year}`,
    path: path(`-${year}`),
  }));
  if (previous?.etag === tag) {
    return {
      changed: false,
      state: { ...previous, downloaded: false },
      files,
    };
  }
  for (const [index, { year }] of versions.entries()) {
    await withRetry(`MVO ${feed.mvo} ${year}`, async () =>
      save(await mvo!.file(dataSet, year), files[index].path),
    );
  }
  return {
    changed: true,
    state: { sha256: tag, etag: tag, downloaded: true },
    files,
  };
}

/**
 * Downloads a feed unless the server says it is unchanged (ETag or
 * Last-Modified); a download with the same hash counts as unchanged too.
 */
async function downloadFeed(
  url: string,
  file: string,
  previous: TransitManifest['feeds'][string] | undefined,
): Promise<{ changed: boolean; state: FeedState }> {
  const headers: Record<string, string> = {};
  if (previous?.etag) headers['If-None-Match'] = previous.etag;
  if (previous?.lastModified) {
    headers['If-Modified-Since'] = previous.lastModified;
  }
  return withRetry(url, async () => {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (response.status === 304 && previous) {
      return { changed: false, state: { ...previous, downloaded: false } };
    }
    await save(response, file);
    const sha256 = await hashFile(file);
    return {
      changed: sha256 !== previous?.sha256,
      state: {
        sha256,
        etag: response.headers.get('etag') ?? undefined,
        lastModified: response.headers.get('last-modified') ?? undefined,
        downloaded: true,
      },
    };
  });
}

/**
 * Each city's streets cut from its Geofabrik extract (or the mirror's) with whole ways (a
 * clipped extract has ways pointing outside it, which MOTIS refuses),
 * merged into one file.
 */
async function streets(
  env: TransitJobEnv,
  regions: TransitRegion[],
  work: string,
): Promise<string> {
  const extracts = [...new Set(regions.map((region) => region.osmExtract))];
  for (const extract of extracts) {
    // Geofabrik once, then the mirror with the usual retries (Shahin, 2026-12-01: Geofabrik refused Railway).
    const urls = extractUrls(
      extract,
      env.GEOFABRIK_BASE_URL,
      env.OSM_EXTRACT_FALLBACK_URL,
    );
    await fromFirstThatWorks(
      urls,
      (url, isLast) =>
        withRetry(
          url,
          async () =>
            save(
              await fetch(url, { signal: AbortSignal.timeout(30 * 60_000) }),
              join(work, `${extract.replace(/\//g, '_')}.osm.pbf`),
            ),
          isLast ? RETRY_WAITS_MS : [],
        ),
      (_failed, error, next) =>
        log(`${describeError(error)}; trying ${next} instead`),
    );
  }
  const cut: string[] = [];
  for (const region of regions) {
    const { west, south, east, north } = region.bbox;
    const out = join(work, `${region.id}.osm.pbf`);
    await run('osmium', [
      'extract',
      '--overwrite',
      '--strategy',
      'complete_ways',
      '-b',
      `${west},${south},${east},${north}`,
      '-o',
      out,
      join(work, `${region.osmExtract.replace(/\//g, '_')}.osm.pbf`),
    ]);
    cut.push(out);
  }
  if (cut.length === 1) return dropCutRoads(cut[0], work);
  const merged = join(work, 'streets.osm.pbf');
  await run('osmium', ['merge', '--overwrite', '-o', merged, ...cut]);
  return dropCutRoads(merged, work);
}

/**
 * Roads that run past the file's edge without their outside points make MOTIS
 * fail with "invalid location". Geofabrik's extracts have none, the mirror's
 * have some (305 in Austria, 2026-12-22): they are dropped.
 */
async function dropCutRoads(file: string, work: string): Promise<string> {
  // check-refs lists each missing point ("n1 in w2") and exits with 1 when there are any.
  const output = await promisify(execFile)(
    'osmium',
    ['check-refs', '--show-ids', file],
    { maxBuffer: 64 * 1024 * 1024 },
  ).catch((error: { code?: number; stdout?: string }) => {
    if (error.code === 1 && error.stdout !== undefined) return error;
    throw error;
  });
  const ways = cutRoads(output.stdout ?? '');
  if (ways.length === 0) return file;
  log(`Dropping ${ways.length} roads cut at the border`);
  const ids = join(work, 'cut-roads.txt');
  await writeFile(ids, ways.join('\n'));
  const out = join(work, 'streets-whole.osm.pbf');
  await run('osmium', ['removeid', '--overwrite', '-i', ids, '-o', out, file]);
  return out;
}

/** The roads named in `osmium check-refs --show-ids` output, each once. */
export function cutRoads(checkRefs: string): string[] {
  return [...new Set(checkRefs.match(/(?<= in )w\d+/g) ?? [])];
}

/** Street routing and footpaths on; map tiles and geocoding off (we don't use them). */
export function motisConfig(osm: string, feeds: FeedFiles): string {
  const datasets = feeds
    .map(({ name, path }) => `    ${name}:\n      path: ${path}`)
    .join('\n');
  return [
    'server:',
    '  host: 127.0.0.1',
    `  port: "${MOTIS_LOCAL_PORT}"`,
    `osm: ${osm}`,
    'timetable:',
    // From a week back: the stand-in for a time with no trip can be the
    // same weekday last week (TransitPlanner), which MOTIS must have loaded.
    `  first_day: ${new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)}`,
    '  num_days: 372',
    '  with_shapes: true',
    '  datasets:',
    datasets,
    'street_routing: true',
    'osr_footpath: true',
    'elevators: false',
    'geocoding: false',
    'reverse_geocoding: false',
    '',
  ].join('\n');
}

/** Railway public API: the transit service redeploys and picks up the new package. */
async function redeploy(env: TransitJobEnv): Promise<void> {
  if (
    !env.RAILWAY_API_TOKEN ||
    !env.RAILWAY_ENVIRONMENT_ID ||
    !env.TRANSIT_SERVICE_ID
  ) {
    log(
      'RAILWAY_API_TOKEN or TRANSIT_SERVICE_ID not set: redeploy the transit service by hand to serve the new package',
    );
    return;
  }
  const response = await fetch('https://backboard.railway.com/graphql/v2', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Project-Access-Token': env.RAILWAY_API_TOKEN,
    },
    body: JSON.stringify({
      query:
        'mutation ($environmentId: String!, $serviceId: String!) { serviceInstanceRedeploy(environmentId: $environmentId, serviceId: $serviceId) }',
      variables: {
        environmentId: env.RAILWAY_ENVIRONMENT_ID,
        serviceId: env.TRANSIT_SERVICE_ID,
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    errors?: { message: string }[];
  };
  if (!response.ok || body.errors?.length) {
    throw new Error(
      `Railway redeploy failed (${response.status}): ${body.errors?.map((e) => e.message).join('; ') ?? ''}`,
    );
  }
  log('Transit service redeploy started');
}

/** An answer the server gave, not a network failure; only a 5xx is worth trying again. */
class HttpError extends Error {
  constructor(readonly status: number) {
    super(`answered ${status}`);
  }
}

/** Writes an answer's body to a file; an answer that isn't 2xx throws. */
async function save(response: Response, file: string): Promise<void> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new HttpError(response.status);
  }
  await pipeline(
    Readable.fromWeb(response.body as WebReadableStream),
    createWriteStream(file),
  );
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

function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

function log(message: string): void {
  process.stdout.write(`[transit-build] ${message}\n`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `[transit-build] failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
