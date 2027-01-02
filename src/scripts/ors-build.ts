import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describeError } from '../common/logging/describe-error';
import { streamBig } from '../common/osm/stream-big';
import { haversineMeters, type LatLng } from '../modules/routing/geo';
import {
  directionsBody,
  directionsPath,
  ORS_PROFILES,
} from '../modules/routing/ors-api';
import type { Ring } from '../modules/routing/own-ors/own-ors-border';
import {
  becomeNode,
  countryName,
  type CountryMap,
  type FailedCountry,
  HEIGHT_PREFIX,
  heightKey,
  MAP_VERSION,
  mapPrefix,
  MapStore,
  type OwnOrsJobEnv,
  readOwnOrsJobEnv,
} from '../modules/routing/own-ors/own-ors-map';
import {
  type AskOrs,
  askOrs,
  OrsServer,
  profileName,
} from '../modules/routing/own-ors/own-ors-server';
import { run } from '../modules/routing/route-server-job';

/** Every height tile on earth, 30 m grid, free to use. */
const HEIGHTS_URL = 'https://elevation-tiles-prod.s3.amazonaws.com/skadi';
const TOOLS = process.env.ORS_TOOLS ?? '/opt/ors';
/** Emptied before and after each country; about 15 GB for Austria. */
const WORK = join(tmpdir(), 'ors-build');
const TEST_TOWNS = 100;
/** Enough to read the roads that all long routes share. */
const FIRST_TOWNS = 10;
/** A town centre may be closed to cars; a broken map fails nearly everywhere. */
const MAX_FAILED_SHARE = 0.2;

/**
 * The ors builder (Railway cron service "ors-builder", daily): makes a new
 * map for each country whose last one is OWN_ORS_MAP_MAX_AGE_DAYS old or was
 * made with other settings, tries routes between its towns and uploads it.
 * The ors service fetches it by itself. With nothing due it stops at once. It
 * needs no volume. A country that fails keeps its old map and is skipped: the
 * others go on, and it gets another try after OWN_ORS_RETRY_DAYS. Every
 * finished country is saved at once, so a stopped run loses only its last one.
 *
 *   node dist/scripts/ors-build.js
 */
async function main(): Promise<void> {
  const env = readOwnOrsJobEnv();
  await becomeNode(WORK);
  const store = new MapStore(env);
  await buildAll(env, store, (country, signal) =>
    build(env, store, country, signal),
  );
  await rm(WORK, { recursive: true, force: true }).catch(() => undefined);
}

export async function buildAll(
  env: OwnOrsJobEnv,
  store: Pick<MapStore, 'manifest' | 'saveManifest' | 'prune'>,
  buildMap: (country: string, signal: AbortSignal) => Promise<CountryMap>,
): Promise<void> {
  const saved = await store.manifest();
  const wanted = ({ country }: { country: string }) =>
    env.OWN_ORS_COUNTRIES.includes(country);
  let maps = saved.countries.filter(wanted);
  let failed = (saved.failed ?? []).filter(wanted);
  const save = () => store.saveManifest({ countries: maps, failed });

  const gone = saved.countries.filter((map) => !wanted(map));
  if (gone.length) {
    await save();
    for (const { country } of gone) {
      await store.prune(mapPrefix(countryName(country)), []);
      log(`Removed ${country}`);
    }
  }

  const settings = buildSettings(env);
  for (const country of inOrder(env.OWN_ORS_COUNTRIES, failed)) {
    const old = maps.find((map) => map.country === country);
    const reason = whyBuild(old, env);
    const failure = failed.find((other) => other.country === country);
    const others = failed.filter((other) => other !== failure);
    if (!reason) {
      log(`${country}: the map of ${old?.builtAt} is new enough`);
      if (failure) {
        failed = others;
        await save();
      }
      continue;
    }
    if (failure && !isWorthAnotherTry(failure, settings, env)) {
      log(`${country}: skipped, it failed on ${failure.at}: ${failure.why}`);
      continue;
    }
    log(`${country}: building, ${reason}`);
    const signal = AbortSignal.timeout(env.OWN_ORS_BUILD_MAX_MINUTES * 60_000);
    const failedWith = (why: string) => {
      const at = new Date().toISOString();
      failed = [...others, { country, at, why, settings }];
      return save();
    };
    // Out of memory ends this whole run: nobody could write it down then.
    await failedWith(failure?.why.endsWith(STOPPED) ? STOPPED_AGAIN : STOPPED);
    let done = false;
    try {
      const map = await buildMap(country, signal);
      maps = [...maps.filter((other) => other !== old), map];
      failed = others;
      await save();
      done = true;
      // The one before stays, for a rollback.
      await store.prune(
        mapPrefix(countryName(country)),
        [map.map, old?.map].filter((key) => key !== undefined),
      );
      log(`${country}: uploaded ${map.map} (${megabytes(map.sizeBytes)})`);
    } catch (error) {
      const why = signal.aborted
        ? `it took longer than ${env.OWN_ORS_BUILD_MAX_MINUTES} min`
        : describeError(error);
      log(
        `${country}: no new map, ${old ? 'the old one stays' : 'skipped'}: ${why}`,
      );
      // Done: only the cleaning up failed.
      if (!done) await failedWith(why);
    }
  }
  log(`${maps.length} of ${env.OWN_ORS_COUNTRIES.length} countries have a map`);
  for (const { country, at, why } of failed) {
    log(`Failed: ${country} on ${at}: ${why}`);
  }
}

