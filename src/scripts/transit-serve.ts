import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  MOTIS_LOCAL_PORT,
  PackageStore,
  readTransitJobEnv,
} from '../modules/routing/transit/transit-package';
import {
  transitWarmUpSettings,
  warmUpPaths,
} from '../modules/routing/transit/transit-warmup';
import { run } from '../modules/routing/route-server-job';
import {
  askLocal,
  serveInFront,
  untilHealthy,
} from '../modules/routing/route-server-front';
import { readUsage, WarmUp } from '../modules/routing/warm-up';

/**
 * The transit service (Railway service "transit", private network only):
 * downloads the package the builder made, starts MOTIS on it, and answers
 * on $PORT in front of it. Node listens on IPv4 and IPv6, which Railway's
 * private network needs. /api/v1/health answers 503 until MOTIS is ready
 * and warm, so Railway switches to a new deployment only once it can route: no
 * downtime when the builder redeploys it. It never builds and needs no
 * volume.
 */
async function main(): Promise<void> {
  const env = readTransitJobEnv();
  const store = new PackageStore(env);
  const manifest = await store.manifest();
  if (!manifest) {
    throw new Error(
      'No transit package yet: run the transit-builder service once, then redeploy',
    );
  }
  const work = env.TRANSIT_WORK_DIR;
  const data = join(work, 'data');
  await rm(work, { recursive: true, force: true });
  await mkdir(data, { recursive: true });
  const archive = join(work, 'package.tar.gz');
  log(
    `Downloading ${manifest.package} (${manifest.regions.join(', ')}, built ${manifest.builtAt})`,
  );
  await store.download(manifest.package, archive);
  await run('tar', ['-xzf', archive, '-C', data]);
  await rm(archive);

  let ready = false;
  const motis = spawn('motis', ['server', '-d', data], { stdio: 'inherit' });
  motis.on('exit', (code) => {
    log(`MOTIS stopped (${code})`);
    process.exit(code ?? 1);
  });
  const stop = () => motis.kill('SIGTERM');
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const warmUp = new WarmUp({
    settings: transitWarmUpSettings(env),
    paths: () => warmUpPaths(manifest.regions),
    ask: (path) => askLocal(MOTIS_LOCAL_PORT, path),
    usage: () => readUsage(motis.pid),
    log,
  });

  serveInFront({
    port: env.PORT,
    upstreamPort: MOTIS_LOCAL_PORT,
    isReady: () => ready,
    onRequest: (path, res) => {
      // Also when the api gives up on it.
      if (path.startsWith('/api/v5/plan')) res.on('close', warmUp.route());
    },
    log,
  });

  const started = Date.now();
  await untilHealthy(MOTIS_LOCAL_PORT, '/api/v1/health');
  await warmUp.start();
  ready = true;
  log(`MOTIS ready after ${Math.round((Date.now() - started) / 1000)} s`);
}

function log(message: string): void {
  process.stdout.write(`[transit] ${message}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[transit] failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
