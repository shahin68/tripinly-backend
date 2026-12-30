import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MvoClient, type MvoDataSet } from './mvo';
import { DownloadError } from './retry';
import {
  type FeedCopies,
  feedFiles,
  type FeedSources,
  refreshCopies,
  staleFeeds,
} from './transit-feeds';
import type { TransitRegion } from './transit-regions';

const ZIP = `PK\x03\x04 a timetable PK\x05\x06${'\0'.repeat(18)}`;
const REGION = {
  id: 'austria',
  feeds: [
    { id: 'rail', mvo: 'Rail', licence: null, credit: '' },
    { id: 'linz', mvo: 'Linz', licence: null, credit: '' },
  ],
} as unknown as TransitRegion;
const VIENNA = {
  id: 'vienna',
  feeds: [
    { id: 'wl', url: 'https://wl.example/gtfs.zip', licence: '', credit: '' },
  ],
} as unknown as TransitRegion;
const LONG_AGO = '2026-12-20T04:17:00.000Z';
const down = () => new DownloadError('Download failed: timeout', true);

describe('our copies of the timetables', () => {
  let work: string;
  let sources: FeedSources;
  const stored = new Map<string, string>();
  const versions = new Map<string, string>();
  const dataSet = jest.fn();
  const file = jest.fn();

  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), 'feeds-'));
    await mkdir(join(work, 'feeds'));
    stored.clear();
    versions.clear();
    versions.set('Rail', 'r1').set('Linz', 'l1');
    dataSet.mockReset().mockImplementation((name: string) =>
      Promise.resolve<MvoDataSet>({
        id: name,
        activeVersions: [
          { year: 2027, dataSetVersion: { id: versions.get(name)! } },
          { year: 2026, dataSetVersion: { id: 'old' } },
        ],
      }),
    );
    file
      .mockReset()
      .mockImplementation(() => Promise.resolve(new Response(ZIP)));
    sources = {
      work,
      waits: [],
      mvo: { dataSet, file },
      store: {
        upload: async (key, path) => {
          stored.set(key, await readFile(path, 'latin1'));
        },
        download: (key, path) => writeFile(path, stored.get(key)!, 'latin1'),
      },
    };
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(work, { recursive: true });
  });

  /** A first run that kept everything, on an empty disk after it like the next night's. */
  async function firstRun(): Promise<FeedCopies> {
    const { copies } = await refreshCopies([REGION], {}, sources);
    await rm(join(work, 'feeds'), { recursive: true });
    await mkdir(join(work, 'feeds'));
    dataSet.mockClear();
    file.mockClear();
    return Object.fromEntries(
      Object.entries(copies).map(([id, copy]) => [
        id,
        { ...copy, answeredAt: LONG_AGO },
      ]),
    );
  }

  it('keeps a file per timetable year', async () => {
    const { copies, missing } = await refreshCopies([REGION], {}, sources);
    expect(missing).toEqual([]);
    expect([...stored.keys()]).toEqual([
      'transit/feeds/austria-rail-2027.gtfs.zip',
      'transit/feeds/austria-rail-2026.gtfs.zip',
      'transit/feeds/austria-linz-2027.gtfs.zip',
      'transit/feeds/austria-linz-2026.gtfs.zip',
    ]);
    expect(copies['austria:rail']).toMatchObject({
      sha256: '2027:r1,2026:old',
      files: [{ name: 'austriarail2027' }, { name: 'austriarail2026' }],
    });
  });

  it('downloads nothing when no version changed, and notes that the source answered', async () => {
    const before = await firstRun();
    const { copies } = await refreshCopies([REGION], before, sources);
    expect(file).not.toHaveBeenCalled();
    expect(copies['austria:rail'].sha256).toBe(before['austria:rail'].sha256);
    expect(copies['austria:rail'].answeredAt > LONG_AGO).toBe(true);
  });

  it('takes the last copy of a feed that is down, and the new one of the others', async () => {
    const before = await firstRun();
    versions.set('Rail', 'r2').set('Linz', 'l2');
    sources.waits.push(1, 1);
    file.mockImplementation((asked: MvoDataSet) =>
      asked.id === 'Rail'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve(new Response(ZIP)),
    );
    const { copies, missing } = await refreshCopies([REGION], before, sources);
    expect(missing).toEqual(['austria:rail']);
    expect(copies['austria:rail']).toEqual(before['austria:rail']);
    expect(copies['austria:linz'].sha256).toBe('2027:l2,2026:old');
    // Tried three times; the feeds after it wait no more.
    expect(file).toHaveBeenCalledTimes(3 + 2);
    expect(sources.waits).toEqual([]);

    const files = await feedFiles(copies, sources);
    expect(files.map(({ name }) => name)).toEqual([
      'austriarail2027',
      'austriarail2026',
      'austrialinz2027',
      'austrialinz2026',
    ]);
    for (const { path } of files) {
      expect(await readFile(path, 'latin1')).toBe(ZIP);
    }
  });

  it('keeps everything when the whole source is down', async () => {
    const before = await firstRun();
    dataSet.mockRejectedValue(down());
    const { copies, missing } = await refreshCopies([REGION], before, sources);
    expect(missing).toEqual(['austria:rail', 'austria:linz']);
    expect(copies).toEqual(before);
  });

  it('names a feed that is down and was never copied', async () => {
    dataSet.mockRejectedValue(down());
    await expect(refreshCopies([REGION], {}, sources)).resolves.toEqual({
      copies: {},
      missing: ['austria:rail', 'austria:linz'],
    });
  });

  it.each([
    ['an error page', '<html>Maintenance</html>'],
    ['a cut download', ZIP.slice(0, 12)],
    ['nothing', ''],
  ])('never replaces a good copy with %s', async (_, body) => {
    const before = await firstRun();
    versions.set('Rail', 'r2');
    file.mockImplementation(() => Promise.resolve(new Response(body)));
    const { copies, missing } = await refreshCopies([REGION], before, sources);
    expect(missing).toEqual(['austria:rail']);
    // The build gets the good one too.
    for (const { path } of await feedFiles(copies, sources)) {
      expect(await readFile(path, 'latin1')).toBe(ZIP);
    }
    expect(stored.get('transit/feeds/austria-rail-2027.gtfs.zip')).toBe(ZIP);
  });

  it('never mixes a new year with an old one', async () => {
    const before = await firstRun();
    versions.set('Rail', 'r2');
    const newer = ZIP.replace('a timetable', 'b timetable');
    file.mockImplementation((_, year: number) =>
      Promise.resolve(
        year === 2027 ? new Response(newer) : new Response('', { status: 503 }),
      ),
    );
    const { copies, missing } = await refreshCopies([REGION], before, sources);
    expect(missing).toEqual(['austria:rail']);
    for (const { path } of await feedFiles(copies, sources)) {
      expect(await readFile(path, 'latin1')).toBe(ZIP);
    }
  });

  it.each([
    [401, false],
    [503, true],
  ])('a sign-in answered %i counts as down: %s', async (status, isDown) => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(new Response('{}', { status })),
      );
    sources.mvo = new MvoClient('u', 'p', []);
    const run = refreshCopies([REGION], {}, sources);
    if (isDown) {
      expect((await run).missing).toEqual(['austria:rail', 'austria:linz']);
    } else {
      await expect(run).rejects.toThrow('MVO sign-in failed (401)');
    }
  });

  it.each([
    ['a refused login', new DownloadError('MVO sign-in failed (401)', false)],
    ['a renamed data set', new Error('MVO data set "Rail" not found')],
  ])('stops at %s: ours to fix', async (_, error) => {
    const before = await firstRun();
    dataSet.mockRejectedValue(error);
    await expect(refreshCopies([REGION], before, sources)).rejects.toBe(error);
  });

  it('stops when a file is refused', async () => {
    file.mockResolvedValue(new Response('', { status: 403 }));
    await expect(refreshCopies([REGION], {}, sources)).rejects.toThrow('403');
  });

  it('asks a plain download only for what changed', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(ZIP, { headers: { etag: '"1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockRejectedValueOnce(new Error('ECONNRESET'));
    const first = await refreshCopies([VIENNA], {}, sources);
    const second = await refreshCopies([VIENNA], first.copies, sources);
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({
      'If-None-Match': '"1"',
    });
    expect(second.copies['vienna:wl']).toMatchObject({
      sha256: first.copies['vienna:wl'].sha256,
      files: [{ name: 'viennawl' }],
    });
    const third = await refreshCopies([VIENNA], second.copies, sources);
    expect(third.missing).toEqual(['vienna:wl']);
  });

  it('calls a feed stale only after the days given', () => {
    const at = (days: number) =>
      new Date(Date.now() - days * 86_400_000).toISOString();
    const copies = {
      a: { answeredAt: at(8) },
      b: { answeredAt: at(6) },
    } as unknown as FeedCopies;
    expect(staleFeeds(['a', 'b'], copies, undefined, 7)).toEqual(['a']);
    // Never copied: counted from the package that is live.
    expect(staleFeeds(['c'], copies, at(2), 7)).toEqual([]);
    expect(staleFeeds(['c'], copies, at(9), 7)).toEqual(['c']);
    expect(staleFeeds([], copies, undefined, 7)).toEqual([]);
  });
});