export const STOPPED = 'the run was stopped in the middle, maybe out of memory';
const STOPPED_AGAIN = `twice in a row ${STOPPED}`;

/** What may make a country work that failed before. */
const buildSettings = (env: OwnOrsJobEnv) =>
  [
    MAP_VERSION,
    `${env.OWN_ORS_STRIP_KM} km`,
    `${env.OWN_ORS_BUILD_HEAP_MB} MB`,
    `${env.OWN_ORS_BUILD_MAX_MINUTES} min`,
    env.OWN_ORS_SOURCE_URL,
  ].join(', ');

/** Failed ones last, the longest waiting first: one that ends the run never blocks the rest. */
export function inOrder(
  countries: string[],
  failed: FailedCountry[],
): string[] {
  const at = (country: string) =>
    failed.find((other) => other.country === country)?.at ?? '';
  return [...countries].sort((a, b) => at(a).localeCompare(at(b)));
}

export function isWorthAnotherTry(
  failure: FailedCountry,
  settings: string,
  { OWN_ORS_RETRY_DAYS }: Pick<OwnOrsJobEnv, 'OWN_ORS_RETRY_DAYS'>,
  now = Date.now(),
): boolean {
  return (
    // A new deployment stops a run too, so this says little about the country the first time.
    failure.why === STOPPED ||
    failure.settings !== settings ||
    now - Date.parse(failure.at) >= OWN_ORS_RETRY_DAYS * 86_400_000
  );
}

/** Why a new map is due; null when it isn't. */
export function whyBuild(
  old: CountryMap | undefined,
  env: Pick<OwnOrsJobEnv, 'OWN_ORS_STRIP_KM' | 'OWN_ORS_MAP_MAX_AGE_DAYS'>,
  now = Date.now(),
): string | null {
  if (!old) return 'no map yet';
  if (old.version !== MAP_VERSION) return 'maps are made differently now';
  if (old.stripKm !== env.OWN_ORS_STRIP_KM) return 'the strip changed';
  const days = (now - Date.parse(old.builtAt)) / 86_400_000;
  return days >= env.OWN_ORS_MAP_MAX_AGE_DAYS
    ? `the map is ${Math.floor(days)} days old`
    : null;
}

