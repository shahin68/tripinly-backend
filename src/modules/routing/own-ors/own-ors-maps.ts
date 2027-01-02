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
import { run } from '../route-server-job';
import {
  type CountryMap,
  countryName,
  MAP_VERSION,
  type MapStore,
} from './own-ors-map';

interface MapsOptions {
  /** On the volume. */
  folder: string;
  store: Pick<MapStore, 'manifest' | 'download'>;
  /** Serves these maps (country name → folder); throws when it can't. */
  start: (folders: Record<string, string>, maps: CountryMap[]) => Promise<void>;
  stop: () => Promise<void>;
  /** What may make maps run that didn't before: more memory, a new deployment. */
  settings: string;
  log: (message: string) => void;
}

/**
 * The countries' maps on the volume: the ones being served (named in
 * maps.json, written only once they run) and new ones while they come in.
 * When new maps can't run, the old ones go on.
 */
export class OwnOrsMaps {
  private current: CountryMap[] = [];
  private looking = false;

  constructor(private readonly options: MapsOptions) {}

  /** At a start: the maps from before, then the newest in storage. */
  async open(): Promise<void> {
    const saved = await readFile(this.pointer, 'utf8')
      .then((text) => usable(JSON.parse(text) as CountryMap[]))
      .catch(() => []);
    if (saved.length) {
      await this.serve(saved).catch(async (error: unknown) => {
        this.options.log(
          `The maps on the volume don't run: ${describeError(error)}`,
        );
        await rm(this.pointer, { force: true });
        await this.keepOnly([]);
      });
    }
    await this.look();
  }

  /** Fetches and serves the newest maps in storage; the ones it has go on answering meanwhile. */
  async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    await this.update().catch((error: unknown) =>
      this.options.log(`No new maps: ${describeError(error)}`),
    );
    this.looking = false;
  }

  private async update(): Promise<void> {
    const { store, stop, log } = this.options;
    const newest = usable((await store.manifest()).countries);
    if (!newest.length) {
      log('No map in storage yet: run the ors-builder service once');
      return;
    }
    const old = this.current;
    // Half a download that is no longer wanted would only cost money.
    await this.keepOnly([...old, ...newest]);
    const next: CountryMap[] = [];
    for (const map of newest) {
      try {
        await this.fetch(map);
        next.push(map);
      } catch (error) {
        log(`${map.country}: no new map: ${describeError(error)}`);
        // The other countries' new maps come anyway.
        next.push(...old.filter(({ country }) => country === map.country));
      }
    }
    if (!next.length || names(next) === names(old)) return;
    const attempt = `${this.options.settings} ${names(next)}`;
    if ((await readFile(this.failed, 'utf8').catch(() => '')) === attempt) {
      log('The new maps did not run before; the old ones stay');
      return;
    }
    await stop();
    this.current = [];
    try {
      await this.serve(next);
    } catch (error) {
      // Or every wake-up would take the old ones down to try again.
      await writeFile(this.failed, attempt);
      await stop();
      if (old.length) await this.serve(old);
      throw error;
    }
    await rm(this.failed, { force: true });
    await this.keepOnly([...next, ...newest]);
  }

  /** Downloads and unpacks a map, unless it is on the volume already. */
  private async fetch(map: CountryMap): Promise<void> {
    const { folder, store, log } = this.options;
    const target = this.folderOf(map);
    if ((await readdir(folder)).includes(basename(target))) return;
    log(`Downloading ${map.map} (${Math.round(map.sizeBytes / 1e6)} MB)`);
    const archive = `${target}.tar.gz`;
    await store.download(map.map, map.sizeBytes, archive);
    const unpacked = `${target}.part`;
    await rm(unpacked, { recursive: true, force: true });
    await mkdir(unpacked);
    try {
      await run('tar', ['-xzf', archive, '-C', unpacked]);
    } finally {
      // Broken or unpacked: no reason to keep it.
      await rm(archive);
    }
    await rename(unpacked, target);
  }

  private async serve(maps: CountryMap[]): Promise<void> {
    await this.options.start(
      Object.fromEntries(
        maps.map((map) => [countryName(map.country), this.folderOf(map)]),
      ),
      maps,
    );
    this.current = maps;
    await writeFile(`${this.pointer}.new`, JSON.stringify(maps));
    await rename(`${this.pointer}.new`, this.pointer);
  }

  private async keepOnly(maps: CountryMap[]): Promise<void> {
    const wanted = maps.map((map) => basename(this.folderOf(map)));
    for (const name of await readdir(this.options.folder)) {
      // Nothing else on the volume is ours (lost+found).
      if (!name.startsWith('map-')) continue;
      if (!wanted.includes(name.replace(/\.(tar\.gz|part)$/, ''))) {
        await rm(join(this.options.folder, name), { recursive: true });
      }
    }
  }

  /** ors/maps/austria/2027….tar.gz → <volume>/map-austria-2027… */
  private folderOf({ country, map }: CountryMap): string {
    return join(
      this.options.folder,
      `map-${countryName(country)}-${basename(map, '.tar.gz')}`,
    );
  }

  private get failed(): string {
    return join(this.options.folder, 'failed.txt');
  }

  private get pointer(): string {
    return join(this.options.folder, 'maps.json');
  }
}

/** Another openrouteservice made the others; it can't read them. */
const usable = (maps: CountryMap[]) =>
  maps.filter((map) => map.version === MAP_VERSION);

const names = (maps: CountryMap[]) =>
  maps
    .map(({ map }) => map)
    .sort()
    .join();
