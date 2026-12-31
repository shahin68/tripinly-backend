import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describeError } from '../common/logging/describe-error';
import { downloadBig } from '../common/osm/download-big';
import { extractUrls, fromFirstThatWorks } from '../common/osm/osm-extracts';
import { askLocal } from '../modules/routing/route-server-front';
import { run } from '../modules/routing/route-server-job';
import {
  MAP_PREFIX,
  type MapManifest,
  MapStore,
  readValhallaJobEnv,
  VALHALLA_LOCAL_PORT,
  type ValhallaJobEnv,
} from '../modules/routing/valhalla/valhalla-map';
import {
  ValhallaServer,
  writeConfig,
} from '../modules/routing/valhalla/valhalla-server';
import { townPaths } from '../modules/routing/valhalla/valhalla-towns';

/** A town centre may be closed to cars; a broken map fails nearly everywhere. */
const MAX_FAILED_SHARE = 0.2;

/**
 * The valhalla builder (Railway cron service "valhalla-builder", weekly at any
 * hour): when the map in storage is VALHALLA_MAP_MAX_AGE_DAYS old or the
 * regions changed, it builds a new one, tries routes in every town on it and
 * uploads it. The valhalla service fetches it by itself. Otherwise it stops
 * at once. It needs a volume: about 200 GB while it builds Europe, emptied at
 * the end.
 *
 *   node dist/scripts/valhalla-build.js            # build when due
 *   node dist/scripts/valhalla-build.js --force    # build anyway
 */
async function main(): Promise<void> {
  const env = readValhallaJobEnv();
  const store = new MapStore(env);
  const previous = await store.manifest();
  // Not the volume itself, which can't be deleted. A run that was killed left its files.
  const work = join(env.VALHALLA_WORK_DIR, 'build');
  await rm(work, { recursive: true, force: true });
  const reason = process.argv.includes('--force')
    ? 'forced'
    : whyBuild(previous, env);
  if (!reason) {
    log(`The map of ${previous?.builtAt} is new enough; nothing to build`);
    return;
  }
  if (!townPaths(env.VALHALLA_REGIONS).length) {
    throw new Error(
      'No town to test these regions with: add one to valhalla-towns.ts',
    );
  }
  log(`Building ${env.VALHALLA_REGIONS.join(', ')}: ${reason}`);
  try {
    const builtAt = new Date().toISOString();
    const file = await build(env, work);
    await test(env, file);
    const map = `${MAP_PREFIX}${builtAt.replace(/[:.]/g, '-')}.tar`;
    const { size: sizeBytes } = await stat(file);
    await timed('Upload', () => store.upload(map, file));
    await store.saveManifest({
      map,
      sizeBytes,
      builtAt,
      regions: env.VALHALLA_REGIONS,
    });
    // The live one and the one before stay, for a rollback.
    await store.prune(
      MAP_PREFIX,
      [map, previous?.map].filter((key) => key !== undefined),
    );
    log(`Uploaded ${map} (${Math.round(sizeBytes / 1e6)} MB)`);
  } finally {
    // Also after a failure: the volume is paid by what is on it.
    await rm(work, { recursive: true, force: true });
  }
}

/** Why a new map is due; null when it isn't. */
export function whyBuild(
  previous: MapManifest | null,
  env: Pick<ValhallaJobEnv, 'VALHALLA_REGIONS' | 'VALHALLA_MAP_MAX_AGE_DAYS'>,
  now = Date.now(),
): string | null {
  if (!previous) return 'no map yet';
  if (previous.regions.join(',') !== env.VALHALLA_REGIONS.join(',')) {
    return 'regions changed';
  }
  const days = (now - Date.parse(previous.builtAt)) / 86_400_000;
  return days >= env.VALHALLA_MAP_MAX_AGE_DAYS
    ? `the map is ${Math.floor(days)} days old`
    : null;
}

async function build(env: ValhallaJobEnv, work: string): Promise<string> {
  const tiles = join(work, 'tiles');
  await mkdir(tiles, { recursive: true });
  const streets = await timed('Download', () => download(env, work));
  const config = join(work, 'config.json');
  const tar = join(work, 'map.tar');
  await writeConfig(config, {
    tar,
    tiles,
    admins: join(work, 'admins.sqlite'),
    threads: env.VALHALLA_BUILD_THREADS,
  });
  await timed('Borders', () =>
    run('valhalla_build_admins', ['-c', config, streets]),
  );
  await timed('Streets', () =>
    run('valhalla_build_tiles', ['-c', config, streets]),
  );
  await rm(streets);
  await timed('Packing', () => run('valhalla_build_extract', ['-c', config]));
  await rm(tiles, { recursive: true });
  return tar;
}

/** Each region's extract, merged into one file: a route can't cross between two. */
async function download(env: ValhallaJobEnv, work: string): Promise<string> {
  const files: string[] = [];
  for (const region of env.VALHALLA_REGIONS) {
    const file = join(work, `${region.replace(/\//g, '_')}.osm.pbf`);
    const urls = extractUrls(
      region,
      env.GEOFABRIK_BASE_URL,
      env.OSM_EXTRACT_FALLBACK_URL,
    );
    await fromFirstThatWorks(
      urls,
      // The mirror takes over after three retries.
      (url, isLast) =>
        downloadBig(url, file, isLast ? undefined : [10_000, 60_000, 60_000]),
      (_failed, error, next) =>
        log(`${describeError(error)}; trying ${next} instead`),
    );
    files.push(file);
  }
  if (files.length === 1) return files[0];
  const merged = join(work, 'streets.osm.pbf');
  await run('osmium', ['merge', '-o', merged, ...files]);
  await Promise.all(files.map((file) => rm(file)));
  return merged;
}

/** Asks the new map for routes in every town before anyone else does. */
async function test(env: ValhallaJobEnv, tar: string): Promise<void> {
  const server = await ValhallaServer.start(
    '/tmp/valhalla-test.json',
    { tar, threads: 2 },
    (code) => log(`Valhalla stopped during the test (${code})`),
  );
  try {
    await assertGoodMap(
      townPaths(env.VALHALLA_REGIONS),
      (path) => askLocal(VALHALLA_LOCAL_PORT, path),
      () => server.isRunning,
    );
  } finally {
    await server.stop();
  }
}

export async function assertGoodMap(
  paths: string[],
  ask: (path: string) => Promise<void>,
  isRunning: () => boolean,
): Promise<void> {
  const failed: string[] = [];
  for (const path of paths) await ask(path).catch(() => failed.push(path));
  log(`Tested ${paths.length} routes, ${failed.length} without a way`);
  for (const path of failed) log(`No way: ${decodeURIComponent(path)}`);
  if (!isRunning() || failed.length > paths.length * MAX_FAILED_SHARE) {
    throw new Error('The new map fails too many routes; the old one stays');
  }
}

async function timed<T>(what: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const result = await work();
  log(`${what} took ${Math.round((Date.now() - started) / 60_000)} min`);
  return result;
}

function log(message: string): void {
  process.stdout.write(`[valhalla-build] ${message}\n`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`[valhalla-build] failed: ${describeError(error)}\n`);
    process.exit(1);
  });
}
