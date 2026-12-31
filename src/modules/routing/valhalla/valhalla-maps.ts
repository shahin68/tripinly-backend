import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { describeError } from '../../../common/logging/describe-error';
import type { MapManifest, MapStore } from './valhalla-map';

interface MapsOptions {
  /** On the volume. */
  folder: string;
  store: Pick<MapStore, 'manifest' | 'download'>;
  /** Serves this map; throws when Valhalla can't read it. */
  start: (file: string, manifest: MapManifest) => Promise<void>;
  /** Asks a new map for routes: Valhalla also starts on a file it can't read. */
  check: (manifest: MapManifest) => Promise<void>;
  stop: () => Promise<void>;
  log: (message: string) => void;
}

/**
 * The maps on the volume: the one being served (named in map.json, written
 * only once it runs) and the next one while it comes in. A new map that can't
 * run is thrown away and the old one goes on.
 */
export class ValhallaMaps {
  private current: MapManifest | null = null;
  private looking = false;

  constructor(private readonly options: MapsOptions) {}

  /** At a start: the map from before, then the newest in storage. */
  async open(): Promise<void> {
    const { folder, log } = this.options;
    await mkdir(folder, { recursive: true });
    const saved = await readFile(this.pointer, 'utf8')
      .then((text) => JSON.parse(text) as MapManifest)
      .catch(() => null);
    if (saved) {
      await this.serve(saved).catch(async (error: unknown) => {
        log(`The map on the volume doesn't run: ${describeError(error)}`);
        await rm(this.pointer, { force: true });
        await rm(this.file(saved), { force: true });
      });
    }
    await this.look();
  }

  /** Fetches and serves the newest map in storage; the one it has goes on answering meanwhile. */
  async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    await this.update().catch((error: unknown) =>
      this.options.log(`No new map: ${describeError(error)}`),
    );
    this.looking = false;
  }

  private async update(): Promise<void> {
    const { store, stop, log } = this.options;
    const newest = await store.manifest();
    if (!newest) {
      log('No map in storage yet: run the valhalla-builder service once');
      return;
    }
    const old = this.current;
    // Half of a download that is no longer wanted would only cost money.
    await this.keepOnly(old, newest);
    if (newest.map === old?.map) return;
    log(`Downloading ${newest.map} (${Math.round(newest.sizeBytes / 1e6)} MB)`);
    await store.download(newest, this.file(newest));
    await stop();
    this.current = null;
    try {
      await this.serve(newest, this.options.check);
    } catch (error) {
      await stop();
      await rm(this.file(newest), { force: true });
      if (old) await this.serve(old);
      throw error;
    }
    await this.keepOnly(newest);
  }

  private async serve(
    manifest: MapManifest,
    check?: MapsOptions['check'],
  ): Promise<void> {
    await this.options.start(this.file(manifest), manifest);
    await check?.(manifest);
    this.current = manifest;
    await writeFile(`${this.pointer}.new`, JSON.stringify(manifest));
    await rename(`${this.pointer}.new`, this.pointer);
  }

  private async keepOnly(...maps: (MapManifest | null)[]): Promise<void> {
    const wanted = maps.map((map) => map && basename(map.map));
    for (const name of await readdir(this.options.folder)) {
      if (name.endsWith('.tar') && !wanted.includes(name)) {
        await rm(join(this.options.folder, name));
      }
    }
  }

  private file(manifest: MapManifest): string {
    return join(this.options.folder, basename(manifest.map));
  }

  private get pointer(): string {
    return join(this.options.folder, 'map.json');
  }
}
