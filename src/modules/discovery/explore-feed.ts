import { createHash } from 'node:crypto';
import { AppException } from '../../common/errors/app.exception';

/** The two lists Explore can mix. */
export type ExploreKind = 'trip' | 'spot';

/**
 * One ranked candidate of a kind. `sort` orders the kind's own list (higher
 * first, then the higher id) and is what its cursor continues after. `tier`
 * is the search score (name match, fame, likes or flames: search-ranking.ts; 0
 * without a search phrase) and `value` the frozen likes or flames: together they
 * place it in the mixed page. Every list is sorted so that a higher `sort` never has a lower
 * (tier, value).
 */
export interface Ranked {
  id: string;
  sort: number;
  tier: number;
  value: number;
}

/** Where a kind's list stands: not started, after an item, or used up. */
export type KindPosition = { sort: number; id: string } | 'start' | 'done';

/**
 * The cursor for the whole scroll (R1, Shahin 2026-12-03): the frozen time
 * every count is taken at, each kind's position (the last item a page USED,
 * never the last one fetched, so nothing is skipped), and a hash of the
 * filters so a cursor can't continue another list.
 */
export interface ExploreCursor {
  asOf: string;
  filters: string;
  trip?: KindPosition;
  spot?: KindPosition;
}

export interface MixInput {
  /** The kind's candidates in its own order, null when its query failed. */
  trips: Ranked[] | null;
  spots: Ranked[] | null;
  limit: number;
  /** Each kind gets this many places on a page while it has them (O6), with a search phrase too. */
  minPerKind: number;
}

export interface Mixed {
  page: { kind: ExploreKind; item: Ranked }[];
  /** How many of each list the page used, from its top. */
  usedTrips: number;
  usedSpots: number;
}

/**
 * Builds one page from the two ranked lists (O6, Shahin 2026-12-03): each kind
 * gets `minPerKind` places while it has items, the rest go to the best of
 * either. The page is ordered by search score, then the plain count, likes and
 * flames alike (Shahin 2026-12-03: "it doesn't matter if it's likes or
 * flames"), so a trip with 30 likes sits next to a spot with 28 flames; equal
 * counts take turns between the kinds, so even zeros come out mixed. Items are
 * only ever taken from the top of each list, so the next page continues right
 * after the last one used and nothing is skipped or doubled. A failed list
 * (null) gives nothing and keeps its place.
 */
export function mixPage(input: MixInput): Mixed {
  const trips = input.trips ?? [];
  const spots = input.spots ?? [];
  let lastWasTrip = false;
  /** The trip goes first: a better search score, a higher count, or its turn on a tie. */
  const tripFirst = (trip: Ranked, spot: Ranked) =>
    trip.tier !== spot.tier
      ? trip.tier > spot.tier
      : trip.value !== spot.value
        ? trip.value > spot.value
        : !lastWasTrip;
  const wantTrips = Math.min(input.minPerKind, trips.length);
  const wantSpots = Math.min(input.minPerKind, spots.length);
  let t = 0;
  let s = 0;
  while (t + s < input.limit && (t < trips.length || s < spots.length)) {
    const left = input.limit - t - s;
    const tripsOwed = Math.max(0, wantTrips - t);
    const spotsOwed = Math.max(0, wantSpots - s);
    let takeTrip: boolean;
    if (t >= trips.length) takeTrip = false;
    else if (s >= spots.length) takeTrip = true;
    else if (left <= spotsOwed) takeTrip = false;
    else if (left <= tripsOwed) takeTrip = true;
    else takeTrip = tripFirst(trips[t], spots[s]);
    lastWasTrip = takeTrip;
    if (takeTrip) t++;
    else s++;
  }
  // Merged back by (search score, count), each kind keeping its own order
  // (Upcoming lists trips soonest first, not by likes).
  const merged: Mixed['page'] = [];
  let i = 0;
  let j = 0;
  lastWasTrip = false;
  while (i < t || j < s) {
    lastWasTrip = j >= s || (i < t && tripFirst(trips[i], spots[j]));
    if (lastWasTrip) merged.push({ kind: 'trip', item: trips[i++] });
    else merged.push({ kind: 'spot', item: spots[j++] });
  }
  return { page: merged, usedTrips: t, usedSpots: s };
}

/**
 * Where a kind stands after a page. Each query asks for one more than a page,
 * so rows beyond the used ones mean there is more: the position moves to the
 * last used item. All rows used means the list is done. A failed query (null)
 * keeps its position, so the kind joins again on a later page.
 */
export function nextPosition(
  before: KindPosition,
  rows: Ranked[] | null,
  used: number,
): KindPosition {
  if (rows === null) return before;
  if (rows.length <= used) return 'done';
  if (used === 0) return before;
  const last = rows[used - 1];
  return { sort: last.sort, id: last.id };
}

/** A short hash of the filters a cursor belongs to. */
export function filtersHash(filters: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(filters))
    .digest('base64url')
    .slice(0, 16);
}

export function encodeExploreCursor(cursor: ExploreCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPosition(value: unknown): value is KindPosition | undefined {
  if (value === undefined || value === 'start' || value === 'done') return true;
  if (typeof value !== 'object' || value === null) return false;
  const { sort, id } = value as { sort?: unknown; id?: unknown };
  return (
    typeof sort === 'number' &&
    Number.isFinite(sort) &&
    typeof id === 'string' &&
    UUID.test(id)
  );
}

/**
 * Reads a cursor sent back by the app. A broken one, or one made for other
 * filters, is a 400 (`fields.cursor = ["invalidCursor"]`), never a wrong page.
 */
export function decodeExploreCursor(
  value: string,
  filters: string,
): ExploreCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, 'base64url').toString(),
    ) as Partial<ExploreCursor>;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.asOf === 'string' &&
      !Number.isNaN(Date.parse(parsed.asOf)) &&
      parsed.filters === filters &&
      isPosition(parsed.trip) &&
      isPosition(parsed.spot)
    ) {
      return {
        asOf: parsed.asOf,
        filters: parsed.filters,
        trip: parsed.trip,
        spot: parsed.spot,
      };
    }
  } catch {
    // fall through
  }
  throw AppException.validation({ cursor: ['invalidCursor'] });
}
