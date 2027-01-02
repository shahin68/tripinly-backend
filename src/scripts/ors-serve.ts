import { setTimeout as sleep } from 'node:timers/promises';
import { describeError } from '../common/logging/describe-error';
import type { ServedCountry } from '../modules/routing/own-ors/own-ors.provider';
import {
  becomeNode,
  countryName,
  MapStore,
  readOwnOrsJobEnv,
} from '../modules/routing/own-ors/own-ors-map';
import { OwnOrsMaps } from '../modules/routing/own-ors/own-ors-maps';
import {
  askOrs,
  firstRoutes,
  ORS_LOCAL_PORT,
  OrsServer,
} from '../modules/routing/own-ors/own-ors-server';
import { serveInFront } from '../modules/routing/route-server-front';

/** Besides every start (so also every wake-up). */
const LOOK_FOR_NEW_MAPS_MS = 6 * 60 * 60_000;
/** It takes seconds; after this long something is wrong with a map. */
const START_MS = 5 * 60_000;
/** With many countries the first routes go on behind the travellers' ones. */
const FIRST_ROUTES_MS = 10_000;

/**
 * The ors service (Railway service "ors", private network only): our own
 * openrouteservice on the maps of its volume. When the builder has made newer
 * ones, it downloads them next to the old ones, which keep answering, then
 * swaps within seconds. While it can't route it answers 503 and the free
 * openrouteservice takes the routes; /health answers 200 from the first
 * moment, so a long first download is no failed deployment. /countries tells
 * the api which countries it has and where their maps end.
 */
async function main(): Promise<void> {
  const env = readOwnOrsJobEnv();
  await becomeNode(env.OWN_ORS_WORK_DIR);
  let server: OrsServer | undefined;
  let countries: ServedCountry[] = [];

  const stop = async () => {
    countries = [];
    await server?.stop();
  };
  serveInFront({
    port: env.PORT,
    upstreamPort: ORS_LOCAL_PORT,
    isReady: () => countries.length > 0,
    alivePath: '/health',
    answers: { '/countries': () => countries },
    log,
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void stop().then(() => process.exit(0)));
  }

  const maps = new OwnOrsMaps({
    folder: env.OWN_ORS_WORK_DIR,
    store: new MapStore(env),
    settings: `${env.RAILWAY_DEPLOYMENT_ID} ${env.OWN_ORS_HEAP_MB} MB`,
    log,
    start: async (folders, served) => {
      const started = Date.now();
      server = await OrsServer.start(
        '/tmp/ors.yml',
        { maps: folders },
        {
          heapMb: env.OWN_ORS_HEAP_MB,
          signal: AbortSignal.timeout(START_MS),
          onCrash: (code) => {
            log(`openrouteservice stopped (${code})`);
            // On its first routes: these maps don't run, the old ones may.
            if (!countries.length) return;
            process.exit(1);
          },
        },
      );
      await Promise.race([
        firstRoutes(served, askOrs(AbortSignal.timeout(START_MS))),
        sleep(FIRST_ROUTES_MS),
      ]);
      if (!server.isRunning) throw new Error('it stopped on its first routes');
      countries = served.map(({ country, border }) => ({
        name: countryName(country),
        border,
      }));
      log(
        `Ready after ${((Date.now() - started) / 1000).toFixed(1)} s: ${served
          .map((map) => `${map.country} of ${map.builtAt}`)
          .join(', ')}`,
      );
    },
    stop,
  });
  await maps.open();
  setInterval(() => void maps.look(), LOOK_FOR_NEW_MAPS_MS);
}

function log(message: string): void {
  process.stdout.write(`[ors] ${message}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`[ors] failed: ${describeError(error)}\n`);
  process.exit(1);
});
