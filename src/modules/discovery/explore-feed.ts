import { createHash } from 'node:crypto';
import { AppException } from '../../common/errors/app.exception';

/** The two lists Explore can mix. */
export type ExploreKind = 'trip' | 'spot';

/**
 * One ranked candidate of a kind. `sort` orders the kind's own list (higher
 * first, then the higher id) and is what its cursor continues after. `tier`
 * is the name match (3 exact, 2 starts with, 1 contains; 0 without a search
 * phrase) and `value` the frozen likes or flames: together they place it in the
 * mixed page. Every list is sorted so that a higher `sort` never has a lower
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
 * every score is counted at, each kind's position (the last item a page USED,
 * never the last one fetched, so nothing is skipped), each kind's top value
 * for scaling, and a hash of the filters so a cursor can't continue another
 * list.
 */
export interface ExploreCursor {
  asOf: string;
  filters: string;
  trip?: KindPosition;
  spot?: KindPosition;
  /** Each kind's top value on the first page it answered: its 0-1 scale. */
  topTrip?: number;
  topSpot?: number;
}

export interface MixInput {
  /** The kind's candidates in its own order, null when its query failed. */
  trips: Ranked[] | null;
  spots: Ranked[] | null;
  limit: number;
  /** Each kind gets this many places on a page while it has them (O6); 0 with a search phrase. */
  minPerKind: number;
  topTrip: number;
  topSpot: number;
}

export interface Mixed {
  page: { kind: ExploreKind; item: Ranked }[];
  /** How many of each list the page used, from its top. */
  usedTrips: number;
  usedSpots: number;
}

/** A value on its kind's 0-1 scale (log, so one viral trip doesn't flatten the rest). */
export function scaled(value: number, top: number): number {
  if (top <= 0) return value > 0 ? 1 : 0;
  return Math.min(1, Math.log1p(Math.max(0, value)) / Math.log1p(top));
}

/**
 * Builds one page from the two ranked lists (O6, Shahin 2026-12-03): each kind
 * gets `minPerKind` places while it has items, the rest go to the best of
 * either, and the page is ordered by name match, then scaled likes. Items are
 * only ever taken from the top of each list, so the next page continues right
 * after the last one used and nothing is skipped or doubled. A failed list
 * (null) gives nothing and keeps its place.
 */
export function mixPage(input: MixInput): Mixed {
  const trips = input.trips ?? [];
  const spots = input.spots ?? [];
  const key = (kind: ExploreKind, item: Ranked) => ({
    tier: item.tier,
    score: scaled(item.value, kind === 'trip' ? input.topTrip : input.topSpot),
  });
  const better = (a: Ranked, b: Ranked) => {
    const ka = key('trip', a);
    const kb = key('spot', b);
    return ka.tier !== kb.tier ? ka.tier > kb.tier : ka.score >= kb.score;
  };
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
    else takeTrip = better(trips[t], spots[s]);
    if (takeTrip) t++;
    else s++;
  }
  // Merged back by (name match, scaled likes), each kind keeping its own order
  // (Upcoming lists trips soonest first, not by likes).
  const merged: Mixed['page'] = [];
  let i = 0;
  let j = 0;
  while (i < t || j < s) {
    if (j >= s || (i < t && better(trips[i], spots[j]))) {
      merged.push({ kind: 'trip', item: trips[i++] });
    } else {
      merged.push({ kind: 'spot', item: spots[j++] });
    }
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

function isTop(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0)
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
      isPosition(parsed.spot) &&
      isTop(parsed.topTrip) &&
      isTop(parsed.topSpot)
    ) {
      return parsed as ExploreCursor;
    }
  } catch {
    // fall through
  }
  throw AppException.validation({ cursor: ['invalidCursor'] });
}
