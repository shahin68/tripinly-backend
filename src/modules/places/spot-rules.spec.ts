import type {
  PlaceMapState,
  SpotOutReason,
} from '../../generated/prisma/client';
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
  stateAfterVotes,
  stateWord,
  voteWeight,
  canAddPublicPhoto,
  DAY_MS,
} from './spot-rules';

describe('spot rules', () => {
  it('takes the lower of the bar a spot was made with and today’s', () => {
    expect(effectiveBar(null, 5)).toBe(5);
    expect(effectiveBar(3, 5)).toBe(3);
    expect(effectiveBar(8, 5)).toBe(5);
  });

  it.each<[PlaceMapState, number, number, boolean, boolean, PlaceMapState]>([
    ['spark', 4, 5, true, false, 'spark'],
    ['spark', 5, 5, true, false, 'hot'],
    // In its first days a hot spot below the bar is new again.
    ['hot', 4, 5, true, false, 'spark'],
    ['hot', 5, 5, true, false, 'hot'],
    // After them an approved one stays on Spotlight, the rest fades out (Two worlds, 2026-12-13).
    ['hot', 4, 5, false, true, 'public'],
    ['hot', 4, 5, false, false, 'out'],
    ['hot', 5, 5, false, false, 'hot'],
    ['public', 5, 5, false, true, 'hot'],
    ['public', 4, 5, false, true, 'public'],
    ['private', 9, 5, false, false, 'private'],
    ['hidden', 9, 5, false, false, 'hidden'],
    // Out never comes back, even with flames.
    ['out', 9, 5, false, false, 'out'],
  ])(
    '%s with %i flames at bar %i (in its days: %s approved: %s) goes %s',
    (state, flames, bar, inDays, approved, to) => {
      expect(stateAfterFlames(state, flames, bar, inDays, approved)).toBe(to);
    },
  );

  it('ends a new spot’s days hot at the bar, approved stays, the rest goes out', () => {
    expect(stateAfterTrial(5, 5, false)).toBe('hot');
    expect(stateAfterTrial(4, 5, true)).toBe('public');
    expect(stateAfterTrial(4, 5, false)).toBe('out');
  });

  const bars = { yes: 5, no: 5 };
  it.each<[PlaceMapState, number, number, PlaceMapState, boolean]>([
    ['spark', 4, 0, 'spark', false],
    // The Yes score approves: a new spot becomes approved, a hot one stays hot.
    ['spark', 5, 0, 'public', true],
    ['hot', 5, 0, 'hot', true],
    // The No score takes it out, hot ones too.
    ['spark', 0, 5, 'out', false],
    ['hot', 1, 6, 'out', false],
    // Yes wins when both are reached.
    ['spark', 5, 5, 'public', true],
    ['private', 9, 0, 'private', false],
    ['out', 9, 0, 'out', false],
  ])(
    '%s with yes %i and no %i goes %s (approved: %s)',
    (state, yes, no, to, approve) => {
      expect(stateAfterVotes(state, yes, no, bars)).toEqual({
        state: to,
        approve,
      });
    },
  );

  it('weighs a trusted vote over a Pro vote over anyone else', () => {
    const weights = { trusted: 3, pro: 2 };
    expect(voteWeight({ trusted: true, pro: true }, weights)).toBe(3);
    expect(voteWeight({ trusted: false, pro: true }, weights)).toBe(2);
    expect(voteWeight({ trusted: false, pro: false }, weights)).toBe(1);
  });

  it('gives someone trusted and Pro the higher weight, never both added', () => {
    expect(
      voteWeight({ trusted: true, pro: true }, { trusted: 2, pro: 4 }),
    ).toBe(4);
    expect(
      voteWeight({ trusted: true, pro: false }, { trusted: 2, pro: 4 }),
    ).toBe(2);
  });

  it('lets the right people add public photos', () => {
    const me = { id: 'me', trusted: false };
    const osm = {
      isSpot: false,
      isBrand: false,
      makerId: null,
      photosOpen: false,
    };
    expect(canAddPublicPhoto(osm, me)).toBe(true);
    expect(canAddPublicPhoto({ ...osm, isBrand: true }, me)).toBe(false);
    expect(
      canAddPublicPhoto({ ...osm, isBrand: true }, { ...me, trusted: true }),
    ).toBe(true);
    const spot = {
      isSpot: true,
      isBrand: false,
      makerId: 'maker',
      photosOpen: false,
    };
    expect(canAddPublicPhoto(spot, me)).toBe(false);
    expect(canAddPublicPhoto(spot, { ...me, id: 'maker' })).toBe(true);
    expect(canAddPublicPhoto({ ...spot, photosOpen: true }, me)).toBe(true);
    expect(
      canAddPublicPhoto({ ...spot, makerId: null, photosOpen: true }, me),
    ).toBe(true);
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
    ['public', 2, 'approved'],
    ['out', 0, 'out'],
    ['hidden', 9, 'hidden'],
  ])('calls %s with %i flames “%s” (bar 5)', (state, flames, word) => {
    expect(stateWord(state, flames, 5)).toBe(word);
  });

  it('lets the maker change everything but the place, a hidden spot nothing', () => {
    const all = ['name', 'category', 'description'];
    expect(editableFields('spark')).toEqual(all);
    expect(editableFields('hot')).toEqual(all);
    expect(editableFields('out')).toEqual(all);
    expect(editableFields('hidden')).toEqual([]);
  });
});

