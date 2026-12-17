import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import { i18nModule } from '../../common/i18n/i18n.config';
import { PlaceCoversService } from '../places/place-covers.service';
import { StorageService } from '../../common/storage/storage.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { Notification } from '../../generated/prisma/client';
import {
  NotificationRenderer,
  type RenderContext,
  resolveLanguage,
} from './notification-renderer';
import { excerpt } from './notification-types';

const TRIP = '11111111-1111-4111-8111-111111111111';
const OTHER_TRIP = '22222222-2222-4222-8222-222222222222';
const MARKER = '33333333-3333-4333-8333-333333333333';
const JONAS = '44444444-4444-4444-8444-444444444444';

function row(overrides: Partial<Notification>): Notification {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    recipientId: '66666666-6666-4666-8666-666666666666',
    type: 'added_to_trip',
    actorId: JONAS,
    tripId: TRIP,
    placeId: null,
    markerId: null,
    payload: {},
    groupKey: null,
    count: 1,
    readAt: null,
    pushedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('NotificationRenderer', () => {
  let renderer: NotificationRenderer;
  const context: RenderContext = {
    actors: new Map([
      [
        JONAS,
        {
          id: JONAS,
          username: 'jonas',
          displayName: 'Jonas',
          avatarPhotoId: null,
          avatarThumbUrl: null,
          trusted: false,
        },
      ],
    ]),
    trips: new Map([
      [TRIP, { id: TRIP, title: 'Vienna', visibility: 'private' }],
    ]),
    spots: new Map(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [i18nModule],
      providers: [
        NotificationRenderer,
        { provide: PrismaService, useValue: {} },
        { provide: StorageService, useValue: {} },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => ({ APP_SPOT_TRIAL_DAYS: 14 })[key],
          },
        },
        { provide: PlaceCoversService, useValue: {} },
      ],
    }).compile();
    await moduleRef.init();
    renderer = new NotificationRenderer(
      moduleRef.get(I18nService),
      moduleRef.get(PrismaService),
      moduleRef.get(StorageService),
      moduleRef.get(ConfigService),
      moduleRef.get(PlaceCoversService),
    );
  });

  it('summarizes collaborator changes', () => {
    const places = row({
      type: 'trip_changed_by_collaborator',
      count: 3,
      payload: { actorIds: [JONAS], kinds: { place_added: 3 } },
    });
    expect(renderer.text(places, context, 'en')).toEqual({
      title: 'Changes in Vienna',
      body: 'Jonas added 3 places',
    });
    expect(renderer.text({ ...places, count: 1 }, context, 'de').body).toBe(
      'Jonas hat einen Ort hinzugefügt',
    );
    const mixed = row({
      type: 'trip_changed_by_collaborator',
      count: 2,
      payload: { actorIds: [JONAS], kinds: { place_added: 1, day_added: 1 } },
    });
    expect(renderer.text(mixed, context, 'hu').body).toBe(
      'Jonas 2 módosítást végzett',
    );
  });

  it('says what public means when added to a public trip, and when a trip goes public', () => {
    const publicTrip = {
      ...context,
      trips: new Map([
        [TRIP, { id: TRIP, title: 'Vienna', visibility: 'public' }],
      ]),
    };
    const added = row({ type: 'added_to_trip' });
    expect(renderer.text(added, context, 'en').body).toBe(
      'Open it to plan together.',
    );
    expect(renderer.text(added, publicTrip, 'en').body).toBe(
      "It's a public trip, so others can see your activity.",
    );
    // Accepted into a public trip: the accept says it (Shahin, 2026-12-06).
    const accepted = row({ type: 'join_accepted' });
    expect(renderer.text(accepted, publicTrip, 'en').body).toBe(
      "You're in Vienna now. It's a public trip, so others can see your activity.",
    );
    const madePublic = row({ type: 'trip_made_public' });
    expect(renderer.text(madePublic, publicTrip, 'en')).toEqual({
      title: 'Vienna is public now',
      body: 'Jonas made it public. Anyone on Tripinly can see it and its plans now.',
    });
    expect(renderer.deepLink(madePublic, publicTrip)).toBe(
      `tripinly://trips/${TRIP}`,
    );
    // No ":" in these notes, in any language (Shahin, 2026-12-03).
    for (const lang of ['en', 'de', 'hu']) {
      expect(renderer.text(madePublic, publicTrip, lang).body).not.toContain(
        ':',
      );
      expect(renderer.text(added, publicTrip, lang).body).not.toContain(':');
      expect(renderer.text(accepted, publicTrip, lang).body).not.toContain(':');
    }
  });

  it('keeps the old wording for likes from before 2026-11-01', () => {
    const one = row({
      type: 'likes_grouped',
      payload: { likerIds: [JONAS], tripIds: [TRIP] },
    });
    expect(renderer.text(one, context, 'en').body).toBe(
      'Jonas liked your post in Vienna',
    );
    expect(renderer.deepLink(one, context)).toBe(`tripinly://trips/${TRIP}`);
    const many = row({
      type: 'likes_grouped',
      tripId: null,
      count: 12,
      payload: { likerIds: [JONAS], tripIds: [TRIP, OTHER_TRIP] },
    });
    expect(renderer.text(many, context, 'en').body).toBe(
      '12 people liked your posts',
    );
    expect(renderer.deepLink(many, context)).toBe('tripinly://notifications');
  });

  it('falls back when the actor account is gone and links comments to the marker', () => {
    const comment = row({
      type: 'comment_on_marker',
      actorId: null,
      markerId: MARKER,
      payload: { commentId: 'c', markerName: 'Albertina', excerpt: 'Nice' },
    });
    expect(renderer.text(comment, context, 'de')).toEqual({
      title: 'Jemand hat Albertina kommentiert',
      body: 'Nice',
    });
    expect(renderer.deepLink(comment, context)).toBe(
      `tripinly://markers/${MARKER}/comments`,
    );
  });

  it('names the people of a group and opens what it is about', () => {
    const anna = '77777777-7777-4777-8777-777777777777';
    const mia = '88888888-8888-4888-8888-888888888888';
    const people: RenderContext = {
      ...context,
      actors: new Map([
        ...context.actors,
        [
          anna,
          {
            id: anna,
            username: 'anna',
            displayName: 'Anna',
            avatarPhotoId: null,
            avatarThumbUrl: null,
            trusted: false,
          },
        ],
        [
          mia,
          {
            id: mia,
            username: 'mia',
            displayName: 'Mia',
            avatarPhotoId: null,
            avatarThumbUrl: null,
            trusted: false,
          },
        ],
      ]),
    };
    const comments = (actorIds: string[], count: number) =>
      row({
        type: 'comment_on_marker',
        markerId: MARKER,
        groupKey: 'comments:m:r',
        count,
        payload: {
          commentId: 'c3',
          markerName: 'Prater',
          excerpt: 'see you at 9',
          actorIds,
        },
      });
    expect(renderer.text(comments([JONAS], 1), people, 'en').title).toBe(
      'Jonas commented on Prater',
    );
    expect(renderer.text(comments([JONAS], 3), people, 'en').title).toBe(
      'Jonas commented 3 times on Prater',
    );
    expect(renderer.text(comments([JONAS, anna], 3), people, 'en').title).toBe(
      'Jonas and Anna commented on Prater',
    );
    expect(
      renderer.text(comments([JONAS, anna, mia], 5), people, 'en').title,
    ).toBe('Jonas and 2 others commented on Prater');

    const follows = row({
      type: 'followed',
      tripId: null,
      groupKey: 'follows:r',
      count: 2,
      payload: { actorIds: [JONAS, anna] },
    });
    expect(renderer.text(follows, people, 'en').title).toBe(
      'Jonas and Anna followed you',
    );
    expect(renderer.deepLink(follows, people)).toBe('tripinly://me/followers');
    const follow = row({
      type: 'followed',
      tripId: null,
      groupKey: 'follows:r',
      payload: { actorIds: [JONAS] },
    });
    expect(renderer.deepLink(follow, people)).toBe('tripinly://users/jonas');

    const saves = row({
      type: 'trip_saved',
      groupKey: 'saves:t:r',
      count: 4,
      payload: { actorIds: [JONAS, anna, mia] },
    });
    expect(renderer.text(saves, people, 'de').title).toBe(
      'Jonas und 2 weitere haben deine Reise gespeichert',
    );
    expect(renderer.deepLink(saves, people)).toBe(`tripinly://trips/${TRIP}`);
  });

  it('says what was liked and opens its stop', () => {
    const trip = row({
      type: 'likes_grouped',
      payload: { likerIds: [JONAS], tripIds: [TRIP], targetType: 'trip' },
    });
    expect(renderer.text(trip, context, 'en')).toEqual({
      title: 'Jonas liked your trip',
      body: 'Vienna',
    });
    expect(renderer.deepLink(trip, context)).toBe(`tripinly://trips/${TRIP}`);
    const photo = row({
      type: 'likes_grouped',
      markerId: MARKER,
      payload: {
        likerIds: [JONAS],
        tripIds: [TRIP],
        targetType: 'photo',
        markerName: 'Albertina',
      },
    });
    expect(renderer.text(photo, context, 'en')).toEqual({
      title: 'Jonas liked your photo',
      body: 'Albertina · Vienna',
    });
    expect(renderer.deepLink(photo, context)).toBe(
      `tripinly://markers/${MARKER}`,
    );
    const comment = row({
      type: 'likes_grouped',
      markerId: MARKER,
      payload: {
        likerIds: [JONAS],
        tripIds: [TRIP],
        targetType: 'comment',
        markerName: 'Albertina',
        excerpt: 'you coming?',
      },
    });
    expect(renderer.text(comment, context, 'de')).toEqual({
      title: 'Jonas gefällt dein Kommentar',
      body: '„you coming?“ zu Albertina',
    });
  });

  it('opens a profile for follows and the members sheet for join requests', () => {
    const followed = row({ type: 'followed', tripId: null });
    expect(renderer.text(followed, context, 'en')).toEqual({
      title: 'Jonas followed you',
      body: 'Follow back to become friends.',
    });
    expect(renderer.deepLink(followed, context)).toBe('tripinly://users/jonas');
    const friends = row({ type: 'became_friends', tripId: null });
    expect(renderer.text(friends, context, 'hu').title).toBe(
      'Jonas és te mostantól barátok vagytok',
    );
    expect(renderer.deepLink({ ...friends, actorId: null }, context)).toBe(
      'tripinly://notifications',
    );
    const request = row({ type: 'join_requested' });
    expect(renderer.text(request, context, 'en').title).toBe(
      'Jonas wants to join Vienna',
    );
    expect(renderer.deepLink(request, context)).toBe(
      `tripinly://trips/${TRIP}/members`,
    );
    const accepted = row({ type: 'join_accepted' });
    expect(renderer.text(accepted, context, 'en')).toEqual({
      title: 'Jonas accepted your request',
      body: "You're in Vienna now.",
    });
  });

  it('says what a paused star was paused by and opens it, where its Appeal is', () => {
    const paused = (payload: object) =>
      row({
        type: 'trust_star',
        actorId: JONAS,
        tripId: null,
        payload: { change: 'paused', ...payload },
      });
    const spot = paused({ placeId: 'p', placeName: 'Benchie' });
    expect(renderer.text(spot, context, 'en')).toEqual({
      title: 'Your trusted star is paused',
      body: 'Benchie was reported and hidden. Your star comes back with time. Appeal to get it back sooner.',
    });
    expect(renderer.deepLink(spot, context)).toBe('tripinly://places/p');
    const photo = paused({ photoId: 'ph' });
    expect(renderer.text(photo, context, 'en').body).toBe(
      'One of your photos was reported and hidden. Your star comes back with time. Appeal to get it back sooner.',
    );
    expect(renderer.deepLink(photo, context)).toBe('tripinly://me/photos/ph');
    const trip = paused({ tripId: 't', tripTitle: 'Vienna' });
    expect(renderer.text(trip, context, 'en').body).toBe(
      'Vienna was reported and hidden. Your star comes back with time. Appeal to get it back sooner.',
    );
    expect(renderer.deepLink(trip, context)).toBe('tripinly://trips/t');
    const stop = paused({ markerId: 'm', stopName: 'Gelato', tripId: 't' });
    expect(renderer.text(stop, context, 'en').body).toBe(
      'Gelato was reported and hidden. Your star comes back with time. Appeal to get it back sooner.',
    );
    expect(renderer.deepLink(stop, context)).toBe('tripinly://markers/m');
    // An admin's strike on the account itself: no item, the star screen.
    const account = paused({});
    expect(renderer.text(account, context, 'en').body).toBe(
      'Your star comes back with time.',
    );
    expect(renderer.deepLink(account, context)).toBe('tripinly://me/star');
    // Earned and back open the star screen too (Shahin 2026-12-13).
    for (const change of ['earned', 'back']) {
      expect(
        renderer.deepLink(
          row({
            type: 'trust_star',
            actorId: JONAS,
            tripId: null,
            payload: { change },
          }),
          context,
        ),
      ).toBe('tripinly://me/star');
    }
    const appeal = (status: string) =>
      row({
        type: 'appeal_decided',
        actorId: null,
        tripId: null,
        payload: {
          appealId: 'a',
          targetType: 'trip',
          targetId: 't',
          status,
          tripTitle: 'Vienna',
        },
      });
    expect(renderer.text(appeal('restored'), context, 'en').body).toBe(
      'Vienna is back.',
    );
    expect(renderer.text(appeal('upheld'), context, 'en').body).toBe(
      'Vienna stays hidden.',
    );
    expect(renderer.deepLink(appeal('restored'), context)).toBe(
      'tripinly://trips/t',
    );
    expect(renderer.text(spot, context, 'de').body).toBe(
      'Benchie wurde gemeldet und ausgeblendet. Dein Stern kommt mit der Zeit zurück. Mit einem Einspruch geht es schneller.',
    );
  });

  it('tells me my photo, trip or stop was hidden and opens it, where its Appeal is', () => {
    const hidden = (payload: object) =>
      row({
        type: 'content_hidden',
        actorId: null,
        tripId: null,
        payload: { reason: 'spam', ...payload },
      });
    const photo = hidden({ targetType: 'photo', targetId: 'ph' });
    expect(renderer.text(photo, context, 'en')).toEqual({
      title: 'Your photo was hidden after reports',
      body: 'Open it to see why and appeal.',
    });
    expect(renderer.deepLink(photo, context)).toBe('tripinly://me/photos/ph');
    const trip = hidden({ targetType: 'trip', targetId: 't', name: 'Vienna' });
    expect(renderer.text(trip, context, 'en')).toEqual({
      title: 'Your trip was hidden after reports',
      body: 'Vienna. Open it to see why and appeal.',
    });
    expect(renderer.deepLink(trip, context)).toBe('tripinly://trips/t');
    const stop = hidden({
      targetType: 'marker',
      targetId: 'm',
      name: 'Gelato',
    });
    expect(renderer.text(stop, context, 'en')).toEqual({
      title: 'Your stop was hidden after reports',
      body: 'Gelato. Open it to see why and appeal.',
    });
    expect(renderer.deepLink(stop, context)).toBe('tripinly://markers/m');
    for (const lang of ['de', 'hu']) {
      for (const item of [photo, trip, stop]) {
        const text = renderer.text(item, context, lang);
        expect(text.title).not.toContain('content_hidden');
        expect(text.body).not.toContain('content_hidden');
        expect(text.title).not.toBe(renderer.text(item, context, 'en').title);
      }
    }
  });

  it('tells a spot creator their spot is getting hot', () => {
    const hot = row({
      type: 'place_hot',
      actorId: null,
      markerId: MARKER,
      payload: { placeId: 'p', placeName: 'DC Flats', milestone: 25 },
    });
    expect(renderer.text(hot, context, 'en')).toEqual({
      title: 'DC Flats is getting hot',
      body: '25 people marked your spot hot. Nice find!',
    });
    // The spot's own map, with or without a stop of the creator's there.
    expect(renderer.deepLink(hot, context)).toBe('tripinly://places/p');
    expect(
      renderer.deepLink({ ...hot, markerId: null, tripId: null }, context),
    ).toBe('tripinly://places/p');
  });

  it("tells a spot's maker how their spot does on the map, in every language", () => {
    const spot = (type: Notification['type'], payload: object) =>
      row({
        type,
        actorId: null,
        tripId: null,
        payload: { placeId: 'p', placeName: 'Benchie', ...payload },
      });
    expect(renderer.text(spot('spot_almost_hot', {}), context, 'en')).toEqual({
      title: 'Your spot is getting hot',
      body: 'Benchie is one flame away from being a hot spot.',
    });
    expect(renderer.text(spot('spot_on_map', {}), context, 'en')).toEqual({
      title: 'Your spot is on Spotlight',
      body: "Benchie is on Spotlight for 14 days. If people say it's real, it stays.",
    });
    expect(renderer.text(spot('spot_days_over', {}), context, 'en')).toEqual({
      title: 'Benchie left Spotlight',
      body: "It wasn't approved in time. It stays in your trips.",
    });
    expect(renderer.deepLink(spot('spot_hidden', {}), context)).toBe(
      'tripinly://places/p',
    );
    for (const lang of ['en', 'de', 'hu']) {
      for (const type of [
        'spot_on_map',
        'spot_noticed',
        'spot_almost_hot',
        'spot_hot',
        'spot_hidden',
        'spot_days_over',
      ] as const) {
        const text = renderer.text(spot(type, {}), context, lang);
        expect(text.title).not.toContain('push.');
        expect(text.body).not.toContain('push.');
      }
      for (const targetType of [
        'place',
        'photo',
        'trip',
        'marker',
        'user',
      ] as const) {
        for (const status of ['restored', 'upheld'] as const) {
          const text = renderer.text(
            row({
              type: 'appeal_decided',
              actorId: null,
              tripId: null,
              payload: {
                appealId: 'a',
                targetType,
                targetId: 'p',
                status,
                placeName: 'Benchie',
                tripTitle: 'Vienna',
                stopName: 'Gelato',
              },
            }),
            context,
            lang,
          );
          expect(text.title).not.toContain('push.');
          expect(text.body).not.toContain('push.');
        }
      }
    }
  });
});

describe('resolveLanguage', () => {
  it('takes the first supported base language, else English', () => {
    expect(resolveLanguage('de-AT', 'hu')).toBe('de');
    expect(resolveLanguage('fr-FR', 'hu_HU')).toBe('hu');
    expect(resolveLanguage(undefined, null, 'es')).toBe('en');
  });
});

describe('excerpt', () => {
  it('flattens whitespace and cuts long comments to 80 characters', () => {
    expect(excerpt('  so\n\nnice  ')).toBe('so nice');
    const long = excerpt('a'.repeat(200));
    expect(long).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
  });
});
