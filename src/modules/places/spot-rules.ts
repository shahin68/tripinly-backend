import type { PlaceMapState } from '../../generated/prisma/client';

/**
 * The rules of a custom spot's life on the public map (02-domain-rules.md,
 * "Custom spots on the map"), as plain functions so every transition is
 * unit-tested as a table. SpotStateService applies them.
 */

/**
 * States in which a spot is on Spotlight: new, approved (`public`) or hot (Two worlds, 2026-12-13). Listed in
 * search and on profiles, and its flames count. Trip maps show only the hot ones (`listedOn`).
 */
export const LISTED_STATES = [
  'spark',
  'hot',
  'public',
] as const satisfies PlaceMapState[];

/** A spot in a listed state: on the public map. */
export function isListed(state: string | null | undefined): boolean {
  return LISTED_STATES.some((listed) => listed === state);
}

/**
 * A place with comments of its own (a stop's comments stay on the stop): an OpenStreetMap place (Shahin, 2026-12-13:
 * "we should be able to comment on OSM locations too") or a custom spot on Spotlight. Its comments hide with it.
 */
export function hasPlaceComments(place: {
  source: string;
  osmType: string | null;
  mapState: string | null;
}): boolean {
  if (place.source === 'osm') return true;
  return (
    place.source === 'user' &&
    place.osmType === null &&
    isListed(place.mapState)
  );
}

/** The bar a spot needs: the lower of the bar it was made with and today's, so a change never makes it harder. */
export function effectiveBar(hotBar: number | null, todaysBar: number): number {
  return hotBar === null ? todaysBar : Math.min(hotBar, todaysBar);
}

/**
 * Where a flame change (or a bar change) takes a spot: at the bar it is hot (Two worlds: on trip maps too, approved or
 * not). Below it, a hot spot in its first days on Spotlight ([inDays]) is new again; after them it stays on Spotlight
 * when approved, else it is out, as at the end of its days (Two worlds, 2026-12-13: "hot stays, approved stays, the
 * rest fades"). Private, hidden and out spots don't move.
 */
export function stateAfterFlames(
  state: PlaceMapState,
  flames: number,
  bar: number,
  inDays: boolean,
  approved: boolean,
): PlaceMapState {
  if (state !== 'spark' && state !== 'hot' && state !== 'public') return state;
  if (flames >= bar) return 'hot';
  if (state === 'hot') return inDays ? 'spark' : approved ? 'public' : 'out';
  return state;
}

/** Day APP_SPOT_TRIAL_DAYS: hot stays, approved stays (public), the rest fades out of Spotlight (Two worlds, 2026-12-13). */
export function stateAfterTrial(
  flames: number,
  bar: number,
  approved: boolean,
): PlaceMapState {
  if (flames >= bar) return 'hot';
  return approved ? 'public' : 'out';
}

/** Where a spot goes when it is put on Spotlight: new for its days, or hot at once with enough flames. */
export function stateWhenPublished(flames: number, bar: number): PlaceMapState {
  return flames >= bar ? 'hot' : 'spark';
}

/** The Yes and No scores that decide "Is this spot real?" (APP_SPOT_VOTE_YES_SCORE, APP_SPOT_VOTE_NO_SCORE). */
export interface VoteBars {
  yes: number;
  no: number;
}

/** What the scores do to a spot not yet approved. */
export interface VoteOutcome {
  state: PlaceMapState;
  /** The Yes score was reached: approved for good (until a rename). */
  approve: boolean;
}

/**
 * "Is this spot real?" after a vote (Two worlds, 2026-12-13): the Yes score approves it (a new spot becomes an
 * approved one, a hot one stays hot); before that the No score takes it out of Spotlight, hot ones too. Otherwise it
 * stays as it is. Approval sticks, so an approved spot never gets here.
 */
export function stateAfterVotes(
  state: PlaceMapState,
  yes: number,
  no: number,
  bars: VoteBars,
): VoteOutcome {
  if (state !== 'spark' && state !== 'hot' && state !== 'public') {
    return { state, approve: false };
  }
  if (yes >= bars.yes) {
    return { state: state === 'spark' ? 'public' : state, approve: true };
  }
  if (no >= bars.no) return { state: 'out', approve: false };
  return { state, approve: false };
}

/**
 * A vote's weight when given: the higher of the weights the person has (trusted, Pro), never added up; everyone else 1
 * (Shahin, 2026-12-13).
 */
export function voteWeight(
  person: { trusted: boolean; pro: boolean },
  weights: { trusted: number; pro: number },
): number {
  return Math.max(
    1,
    person.trusted ? weights.trusted : 1,
    person.pro ? weights.pro : 1,
  );
}

/**
 * Who adds public photos to a place on Spotlight (Two worlds, 2026-12-13): anyone to an OSM place that isn't a brand
 * and to a spot that was ever hot or is a community spot ([photosOpen]); only trusted people to a brand place; only its
 * maker to a new or approved spot.
 */
export function canAddPublicPhoto(
  place: {
    isSpot: boolean;
    isBrand: boolean;
    makerId: string | null;
    photosOpen: boolean;
  },
  person: { id: string; trusted: boolean },
): boolean {
  if (place.isBrand) return person.trusted;
  if (!place.isSpot || place.photosOpen) return true;
  return place.makerId === person.id;
}

/** The maker's "getting hot" notice: one flame away from the bar. */
export function isAlmostHot(flames: number, bar: number): boolean {
  return bar > 1 && flames === bar - 1;
}

/**
 * A new account's first week (Shahin, 2026-11-30): one spot on the map in the
 * first `waitDays` days after signing up, then no wait. The days left until
 * the account is that old once its first spot is on the map (rounded up), or
 * null when they can share. The app shows the number, never a date.
 */
export function shareWaitDays(
  firstSpotOnMapAt: Date | null,
  registeredAt: Date,
  waitDays: number,
  now: Date,
): number | null {
  if (!firstSpotOnMapAt || waitDays === 0) return null;
  const left = registeredAt.getTime() + waitDays * DAY_MS - now.getTime();
  return left > 0 ? Math.ceil(left / DAY_MS) : null;
}

/** The word for a spot's state on its maker's profile (Two worlds: approved for an approved spot, out when it left Spotlight). */
export type SpotStateWord =
  | 'private'
  | 'new'
  | 'noticed'
  | 'almost'
  | 'hot'
  | 'approved'
  | 'out'
  | 'hidden';

export function stateWord(
  state: PlaceMapState,
  flames: number,
  bar: number,
): SpotStateWord {
  switch (state) {
    case 'private':
      return 'private';
    case 'hot':
      return 'hot';
    case 'public':
      return 'approved';
    case 'hidden':
      return 'hidden';
    case 'out':
      return 'out';
    case 'spark':
      if (isAlmostHot(flames, bar)) return 'almost';
      return flames > 0 ? 'noticed' : 'new';
  }
}

/**
 * Fields a maker may change in Edit spot (Two worlds, 2026-12-13): name, kind and description anytime while they own
 * it (a name or kind change on Spotlight asks "Is this spot real?" again); nothing while hidden. The place never moves.
 */
export type EditableField = 'name' | 'category' | 'description';

export function editableFields(state: PlaceMapState): EditableField[] {
  return state === 'hidden' ? [] : ['name', 'category', 'description'];
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
