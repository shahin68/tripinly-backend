import { AppException } from '../../common/errors/app.exception';
import {
  type ExploreCursor,
  type KindPosition,
  type Ranked,
  decodeExploreCursor,
  encodeExploreCursor,
  filtersHash,
  mixPage,
  nextPosition,
} from './explore-feed';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (n: number, value: number, tier = 0): Ranked => ({
  id: id(n),
  sort: tier * 1e9 + value,
  tier,
  value,
});
const ids = (page: { kind: string; item: Ranked }[]) =>
  page.map((entry) => `${entry.kind[0]}${Number(entry.item.id.slice(-4))}`);

describe('mixPage', () => {
  const base = { limit: 4, minPerKind: 2 };

  it('gives each kind its share, the rest to the best, ordered by count', () => {
    const trips = [item(1, 100), item(2, 50), item(3, 10), item(4, 0)];
    const spots = [item(11, 5), item(12, 1)];
    const mixed = mixPage({ ...base, trips, spots });
    expect(ids(mixed.page)).toEqual(['t1', 't2', 's11', 's12']);
    expect(mixed).toMatchObject({ usedTrips: 2, usedSpots: 2 });
  });

  it('compares likes and flames as plain counts, so the kinds mix by number', () => {
    const trips = [item(1, 30), item(2, 3)];
    const spots = [item(11, 28), item(12, 6)];
    const mixed = mixPage({ ...base, minPerKind: 0, trips, spots });
    expect(ids(mixed.page)).toEqual(['t1', 's11', 's12', 't2']);
  });

  it('lets equal counts take turns between the kinds', () => {
    const trips = [item(1, 0), item(2, 0), item(3, 0)];
    const spots = [item(11, 0), item(12, 0), item(13, 0)];
    const mixed = mixPage({ limit: 6, minPerKind: 2, trips, spots });
    expect(ids(mixed.page)).toEqual(['t1', 's11', 't2', 's12', 't3', 's13']);
  });

  it('fills the page with the other kind when one runs short', () => {
    const trips = [item(1, 100), item(2, 50), item(3, 10)];
    const mixed = mixPage({ ...base, trips, spots: [item(11, 1)] });
    expect(ids(mixed.page)).toEqual(['t1', 't2', 't3', 's11']);
  });

  it('keeps the share even when the other kind scores higher', () => {
    const trips = [item(1, 100), item(2, 90), item(3, 80), item(4, 70)];
    const spots = [item(11, 0), item(12, 0), item(13, 0)];
    const mixed = mixPage({ ...base, trips, spots });
    expect(ids(mixed.page)).toEqual(['t1', 't2', 's11', 's12']);
  });

  it('lets the name match win over the share with a search phrase', () => {
    const trips = [item(1, 0, 3), item(2, 100, 1)];
    const spots = [item(11, 5, 2), item(12, 5, 1)];
    const mixed = mixPage({ ...base, minPerKind: 0, trips, spots });
    expect(ids(mixed.page)).toEqual(['t1', 's11', 't2', 's12']);
  });

  it("keeps a kind's own order (Upcoming: soonest first, not most liked)", () => {
    const trips = [item(1, 0), item(2, 9), item(3, 4)];
    const mixed = mixPage({ ...base, trips, spots: null });
    expect(ids(mixed.page)).toEqual(['t1', 't2', 't3']);
  });

  it('gives nothing for a failed kind, which keeps its place', () => {
    const mixed = mixPage({ ...base, trips: null, spots: [item(11, 1)] });
    expect(ids(mixed.page)).toEqual(['s11']);
    expect(mixed.usedTrips).toBe(0);
  });

  it('walks a whole feed without skipping or doubling anything', () => {
    // A seeded pseudo-random feed: both lists sorted the way the queries sort them.
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const make = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) =>
        item(from + i, Math.floor(random() * 500)),
      ).sort((a, b) => b.sort - a.sort || b.id.localeCompare(a.id));
    const allTrips = make(1, 47);
    const allSpots = make(1001, 23);
    const after = (list: Ranked[], at: KindPosition) =>
      at === 'done'
        ? []
        : at === 'start'
          ? list
          : list.filter(
              (row) =>
                row.sort < at.sort || (row.sort === at.sort && row.id < at.id),
            );
    let trip: KindPosition = 'start';
    let spot: KindPosition = 'start';
    const seen: string[] = [];
    for (
      let page = 0;
      page < 20 && (trip !== 'done' || spot !== 'done');
      page++
    ) {
      const trips = after(allTrips, trip).slice(0, 7);
      const spots = after(allSpots, spot).slice(0, 7);
      const mixed = mixPage({
        trips,
        spots,
        limit: 6,
        minPerKind: 2,
      });
      seen.push(...mixed.page.map((entry) => entry.item.id));
      trip = nextPosition(trip, trips, mixed.usedTrips);
      spot = nextPosition(spot, spots, mixed.usedSpots);
    }
    expect(trip).toBe('done');
    expect(spot).toBe('done');
    expect(seen).toHaveLength(70);
    expect(new Set(seen).size).toBe(70);
  });
});

describe('nextPosition', () => {
  const rows = [item(1, 3), item(2, 2), item(3, 1)];

  it('moves to the last item used while there is more', () => {
    expect(nextPosition('start', rows, 2)).toEqual({ sort: 2, id: id(2) });
  });

  it('is done when every row was used, stays put when none was or the query failed', () => {
    expect(nextPosition('start', rows, 3)).toBe('done');
    expect(nextPosition('start', [], 0)).toBe('done');
    expect(nextPosition('start', rows, 0)).toBe('start');
    const at = { sort: 9, id: id(9) };
    expect(nextPosition(at, null, 0)).toBe(at);
  });
});

describe('explore cursor', () => {
  const filters = filtersHash({ kind: 'all', q: null });
  const cursor: ExploreCursor = {
    asOf: '2026-12-03T20:00:00.000Z',
    filters,
    trip: { sort: 12.5, id: id(1) },
    spot: 'done',
  };

  it('round-trips', () => {
    expect(decodeExploreCursor(encodeExploreCursor(cursor), filters)).toEqual(
      cursor,
    );
  });

  it('still reads a cursor from before plain counts, without its old scale', () => {
    const old = encodeExploreCursor({
      ...cursor,
      topTrip: 40,
      topSpot: 7,
    } as ExploreCursor);
    expect(decodeExploreCursor(old, filters)).toEqual(cursor);
  });

  it('refuses a broken cursor or one made for other filters', () => {
    const other = filtersHash({ kind: 'trips', q: null });
    expect(other).not.toBe(filters);
    for (const value of [
      'nope',
      encodeExploreCursor(cursor).slice(3),
      encodeExploreCursor({ ...cursor, filters: other }),
      encodeExploreCursor({ ...cursor, asOf: 'never' }),
      encodeExploreCursor({ ...cursor, trip: { sort: 1, id: 'x' } }),
    ]) {
      expect(() => decodeExploreCursor(value, filters)).toThrow(AppException);
    }
  });
});
