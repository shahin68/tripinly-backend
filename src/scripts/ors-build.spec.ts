import {
  type CountryMap,
  MAP_VERSION,
} from '../modules/routing/own-ors/own-ors-map';
import {
  assertGoodMap,
  inOrder,
  isWorthAnotherTry,
  pickTowns,
  STOPPED,
  tilesOf,
  townPairs,
  whyBuild,
} from './ors-build';

describe('ors builder', () => {
  beforeEach(() => jest.spyOn(process.stdout, 'write').mockReturnValue(true));
  afterEach(() => jest.restoreAllMocks());

  it('builds a first map, after a change and when it is old, nothing else', () => {
    const env = { OWN_ORS_STRIP_KM: 50, OWN_ORS_MAP_MAX_AGE_DAYS: 30 };
    const map: CountryMap = {
      country: 'europe/austria',
      map: 'a',
      sizeBytes: 1,
      builtAt: '2026-12-01T00:00:00Z',
      stripKm: 50,
      version: MAP_VERSION,
      border: [],
      towns: [],
    };
    const now = Date.parse('2026-12-30T00:00:00Z');
    expect(whyBuild(undefined, env, now)).toBe('no map yet');
    expect(whyBuild({ ...map, version: 'x' }, env, now)).toBe(
      'maps are made differently now',
    );
    expect(whyBuild({ ...map, stripKm: 20 }, env, now)).toBe(
      'the strip changed',
    );
    expect(whyBuild(map, env, now + 86_400_000)).toBe('the map is 30 days old');
    expect(whyBuild(map, env, now)).toBeNull();
  });

  it('goes on to the other countries when one fails, and comes back to it', () => {
    const failure = (country: string, at: string) => ({
      country,
      at: `${at}T02:00:00Z`,
      why: 'the mirror was down',
      settings: 's',
    });
    const failed = [failure('a', '2027-01-09'), failure('c', '2027-01-07')];
    expect(inOrder(['a', 'b', 'c', 'd'], failed)).toEqual(['b', 'd', 'c', 'a']);

    const env = { OWN_ORS_RETRY_DAYS: 3 };
    const now = Date.parse('2027-01-10T02:00:00Z');
    expect(isWorthAnotherTry(failed[0], 's', env, now)).toBe(false);
    expect(isWorthAnotherTry(failed[1], 's', env, now)).toBe(true);
    expect(isWorthAnotherTry(failed[0], 'more memory', env, now)).toBe(true);
    expect(
      isWorthAnotherTry({ ...failed[0], why: STOPPED }, 's', env, now),
    ).toBe(true);
  });

  it('names every height tile the map touches', () => {
    expect(
      tilesOf([
        [
          [-0.5, -0.2],
          [1.2, 0.3],
        ],
      ]),
    ).toEqual([
      'S01W001',
      'S01E000',
      'S01E001',
      'N00W001',
      'N00E000',
      'N00E001',
    ]);
  });

  it('tests between neighbouring towns from the whole file', () => {
    const opl = Array.from(
      { length: 10 },
      (_, i) => `n${i} v1 dV c1 t i1 u Tplace=town x1${i}.5 y-4.25`,
    ).join('\n');
    const towns = pickTowns(opl, 5);
    expect(towns.map(({ lng }) => lng)).toEqual([10.5, 12.5, 14.5, 16.5, 18.5]);
    expect(towns[0].lat).toBe(-4.25);
    expect(townPairs(towns)).toHaveLength(5);
    expect(townPairs(towns)[4]).toEqual([towns[4], towns[3]]);
    expect(townPairs(towns.slice(0, 1))).toEqual([]);
  });

  it('takes a closed town centre, not a map where one way of travel fails', async () => {
    const pairs = Array.from({ length: 5 }, () => [
      { lat: 48, lng: 16 },
      { lat: 48, lng: 17 },
    ]);
    const failing = (profile: string, times: number) => (path: string) =>
      path.includes(profile) && times-- > 0
        ? Promise.reject(new Error())
        : Promise.resolve();
    await assertGoodMap(
      'europe-austria',
      pairs,
      failing('europe-austria-driving-car', 1),
    );
    await expect(
      assertGoodMap(
        'europe-austria',
        pairs,
        failing('europe-austria-driving-car', 2),
      ),
    ).rejects.toThrow('too many driving-car routes');
    await expect(
      assertGoodMap('europe-austria', [], failing('', 0)),
    ).rejects.toThrow('No two towns');
  });
});