describe('mySpotOf', () => {
  const place = {
    mapState: 'public' as PlaceMapState,
    popularity: 2,
    flames: 2,
    hotBar: null as number | null,
    hiddenReason: null,
    sparkUntil: null as Date | null,
    createdAt: new Date('2026-11-20T00:00:00Z'),
    outReason: null as SpotOutReason | null,
    contributed: false,
  };
  const options = {
    bar: 5,
    appealStatus: null,
    tripTitle: null,
    myTripCount: 0,
  };

  it('calls an approved spot approved, on Spotlight', () => {
    expect(mySpotOf(place, options)).toMatchObject({
      state: 'approved',
      isPublic: true,
      canPublish: false,
      canDelete: true,
      canLeave: false,
      outReason: null,
    });
  });

  it('lets the maker only leave once others added to it', () => {
    expect(mySpotOf({ ...place, contributed: true }, options)).toMatchObject({
      canDelete: false,
      canLeave: true,
    });
    // A trip spot with others' content: no delete, nothing to leave yet.
    expect(
      mySpotOf({ ...place, mapState: 'private', contributed: true }, options),
    ).toMatchObject({ canDelete: false, canLeave: false, canPublish: true });
  });

  it('says why an out spot left Spotlight; it never comes back', () => {
    expect(
      mySpotOf(
        { ...place, mapState: 'out', outReason: 'votes', contributed: true },
        options,
      ),
    ).toMatchObject({
      state: 'out',
      isPublic: false,
      canPublish: false,
      canLeave: true,
      outReason: 'votes',
    });
    expect(
      mySpotOf({ ...place, outReason: 'faded' }, options).outReason,
    ).toBeNull();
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
    ).toMatchObject({ isPublic: true, hiddenReason: null });
  });

  it('counts the days left only while new on the map, at least one', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const sparkUntil = new Date(now.getTime() + 8.5 * 24 * 60 * 60 * 1000);
    expect(
      mySpotOf(
        { ...place, mapState: 'spark', sparkUntil },
        { ...options, now, tripTitle: 'Me3', myTripCount: 2 },
      ),
    ).toMatchObject({
      daysLeft: 9,
      madeAt: '2026-11-20T00:00:00.000Z',
      tripTitle: 'Me3',
      myTripCount: 2,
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

  it('keeps the days running while private; any private spot can go public again', () => {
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
  it.each<[string, string, string | undefined, string | null]>([
    ['private', 'spark', undefined, 'spot_on_map'],
    ['private', 'hot', undefined, 'spot_hot'],
    ['spark', 'hot', undefined, 'spot_hot'],
    // Approved by votes: no notice (Two worlds, 2026-12-13).
    ['spark', 'public', undefined, null],
    // Its days are over without approval or flames: it left Spotlight.
    ['spark', 'out', 'faded', 'spot_days_over'],
    ['hot', 'out', 'faded', 'spot_days_over'],
    // Voted out: votes send no notices.
    ['spark', 'out', 'votes', null],
    // A hot spot settling back after its days, approved: still on Spotlight, no notice.
    ['hot', 'public', undefined, null],
    ['public', 'hot', undefined, 'spot_hot'],
    // A hot spot new again in its first days.
    ['hot', 'spark', undefined, null],
    ['spark', 'hidden', undefined, 'spot_hidden'],
    ['hidden', 'hot', undefined, null],
    ['hot', 'deleted', undefined, null],
  ])('%s → %s (%s) tells the maker %s', (from, to, reason, type) => {
    expect(spotNoticeFor(from, to, reason)).toBe(type);
  });
});
