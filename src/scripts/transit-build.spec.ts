import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RETRY_WAITS_MS, withRetry } from '../modules/routing/transit/retry';
import {
  PackageStore,
  transitJobEnvSchema,
  type TransitManifest,
} from '../modules/routing/transit/transit-package';
import type { FeedCopy } from '../modules/routing/transit/transit-feeds';
import { cutRoads, main } from './transit-build';

describe('transit builder downloads', () => {
  const url = 'https://download.example/austria-latest.osm.pbf';
  const networkError = () =>
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('read ECONNRESET'), {
        code: 'ECONNRESET',
      }),
    });

  beforeEach(() => jest.spyOn(process.stdout, 'write').mockReturnValue(true));
  afterEach(() => jest.restoreAllMocks());

  it('tries a failed download again and returns the try that worked', async () => {
    const download = jest
      .fn<Promise<string>, []>()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce('saved');

    await expect(withRetry(url, download, [0, 0])).resolves.toBe('saved');
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last wait and names the file and the reason', async () => {
    const download = jest
      .fn<Promise<string>, []>()
      .mockImplementation(() => Promise.reject(networkError()));

    await expect(withRetry(url, download, [0, 0])).rejects.toThrow(
      `Download of ${url} failed: fetch failed: read ECONNRESET`,
    );
    expect(download).toHaveBeenCalledTimes(3);
  });
});

describe('roads cut at the border', () => {
  it('names each road with missing points once', () => {
    const output = [
      'n195823321 in w18927540',
      'n247756562 in w23308335',
      'n247756563 in w23308335',
      '',
    ].join('\n');

    expect(cutRoads(output)).toEqual(['w18927540', 'w23308335']);
  });

  it('names none when every point is there', () => {
    expect(cutRoads('')).toEqual([]);
  });
});

describe('a run of the transit builder', () => {
  const daysAgo = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString();
  const copy = (answeredAt: string, sha256 = 'v1'): FeedCopy => ({
    sha256,
    files: [{ name: 'viennawl', key: 'transit/feeds/vienna-wl.gtfs.zip' }],
    answeredAt,
  });
  const live = (builtAt: string): TransitManifest => ({
    package: 'transit/packages/live.tar.gz',
    builtAt,
    regions: ['vienna'],
    feeds: { 'vienna:wl': { sha256: 'v1' } },
    osmAt: daysAgo(1),
  });
  const env = process.env;
  const waits = [...RETRY_WAITS_MS];
  let work: string;
  const spies = () => ({
    manifest: jest.spyOn(PackageStore.prototype, 'manifest'),
    copies: jest.spyOn(PackageStore.prototype, 'copies'),
    saveCopies: jest
      .spyOn(PackageStore.prototype, 'saveCopies')
      .mockResolvedValue(),
    saveManifest: jest
      .spyOn(PackageStore.prototype, 'saveManifest')
      .mockResolvedValue(),
    upload: jest.spyOn(PackageStore.prototype, 'upload').mockResolvedValue(),
    prune: jest.spyOn(PackageStore.prototype, 'prune').mockResolvedValue(),
  });
  let store: ReturnType<typeof spies>;

  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), 'build-'));
    process.env = {
      TRANSIT_REGIONS: 'vienna',
      TRANSIT_STALE_DAYS: '7',
      TRANSIT_WORK_DIR: work,
      R2_ENDPOINT: 'http://localhost:1',
      R2_ACCESS_KEY_ID: 'a',
      R2_SECRET_ACCESS_KEY: 'b',
      R2_BUCKET: 'c',
    };
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    store = spies();
    // The source is down.
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('timeout'));
    // No minutes between its tries.
    RETRY_WAITS_MS.length = 0;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    process.env = env;
    RETRY_WAITS_MS.push(...waits);
    await rm(work, { recursive: true, force: true });
  });

  it('ends normally while a source is down, its copy kept', async () => {
    const kept = { 'vienna:wl': copy(daysAgo(3)) };
    store.manifest.mockResolvedValue(live(daysAgo(20)));
    store.copies.mockResolvedValue(kept);
    await expect(main([])).resolves.toBeUndefined();
    expect(store.saveCopies).toHaveBeenCalledWith(kept);
    expect(store.prune.mock.calls).toEqual([
      ['transit/feeds/', ['transit/feeds/vienna-wl.gtfs.zip']],
    ]);
    expect(store.saveManifest).not.toHaveBeenCalled();
  });

  it('fails once the source has been silent for too long', async () => {
    store.manifest.mockResolvedValue(live(daysAgo(20)));
    store.copies.mockResolvedValue({ 'vienna:wl': copy(daysAgo(8)) });
    await expect(main([])).rejects.toThrow(
      'no answer for vienna:wl for more than 7 days',
    );
  });

  it.each([
    [3, true],
    [8, false],
  ])(
    'leaves a live package of %i days alone while there is no copy, ending normally: %s',
    async (days, endsWell) => {
      store.manifest.mockResolvedValue(live(daysAgo(days)));
      store.copies.mockResolvedValue({});
      const result = main(['--force']);
      if (endsWell) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toThrow('for more than 7 days');
      expect(store.upload).not.toHaveBeenCalled();
      expect(store.saveManifest).not.toHaveBeenCalled();
    },
  );

  it('fails with nothing to serve and nothing to build from', async () => {
    store.manifest.mockResolvedValue(null);
    store.copies.mockResolvedValue({});
    await expect(main([])).rejects.toThrow('No copy of vienna:wl');
  });

  it('takes 1 to 60 days, 7 when unset', () => {
    const days = transitJobEnvSchema.shape.TRANSIT_STALE_DAYS;
    expect(days.parse(undefined)).toBe(7);
    expect(days.safeParse('0').success).toBe(false);
    expect(days.safeParse('61').success).toBe(false);
    expect(days.parse('60')).toBe(60);
  });
});
