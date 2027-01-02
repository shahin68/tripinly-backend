import { spawn, type ChildProcess } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { directionsBody, directionsPath, ORS_PROFILES } from '../ors-api';
import { untilHealthy } from '../route-server-front';
import { type CountryMap, countryName } from './own-ors-map';

/** openrouteservice listens here inside its service; Node answers on $PORT in front of it. */
export const ORS_LOCAL_PORT = 8082;
export const ORS_PATH = '/ors';
/** Hides a warning about its library for OpenStreetMap's files; only the builder reads one, from the mirror. */
const QUIET = '-Dcom.google.protobuf.use_unsafe_pre22_gencode';
const JAR = process.env.ORS_JAR ?? '/opt/ors/ors.jar';

/** The same name in the map's folder, the settings and the url: europe-austria-driving-car. */
export const profileName = (country: string, profile: string) =>
  `${country}-${profile}`;

interface OrsSettings {
  /** Country name → the folder with its three profiles. */
  maps: Record<string, string>;
  /** Only for building: the streets and the folder with the heights. */
  build?: { streets: string; heights: string };
}

/**
 * openrouteservice's settings, tested with Austria on 2027-01-01
 * (docs/deploy/own-ors.md). What is under `build` ends up in the map: change
 * MAP_VERSION with it.
 */
export function orsConfig({ maps, build }: OrsSettings): object {
  const prepare = (weightings: string, more = {}) => ({
    methods: { ch: { enabled: true, threads: 2, weightings }, ...more },
  });
  const buildOptions: Record<string, object> = {
    'driving-car': {
      encoder_options: {
        turn_costs: true,
        block_fords: false,
        use_acceleration: true,
      },
      preparation: prepare('fastest,recommended', { core: { enabled: false } }),
    },
    'foot-walking': {
      encoder_options: { block_fords: false },
      preparation: prepare('recommended'),
    },
    'cycling-regular': {
      encoder_options: {
        consider_elevation: true,
        turn_costs: true,
        block_fords: false,
      },
      preparation: prepare('recommended'),
    },
  };
  return {
    server: {
      port: ORS_LOCAL_PORT,
      address: '127.0.0.1',
      servlet: { context_path: ORS_PATH },
    },
    // Only what goes wrong while it serves: a route's errors name the pins.
    logging: {
      level: build
        ? { root: 'WARN' }
        : { root: 'ERROR', 'org.heigit': 'ERROR' },
    },
    ors: {
      endpoints: {
        matrix: {
          maximum_routes: 2500,
          maximum_routes_flexible: 2500,
          maximum_visited_nodes: 10_000_000,
        },
      },
      engine: {
        init_threads: 1,
        // Read from the disk as needed: a country would need 3 GB of memory otherwise.
        graphs_data_access: 'MMAP',
        ...(build && {
          elevation: {
            provider: 'srtm',
            cache_path: build.heights,
            cache_clear: false,
            data_access: 'MMAP',
          },
        }),
        profile_default: {
          build: {
            source_file: build?.streets ?? '',
            elevation: true,
            instructions: false,
            // Finds the road far from a pin; stored in the map, so only building reads it.
            location_index_search_iterations: 40,
            preparation: { methods: { lm: { enabled: false } } },
          },
          service: {
            maximum_distance: 1_500_000,
            maximum_waypoints: 50,
            maximum_snapping_radius: -1,
            maximum_visited_nodes: 20_000_000,
          },
        },
        profiles: Object.fromEntries(
          Object.entries(maps).flatMap(([country, folder]) =>
            Object.values(ORS_PROFILES).map((profile) => [
              profileName(country, profile),
              {
                encoder_name: profile,
                enabled: true,
                graph_path: folder,
                build: buildOptions[profile],
              },
            ]),
          ),
        ),
      },
    },
  };
}

export type AskOrs = (path: string, body: object) => Promise<void>;

/** Asks openrouteservice in this service, past the front; throws unless it has a way. */
export const askOrs =
  (signal: AbortSignal): AskOrs =>
  async (path, body) => {
    const answer = await fetch(
      `http://127.0.0.1:${ORS_LOCAL_PORT}${ORS_PATH}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      },
    );
    await answer.arrayBuffer();
    if (!answer.ok) throw new Error(String(answer.status));
  };

/**
 * One long route after the other through each country's towns, each way of
 * travel: wakes Java up and reads the few roads every long route uses (some
 * MB, not the map), so the first traveller doesn't wait for that.
 */
export async function firstRoutes(
  maps: CountryMap[],
  ask: AskOrs,
): Promise<void> {
  for (const { country, towns } of maps) {
    for (const profile of Object.values(ORS_PROFILES)) {
      const path = directionsPath(profileName(countryName(country), profile));
      for (const [i, town] of towns.slice(1).entries()) {
        // No way between two towns is no reason to stop.
        await ask(path, directionsBody([towns[i], town])).catch(
          () => undefined,
        );
      }
    }
  }
}

interface StartOptions {
  heapMb: number;
  /** Gives up when this ends. */
  signal: AbortSignal;
  /** It stopped by itself after it had started. */
  onCrash: (code: number | null) => void;
}

/** openrouteservice on some maps; with `build` it makes them first. */
export class OrsServer {
  private stopping = false;
  private exited = false;
  private started = false;

  private constructor(
    private readonly child: ChildProcess,
    onCrash: StartOptions['onCrash'],
  ) {
    child.on('error', () => (this.exited = true));
    child.on('exit', (code) => {
      this.exited = true;
      if (this.started && !this.stopping) onCrash(code);
    });
  }

  /** Throws when openrouteservice can't run on these maps. */
  static async start(
    configFile: string,
    settings: OrsSettings,
    { heapMb, signal, onCrash }: StartOptions,
  ): Promise<OrsServer> {
    // JSON is YAML.
    await writeFile(configFile, JSON.stringify(orsConfig(settings)));
    const server = new OrsServer(
      spawn('java', [`-Xmx${heapMb}m`, '-XX:+UseG1GC', QUIET, '-jar', JAR], {
        env: { ...process.env, ORS_CONFIG_LOCATION: configFile },
        // It makes a folder "logs" where it runs.
        cwd: dirname(configFile),
        stdio: 'inherit',
      }),
      onCrash,
    );
    await untilHealthy(
      ORS_LOCAL_PORT,
      `${ORS_PATH}/v2/health`,
      () => server.exited || signal.aborted,
    );
    if (server.exited || signal.aborted) {
      await server.stop();
      throw new Error(
        signal.aborted
          ? 'openrouteservice took too long'
          : 'openrouteservice did not start',
      );
    }
    server.started = true;
    return server;
  }

  get isRunning(): boolean {
    return !this.exited;
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    this.stopping = true;
    const gone = new Promise((resolve) => this.child.once('exit', resolve));
    // It only reads its maps, and open requests have the free service.
    this.child.kill('SIGKILL');
    await gone;
  }
}