async function build(
  env: OwnOrsJobEnv,
  store: MapStore,
  country: string,
  signal: AbortSignal,
): Promise<CountryMap> {
  const builtAt = new Date().toISOString();
  const name = countryName(country);
  const file = (path: string) => join(WORK, path);
  for (const old of ['in', 'heights', 'map']) {
    await rm(file(old), { recursive: true, force: true });
    await mkdir(file(old), { recursive: true });
  }
  const cutOut = file('in/cut.osm.pbf');
  const streets = file('in/streets.osm.pbf');

  const border = await widenBorder(env, country, file('in'), signal);
  const continent = country.split('/')[0];
  await timed('Cutting the streets', () =>
    cut(
      `${env.OWN_ORS_SOURCE_URL}/extracts/${continent}-latest.osm.pbf`,
      file('in/strip.geojson'),
      cutOut,
      signal,
    ),
  );
  const towns = await readTowns(cutOut, file('in/towns'), signal);
  await timed('Sorting the streets', () =>
    run('python3', [join(TOOLS, 'sort.py'), cutOut, streets], { signal }),
  );
  await rm(cutOut);
  log(`The streets are ${megabytes((await stat(streets)).size)}`);
  await timed('Heights', () =>
    fetchHeights(store, tilesOf(border), file('heights'), signal),
  );

  const server = await timed('Building', () =>
    OrsServer.start(
      file('in/ors.yml'),
      {
        maps: { [name]: file('map') },
        build: { streets, heights: file('heights') },
      },
      { heapMb: env.OWN_ORS_BUILD_HEAP_MB, signal, onCrash: () => undefined },
    ),
  );
  try {
    await assertGoodMap(name, townPairs(towns), askOrs(signal));
    if (!server.isRunning) throw new Error('openrouteservice stopped');
  } finally {
    await server.stop();
  }

  const archive = file('in/map.tar.gz');
  await rm(streets);
  await timed('Packing', () =>
    run('tar', ['-czf', archive, '-C', file('map'), '.'], { signal }),
  );
  const { size: sizeBytes } = await stat(archive);
  const map = `${mapPrefix(name)}${builtAt.replace(/[:.]/g, '-')}.tar.gz`;
  signal.throwIfAborted();
  await timed('Upload', () => store.upload(map, archive));
  return {
    country,
    map,
    sizeBytes,
    builtAt,
    stripKm: env.OWN_ORS_STRIP_KM,
    version: MAP_VERSION,
    border,
    towns: spread(towns, FIRST_TOWNS),
  };
}

/** The country's border, widened by the strip, into in/strip.geojson. */
async function widenBorder(
  env: OwnOrsJobEnv,
  country: string,
  folder: string,
  signal: AbortSignal,
): Promise<Ring[]> {
  const poly = join(folder, 'border.poly');
  const strip = join(folder, 'strip.geojson');
  await fetchFile(
    `${env.OWN_ORS_SOURCE_URL}/polygons/${country}.poly`,
    poly,
    signal,
  );
  const km = String(env.OWN_ORS_STRIP_KM);
  await run('python3', [join(TOOLS, 'strip.py'), poly, km, strip], { signal });
  const { geometry } = JSON.parse(await readFile(strip, 'utf8')) as {
    geometry:
      | { type: 'Polygon'; coordinates: Ring[] }
      | { type: 'MultiPolygon'; coordinates: Ring[][] };
  };
  const rings =
    geometry.type === 'Polygon'
      ? geometry.coordinates
      : geometry.coordinates.flat();
  // About 10 m.
  const round = (value: number) => Math.round(value * 1e4) / 1e4;
  return rings.map((ring) =>
    ring.map(([lng, lat]) => [round(lng), round(lat)]),
  );
}

/** Cuts the country out of the continent's file as it comes in: 40 GB for Europe, never stored. */
async function cut(
  url: string,
  border: string,
  out: string,
  signal: AbortSignal,
): Promise<void> {
  const osmium = spawn(
    'osmium',
    ['extract', '-F', 'pbf', '-', '-s', 'simple', '-p', border, '-o', out],
    { stdio: ['pipe', 'inherit', 'inherit'], signal },
  );
  const done = new Promise<void>((resolve, reject) => {
    osmium.on('error', reject);
    osmium.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`osmium extract exited with ${code}`)),
    );
  });
  // Its own failure says more than the pipe it breaks.
  const fed = pipeline(Readable.from(streamBig(url, { signal })), osmium.stdin);
  fed.catch(() => osmium.kill());
  const [fromPipe, fromOsmium] = await Promise.allSettled([fed, done]);
  for (const result of [
    osmium.exitCode ? fromOsmium : fromPipe,
    fromOsmium,
    fromPipe,
  ]) {
    if (result.status === 'rejected') throw result.reason;
  }
}

/** N47E012 and so on: every whole degree the map touches. */
export function tilesOf(border: Ring[]): string[] {
  const all = border.flat();
  const range = (values: number[]) => {
    const [low, high] = values.reduce(
      ([min, max], value) => [Math.min(min, value), Math.max(max, value)],
      [Infinity, -Infinity],
    );
    return Array.from(
      { length: Math.floor(high) - Math.floor(low) + 1 },
      (_, i) => Math.floor(low) + i,
    );
  };
  const part = (value: number, [plus, minus]: string, digits: number) =>
    (value < 0 ? minus : plus) + String(Math.abs(value)).padStart(digits, '0');
  const lngs = range(all.map(([lng]) => lng));
  return range(all.map(([, lat]) => lat)).flatMap((lat) =>
    lngs.map((lng) => part(lat, 'NS', 2) + part(lng, 'EW', 3)),
  );
}

