import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { type CountryMap, countryName, MAP_VERSION } from './own-ors-map';
import { OwnOrsMaps } from './own-ors-maps';

const map = (
  country: string,
  name: string,
  version = MAP_VERSION,
): CountryMap => ({
  country,
  map: `ors/maps/${countryName(country)}/${name}.tar.gz`,
  sizeBytes: 1,
  builtAt: '',
  towns: [],
  stripKm: 50,
  version,
  border: [],
});
const AUSTRIA = 'europe/austria';
const ITALY = 'europe/italy';

describe('OwnOrsMaps', () => {
  let folder: string;
  /** What happened, in order. */
  let events: string[];
  let newest: CountryMap[];
  let broken: string;
  /** The download of this one fails. */
  let missing: string;
  let settings: string;
  let maps: OwnOrsMaps;
  const onVolume = async () => (await readdir(folder)).sort();
  const restart = () =>
    (maps = new OwnOrsMaps({
      folder,
      store: {
        manifest: () => Promise.resolve({ countries: newest }),
        download: async (key, _size, file) => {
          events.push(`download ${basename(key)}`);
          if (key.includes(missing)) throw new Error('gone');
          await promisify(execFile)('tar', ['-czf', file, '-T', '/dev/null']);
        },
      },
      start: async (folders) => {
        const names = Object.values(folders).map((path) => basename(path));
        events.push(`start ${names.join(' ')}`);
        await Promise.all(Object.values(folders).map((path) => access(path)));
        if (names.includes(broken)) throw new Error('broken');
      },
      stop: () => {
        events.push('stop');
        return Promise.resolve();
      },
      settings,
      log: () => undefined,
    }));

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'maps-'));
    [events, newest, broken] = [[], [map(AUSTRIA, 'a')], ''];
    [missing, settings] = ['nothing', '1000 MB'];
    restart();
    await maps.open();
    expect(events).toEqual([
      'download a.tar.gz',
      'stop',
      'start map-europe-austria-a',
    ]);
    events = [];
  });
  afterEach(() => rm(folder, { recursive: true }));

  it('serves the maps on the volume after a sleep, without a download', async () => {
    restart();
    await maps.open();
    expect(events).toEqual(['start map-europe-austria-a']);
  });

  it('adds a country without fetching the other again', async () => {
    newest.push(map(ITALY, 'b'));
    await maps.look();
    expect(events).toEqual([
      'download b.tar.gz',
      'stop',
      'start map-europe-austria-a map-europe-italy-b',
    ]);
  });

  it('swaps only once the new map is there, and drops the old one', async () => {
    newest = [map(AUSTRIA, 'b')];
    await maps.look();
    expect(events).toEqual([
      'download b.tar.gz',
      'stop',
      'start map-europe-austria-b',
    ]);
    expect(await onVolume()).toEqual(['map-europe-austria-b', 'maps.json']);
  });

  it('goes on with the old map when the new one does not run', async () => {
    newest = [map(AUSTRIA, 'b')];
    broken = 'map-europe-austria-b';
    await maps.look();
    expect(events.slice(2)).toEqual([
      'start map-europe-austria-b',
      'stop',
      'start map-europe-austria-a',
    ]);

    // Neither the next look nor a wake-up takes the old one down again.
    events = [];
    await maps.look();
    restart();
    await maps.open();
    expect(events).toEqual(['start map-europe-austria-a']);

    // With more memory it may run.
    broken = '';
    settings = '2000 MB';
    restart();
    await maps.look();
    expect(events.at(-1)).toBe('start map-europe-austria-b');
    expect(await onVolume()).toEqual(['map-europe-austria-b', 'maps.json']);
  });

  it('brings the other countries when one download fails', async () => {
    newest = [map(AUSTRIA, 'b'), map(ITALY, 'c')];
    missing = 'b.tar.gz';
    await maps.look();
    expect(events.at(-1)).toBe('start map-europe-austria-a map-europe-italy-c');
    expect(await onVolume()).toEqual([
      'map-europe-austria-a',
      'map-europe-italy-c',
      'maps.json',
    ]);
  });

  it('replaces a map on the volume that stopped working', async () => {
    broken = 'map-europe-austria-a';
    newest = [map(AUSTRIA, 'b')];
    restart();
    await maps.open();
    expect(events).toEqual([
      'start map-europe-austria-a',
      'download b.tar.gz',
      'stop',
      'start map-europe-austria-b',
    ]);
  });

  it('removes half a download nobody wants any more, nothing that is not ours', async () => {
    await writeFile(join(folder, 'map-europe-austria-0.tar.gz'), 'half');
    await writeFile(join(folder, 'lost+found'), '');
    await maps.look();
    expect(events).toEqual([]);
    expect(await onVolume()).toEqual([
      'lost+found',
      'map-europe-austria-a',
      'maps.json',
    ]);
  });

  it('leaves maps of another openrouteservice alone, and keeps answering when storage is empty', async () => {
    newest = [map(AUSTRIA, 'b', 'ors-11/1')];
    await maps.look();
    newest = [];
    await maps.look();
    expect(events).toEqual([]);
  });
});
