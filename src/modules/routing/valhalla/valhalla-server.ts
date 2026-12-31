import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { untilHealthy } from '../route-server-front';
import { VALHALLA_LOCAL_PORT } from './valhalla-map';

type Json = { [key: string]: unknown };

interface MapFiles {
  /** The map as one file; Valhalla reads from it what a route needs. */
  tar: string;
  threads: number;
  /** Only for building. */
  tiles?: string;
  admins?: string;
}

/**
 * Valhalla's own defaults with what the hard tests asked for (2026-12-30):
 * little memory of its own, whole days (50 stops) and long ways.
 */
export async function writeConfig(
  file: string,
  { tar, threads, tiles, admins }: MapFiles,
): Promise<void> {
  const { stdout } = await promisify(execFile)('valhalla_build_config', [], {
    maxBuffer: 4 * 1024 * 1024,
  });
  const defaults = JSON.parse(stdout) as Json;
  const limits = (
    max_distance: number,
    max_matrix_distance: number,
    max_matrix_location_pairs = 2500,
  ) => ({
    max_distance,
    max_matrix_distance,
    max_matrix_location_pairs,
    max_locations: 50,
  });
  const config = merge(defaults, {
    mjolnir: {
      tile_extract: tar,
      tile_dir: tiles ?? '',
      admin: admins ?? '',
      traffic_extract: '',
      landmarks: '',
      concurrency: threads,
      max_cache_size: tiles ? 300_000_000 : 50_000_000,
    },
    thor: { clear_reserved_memory: true },
    httpd: { service: { listen: `tcp://127.0.0.1:${VALHALLA_LOCAL_PORT}` } },
    service_limits: {
      auto: limits(5_000_000, 1_500_000),
      bicycle: limits(2_000_000, 400_000),
      pedestrian: limits(1_000_000, 200_000),
    },
  });
  await writeFile(file, JSON.stringify(config));
}

function merge(base: Json, changes: Json): Json {
  const merged = { ...base };
  for (const [key, value] of Object.entries(changes)) {
    merged[key] =
      value && typeof value === 'object' && base[key]
        ? merge(base[key] as Json, value as Json)
        : value;
  }
  return merged;
}

/** It takes seconds; after this long something is wrong with the map. */
const START_MS = 5 * 60_000;

/** Valhalla on one map. It runs without root rights, which only reading the volume needs. */
export class ValhallaServer {
  private stopping = false;
  private exited = false;
  private started = false;

  private constructor(
    private readonly child: ChildProcess,
    onCrash: (code: number | null) => void,
  ) {
    child.on('error', () => (this.exited = true));
    child.on('exit', (code) => {
      this.exited = true;
      if (this.started && !this.stopping) onCrash(code);
    });
  }

  /** Throws when Valhalla can't run on this map; `onCrash` is for later. */
  static async start(
    configFile: string,
    files: MapFiles,
    onCrash: (code: number | null) => void,
  ): Promise<ValhallaServer> {
    await writeConfig(configFile, files);
    const node = process.getuid?.() === 0 ? { uid: 1000, gid: 1000 } : {};
    const server = new ValhallaServer(
      spawn('valhalla_service', [configFile, String(files.threads)], {
        // Its log has every request, pins included.
        stdio: ['ignore', 'ignore', 'inherit'],
        ...node,
      }),
      onCrash,
    );
    const deadline = Date.now() + START_MS;
    await untilHealthy(
      VALHALLA_LOCAL_PORT,
      '/status',
      () => server.exited || Date.now() > deadline,
    );
    if (server.exited || Date.now() > deadline) {
      await server.stop();
      throw new Error('Valhalla did not start');
    }
    server.started = true;
    return server;
  }

  get isRunning(): boolean {
    return !this.exited;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    const gone = new Promise((resolve) => this.child.once('exit', resolve));
    // It would finish waiting requests for up to 28 s; openrouteservice has them already.
    this.child.kill('SIGKILL');
    await gone;
  }
}
