import type { PlaceMapState } from '../../generated/prisma/client';
import { spotNoticeFor } from '../notifications/notification-planner';
import { photoBeatsCommons } from './place-covers.service';
import { mySpotOf } from './places.service';
import {
  editableFields,
  effectiveBar,
  isAlmostHot,
  shareWaitDays,
  stateAfterFlames,
  stateAfterTrial,
  stateWhenPublished,
  stateWord,
  DAY_MS,
} from './spot-rules';

describe('spot rules', () => {
  it('takes the lower of the bar a spot was made with and today’s', () => {
    expect(effectiveBar(null, 5)).toBe(5);
    expect(effectiveBar(3, 5)).toBe(3);
    expect(effectiveBar(8, 5)).toBe(5);
  });

  it.each<[PlaceMapState, number, number, PlaceMapState]>([
    ['spark', 4, 5, 'spark'],
    ['spark', 5, 5, 'hot'],
    ['off_map', 5, 5, 'hot'],
    ['off_map', 4, 5, 'off_map'],
    ['hot', 5, 5, 'hot'],
    ['hot', 4, 5, 'off_map'],
    ['private', 9, 5, 'private'],
    ['hidden', 9, 5, 'hidden'],
  ])('%s with %i flames at bar %i goes %s', (state, flames, bar, to) => {
    expect(stateAfterFlames(state, flames, bar)).toBe(to);
  });

  it('ends a new spot’s days hot at the bar, else off the map', () => {
    expect(stateAfterTrial(5, 5)).toBe('hot');
    expect(stateAfterTrial(4, 5)).toBe('off_map');
  });

  it('puts a spot on the map new, or hot at once with enough flames', () => {
    expect(stateWhenPublished(0, 5)).toBe('spark');
    expect(stateWhenPublished(5, 5)).toBe('hot');
  });

  it('is almost hot one flame below the bar, never at a bar of 1', () => {
    expect(isAlmostHot(4, 5)).toBe(true);
    expect(isAlmostHot(3, 5)).toBe(false);
    expect(isAlmostHot(0, 1)).toBe(false);
  });

  it("allows one spot in the account's first days, counted from signing up", () => {
    const joined = new Date('2026-11-01T00:00:00Z');
    const day = (n: number) => new Date(joined.getTime() + n * DAY_MS);
    // No spot yet: the first one goes at once.
    expect(shareWaitDays(null, joined, 7, joined)).toBeNull();
    // First spot on day 2: the days left until the account is a week old.
    expect(shareWaitDays(day(2), joined, 7, day(2))).toBe(5);
    expect(shareWaitDays(day(2), joined, 7, day(6.5))).toBe(1);
    expect(shareWaitDays(day(2), joined, 7, day(7))).toBeNull();
    // First spot on day 8: no wait at all.
    expect(shareWaitDays(day(8), joined, 7, day(8))).toBeNull();
    expect(shareWaitDays(day(0), joined, 0, day(0))).toBeNull();
  });

  it.each<[PlaceMapState, number, string]>([
    ['private', 0, 'private'],
    ['spark', 0, 'new'],
    ['spark', 1, 'noticed'],
    ['spark', 4, 'almost'],
    ['hot', 5, 'hot'],
    ['off_map', 2, 'off'],
    ['hidden', 9, 'hidden'],
  ])('calls %s with %i flames “%s” (bar 5)', (state, flames, word) => {
    expect(stateWord(state, flames, 5)).toBe(word);
  });

  it('lets a hot spot change only its description, a hidden one nothing', () => {
    expect(editableFields('spark')).toEqual([
      'name',
      'category',
      'description',
    ]);
    expect(editableFields('hot')).toEqual(['description']);
    expect(editableFields('hidden')).toEqual([]);
  });
});

