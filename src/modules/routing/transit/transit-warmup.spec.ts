import { TRANSIT_REGIONS, regionFor } from './transit-regions';
import { warmUpPaths } from './transit-warmup';

describe('warmUpPaths', () => {
  it('goes from each town to the next and back to the first, tomorrow morning', () => {
    const towns = TRANSIT_REGIONS.austria!.warmUpTowns;
    const queries = warmUpPaths(
      ['austria'],
      new Date('2026-12-30T22:00:00Z'),
    ).map((path) => new URL(path, 'http://motis').searchParams);
    expect(queries).toHaveLength(towns.length);
    expect(queries[0]!.get('time')).toBe('2026-12-31T08:00:00.000Z');
    expect(queries[0]!.get('toPlace')).toBe(towns[1]!.join(','));
    expect(queries.at(-1)!.get('toPlace')).toBe(towns[0]!.join(','));
  });

  it('has towns inside every region, and skips a region without a recipe', () => {
    for (const [id, region] of Object.entries(TRANSIT_REGIONS)) {
      expect(region.warmUpTowns.length).toBeGreaterThan(1);
      for (const [lat, lng] of region.warmUpTowns) {
        expect(regionFor([id], { lat, lng })).toBe(region);
      }
    }
    expect(warmUpPaths(['atlantis'])).toEqual([]);
  });
});
