import {
  extractUrls,
  fromFirstThatWorks,
  OSM_EXTRACT_FALLBACK_DEFAULT,
} from './osm-extracts';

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

  it("tries the mirror's own name for the UK last", () => {
    expect(
      extractUrls(
        'europe/great-britain',
        'https://download.geofabrik.de',
        OSM_EXTRACT_FALLBACK_DEFAULT,
      ),
    ).toEqual([
      'https://download.geofabrik.de/europe/great-britain-latest.osm.pbf',
      'https://download.openstreetmap.fr/extracts/europe/great-britain-latest.osm.pbf',
      'https://download.openstreetmap.fr/extracts/europe/united_kingdom-latest.osm.pbf',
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