describe('mySpotOf', () => {
  const place = {
    mapState: 'off_map' as PlaceMapState,
    popularity: 2,
    flames: 2,
    hotBar: null as number | null,
    retrialsUsed: 0,
    leftMapFrom: 'spark' as PlaceMapState | null,
    hiddenReason: null,
    sparkUntil: null as Date | null,
    createdAt: new Date('2026-11-20T00:00:00Z'),
  };
  const options = {
    bar: 5,
    maxRetrials: 1,
    appealStatus: null,
    tripTitle: null,
  };

  it('offers the one retry off the map, and says why it left', () => {
    expect(mySpotOf(place, options)).toMatchObject({
      state: 'off',
      isPublic: false,
      canPublish: true,
      canRetrial: true,
      offReason: 'trial_ended',
    });
    expect(
      mySpotOf({ ...place, retrialsUsed: 1, leftMapFrom: 'hot' }, options),
    ).toMatchObject({
      canPublish: false,
      canRetrial: false,
      offReason: 'lost_flames',
    });
  });

  it('shows the hidden reason and the appeal only while hidden', () => {
    expect(
      mySpotOf(
        { ...place, mapState: 'hidden', hiddenReason: 'spam' },
        { ...options, appealStatus: 'open' },
      ),
    ).toMatchObject({
      state: 'hidden',
      canPublish: false,
      hiddenReason: 'spam',
      appealStatus: 'open',
      editableFields: [],
    });
    expect(
      mySpotOf({ ...place, mapState: 'hot', hiddenReason: 'spam' }, options),
    ).toMatchObject({ isPublic: true, hiddenReason: null, offReason: null });
  });

  it('counts the days left only while new on the map, at least one', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const sparkUntil = new Date(now.getTime() + 8.5 * 24 * 60 * 60 * 1000);
    expect(
      mySpotOf(
        { ...place, mapState: 'spark', sparkUntil },
        { ...options, now, tripTitle: 'Me3' },
      ),
    ).toMatchObject({
      daysLeft: 9,
      madeAt: '2026-11-20T00:00:00.000Z',
      tripTitle: 'Me3',
    });
    expect(
      mySpotOf(
        {
          ...place,
          mapState: 'spark',
          sparkUntil: new Date(now.getTime() - 1),
        },
        { ...options, now },
      ).daysLeft,
    ).toBe(1);
    expect(mySpotOf({ ...place, sparkUntil }, options).daysLeft).toBeNull();
  });

  it('keeps the days running while private; once over, Public on needs the Retry', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const hidden = { ...place, mapState: 'private' as PlaceMapState };
    const left = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    expect(
      mySpotOf({ ...hidden, sparkUntil: left }, { ...options, now }),
    ).toMatchObject({ daysLeft: 7, canPublish: true, sharedBefore: true });
    const over = new Date(now.getTime() - 1);
    expect(
      mySpotOf({ ...hidden, sparkUntil: over }, { ...options, now }),
    ).toMatchObject({ daysLeft: 0, canPublish: true });
    expect(
      mySpotOf(
        { ...hidden, sparkUntil: over, retrialsUsed: 1 },
        { ...options, now },
      ),
    ).toMatchObject({ daysLeft: 0, canPublish: false });
    // At its bar it goes back hot without the Retry (Shahin, 2026-12-01: "Put back on public map").
    expect(
      mySpotOf(
        { ...hidden, sparkUntil: over, retrialsUsed: 1, flames: 5 },
        { ...options, now },
      ),
    ).toMatchObject({ canPublish: true });
    expect(
      mySpotOf(
        { ...hidden, sparkUntil: over, retrialsUsed: 1, flames: 3, hotBar: 3 },
        { ...options, now },
      ),
    ).toMatchObject({ canPublish: true });
    expect(mySpotOf(hidden, options)).toMatchObject({
      daysLeft: null,
      canPublish: true,
      sharedBefore: false,
    });
  });
});

describe('covers', () => {
  it('keeps the Commons image until one of people’s photos has a like', () => {
    expect(photoBeatsCommons(0, true)).toBe(false);
    expect(photoBeatsCommons(1, true)).toBe(true);
    expect(photoBeatsCommons(0, false)).toBe(true);
  });
});

describe('spot notices', () => {
  it.each<[string, string, boolean, string | null]>([
    ['private', 'spark', false, 'spot_on_map'],
    ['off_map', 'spark', true, null],
    ['spark', 'hot', false, 'spot_hot'],
    ['spark', 'off_map', false, 'spot_left_map'],
    ['hot', 'off_map', false, 'spot_left_map'],
    ['spark', 'hidden', false, 'spot_hidden'],
    ['hidden', 'hot', false, null],
    ['spark', 'private', false, null],
    ['hot', 'deleted', false, null],
  ])('%s → %s (retry %s) tells the maker %s', (from, to, retrial, type) => {
    expect(spotNoticeFor(from, to, retrial)).toBe(type);
  });
});
