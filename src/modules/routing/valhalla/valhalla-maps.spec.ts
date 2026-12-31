import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MapManifest } from './valhalla-map';
import { ValhallaMaps } from './valhalla-maps';

const map = (name: string): MapManifest => ({
  map: `valhalla/maps/${name}.tar`,
  sizeBytes: 1,
  builtAt: '',
  regions: [],
});

describe('ValhallaMaps', () => {
  let folder: string;
  /** What happened, in order. */
  let events: string[];
  let newest: MapManifest | null;
  let broken: string[];
  /** Starts, but finds no way anywhere. */
  let empty: string;
  let maps: ValhallaMaps;
  const restart = () =>
    (maps = new ValhallaMaps({
      folder,
      store: {
        manifest: () => Promise.resolve(newest),
        download: async ({ map: key }, file) => {
          events.push(`download ${key.slice(14)}`);
          await writeFile(file, '');
        },
      },
      start: async (file) => {
        const name = file.slice(folder.length + 1);
        events.push(`start ${name}`);
        await readFile(file);
        if (broken.includes(name)) throw new Error('broken');
      },
      check: async ({ map: key }) => {
        if (empty === key) throw new Error('no routes');
      },
      stop: () => {
        events.push('stop');
        return Promise.resolve();
      },
      log: () => undefined,
    }));

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'maps-'));
    [events, newest, broken, empty] = [[], map('a'), [], ''];
    restart();
    await maps.open();
    expect(events).toEqual(['download a.tar', 'stop', 'start a.tar']);
    events = [];
  });
  afterEach(() => rm(folder, { recursive: true }));

  it('serves the map on the volume after a restart, without a download', async () => {
    restart();
    await maps.open();
    expect(events).toEqual(['start a.tar']);
  });

  it('swaps only once the new map is there, and drops the old one', async () => {
    newest = map('b');
    await maps.look();
    expect(events).toEqual(['download b.tar', 'stop', 'start b.tar']);
    expect((await readdir(folder)).sort()).toEqual(['b.tar', 'map.json']);
  });

  it.each(['does not start', 'finds no way'])(
    'goes on with the old map when the new one %s',
    async (what) => {
      newest = map('b');
      if (what === 'does not start') broken = ['b.tar'];
      else empty = newest.map;
      await maps.look();
      expect(events.slice(2)).toEqual(['start b.tar', 'stop', 'start a.tar']);
      expect((await readdir(folder)).sort()).toEqual(['a.tar', 'map.json']);
    },
  );

  it('replaces a map on the volume that stopped working', async () => {
    broken = ['a.tar'];
    newest = map('b');
    restart();
    await maps.open();
    expect(events).toEqual([
      'start a.tar',
      'download b.tar',
      'stop',
      'start b.tar',
    ]);
  });

  it('removes what is left of a download nobody wants any more', async () => {
    await writeFile(join(folder, 'b.tar'), 'half');
    await maps.look();
    expect(events).toEqual([]);
    expect((await readdir(folder)).sort()).toEqual(['a.tar', 'map.json']);
  });

  it('keeps answering when storage is empty', async () => {
    newest = null;
    await maps.look();
    expect(events).toEqual([]);
  });
});