/**
 * From our own storage, and into it the first time: openrouteservice stops a
 * build over one missing tile, so it must not depend on another server.
 */
async function fetchHeights(
  store: MapStore,
  tiles: string[],
  folder: string,
  signal: AbortSignal,
): Promise<void> {
  const ours = await store.keys(HEIGHT_PREFIX);
  let fetched = 0;
  for (const tile of tiles) {
    const zip = join(folder, `${tile}.hgt.zip`);
    if (ours.has(heightKey(tile))) {
      await store.download(heightKey(tile), ours.get(heightKey(tile))!, zip);
      continue;
    }
    const raw = join(folder, `${tile}.hgt.gz`);
    const url = `${HEIGHTS_URL}/${tile.slice(0, 3)}/${tile}.hgt.gz`;
    await fetchFile(url, raw, signal);
    await run('python3', [join(TOOLS, 'heights.py'), raw, zip], { signal });
    await rm(raw);
    await store.upload(heightKey(tile), zip);
    fetched++;
  }
  log(`${tiles.length} height tiles, ${fetched} new`);
}

/** Up to TEST_TOWNS towns and cities, spread over the whole file. */
async function readTowns(
  streets: string,
  out: string,
  signal: AbortSignal,
): Promise<LatLng[]> {
  await run(
    'osmium',
    ['tags-filter', '-R', streets, 'n/place=city,town', '-o', `${out}.osm.opl`],
    { signal },
  );
  return pickTowns(await readFile(`${out}.osm.opl`, 'utf8'));
}

/** OPL: one town a line, its place as " x16.37 y48.2". */
export function pickTowns(opl: string, most = TEST_TOWNS): LatLng[] {
  const towns = [...opl.matchAll(/ x(-?[\d.]+) y(-?[\d.]+)/g)].map(
    ([, lng, lat]) => ({ lat: Number(lat), lng: Number(lng) }),
  );
  return spread(towns, most);
}

/** At most this many, from the whole list. */
function spread<T>(list: T[], most: number): T[] {
  const step = Math.max(1, list.length / most);
  return Array.from(
    { length: Math.min(most, list.length) },
    (_, i) => list[Math.floor(i * step)],
  );
}

/** Each town with the nearest other one. */
export function townPairs(towns: LatLng[]): LatLng[][] {
  return towns.flatMap((town) => {
    const [nearest] = towns
      .filter((other) => other !== town)
      .sort((a, b) => haversineMeters(town, a) - haversineMeters(town, b));
    return nearest ? [[town, nearest]] : [];
  });
}

/** Asks the new map for ways between its towns before anyone else does. */
export async function assertGoodMap(
  name: string,
  pairs: LatLng[][],
  ask: AskOrs,
): Promise<void> {
  if (!pairs.length) throw new Error('No two towns on this map to test with');
  for (const profile of Object.values(ORS_PROFILES)) {
    let failed = 0;
    for (const pair of pairs) {
      await ask(
        directionsPath(profileName(name, profile)),
        directionsBody(pair),
      ).catch(() => failed++);
    }
    log(`${profile}: ${pairs.length} routes tested, ${failed} without a way`);
    if (failed > pairs.length * MAX_FAILED_SHARE) {
      throw new Error(`The new map fails too many ${profile} routes`);
    }
  }
}

async function fetchFile(
  url: string,
  file: string,
  signal: AbortSignal,
): Promise<void> {
  await pipeline(
    Readable.from(streamBig(url, { signal, waits: [10_000, 60_000] })),
    async (chunks: AsyncIterable<Uint8Array>) => writeFile(file, chunks),
  );
}

async function timed<T>(what: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const result = await work();
  log(`${what} took ${((Date.now() - started) / 60_000).toFixed(1)} min`);
  return result;
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;

function log(message: string): void {
  process.stdout.write(`[ors-build] ${message}\n`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`[ors-build] failed: ${describeError(error)}\n`);
    process.exit(1);
  });
}
