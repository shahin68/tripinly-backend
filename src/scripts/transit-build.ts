import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describeError } from '../common/logging/describe-error';
import { extractUrls, fromFirstThatWorks } from '../common/osm/osm-extracts';
import {
  FEEDS_PREFIX,
  feedFiles,
  refreshCopies,
  save,
  staleFeeds,
} from '../modules/routing/transit/transit-feeds';
import {
  MOTIS_LOCAL_PORT,
  PACKAGE_PREFIX,
  PackageStore,
  readTransitJobEnv,
  type TransitJobEnv,
} from '../modules/routing/transit/transit-package';
import { run } from '../modules/routing/route-server-job';
import { MvoClient } from '../modules/routing/transit/mvo';
import {
  log,
  RETRY_WAITS_MS,
  withRetry,
} from '../modules/routing/transit/retry';
import {
  TRANSIT_REGIONS,
  type TransitRegion,
} from '../modules/routing/transit/transit-regions';

const OSM_MAX_AGE_DAYS = 30;

/**
 * The transit builder (Railway cron service "transit-builder", daily at any
 * hour): brings our copies of each city's timetables in R2 up to date
 * (transit-feeds.ts), and when one changed (or the cities did, or the streets
 * are 30 days old) builds the MOTIS data, uploads it to R2 and redeploys the
 * transit service, which only downloads it. Nothing changed: it stops after
 * the downloads. A timetable source that is down is no failure until
 * TRANSIT_STALE_DAYS.
 *
 *   node dist/scripts/transit-build.js            # check, build when needed
 *   node dist/scripts/transit-build.js --force    # build anyway
 *   node dist/scripts/transit-build.js --osm vienna.osm.pbf --no-upload   # local try-out
 */
export async function main(
  args: string[] = process.argv.slice(2),
): Promise<void> {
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
  const waits = [...RETRY_WAITS_MS];
  const sources = { store, work, waits, mvo: mvoClient(env, regions, waits) };
  const { copies, missing } = await refreshCopies(
    regions,
    (await store?.copies()) ?? {},
    sources,
    force,
  );
  if (store) {
    await store.saveCopies(copies);
    await store.prune(
      FEEDS_PREFIX,
      Object.values(copies).flatMap((copy) => copy.files.map((f) => f.key)),
    );
  }
  // Last, so the feeds that did answer still go live first.
  const reportMissing = () => {
    if (missing.length === 0) return;
    log(`No answer for ${missing.join(', ')}: kept what we had`);
    const { TRANSIT_STALE_DAYS: days } = env;
    const stale = staleFeeds(missing, copies, previous?.builtAt, days);
    if (stale.length > 0) {
      throw new Error(
        `no answer for ${stale.join(', ')} for more than ${days} days: look at the source`,
      );
    }
  };

  const uncopied = missing.filter((id) => !copies[id]);
  if (uncopied.length > 0) {
    if (!previous) {
      throw new Error(`No copy of ${uncopied.join(', ')} to build from yet`);
    }
    log(
      `No copy of ${uncopied.join(', ')} yet; the package of ${previous.builtAt} stays live`,
    );
    return reportMissing();
  }
  const feedChanged = Object.entries(copies).some(
    ([id, copy]) => copy.sha256 !== previous?.feeds[id]?.sha256,
  );
  const regionsChanged =
    previous?.regions.join(',') !== env.TRANSIT_REGIONS.join(',');
  const osmOld =
    !previous ||
    Date.now() - Date.parse(previous.osmAt) > OSM_MAX_AGE_DAYS * 86_400_000;
  if (!force && !feedChanged && !regionsChanged && !osmOld) {
    log('Timetables unchanged; nothing to build');
    return reportMissing();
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
  const feeds = await feedFiles(copies, sources);

  const osm = localOsm ?? (await streets(env, regions, work));
  await writeFile(join(work, 'config.yml'), motisConfig(osm, feeds));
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
      Object.entries(copies).map(([id, { sha256 }]) => [id, { sha256 }]),
    ),
    osmAt:
      osmOld || regionsChanged || force || !previous
        ? new Date().toISOString()
        : previous.osmAt,
  });
  // The live one and the one before stay, for a rollback.
  await store.prune(
    PACKAGE_PREFIX,
    [key, previous?.package].filter((k) => k !== undefined),
  );
  log(`Uploaded ${key}`);
  await redeploy(env);
  await rm(work, { recursive: true, force: true });
  reportMissing();
}

/** The MVO login, when a region needs it; missing it stops the build with what to set. */
function mvoClient(
  env: TransitJobEnv,
  regions: TransitRegion[],
  waits: number[],
): MvoClient | undefined {
  if (!regions.some((region) => region.feeds.some((feed) => feed.mvo))) {
    return undefined;
  }
  if (!env.MVO_USERNAME || !env.MVO_PASSWORD) {
    throw new Error(
      'MVO_USERNAME and MVO_PASSWORD must be set on the builder for these regions (data.mobilitaetsverbuende.at login)',
    );
  }
  return new MvoClient(env.MVO_USERNAME, env.MVO_PASSWORD, waits);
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
export function motisConfig(
  osm: string,
  feeds: { name: string; path: string }[],
): string {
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

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `[transit-build] failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
