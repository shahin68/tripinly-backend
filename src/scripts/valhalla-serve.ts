import { describeError } from '../common/logging/describe-error';
import { askLocal, serveInFront } from '../modules/routing/route-server-front';
import {
  MapStore,
  readValhallaJobEnv,
  VALHALLA_LOCAL_PORT,
  valhallaWarmUpSettings,
} from '../modules/routing/valhalla/valhalla-map';
import { ValhallaMaps } from '../modules/routing/valhalla/valhalla-maps';
import { ValhallaServer } from '../modules/routing/valhalla/valhalla-server';
import { townPaths } from '../modules/routing/valhalla/valhalla-towns';
import { readUsage, WarmUp } from '../modules/routing/warm-up';

/** Besides every start (so also every wake-up). */
const LOOK_FOR_NEW_MAP_MS = 6 * 60 * 60_000;

/**
 * The valhalla service (Railway service "valhalla", private network only):
 * street routes from the map on its volume. When the builder has made a newer
 * one, it downloads that next to the old map, which keeps answering, then
 * swaps. While it can't route it answers 503 and openrouteservice takes the
 * routes; /health answers 200 from the first moment, so a long first download
 * is no failed deployment.
 */
async function main(): Promise<void> {
  const env = readValhallaJobEnv();
  let ready = false;
  let server: ValhallaServer | undefined;
  let regions: string[] = [];

  const warmUp = new WarmUp({
    settings: valhallaWarmUpSettings(env),
    paths: () => townPaths(regions),
    ask: (path) => askLocal(VALHALLA_LOCAL_PORT, path),
    usage: () => readUsage(server?.pid),
    log,
  });
  serveInFront({
    port: env.PORT,
    upstreamPort: VALHALLA_LOCAL_PORT,
    isReady: () => ready,
    alivePath: '/health',
    onRequest: (path, res) => {
      // Also when the api gives up on it.
      if (path !== '/status') res.on('close', warmUp.route());
    },
    log,
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      ready = false;
      void (server?.stop() ?? Promise.resolve()).then(() => process.exit(0));
    });
  }

  const maps = new ValhallaMaps({
    folder: env.VALHALLA_WORK_DIR,
    store: new MapStore(env),
    log,
    start: async (tar, manifest) => {
      const started = Date.now();
      server = await ValhallaServer.start(
        '/tmp/valhalla.json',
        { tar, threads: env.VALHALLA_THREADS },
        (code) => {
          log(`Valhalla stopped (${code})`);
          process.exit(1);
        },
      );
      regions = manifest.regions;
      await warmUp.start();
      ready = true;
      log(
        `Ready after ${((Date.now() - started) / 1000).toFixed(1)} s with the map of ${manifest.builtAt} (${regions.join(', ')})`,
      );
    },
    check: async (manifest) => {
      // One of them is enough: the builder tried them all.
      await Promise.any(
        townPaths(manifest.regions)
          .slice(0, 3)
          .map((path) => askLocal(VALHALLA_LOCAL_PORT, path)),
      ).catch(() => {
        throw new Error('it finds no route in any town');
      });
    },
    stop: async () => {
      ready = false;
      await server?.stop();
    },
  });
  await maps.open();
  setInterval(() => void maps.look(), LOOK_FOR_NEW_MAP_MS);
}

function log(message: string): void {
  process.stdout.write(`[valhalla] ${message}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`[valhalla] failed: ${describeError(error)}\n`);
  process.exit(1);
});
