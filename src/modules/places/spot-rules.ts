import type { PlaceMapState } from '../../generated/prisma/client';

/**
 * The rules of a custom spot's life on the public map (02-domain-rules.md,
 * "Custom spots on the map"), as plain functions so every transition is
 * unit-tested as a table. SpotStateService applies them.
 */

/** States in which a spot is listed: on the map, in search and on profiles. */
export const LISTED_STATES = [
  'spark',
  'hot',
] as const satisfies PlaceMapState[];

/** States in which a spot's flames count (and it can come back), wherever its stops are. */
export const COUNTED_STATES = [
  'spark',
  'hot',
  'off_map',
] as const satisfies PlaceMapState[];

/** The bar a spot needs: the lower of the bar it was made with and today's, so a change never makes it harder. */
export function effectiveBar(hotBar: number | null, todaysBar: number): number {
  return hotBar === null ? todaysBar : Math.min(hotBar, todaysBar);
}

/**
 * Where a flame change (or a bar change) takes a spot (Shahin, 2026-12-04): at
 * the bar it is hot; below it, a spot in its first days on the map
 * ([inDays]) stays on as new, and after them it leaves the map, coming back
 * on its own once it has the flames again. Private and hidden spots don't
 * move.
 */
export function stateAfterFlames(
  state: PlaceMapState,
  flames: number,
  bar: number,
  inDays: boolean,
): PlaceMapState {
  if (state !== 'spark' && state !== 'hot' && state !== 'off_map') return state;
  if (flames >= bar) return 'hot';
  if (state === 'hot') return inDays ? 'spark' : 'off_map';
  return state;
}

/** Where a new spot goes when its days are over. */
export function stateAfterTrial(flames: number, bar: number): PlaceMapState {
  return flames >= bar ? 'hot' : 'off_map';
}

/** Where a spot goes when it is put on the map (first time or again) while it has days left: new, or hot at once with enough flames. */
export function stateWhenPublished(flames: number, bar: number): PlaceMapState {
  return flames >= bar ? 'hot' : 'spark';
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

/** The word for a spot's state on its maker's profile. */
export type SpotStateWord =
  'private' | 'new' | 'noticed' | 'almost' | 'hot' | 'off' | 'hidden';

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
    case 'off_map':
      return 'off';
    case 'hidden':
      return 'hidden';
    case 'spark':
      if (isAlmostHot(flames, bar)) return 'almost';
      return flames > 0 ? 'noticed' : 'new';
  }
}

/** Fields a maker may change in Edit spot: everything while private, new or off the map; once hot only the description. */
export type EditableField = 'name' | 'category' | 'description';

export function editableFields(state: PlaceMapState): EditableField[] {
  switch (state) {
    case 'private':
    case 'spark':
    case 'off_map':
      return ['name', 'category', 'description'];
    case 'hot':
      return ['description'];
    case 'hidden':
      return [];
  }
}

export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
