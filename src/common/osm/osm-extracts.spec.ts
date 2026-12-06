import {
  extractCopyKey,
  extractDate,
  extractUrls,
  fromFirstThatWorks,
  isCopyFresh,
  OSM_EXTRACT_FALLBACK_DEFAULT,
} from './osm-extracts';

describe('our copy of an extract', () => {
  const now = new Date('2026-12-08T03:00:00Z');
  const daysAgo = (days: number) =>
    new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  it('lives under the region path', () => {
    expect(extractCopyKey('europe/hungary')).toBe(
      'osm-extracts/europe/hungary-latest.osm.pbf',
    );
  });

  it('is used up to the age limit, and not a moment after', () => {
    expect(isCopyFresh(daysAgo(7), 7, now)).toBe(true);
    expect(isCopyFresh(new Date(daysAgo(7).getTime() - 1), 7, now)).toBe(false);
  });

  it('is never used when the limit is 0 or its date is unknown', () => {
    expect(isCopyFresh(now, 0, now)).toBe(false);
    expect(isCopyFresh(undefined, 7, now)).toBe(false);
  });

  it('reads the date of its OSM data, ignoring a broken one', () => {
    expect(extractDate('2026-11-30T21:14:03Z')).toEqual(
      new Date('2026-11-30T21:14:03Z'),
    );
    expect(extractDate('yesterday')).toBeNull();
    expect(extractDate(undefined)).toBeNull();
  });
});

describe('extractUrls', () => {
  it('asks Geofabrik first, then the mirror under the same path', () => {
    expect(
      extractUrls(
        'europe/austria',
        'https://download.geofabrik.de/',
        OSM_EXTRACT_FALLBACK_DEFAULT,
      ),
    ).toEqual([
      'https://download.geofabrik.de/europe/austria-latest.osm.pbf',
      'https://download.openstreetmap.fr/extracts/europe/austria-latest.osm.pbf',
    ]);
  });

  it('has only Geofabrik when the fallback is turned off', () => {
    expect(
      extractUrls('europe/hungary', 'https://download.geofabrik.de', ''),
    ).toEqual(['https://download.geofabrik.de/europe/hungary-latest.osm.pbf']);
  });
});

describe('fromFirstThatWorks', () => {
  it('stays with the first source when it works', async () => {
    const download = jest.fn(async (url: string) => url);
    const onFailover = jest.fn();

    await expect(
      fromFirstThatWorks(['a', 'b'], download, onFailover),
    ).resolves.toBe('a');
    expect(download).toHaveBeenCalledTimes(1);
    expect(onFailover).not.toHaveBeenCalled();
  });

  it('moves on to the mirror when Geofabrik refuses, telling why', async () => {
    const refused = new Error('fetch failed');
    const download = jest.fn(async (url: string, isLast: boolean) => {
      if (url === 'a') throw refused;
      return `${url} last=${isLast}`;
    });
    const onFailover = jest.fn();

    await expect(
      fromFirstThatWorks(['a', 'b'], download, onFailover),
    ).resolves.toBe('b last=true');
    expect(download).toHaveBeenNthCalledWith(1, 'a', false);
    expect(onFailover).toHaveBeenCalledWith('a', refused, 'b');
  });

  it('throws the last failure when every source fails', async () => {
    const download = jest.fn(async (url: string) => {
      throw new Error(`no ${url}`);
    });

    await expect(
      fromFirstThatWorks(['a', 'b'], download, jest.fn()),
    ).rejects.toThrow('no b');
  });
});
