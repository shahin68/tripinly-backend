import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { SpotStateService } from '../../src/modules/places/spot-state.service';
import { CountersService } from '../../src/modules/social/counters.service';
import { PopularityService } from '../../src/modules/places/popularity.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  type DomainEvent,
  DomainEvents,
} from '../../src/common/events/domain-events';
import {
  type TrustChange,
  TrustService,
} from '../../src/modules/users/trust.service';
import {
  oldEnough,
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { insertPlace } from '../utils/places';
import { createTestApp } from '../utils/create-test-app';
import {
  jpegWithGps,
  readyPhoto,
  readyPlacePhoto,
  upload,
} from '../utils/photos';
import { PhotoProcessingModule } from '../../src/modules/photos/photo-processing.module';

const SPOT = { lat: 48.2, lng: 16.37 };
/** About 40 m from SPOT: inside the similar-spot check (50 m), outside the 30 m name match. */
const NEAR = { lat: 48.20036, lng: 16.37 };
/** About 2 km away. */
const FAR = { lat: 48.218, lng: 16.37 };
const DAY_MS = 24 * 60 * 60 * 1000;

interface MySpot {
  state: string;
  isPublic: boolean;
  canPublish: boolean;
  sharedBefore: boolean;
  hiddenReason: string | null;
  appealStatus: string | null;
}

describe('Custom spots on the map (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let alice: Session;
  let bob: Session;
  let admin: Session;
  let trip: TripBody;

  beforeAll(async () => {
    app = await createTestApp({ imports: [PhotoProcessingModule] });
    prisma = app.get(PrismaService);
    as = api(app).as;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await publishLegalDocuments(app);
    alice = await onboardedUser(app, 'alice');
    bob = await onboardedUser(app, 'bob');
    admin = await onboardedUser(app, 'mia');
    await prisma.user.update({
      where: { id: admin.userId },
      data: { role: 'admin' },
    });
    trip = await createTrip(alice, 'public');
  });

  async function createTrip(
    session: Session,
    visibility: 'public' | 'private',
  ): Promise<TripBody> {
    return (
      await as(session)
        .post('/v1/trips')
        .send({ startDate: '2026-10-09', title: 'Vienna', visibility })
        .expect(201)
    ).body as TripBody;
  }

  function addStop(
    session: Session,
    dayId: string,
    body: Record<string, unknown>,
  ) {
    return as(session).post(`/v1/days/${dayId}/markers`).send(body);
  }

  /** Alice's trip spot put on Spotlight: new for its days. */
  async function aliceSpot(name = 'Benchie'): Promise<string> {
    const { body } = await addStop(alice, trip.days[0].id, {
      name,
      location: SPOT,
    }).expect(201);
    await as(alice)
      .post(`/v1/places/${body.placeId as string}/publish`)
      .send({ confirmed: true })
      .expect(200);
    return body.placeId as string;
  }

  /** A spot made on Spotlight (POST /spots). */
  function makeSpot(session: Session, body: Record<string, unknown> = {}) {
    return as(session)
      .post('/v1/spots')
      .send({
        name: 'Benchie',
        category: 'viewpoint',
        location: SPOT,
        ...body,
      });
  }

  async function mySpot(session: Session, placeId: string): Promise<MySpot> {
    const { body } = await as(session).get(`/v1/places/${placeId}`).expect(200);
    return body.mySpot as MySpot;
  }

  async function place(id: string) {
    return prisma.place.findUniqueOrThrow({ where: { id } });
  }

  /** People whose reports count (accounts older than APP_MIN_ACCOUNT_DAYS). */
  async function oldAccounts(
    count: number,
    prefix: string,
  ): Promise<Session[]> {
    const sessions: Session[] = [];
    for (let i = 0; i < count; i++) {
      sessions.push(await onboardedUser(app, `${prefix}${i}`));
    }
    await prisma.user.updateMany({
      where: { id: { in: sessions.map((s) => s.userId) } },
      data: { createdAt: new Date(Date.now() - 30 * DAY_MS) },
    });
    return sessions;
  }

  function report(session: Session, placeId: string, reason = 'spam') {
    return as(session)
      .post('/v1/reports')
      .send({ targetType: 'place', targetId: placeId, reason });
  }

  describe('putting a spot on the map', () => {
    it('shares a new spot from a public trip, new for its days', async () => {
      const placeId = await aliceSpot();
      const spot = await place(placeId);
      expect(spot.mapState).toBe('spark');
      expect(spot.sparkUntil!.getTime()).toBeGreaterThan(
        Date.now() + 13 * DAY_MS,
      );

      const seen = await as(bob).get(`/v1/places/${placeId}`).expect(200);
      expect(seen.body).toMatchObject({
        isNew: true,
        isPindover: true,
        isMine: false,
        mySpot: null,
      });
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'new',
        isPublic: true,
        canPublish: false,
        daysLeft: 14,
        madeAt: spot.createdAt.toISOString(),
        tripTitle: 'Vienna',
        myTripCount: 1,
      });
      // My profile counts every spot of mine, others' only those on the map.
      const username = (
        await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } })
      ).username!;
      const mine = await as(alice).get(`/v1/users/${username}`).expect(200);
      expect(mine.body).toMatchObject({ spotCount: 1, friendCount: 0 });
      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'public' },
      });
      // Past its days it stays public: others count it too (Shahin, 2026-12-04).
      expect(
        (await as(alice).get(`/v1/users/${username}`).expect(200)).body
          .spotCount,
      ).toBe(1);
      expect(
        (await as(bob).get(`/v1/users/${username}`).expect(200)).body.spotCount,
      ).toBe(1);
      // Out of Spotlight it stays in my list and count, never in others' (Two worlds, 2026-12-13).
      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'out', outReason: 'faded' },
      });
      expect(
        (await as(alice).get(`/v1/users/${username}`).expect(200)).body
          .spotCount,
      ).toBe(1);
      const listed = await as(alice).get('/v1/me/spots').expect(200);
      expect(listed.body.items).toHaveLength(1);
      expect(listed.body.items[0]).toMatchObject({
        id: placeId,
        mySpot: { state: 'out', isPublic: false, outReason: 'faded' },
      });
      expect(
        (await as(bob).get(`/v1/users/${username}`).expect(200)).body.spotCount,
      ).toBe(0);
      // A trip spot (private) lives in its trips, never in the list.
      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'private' },
      });
      expect(
        (await as(alice).get('/v1/me/spots').expect(200)).body.items,
      ).toHaveLength(0);
      expect(
        (await as(alice).get(`/v1/users/${username}`).expect(200)).body
          .spotCount,
      ).toBe(0);
      expect(
        (await as(bob).get(`/v1/users/${username}/spots`).expect(200)).body
          .items,
      ).toHaveLength(0);
      // A new account: one spot in its first week, counted from signing up.
      const me = await as(alice).get('/v1/me').expect(200);
      expect(me.body.spotShareWaitDays).toBe(7);
    });

    it("names the maker's own trip in the lists, public ones only for others, and says when there are more", async () => {
      const placeId = await aliceSpot();
      const username = (
        await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } })
      ).username!;
      const row = async (session: Session, path: string) =>
        (await as(session).get(path).expect(200)).body.items[0] as Record<
          string,
          unknown
        >;
      const madeAt = (await place(placeId)).createdAt.toISOString();
      expect(await row(bob, `/v1/users/${username}/spots`)).toMatchObject({
        madeAt,
        tripTitle: 'Vienna',
        moreTrips: false,
      });

      // A private trip of mine holds it too: "and more" for me, nothing new for others.
      const graz = (
        await as(alice)
          .post('/v1/trips')
          .send({
            startDate: '2026-10-09',
            title: 'Graz',
            visibility: 'private',
          })
          .expect(201)
      ).body as TripBody;
      await addStop(alice, graz.days[0].id, {
        placeId,
      }).expect(201);
      expect(await row(alice, '/v1/me/spots')).toMatchObject({
        madeAt,
        tripTitle: 'Vienna',
        moreTrips: true,
        mySpot: { tripTitle: 'Vienna', myTripCount: 2 },
      });
      // Its details name the same trips of mine, which Delete spot would empty.
      expect(await mySpot(alice, placeId)).toMatchObject({
        tripTitle: 'Vienna',
        myTripCount: 2,
      });
      expect(await row(bob, `/v1/users/${username}/spots`)).toMatchObject({
        tripTitle: 'Vienna',
        moreTrips: false,
      });

      // Bob's own trip with it is never named; once Vienna is private, others see no trip at all.
      const bobs = await createTrip(bob, 'public');
      await addStop(bob, bobs.days[0].id, {
        placeId,
      }).expect(201);
      await prisma.trip.update({
        where: { id: trip.id },
        data: { visibility: 'private' },
      });
      expect(await row(bob, `/v1/users/${username}/spots`)).toMatchObject({
        tripTitle: null,
        moreTrips: false,
      });
      expect(await row(alice, '/v1/me/spots')).toMatchObject({
        tripTitle: 'Vienna',
        moreTrips: true,
      });
      // Bob's stop is not mine: it stays out of my count.
      expect(await mySpot(alice, placeId)).toMatchObject({ myTripCount: 2 });
    });

    it('lists my spots hot first, then approved, new, out and hidden, newest first in each, never trip spots', async () => {
      const spots: [
        string,
        'hot' | 'spark' | 'public' | 'hidden' | 'private' | 'out',
        number,
      ][] = [
        ['Quiet', 'private', 50],
        ['Fresh', 'spark', 1],
        ['Warm', 'hot', 30],
        ['Gone', 'public', 5],
        ['Reported', 'hidden', 9],
        ['Hottest', 'hot', 20],
        ['Newer', 'spark', 3],
        ['Faded', 'out', 0],
      ];
      const start = Date.now() - 60_000;
      for (const [index, [name, mapState, popularity]] of spots.entries()) {
        await prisma.place.create({
          data: {
            createdAt: new Date(start + index * 1000),
            name,
            normalizedName: name.toLowerCase(),
            lat: SPOT.lat,
            lng: SPOT.lng,
            source: 'user',
            createdById: alice.userId,
            mapState,
            popularity,
          },
        });
      }
      const names = async (session: Session, path: string) => {
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const { body } = await as(session)
            .get(path)
            .query({ limit: 2, ...(cursor && { cursor }) })
            .expect(200);
          seen.push(...(body.items as { name: string }[]).map((i) => i.name));
          cursor = body.nextCursor as string | null;
        } while (cursor);
        return seen;
      };
      expect(await names(alice, '/v1/me/spots')).toEqual([
        'Hottest',
        'Warm',
        'Gone',
        'Newer',
        'Fresh',
        'Faded',
        'Reported',
      ]);
      const username = (
        await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } })
      ).username!;
      // Others see what is on Spotlight.
      expect(await names(bob, `/v1/users/${username}/spots`)).toEqual([
        'Hottest',
        'Warm',
        'Gone',
        'Newer',
        'Fresh',
      ]);
      // Their lines: only hot ones say "Hot spot" (isNew comes from the spark state).
      const { body: others } = await as(bob)
        .get(`/v1/users/${username}/spots`)
        .query({ limit: 50 })
        .expect(200);
      expect(
        (others.items as { name: string; isHot: boolean }[]).map((i) => [
          i.name,
          i.isHot,
        ]),
      ).toEqual([
        ['Hottest', true],
        ['Warm', true],
        ['Gone', false],
        ['Newer', false],
        ['Fresh', false],
      ]);
    });

    it("gives another trip's stop at a spot its photo, the globe only on the maker's trip", async () => {
      const privateTrip = await createTrip(alice, 'private');
      const { body: made } = await addStop(alice, privateTrip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = made.placeId as string;
      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      expect((await place(placeId)).mapState).toBe('spark');
      // A photo in the spot's public album: every stop there without a photo shows it.
      await readyPlacePhoto(app, alice, placeId);

      const bobsTrip = await createTrip(bob, 'private');
      const { body: bobs } = await addStop(bob, bobsTrip.days[0].id, {
        placeId,
      }).expect(201);
      expect(bobs.coverThumbUrl).toEqual(expect.any(String));
      expect(bobs.spotOnMap).toBe(false);
      const bobsView = await as(bob)
        .get(`/v1/trips/${bobsTrip.id}`)
        .expect(200);
      expect(bobsView.body.days[0].markers[0]).toMatchObject({
        placeId,
        coverThumbUrl: expect.any(String),
        spotOnMap: false,
      });
      const alicesView = await as(alice)
        .get(`/v1/trips/${privateTrip.id}`)
        .expect(200);
      expect(alicesView.body.days[0].markers[0].spotOnMap).toBe(true);
      // Who made the spot, for the delete dialogs; Bob's trip has no spot he made.
      expect(bobsView.body.days[0].markers[0].spotMadeById).toBe(alice.userId);
      expect(alicesView.body.days[0].markers[0]).toMatchObject({
        spotMadeById: alice.userId,
        spotPhotoCount: expect.any(Number),
      });
      const alicesTrips = await as(alice).get('/v1/me/trips').expect(200);
      expect(
        (alicesTrips.body.items as { id: string; hasMySpots: boolean }[]).find(
          (trip) => trip.id === privateTrip.id,
        )?.hasMySpots,
      ).toBe(true);
      const bobsTrips = await as(bob).get('/v1/me/trips').expect(200);
      expect(
        (bobsTrips.body.items as { id: string; hasMySpots: boolean }[]).find(
          (trip) => trip.id === bobsTrip.id,
        )?.hasMySpots,
      ).toBe(false);
      // Spot by shows on the spot to everyone while it is on the map.
      const seen = await as(bob).get(`/v1/places/${placeId}`).expect(200);
      expect(seen.body.addedBy).toMatchObject({ id: alice.userId });
    });

    it('never counts an address from search as a spot', async () => {
      // A Photon address keeps its OpenStreetMap link and goes with its last stop, so nothing may call it my spot.
      const trip = await createTrip(alice, 'private');
      const { body: stop } = await addStop(alice, trip.days[0].id, {
        name: 'Luise-Montag-Gasse 3',
        location: SPOT,
        osmType: 'node',
        osmId: '987654321',
      }).expect(201);
      const view = await as(alice).get(`/v1/trips/${trip.id}`).expect(200);
      expect(view.body.days[0].markers[0].spotMadeById).toBeNull();
      const mine = await as(alice).get('/v1/me/spots').expect(200);
      expect(
        (mine.body.items as { id: string }[]).map((item) => item.id),
      ).not.toContain(stop.placeId);
      const details = await as(alice)
        .get(`/v1/places/${stop.placeId as string}`)
        .expect(200);
      expect(details.body.mySpot).toBeNull();
      await as(alice)
        .post(`/v1/places/${stop.placeId as string}/publish`)
        .send({ confirmed: true })
        .expect(404);
      await as(alice)
        .patch(`/v1/places/${stop.placeId as string}`)
        .send({ name: 'Mine now' })
        .expect(404);
    });

    it('turns my quick-tap or address stop into my spot on Spotlight; only this stop moves', async () => {
      // Shahin, 2026-12-17: Put on Spotlight on a stop at an address or a tapped point, private trip or public.
      const privateTrip = await createTrip(alice, 'private');
      const address = {
        name: 'Herminengasse 11',
        location: SPOT,
        osmType: 'node',
        osmId: '555',
      };
      const { body: stop } = await addStop(
        alice,
        privateTrip.days[0].id,
        address,
      ).expect(201);
      const { body: other } = await addStop(
        alice,
        trip.days[0].id,
        address,
      ).expect(201);
      expect(other.placeId).toBe(stop.placeId);
      const view = await as(alice)
        .get(`/v1/trips/${privateTrip.id}`)
        .expect(200);
      expect(view.body.days[0].markers[0].canBecomeSpot).toBe(true);
      const addressDetails = await as(alice)
        .get(`/v1/places/${stop.placeId as string}`)
        .expect(200);
      expect(addressDetails.body.isSpot).toBe(false);

      // Not my stop: Bob can't, and sees no offer on Alice's public trip.
      const seen = await as(bob).get(`/v1/trips/${trip.id}`).expect(200);
      expect(seen.body.days[0].markers[0].canBecomeSpot).toBe(false);
      await as(bob)
        .post(`/v1/markers/${other.id as string}/spot`)
        .send({ name: 'Mine', category: 'viewpoint', confirmed: true })
        .expect(403);

      const { body: spot } = await as(alice)
        .post(`/v1/markers/${stop.id as string}/spot`)
        .send({
          name: 'Hola',
          category: 'restaurant',
          description: 'Tapas',
          confirmed: true,
        })
        .expect(201);
      expect(spot).toMatchObject({
        name: 'Hola',
        isSpot: true,
        isNew: true,
        mySpot: { state: 'new', isPublic: true, canDelete: true },
      });
      expect(await place(spot.id as string)).toMatchObject({
        source: 'user',
        osmType: null,
        createdById: alice.userId,
        mapState: 'spark',
        description: 'Tapas',
        lat: SPOT.lat,
        lng: SPOT.lng,
      });
      const moved = await prisma.marker.findUniqueOrThrow({
        where: { id: stop.id as string },
      });
      expect(moved).toMatchObject({ placeId: spot.id, name: 'Hola' });
      // The other trip's stop keeps the address.
      expect(
        (await prisma.marker.findUniqueOrThrow({ where: { id: other.id } }))
          .placeId,
      ).toBe(stop.placeId);
      const after = await as(alice)
        .get(`/v1/trips/${privateTrip.id}`)
        .expect(200);
      expect(after.body.days[0].markers[0]).toMatchObject({
        canBecomeSpot: false,
        spotMadeById: alice.userId,
        spotOnMap: true,
      });
      const mine = await as(alice).get('/v1/me/spots').expect(200);
      expect(
        (mine.body.items as { id: string }[]).map((item) => item.id),
      ).toContain(spot.id);
      // Already a spot: no second time.
      await as(alice)
        .post(`/v1/markers/${stop.id as string}/spot`)
        .send({ name: 'Again', category: 'viewpoint', confirmed: true })
        .expect(409);
    });

    it('turns a tapped point with no address into a spot; the tap place goes with its last stop', async () => {
      const { body: stop } = await addStop(alice, trip.days[0].id, {
        name: '48.20000, 16.37000',
        location: SPOT,
        osmType: 'node',
        osmId: '556',
      }).expect(201);
      // What a quick tap with no address makes (PlacesService.placeAt): no OSM link, no maker.
      await prisma.place.update({
        where: { id: stop.placeId as string },
        data: { osmType: null, osmId: null, createdById: null },
      });
      const tapDetails = await as(alice)
        .get(`/v1/places/${stop.placeId as string}`)
        .expect(200);
      expect(tapDetails.body).toMatchObject({ isSpot: false, addedBy: null });
      const view = await as(alice).get(`/v1/trips/${trip.id}`).expect(200);
      expect(view.body.days[0].markers[0].canBecomeSpot).toBe(true);

      const { body: spot } = await as(alice)
        .post(`/v1/markers/${stop.id as string}/spot`)
        .send({ name: 'Bench', category: 'viewpoint', confirmed: true })
        .expect(201);
      expect(spot.mySpot).toMatchObject({ state: 'new' });
      expect(
        await prisma.place.findUnique({ where: { id: stop.placeId } }),
      ).toBeNull();
    });

    it('saves nothing when a stop turned into a spot is refused', async () => {
      await makeSpot(alice, { name: 'Bench' }).expect(201);
      const { body: stop } = await addStop(alice, trip.days[0].id, {
        name: 'Herminengasse 11',
        location: NEAR,
        osmType: 'node',
        osmId: '557',
      }).expect(201);
      const refused = await as(alice)
        .post(`/v1/markers/${stop.id as string}/spot`)
        .send({ name: 'Bench', category: 'viewpoint' })
        .expect(409);
      expect(refused.body.error.code).toBe('SIMILAR_SPOTS_FOUND');
      expect(
        (await prisma.marker.findUniqueOrThrow({ where: { id: stop.id } }))
          .placeId,
      ).toBe(stop.placeId);
      expect(
        await prisma.place.count({ where: { createdById: alice.userId } }),
      ).toBe(2);
    });

    it('checks similar spots nearby before another one goes on the map', async () => {
      const placeId = await aliceSpot();
      const bobsTrip = await createTrip(bob, 'public');

      const similar = await as(bob)
        .post('/v1/places/similar')
        .send({ name: 'benchie', location: NEAR })
        .expect(200);
      expect(similar.body.matches).toContainEqual(
        expect.objectContaining({
          id: placeId,
          isSpot: true,
          isMine: false,
          addedBy: expect.objectContaining({ id: alice.userId }),
        }),
      );
      const none = await as(bob)
        .post('/v1/places/similar')
        .send({ name: 'benchie', location: FAR })
        .expect(200);
      expect(none.body.matches).toEqual([]);

      // Made on Spotlight: nothing is saved until Bob says his is new.
      const refused = await makeSpot(bob, { location: NEAR }).expect(409);
      expect(refused.body.error.code).toBe('SIMILAR_SPOTS_FOUND');
      expect(refused.body.error.details.matches[0].id).toBe(placeId);
      expect(
        await prisma.place.count({ where: { createdById: bob.userId } }),
      ).toBe(0);
      // A trip spot put on Spotlight gets the same check.
      const { body: tripSpot } = await addStop(bob, bobsTrip.days[0].id, {
        name: 'Benchie',
        location: NEAR,
      }).expect(201);
      expect((await place(tripSpot.placeId as string)).mapState).toBe(
        'private',
      );
      const again = await as(bob)
        .post(`/v1/places/${tripSpot.placeId as string}/publish`)
        .send({})
        .expect(409);
      expect(again.body.error.code).toBe('SIMILAR_SPOTS_FOUND');

      const mine = await makeSpot(bob, {
        name: 'Benchie two',
        location: NEAR,
        confirmed: true,
      }).expect(201);
      expect(mine.body.id).not.toBe(placeId);
      expect((await place(mine.body.id as string)).mapState).toBe('spark');
    });

    it('allows one spot in the week after the first, made on Spotlight or put there from a trip', async () => {
      await aliceSpot();
      const refused = await makeSpot(alice, {
        name: 'Gelato corner',
        location: FAR,
      }).expect(403);
      expect(refused.body.error.code).toBe('SPOT_MAP_LIMIT');
      expect(
        await prisma.place.count({ where: { name: 'Gelato corner' } }),
      ).toBe(0);

      const other = await addStop(alice, trip.days[0].id, {
        name: 'Gelato corner',
        location: FAR,
      }).expect(201);
      expect(await mySpot(alice, other.body.placeId as string)).toMatchObject({
        canPublish: true,
        sharedBefore: false,
      });
      const stopped = await as(alice)
        .post(`/v1/places/${other.body.placeId as string}/publish`)
        .send({ confirmed: true })
        .expect(403);
      expect(stopped.body.error.code).toBe('SPOT_MAP_LIMIT');
      expect((await place(other.body.placeId as string)).mapState).toBe(
        'private',
      );
    });

    it('stops new spots at the hidden cap', async () => {
      await prisma.user.update({
        where: { id: alice.userId },
        data: { createdAt: new Date(Date.now() - 30 * DAY_MS) },
      });
      const placeId = await aliceSpot();
      await prisma.spotMapUse.createMany({
        data: Array.from({ length: 20 }, () => ({
          userId: alice.userId,
          placeId,
        })),
      });
      const refused = await makeSpot(alice, {
        name: 'Gelato corner',
        location: FAR,
      }).expect(429);
      expect(refused.body.error.code).toBe('SPOT_MAP_COOLDOWN');
    });

    it('has no Public switch in Edit spot any more', async () => {
      const placeId = await aliceSpot();
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ public: false })
        .expect(400);
      expect((await place(placeId)).mapState).toBe('spark');
    });

    it('deletes my spot from Spotlight; my stops keep my trip spot, others keep theirs on a copy nobody can edit or share', async () => {
      const placeId = await aliceSpot();
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Best view of the river' })
        .expect(200);
      const bobsTrip = await createTrip(bob, 'public');
      const bobsStop = await addStop(bob, bobsTrip.days[0].id, {
        placeId,
      }).expect(201);

      await as(bob).delete(`/v1/places/${placeId}`).expect(404);
      await as(alice).delete(`/v1/places/${placeId}`).expect(204);

      expect(await prisma.place.findUnique({ where: { id: placeId } })).toBe(
        null,
      );
      // Delete from Spotlight (Shahin, 2026-12-17): my stop stays, on a private trip spot of mine.
      const mine = await prisma.marker.findFirstOrThrow({
        where: { createdById: alice.userId },
        include: { place: true },
      });
      expect(mine.place).toMatchObject({
        name: 'Benchie',
        description: 'Best view of the river',
        createdById: alice.userId,
        mapState: 'private',
        spotDeletedAt: null,
        spotlightLocked: false,
      });
      expect(await mySpot(alice, mine.placeId)).toMatchObject({
        canPublish: true,
        canDelete: false,
      });
      const kept = await prisma.marker.findUniqueOrThrow({
        where: { id: bobsStop.body.id as string },
        include: { place: true },
      });
      expect(kept.place).toMatchObject({
        name: 'Benchie',
        createdById: null,
        mapState: 'private',
        spotDeletedAt: expect.any(Date),
      });
      await as(alice).delete(`/v1/places/${placeId}`).expect(404);

      // Bob can't make it his: no Edit spot, no Public, the details say why.
      const copyId = kept.placeId;
      const details = await as(bob).get(`/v1/places/${copyId}`).expect(200);
      expect(details.body).toMatchObject({
        spotDeleted: true,
        isMine: false,
        mySpot: null,
      });
      await as(bob)
        .patch(`/v1/places/${copyId}`)
        .send({ name: 'Mine now' })
        .expect(404);
      await as(bob)
        .post(`/v1/places/${copyId}/publish`)
        .send({ confirmed: true })
        .expect(404);
      await as(bob).delete(`/v1/places/${copyId}`).expect(404);
      expect((await place(copyId)).mapState).toBe('private');

      // It goes for good with its last stop.
      await as(bob)
        .delete(`/v1/markers/${bobsStop.body.id as string}`)
        .expect(204);
      expect(await prisma.place.findUnique({ where: { id: copyId } })).toBe(
        null,
      );
    });

    it('locks the trip spot left from deleting an out spot from Spotlight: it never goes back', async () => {
      const placeId = await aliceSpot();
      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'out', outReason: 'faded' },
      });
      await as(alice).delete(`/v1/places/${placeId}`).expect(204);

      const mine = await prisma.marker.findFirstOrThrow({
        where: { createdById: alice.userId },
        include: { place: true },
      });
      expect(mine.place).toMatchObject({
        createdById: alice.userId,
        mapState: 'private',
        spotlightLocked: true,
      });
      expect(await mySpot(alice, mine.placeId)).toMatchObject({
        canPublish: false,
      });
      const refused = await as(alice)
        .post(`/v1/places/${mine.placeId}/publish`)
        .send({ confirmed: true })
        .expect(409);
      expect(refused.body.error.code).toBe('SPOT_CANT_RETURN');
      expect((await place(mine.placeId)).mapState).toBe('private');
    });

    it('deletes a trip spot with its last stop and the photos of whoever deleted it', async () => {
      const privateTrip = await createTrip(alice, 'private');
      await prisma.tripMember.create({
        data: { tripId: privateTrip.id, userId: bob.userId, role: 'editor' },
      });
      const dayId = privateTrip.days[0].id;
      const { body: first } = await addStop(alice, dayId, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = first.placeId as string;
      const { body: second } = await addStop(alice, dayId, {
        placeId,
      }).expect(201);
      expect(second.placeId).toBe(placeId);
      // The app's delete dialog says the spot goes; the trip's says nothing stays in my Spots.
      expect(first.spotPrivate).toBe(true);
      const bobsView = await as(bob)
        .get(`/v1/trips/${privateTrip.id}`)
        .expect(200);
      expect(bobsView.body.days[0].markers[0].spotPrivate).toBe(false);
      const myTrips = await as(alice).get('/v1/me/trips').expect(200);
      expect(
        (myTrips.body.items as { id: string; hasMySpots: boolean }[]).find(
          (item) => item.id === privateTrip.id,
        )?.hasMySpots,
      ).toBe(false);
      const early = await readyPhoto(app, alice, first.id as string);
      const mine = await readyPhoto(app, alice, second.id as string);
      const bobs = await readyPhoto(app, bob, second.id as string);
      await as(bob)
        .post(`/v1/markers/${second.id as string}/comments`)
        .send({ body: 'Nice bench' })
        .expect(201);

      // Not its last stop: the spot stays and my photo only leaves the trip.
      await as(alice)
        .delete(`/v1/markers/${first.id as string}`)
        .expect(204);
      expect(await prisma.place.count({ where: { id: placeId } })).toBe(1);
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: early } }),
      ).toMatchObject({ markerId: null, tripId: null });

      // Its last stop: the spot goes with its comments and my photos on it. Bob's photo waits in his profile.
      await as(alice)
        .delete(`/v1/markers/${second.id as string}`)
        .query({ confirm: true })
        .expect(204);
      expect(await prisma.place.count({ where: { id: placeId } })).toBe(0);
      expect(await prisma.photo.count({ where: { id: mine } })).toBe(0);
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: bobs } }),
      ).toMatchObject({ uploaderId: bob.userId, markerId: null, tripId: null });
      expect(await prisma.photo.count({ where: { id: early } })).toBe(1);
      expect(
        await prisma.comment.count({ where: { tripId: privateTrip.id } }),
      ).toBe(0);
    });

    it('offers Delete spot only once a trip spot is on Spotlight', async () => {
      // Shahin, 2026-12-17: a trip spot has only the stop's own delete.
      const { body: stop } = await addStop(alice, trip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = stop.placeId as string;
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'private',
        canDelete: false,
        canPublish: true,
      });
      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'new',
        canDelete: true,
      });
    });

    it('keeps a trip spot put on Spotlight after its last stop goes', async () => {
      const placeId = await aliceSpot();
      const stop = await prisma.marker.findFirstOrThrow({
        where: { placeId },
      });
      const photo = await readyPhoto(app, alice, stop.id);
      const view = await as(alice).get(`/v1/trips/${trip.id}`).expect(200);
      expect(view.body.days[0].markers[0].spotPrivate).toBe(false);
      await as(alice).delete(`/v1/markers/${stop.id}`).expect(204);
      expect(await prisma.place.count({ where: { id: placeId } })).toBe(1);
      expect(await prisma.photo.count({ where: { id: photo } })).toBe(1);
    });

    it('keeps trip photos in the trip and public album photos with their uploaders, whatever happens to the spot', async () => {
      const photo = (id: string) =>
        prisma.photo.findUniqueOrThrow({ where: { id } });
      const privateTrip = await createTrip(alice, 'private');
      const { body: made } = await addStop(alice, privateTrip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = made.placeId as string;
      // No public album while the spot is only in a trip.
      await as(alice)
        .post(`/v1/places/${placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(403);
      const before = await readyPhoto(app, alice, made.id as string);
      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      // Putting it on the map moves nothing: her trip photo stays in the trip.
      expect(await photo(before)).toMatchObject({
        kind: 'trip',
        markerId: made.id,
        placeId: null,
      });
      const after = await readyPhoto(app, alice, made.id as string);
      expect(await photo(after)).toMatchObject({
        kind: 'trip',
        markerId: made.id,
      });
      // A new spot's public album takes only its maker's photos.
      await as(bob)
        .post(`/v1/places/${placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(403);
      const shared = await readyPlacePhoto(app, alice, placeId);
      const { photo: pending } = await upload(
        app,
        alice,
        made.id as string,
        await jpegWithGps(),
      );
      await as(alice).post(`/v1/photos/${pending.id}/complete`).expect(202);
      const albums = (
        await as(alice)
          .get(`/v1/markers/${made.id as string}/photos`)
          .expect(200)
      ).body as {
        trip: { id: string; status: string }[];
        public: { id: string }[];
      };
      expect(albums.trip.map((p) => [p.id, p.status])).toEqual([
        [pending.id, 'processing'],
        [before, 'ready'],
        [after, 'ready'],
      ]);
      expect(albums.public.map((p) => p.id)).toEqual([shared]);

      // Her stop goes: her photos leave the trip, the spot keeps its public album.
      await as(alice)
        .delete(`/v1/markers/${made.id as string}?confirm=true`)
        .expect(204);
      expect((await place(placeId)).mapState).toBe('spark');
      expect(await photo(before)).toMatchObject({
        markerId: null,
        tripId: null,
      });
      const seen = await as(bob).get(`/v1/places/${placeId}`).expect(200);
      expect(
        (seen.body.images as { id: string }[]).map((image) => image.id),
      ).toEqual([shared]);

      // Delete spot deletes no one's photos: hers waits in her profile.
      await as(alice).delete(`/v1/places/${placeId}`).expect(204);
      expect(await photo(shared)).toMatchObject({
        kind: 'place',
        placeId: null,
      });
      expect(
        await prisma.photo.count({
          where: { id: { in: [before, after, pending.id, shared] } },
        }),
      ).toBe(4);
    });

    it("lets a spot's public album cover stops without a photo, until the stop has its own", async () => {
      const mine = await createTrip(alice, 'public');
      const { body: made } = await addStop(alice, mine.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = made.placeId as string;
      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      const shared = await readyPlacePhoto(app, alice, placeId);
      const coverOf = async () =>
        (
          await as(alice)
            .get(`/v1/markers/${made.id as string}`)
            .expect(200)
        ).body.coverPhotoId as string | null;
      const cardCover = async () =>
        (
          (await as(alice).get('/v1/me/trips').expect(200)).body.items as {
            id: string;
            coverPhotoId: string | null;
          }[]
        ).find((trip) => trip.id === mine.id)?.coverPhotoId;
      expect(await coverOf()).toBe(shared);
      expect(await cardCover()).toBe(shared);

      const own = await readyPhoto(app, alice, made.id as string);
      expect(await coverOf()).toBe(own);
      expect(await cardCover()).toBe(own);
    });

    it('lists my trips and public trips with a spot only while it is on the map, never the trip on screen', async () => {
      const { body } = await addStop(alice, trip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = body.placeId as string;
      const count = async (session: Session, tripId?: string) =>
        (
          await as(session)
            .get(`/v1/places/${placeId}`)
            .query(tripId ? { tripId } : {})
            .expect(200)
        ).body.tripCount as number;
      const list = async (session: Session, tripId?: string) =>
        (
          (
            await as(session)
              .get(`/v1/places/${placeId}/trips`)
              .query(tripId ? { tripId } : {})
              .expect(200)
          ).body.items as { id: string }[]
        ).map((t) => t.id);
      // A private spot has no trips row.
      expect(await count(alice)).toBe(0);

      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      // My own trip counts, except while it is the trip on screen.
      expect(await count(alice)).toBe(1);
      expect(await count(alice, trip.id)).toBe(0);
      const bobsTrip = await createTrip(bob, 'public');
      await addStop(bob, bobsTrip.days[0].id, { placeId }).expect(201);
      expect(await count(alice)).toBe(2);
      expect(await count(alice, trip.id)).toBe(1);
      expect(await list(alice, trip.id)).toEqual([bobsTrip.id]);
      expect(await count(bob, bobsTrip.id)).toBe(1);
      expect(await list(bob, bobsTrip.id)).toEqual([trip.id]);

      // Someone else's private trip never counts; my own private one does.
      const carol = await onboardedUser(app, 'carol');
      const carolsTrip = await createTrip(carol, 'private');
      await addStop(carol, carolsTrip.days[0].id, { placeId }).expect(201);
      expect(await count(alice)).toBe(2);
      expect(await count(carol)).toBe(3);
      expect(await count(carol, carolsTrip.id)).toBe(2);
      // A private trip I joined counts too, and stops counting once I leave.
      await as(bob)
        .patch(`/v1/trips/${bobsTrip.id}`)
        .send({ visibility: 'private' })
        .expect(200);
      expect(await count(alice)).toBe(1);
      const member = await prisma.tripMember.create({
        data: { tripId: bobsTrip.id, userId: alice.userId, role: 'editor' },
      });
      expect(await count(alice)).toBe(2);
      expect(await list(alice, trip.id)).toEqual([bobsTrip.id]);
      await prisma.tripMember.delete({ where: { id: member.id } });
      expect(await list(alice, trip.id)).toEqual([]);
    });

    it('keeps a new stop place in its trip, whatever an old app asks', async () => {
      await aliceSpot();
      const bobsTrip = await createTrip(bob, 'public');
      const { body } = await addStop(bob, bobsTrip.days[0].id, {
        name: 'Benchie',
        location: NEAR,
        putOnMap: true,
        newSpotConfirmed: true,
      }).expect(201);
      expect((await place(body.placeId as string)).mapState).toBe('private');
    });

    it('never shows a private spot in the similar-spot check or to others', async () => {
      const privateTrip = await createTrip(alice, 'private');
      const { body } = await addStop(alice, privateTrip.days[0].id, {
        name: 'Secret bench',
        location: SPOT,
      }).expect(201);
      const similar = await as(bob)
        .post('/v1/places/similar')
        .send({ name: 'Secret bench', location: NEAR })
        .expect(200);
      expect(similar.body.matches).toEqual([]);
      await as(bob)
        .get(`/v1/places/${body.placeId as string}`)
        .expect(404);
    });

    it("shows the maker's own spots nearby in any state and with any name, and still lets them go on", async () => {
      const offMap = await aliceSpot();
      await prisma.place.update({
        where: { id: offMap },
        data: { mapState: 'public' },
      });
      const privateTrip = await createTrip(alice, 'private');
      const { body: privateStop } = await addStop(
        alice,
        privateTrip.days[0].id,
        {
          name: 'Secret bench',
          location: NEAR,
        },
      ).expect(201);

      const similar = await as(alice)
        .post('/v1/places/similar')
        .send({ name: 'Sunset view', location: SPOT })
        .expect(200);
      const matches = similar.body.matches as { id: string; isMine: boolean }[];
      expect(matches.map((m) => m.id).sort()).toEqual(
        [offMap, privateStop.placeId as string].sort(),
      );
      expect(matches.every((m) => m.isMine)).toBe(true);
      // "Spot by" only on the one on the map (public after its days); none on the private one.
      const addedBy = new Map(
        (similar.body.matches as { id: string; addedBy: unknown }[]).map(
          (m) => [m.id, m.addedBy],
        ),
      );
      expect(addedBy.get(offMap)).toMatchObject({ id: alice.userId });
      expect(addedBy.get(privateStop.placeId as string)).toBeNull();
      // Someone else sees neither: the names differ (Benchie), and the other is private.
      const bobs = await as(bob)
        .post('/v1/places/similar')
        .send({ name: 'Sunset view', location: SPOT })
        .expect(200);
      expect(bobs.body.matches).toEqual([]);

      const refused = await makeSpot(alice, { name: 'Sunset view' }).expect(
        409,
      );
      expect(refused.body.error.code).toBe('SIMILAR_SPOTS_FOUND');
      expect(refused.body.error.details.matches[0].isMine).toBe(true);
      // Mine is new: never blocked.
      await makeSpot(alice, { name: 'Sunset view', confirmed: true }).expect(
        (res) => expect(res.status).not.toBe(409),
      );
    });
  });

  describe('flames and days', () => {
    it("goes hot at the bar without its maker's flame, stays on in its days, and after them stays only approved", async () => {
      const placeId = await aliceSpot();
      await as(alice).put(`/v1/places/${placeId}/hot`).expect(200);
      const flamers: Session[] = [];
      for (let i = 0; i < 5; i++) {
        flamers.push(await onboardedUser(app, `fan${i}`));
      }
      await oldEnough(app, ...flamers);
      for (const fan of flamers.slice(0, 4)) {
        await as(fan).put(`/v1/places/${placeId}/hot`).expect(200);
      }
      expect((await place(placeId)).mapState).toBe('spark');
      expect((await mySpot(alice, placeId)).state).toBe('almost');

      await as(flamers[4]).put(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('hot');

      // In its first days losing flames never takes it off: new again (Shahin, 2026-12-04).
      await as(flamers[4]).delete(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('spark');
      expect((await mySpot(alice, placeId)).state).toBe('almost');

      // After them an approved spot stays on Spotlight below the bar, hot again at it (Two worlds, 2026-12-13).
      await prisma.place.update({
        where: { id: placeId },
        data: {
          sparkUntil: new Date(Date.now() - 1000),
          approvedAt: new Date(),
        },
      });
      await as(flamers[4]).put(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('hot');
      await as(flamers[4]).delete(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('public');
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'approved',
        isPublic: true,
      });
      await as(flamers[4]).put(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('hot');

      // One that was never approved fades out of Spotlight once it drops below the bar.
      await prisma.place.update({
        where: { id: placeId },
        data: { approvedAt: null },
      });
      await as(flamers[4]).delete(`/v1/places/${placeId}/hot`).expect(200);
      expect(await place(placeId)).toMatchObject({
        mapState: 'out',
        outReason: 'faded',
      });
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'out',
        isPublic: false,
        canPublish: false,
      });
      // Only its maker's trips still show it.
      await prisma.trip.update({
        where: { id: trip.id },
        data: { visibility: 'private' },
      });
      await as(bob).get(`/v1/places/${placeId}`).expect(404);
    });

    it('shows a spot past its days on its notice row with its image, and has no Retry any more', async () => {
      const placeId = await aliceSpot();
      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'public', sparkUntil: null },
      });
      await prisma.notification.create({
        data: {
          recipientId: alice.userId,
          type: 'spot_days_over',
          placeId,
          groupKey: `spot:${placeId}`,
          payload: { placeId, placeName: 'Benchie' },
        },
      });
      const rowSpot = async () =>
        (
          (await as(alice).get('/v1/notifications').expect(200)).body.items as {
            type: string;
            spot: unknown;
          }[]
        ).find((item) => item.type === 'spot_days_over')?.spot;
      expect(await rowSpot()).toEqual({ placeId, coverThumbUrl: null });
      // The row shows the spot's image once it has one, as its pin does.
      await readyPlacePhoto(app, alice, placeId);
      expect(await rowSpot()).toMatchObject({
        coverThumbUrl: expect.any(String),
      });
      // Retry is gone (Shahin, 2026-12-04).
      await as(alice).post(`/v1/places/${placeId}/retrial`).expect(404);
    });

    it('ends a new spot’s days in the check: approved stays, the rest goes out and never comes back', async () => {
      await prisma.user.update({
        where: { id: alice.userId },
        data: { createdAt: new Date(Date.now() - 30 * DAY_MS) },
      });
      const placeId = await aliceSpot();
      const approved = await aliceSpot('Sunset view');
      await prisma.place.updateMany({
        where: { id: { in: [placeId, approved] } },
        data: { sparkUntil: new Date(Date.now() - 1000) },
      });
      await prisma.place.update({
        where: { id: approved },
        data: { approvedAt: new Date() },
      });
      await app.get(SpotStateService).check();
      expect((await place(approved)).mapState).toBe('public');
      expect(await place(placeId)).toMatchObject({
        mapState: 'out',
        outReason: 'faded',
      });
      const refused = await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(409);
      expect(refused.body.error.code).toBe('SPOT_CANT_RETURN');

      const stop = await prisma.marker.findFirstOrThrow({ where: { placeId } });
      await as(alice).delete(`/v1/markers/${stop.id}`).expect(204);
      await app.get(SpotStateService).check();
      // Shahin, 2026-12-04: "Only a delete action should delete a spot".
      expect((await place(placeId)).mapState).toBe('out');
      const { body } = await as(alice).get('/v1/me/spots').expect(200);
      expect(body.items.map((item: { id: string }) => item.id)).toContain(
        placeId,
      );

      await as(alice).delete(`/v1/places/${placeId}`).expect(204);
      expect(await prisma.place.count({ where: { id: placeId } })).toBe(0);
    });

    it('lets only its maker edit it; a new name asks "Is this spot real?" again', async () => {
      const placeId = await aliceSpot();
      const editor = await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Best view of the river' })
        .expect(200);
      expect(editor.body.description).toBe('Best view of the river');
      await as(bob)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Mine now' })
        .expect(404);

      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'public', approvedAt: new Date(), yesScore: 6 },
      });
      await prisma.placeVote.create({
        data: { placeId, userId: bob.userId, real: true, weight: 1 },
      });
      // A description keeps the approval.
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Quiet in the morning' })
        .expect(200);
      expect((await place(placeId)).approvedAt).not.toBeNull();
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ name: 'River bench', confirmed: true })
        .expect(200);
      expect(await place(placeId)).toMatchObject({
        mapState: 'public',
        approvedAt: null,
        yesScore: 0,
        noScore: 0,
      });
      expect(await prisma.placeVote.count({ where: { placeId } })).toBe(0);
    });
  });

  describe('spot life', () => {
    /** Accounts old enough to see "Is this spot real?". */
    async function voters(count: number, prefix: string): Promise<Session[]> {
      const sessions: Session[] = [];
      for (let i = 0; i < count; i++) {
        sessions.push(await onboardedUser(app, `${prefix}${i}`));
      }
      await prisma.user.updateMany({
        where: { id: { in: sessions.map((s) => s.userId) } },
        data: { createdAt: new Date(Date.now() - 8 * DAY_MS) },
      });
      return sessions;
    }

    function vote(session: Session, placeId: string, real: boolean) {
      return as(session).post(`/v1/places/${placeId}/vote`).send({ real });
    }

    it('makes a spot on Spotlight with no stop, new for its days', async () => {
      const { body } = await makeSpot(alice, {
        description: 'Best view of the river',
      }).expect(201);
      expect(body).toMatchObject({
        name: 'Benchie',
        isNew: true,
        approved: false,
        hot: false,
        community: false,
        canAddPhotos: true,
        commentCount: 0,
        realQuestion: null,
        mySpot: { state: 'new', isPublic: true, canDelete: true },
      });
      const made = await place(body.id as string);
      expect(made).toMatchObject({
        source: 'user',
        createdById: alice.userId,
        mapState: 'spark',
        description: 'Best view of the river',
      });
      expect(await prisma.marker.count({ where: { placeId: made.id } })).toBe(
        0,
      );
    });

    it('approves a spot at the Yes score, weighing Pro votes, and closes the question', async () => {
      const placeId = await aliceSpot();
      // Too new to vote, and the question isn't shown.
      const fresh = await as(bob).get(`/v1/places/${placeId}`).expect(200);
      expect(fresh.body.realQuestion).toBeNull();
      const tooNew = await vote(bob, placeId, true).expect(403);
      expect(tooNew.body.error.code).toBe('VOTE_ACCOUNT_TOO_NEW');
      // The maker never votes on their own spot.
      await prisma.user.update({
        where: { id: alice.userId },
        data: { createdAt: new Date(Date.now() - 8 * DAY_MS) },
      });
      expect(
        (await as(alice).get(`/v1/places/${placeId}`).expect(200)).body
          .realQuestion,
      ).toBeNull();
      await vote(alice, placeId, true).expect(409);

      const [first, second, third, pro] = await voters(4, 'voter');
      expect(
        (await as(first).get(`/v1/places/${placeId}`).expect(200)).body
          .realQuestion,
      ).toEqual({ canVote: true, myVote: null });
      const voted = await vote(first, placeId, true).expect(200);
      expect(voted.body.realQuestion).toEqual({
        canVote: false,
        myVote: true,
      });
      // One vote each.
      const twice = await vote(first, placeId, false).expect(409);
      expect(twice.body.error.code).toBe('SPOT_VOTE_CLOSED');
      await vote(second, placeId, true).expect(200);
      await vote(third, placeId, false).expect(200);
      expect((await place(placeId)).mapState).toBe('spark');

      // A Pro vote counts twice (APP_VOTE_WEIGHT_PRO): 1 + 1 + 2 = 4, still below 5.
      await prisma.entitlement.create({
        data: { userId: pro.userId, feature: 'routes', source: 'manual' },
      });
      await vote(pro, placeId, true).expect(200);
      expect(
        await prisma.placeVote.findFirstOrThrow({
          where: { placeId, userId: pro.userId },
        }),
      ).toMatchObject({ weight: 2 });
      const [last] = await voters(1, 'last');
      await vote(last, placeId, true).expect(200);
      const approved = await place(placeId);
      expect(approved).toMatchObject({
        mapState: 'public',
        yesScore: 5,
        noScore: 1,
        approvedAt: expect.any(Date),
      });
      // Approval sticks: no more questions, and an approved spot shows as approved.
      const [late] = await voters(1, 'late');
      const seen = await as(late).get(`/v1/places/${placeId}`).expect(200);
      expect(seen.body).toMatchObject({ approved: true, realQuestion: null });
      await vote(late, placeId, true).expect(409);
      expect((await mySpot(alice, placeId)).state).toBe('approved');
      // Votes and approval send no notices.
      expect(
        await prisma.notification.count({
          where: { recipientId: alice.userId },
        }),
      ).toBe(0);
    });

    it('takes a spot out of Spotlight at the No score; only its maker still sees it', async () => {
      const placeId = await aliceSpot();
      for (const voter of await voters(5, 'no')) {
        await vote(voter, placeId, false).expect(200);
      }
      expect(await place(placeId)).toMatchObject({
        mapState: 'out',
        outReason: 'votes',
      });
      const username = (
        await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } })
      ).username!;
      expect(
        (await as(bob).get(`/v1/users/${username}/spots`).expect(200)).body
          .items,
      ).toEqual([]);
      // Others see it only through a trip that has it.
      await prisma.trip.update({
        where: { id: trip.id },
        data: { visibility: 'private' },
      });
      await as(bob).get(`/v1/places/${placeId}`).expect(404);
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'out',
        outReason: 'votes',
        canPublish: false,
        canLeave: true,
      });
      const refused = await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(409);
      expect(refused.body.error.code).toBe('SPOT_CANT_RETURN');
    });

    it('lets its maker delete it only while nobody else added to it, else leave it to the community', async () => {
      const placeId = await aliceSpot();
      // Nothing from others yet: nothing to leave.
      const nothing = await as(alice)
        .post(`/v1/places/${placeId}/leave`)
        .expect(409);
      expect(nothing.body.error.code).toBe('SPOT_NO_CONTRIBUTIONS');
      const mine = await readyPlacePhoto(app, alice, placeId);
      const { body: aliceMain } = await as(alice)
        .post(`/v1/places/${placeId}/comments`)
        .send({ body: 'Sunset is best' })
        .expect(201);
      const { body: aliceAlone } = await as(alice)
        .post(`/v1/places/${placeId}/comments`)
        .send({ body: 'Bring a jacket' })
        .expect(201);
      const { body: bobsReply } = await as(bob)
        .post(`/v1/places/${placeId}/comments`)
        .send({ body: 'Agreed', parentId: aliceMain.id })
        .expect(201);
      expect(await mySpot(alice, placeId)).toMatchObject({
        canDelete: false,
        canLeave: true,
      });
      const refused = await as(alice)
        .delete(`/v1/places/${placeId}`)
        .expect(409);
      expect(refused.body.error.code).toBe('SPOT_HAS_CONTRIBUTIONS');
      await as(bob).post(`/v1/places/${placeId}/leave`).expect(404);

      await as(alice).post(`/v1/places/${placeId}/leave`).expect(204);
      expect(await place(placeId)).toMatchObject({
        createdById: null,
        communityAt: expect.any(Date),
        photosOpenAt: expect.any(Date),
        mapState: 'spark',
      });
      // Her photos and comments go; a comment with others' replies stays as a grey line.
      expect(await prisma.photo.count({ where: { id: mine } })).toBe(0);
      expect(
        await prisma.comment.count({ where: { id: aliceAlone.id as string } }),
      ).toBe(0);
      expect(
        await prisma.comment.findUniqueOrThrow({
          where: { id: aliceMain.id as string },
        }),
      ).toMatchObject({ deletion: 'deleted' });
      expect(
        await prisma.comment.count({ where: { id: bobsReply.id as string } }),
      ).toBe(1);
      // Nobody owns it now: no Edit, no Delete, anyone adds photos.
      const details = await as(alice).get(`/v1/places/${placeId}`).expect(200);
      expect(details.body).toMatchObject({
        mySpot: null,
        community: true,
        canAddPhotos: true,
        addedBy: null,
      });
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Mine again' })
        .expect(404);
      await as(alice).delete(`/v1/places/${placeId}`).expect(404);
      await as(bob)
        .post(`/v1/places/${placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(201);
    });

    it('lets its maker delete a hot spot that only has flames from others', async () => {
      const placeId = await aliceSpot();
      const fans: Session[] = [];
      for (let i = 0; i < 5; i++) {
        fans.push(await onboardedUser(app, `flamer${i}`));
      }
      await oldEnough(app, ...fans);
      for (const fan of fans) {
        await as(fan).put(`/v1/places/${placeId}/hot`).expect(200);
      }
      expect(await place(placeId)).toMatchObject({
        mapState: 'hot',
        photosOpenAt: expect.any(Date),
      });
      // Flames alone never count (Shahin, 2026-12-13): it can still go.
      expect(await mySpot(alice, placeId)).toMatchObject({
        canDelete: true,
        canLeave: false,
      });
      await as(alice).delete(`/v1/places/${placeId}`).expect(204);
      expect(
        await prisma.place.findUnique({ where: { id: placeId } }),
      ).toBeNull();
    });

    it('opens a spot’s public album to everyone once it was hot', async () => {
      const placeId = await aliceSpot();
      const ask = () =>
        as(bob)
          .post(`/v1/places/${placeId}/photos/upload-url`)
          .send({ mimeType: 'image/jpeg', bytes: 1000 });
      await ask().expect(403);
      expect(
        (await as(bob).get(`/v1/places/${placeId}`).expect(200)).body
          .canAddPhotos,
      ).toBe(false);
      const fans: Session[] = [];
      for (let i = 0; i < 5; i++) {
        fans.push(await onboardedUser(app, `fan${i}`));
      }
      await oldEnough(app, ...fans);
      for (const fan of fans) {
        await as(fan).put(`/v1/places/${placeId}/hot`).expect(200);
      }
      expect(await place(placeId)).toMatchObject({
        mapState: 'hot',
        photosOpenAt: expect.any(Date),
      });
      expect(
        (await as(bob).get(`/v1/places/${placeId}`).expect(200)).body.hot,
      ).toBe(true);
      await ask().expect(201);
      // It stays open after the spot cools down.
      await as(fans[0]).delete(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('spark');
      expect(
        (await as(bob).get(`/v1/places/${placeId}`).expect(200)).body.hot,
      ).toBe(false);
      await ask().expect(201);
      // Flames once it was hot are others' work: Delete is gone.
      expect(await mySpot(alice, placeId)).toMatchObject({
        canDelete: false,
        canLeave: true,
      });
    });

    it('takes comments on an OSM place too, which nobody but reports moderates', async () => {
      const osm = await prisma.place.create({
        data: {
          name: 'Stadtpark',
          normalizedName: 'stadtpark',
          searchText: 'stadtpark',
          category: 'park',
          lat: FAR.lat,
          lng: FAR.lng,
          source: 'osm',
          osmType: 'way',
          osmId: 77n,
        },
      });
      const { body: comment } = await as(bob)
        .post(`/v1/places/${osm.id}/comments`)
        .send({ body: 'Great for a picnic' })
        .expect(201);
      expect(comment).toMatchObject({ placeId: osm.id, markerId: null });
      const listed = await as(alice)
        .get(`/v1/places/${osm.id}/comments`)
        .expect(200);
      // No maker: only its author takes it down.
      expect(listed.body.items).toEqual([
        expect.objectContaining({ id: comment.id, canDelete: false }),
      ]);
      expect(
        (await as(alice).get(`/v1/places/${osm.id}`).expect(200)).body
          .commentCount,
      ).toBe(1);
      await as(alice)
        .put(`/v1/likes/comment/${comment.id as string}`)
        .expect(200);
      await as(alice)
        .delete(`/v1/comments/${comment.id as string}`)
        .expect(403);
      await as(bob)
        .delete(`/v1/comments/${comment.id as string}`)
        .expect(204);
    });

    it('keeps comments on a spot like on a stop; its maker moderates them', async () => {
      const placeId = await aliceSpot();
      const { body: comment } = await as(bob)
        .post(`/v1/places/${placeId}/comments`)
        .send({ body: 'Lovely spot' })
        .expect(201);
      expect(comment).toMatchObject({ placeId, markerId: null });
      const listed = await as(alice)
        .get(`/v1/places/${placeId}/comments`)
        .expect(200);
      expect(listed.body.items).toEqual([
        expect.objectContaining({ id: comment.id, canDelete: true }),
      ]);
      expect(
        (await as(bob).get(`/v1/places/${placeId}`).expect(200)).body
          .commentCount,
      ).toBe(1);
      const carol = await onboardedUser(app, 'carol');
      const others = await as(carol)
        .get(`/v1/places/${placeId}/comments`)
        .expect(200);
      expect(others.body.items[0].canDelete).toBe(false);
      await as(carol)
        .put(`/v1/likes/comment/${comment.id as string}`)
        .expect(200);
      await as(alice)
        .delete(`/v1/comments/${comment.id as string}`)
        .expect(204);
      // Like a trip owner's: a grey line marked removed.
      expect(
        (await as(bob).get(`/v1/places/${placeId}/comments`).expect(200)).body
          .items,
      ).toEqual([
        expect.objectContaining({ id: comment.id, deletion: 'removed' }),
      ]);

      // A trip spot has no comments: they live on its stops.
      const { body: stop } = await addStop(alice, trip.days[0].id, {
        name: 'Gelato corner',
        location: FAR,
      }).expect(201);
      await as(alice)
        .post(`/v1/places/${stop.placeId as string}/comments`)
        .send({ body: 'Hi' })
        .expect(404);
    });
  });

  describe('trust and Pro', () => {
    const trust = () => app.get(TrustService);
    const trusted = async (session: Session) =>
      (await as(session).get('/v1/me').expect(200)).body.trusted as boolean;
    const ageDays = (session: Session, days: number) =>
      prisma.user.update({
        where: { id: session.userId },
        data: { createdAt: new Date(Date.now() - days * DAY_MS) },
      });

    it('gives the star once others confirmed the work of an old enough account, a strike pauses it until it stops counting', async () => {
      const changes: TrustChange[] = [];
      const listener = (event: DomainEvent<TrustChange>) =>
        changes.push(event.data);
      app.get(EventEmitter2).on(DomainEvents.TRUST_CHANGED, listener);
      try {
        const placeId = await aliceSpot();
        await prisma.place.update({
          where: { id: placeId },
          data: { approvedAt: new Date() },
        });
        // Too young (APP_TRUST_MIN_ACCOUNT_DAYS 30).
        await ageDays(alice, 29);
        await trust().refresh(null);
        expect(await trusted(alice)).toBe(false);
        await ageDays(alice, 31);
        expect(await trust().refresh(null)).toBe(1);
        expect(await trusted(alice)).toBe(true);
        // Everywhere a person is shown.
        const seen = await as(bob).get(`/v1/users/alice`).expect(200);
        expect(seen.body.user).toMatchObject({ trusted: true });
        // Earned and kept: the spot that earned it going away doesn't take it.
        await prisma.place.update({
          where: { id: placeId },
          data: { approvedAt: null },
        });
        expect(await trust().refresh(null)).toBe(0);
        expect(await trusted(alice)).toBe(true);

        await as(admin)
          .post(`/v1/admin/users/${alice.userId}/strike`)
          .send({ reason: 'spam' })
          .expect(201);
        expect(await trusted(alice)).toBe(false);
        // Not back while the strike counts.
        await trust().refresh(null);
        expect(await trusted(alice)).toBe(false);
        // Back once it stops counting (APP_MAP_STRIKE_EXPIRY_DAYS 365), without earning it again.
        await prisma.userStrike.updateMany({
          where: { userId: alice.userId },
          data: { createdAt: new Date(Date.now() - 366 * DAY_MS) },
        });
        expect(await trust().refresh(null)).toBe(1);
        expect(await trusted(alice)).toBe(true);
        expect(changes).toEqual([
          { userId: alice.userId, change: 'earned' },
          { userId: alice.userId, change: 'paused' },
          { userId: alice.userId, change: 'back' },
        ]);
      } finally {
        app.get(EventEmitter2).off(DomainEvents.TRUST_CHANGED, listener);
      }
    });

    it('shows the star screen from the server, in my language, with only what is true', async () => {
      // Shahin 2026-12-13: the list changes on the backend, without an app update.
      const screen = async (lang = 'en') =>
        (
          await as(alice)
            .get('/v1/me/star')
            .set('Accept-Language', lang)
            .expect(200)
        ).body;
      expect(await screen()).toEqual({
        state: 'none',
        title: 'Earn the trusted star',
        body: 'Share real places and good photos. People will notice.',
        perks: [
          { icon: 'star', text: 'Everyone sees your star' },
          { icon: 'vote', text: 'Your vote on new spots counts more' },
          { icon: 'photo', text: 'Add photos to chain places' },
        ],
        footer: 'It comes once people love your spots or photos.',
        button: 'Got it',
      });
      const now = new Date();
      await prisma.user.update({
        where: { id: alice.userId },
        data: { trustEarnedAt: now, trustedAt: now },
      });
      expect(await screen()).toMatchObject({
        state: 'shown',
        title: "You're a star!",
        button: 'Yay!',
      });
      expect((await screen('de')).title).toBe('Du bist ein Star!');
      await prisma.user.update({
        where: { id: alice.userId },
        data: { trustedAt: null },
      });
      expect(await screen()).toMatchObject({
        state: 'paused',
        title: 'Your star is paused',
      });
    });

    it('counts likes on photos for the star, Pro or not, and tells a suspended account nothing', async () => {
      const placeId = await aliceSpot();
      await prisma.place.update({
        where: { id: placeId },
        data: { photosOpenAt: new Date() },
      });
      const photoId = await readyPlacePhoto(app, bob, placeId);
      await prisma.photo.update({
        where: { id: photoId },
        data: { likeCount: 9 },
      });
      // Pro reaches it at the same age as anyone (Shahin, 2026-12-13: stars aren't bought).
      await prisma.entitlement.create({
        data: { userId: bob.userId, feature: 'routes', source: 'manual' },
      });
      await ageDays(bob, 20);
      // A like is checked at once: the tenth makes it, but bob is too young.
      const fan = await onboardedUser(app, 'fan');
      await as(fan).put(`/v1/likes/photo/${photoId}`).expect(200);
      expect(await trusted(bob)).toBe(false);
      await ageDays(bob, 31);
      await as(fan).delete(`/v1/likes/photo/${photoId}`).expect(200);
      await as(fan).put(`/v1/likes/photo/${photoId}`).expect(200);
      expect(await trusted(bob)).toBe(true);
      // Kept when likes go down again.
      await as(fan).delete(`/v1/likes/photo/${photoId}`).expect(200);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: bob.userId } }))
          .trustedAt,
      ).not.toBeNull();

      const changes: TrustChange[] = [];
      const listener = (event: DomainEvent<TrustChange>) =>
        changes.push(event.data);
      app.get(EventEmitter2).on(DomainEvents.TRUST_CHANGED, listener);
      try {
        await prisma.user.update({
          where: { id: bob.userId },
          data: { status: 'suspended' },
        });
        expect(await trust().refresh([bob.userId])).toBe(1);
        expect(changes).toEqual([]);
        await prisma.user.update({
          where: { id: bob.userId },
          data: { status: 'active' },
        });
        await trust().refresh([bob.userId]);
        expect(changes).toEqual([{ userId: bob.userId, change: 'back' }]);
      } finally {
        app.get(EventEmitter2).off(DomainEvents.TRUST_CHANGED, listener);
      }
    });

    it('weighs a trusted vote 3 and lets trusted people add to brand places', async () => {
      const placeId = await aliceSpot();
      await ageDays(bob, 40);
      await prisma.user.update({
        where: { id: bob.userId },
        data: { trustedAt: new Date() },
      });
      await as(bob)
        .post(`/v1/places/${placeId}/vote`)
        .send({ real: true })
        .expect(200);
      expect(
        await prisma.placeVote.findFirstOrThrow({
          where: { placeId, userId: bob.userId },
        }),
      ).toMatchObject({ weight: 3 });

      const brand = await prisma.brand.create({
        data: { name: 'Zara', wikidataId: 'Q147662' },
      });
      const shopId = await insertPlace(app, {
        name: 'Zara',
        lat: 48.21,
        lng: 16.37,
        category: 'shopping',
      });
      await prisma.place.update({
        where: { id: shopId },
        data: { brandId: brand.id },
      });
      const canAdd = async (session: Session) =>
        (await as(session).get(`/v1/places/${shopId}`).expect(200)).body
          .canAddPhotos as boolean;
      expect(await canAdd(bob)).toBe(true);
      expect(await canAdd(alice)).toBe(false);
    });

    it('lets Pro and trusted people share spots without the first-week wait', async () => {
      await aliceSpot();
      expect(
        (await as(alice).get('/v1/me').expect(200)).body.spotShareWaitDays,
      ).toBeGreaterThan(0);
      await prisma.entitlement.create({
        data: { userId: alice.userId, feature: 'routes', source: 'manual' },
      });
      expect(
        (await as(alice).get('/v1/me').expect(200)).body.spotShareWaitDays,
      ).toBeNull();
      await makeSpot(alice, { name: 'Gelato corner', location: FAR }).expect(
        201,
      );
      await makeSpot(bob, {
        name: 'Kiosk',
        location: { lat: 48.23, lng: 16.37 },
      }).expect(201);
      await prisma.user.update({
        where: { id: bob.userId },
        data: { trustedAt: new Date() },
      });
      await makeSpot(bob, {
        name: 'Bakery',
        location: { lat: 48.25, lng: 16.37 },
      }).expect(201);
    });

    it('counts flames only from accounts older than APP_MIN_ACCOUNT_DAYS, and the nightly recount adds them later', async () => {
      const placeId = await aliceSpot();
      const young = await onboardedUser(app, 'young');
      const marked = await as(young)
        .put(`/v1/places/${placeId}/hot`)
        .expect(200);
      expect((await place(placeId)).popularity).toBe(0);
      // Everyone still sees the flame (Shahin, 2026-12-13): only the checks leave it out.
      expect(marked.body.hotCount).toBe(1);
      const seen = await as(bob).get(`/v1/places/${placeId}`).expect(200);
      expect(seen.body.hotCount).toBe(1);
      await ageDays(young, 8);
      await new CountersService(
        prisma,
        app.get(PopularityService),
      ).recountAll();
      expect((await place(placeId)).popularity).toBe(1);
    });
  });

  describe('reports and appeals', () => {
    it('hides a spot at counted reports, strikes its maker, and restores it on appeal', async () => {
      const placeId = await aliceSpot();
      const reporters = await oldAccounts(4, 'old');
      const newcomer = await onboardedUser(app, 'newcomer');
      for (const reporter of reporters) {
        await report(reporter, placeId, 'fake_place').expect(201);
      }
      // A new account's report reaches the admin, but doesn't count.
      await report(newcomer, placeId).expect(201);
      expect((await place(placeId)).mapState).toBe('spark');

      const [fifth] = await oldAccounts(1, 'late');
      await report(fifth, placeId, 'fake_place').expect(201);
      const hidden = await place(placeId);
      expect(hidden).toMatchObject({
        mapState: 'hidden',
        hiddenReason: 'fake_place',
        hiddenFromState: 'spark',
      });
      expect(
        await prisma.userStrike.count({
          where: { userId: alice.userId, removedAt: null },
        }),
      ).toBe(1);
      expect(
        await prisma.report.count({
          where: { targetId: placeId, status: 'open', action: 'auto_hide' },
        }),
      ).toBe(6);
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'hidden',
        hiddenReason: 'fake_place',
        appealStatus: null,
      });

      await as(bob)
        .post('/v1/appeals')
        .send({ targetType: 'place', targetId: placeId })
        .expect(404);
      const appeal = await as(alice)
        .post('/v1/appeals')
        .send({
          targetType: 'place',
          targetId: placeId,
          message: 'A real bench',
        })
        .expect(201);
      const again = await as(alice)
        .post('/v1/appeals')
        .send({ targetType: 'place', targetId: placeId })
        .expect(409);
      expect(again.body.error.code).toBe('ALREADY_APPEALED');
      expect((await mySpot(alice, placeId)).appealStatus).toBe('open');

      await as(alice).get('/v1/admin/appeals').expect(403);
      const queue = await as(admin).get('/v1/admin/appeals').expect(200);
      expect(queue.body.items).toEqual([
        expect.objectContaining({
          id: appeal.body.id,
          targetType: 'place',
          message: 'A real bench',
          hiddenReason: 'fake_place',
          user: expect.objectContaining({ username: 'alice' }),
        }),
      ]);
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.body.id as string}`)
        .send({ decision: 'restore' })
        .expect(200);
      const restored = await place(placeId);
      expect(restored.mapState).toBe('spark');
      expect(restored.sparkUntil!.getTime()).toBeGreaterThan(
        Date.now() + 13 * DAY_MS,
      );
      expect(
        await prisma.userStrike.count({
          where: { userId: alice.userId, removedAt: null },
        }),
      ).toBe(0);
      expect(
        await prisma.report.count({
          where: { targetId: placeId, status: 'open' },
        }),
      ).toBe(0);
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.body.id as string}`)
        .send({ decision: 'uphold' })
        .expect(404);
    });

    it('brings a spot back when an admin dismisses the reports that hid it', async () => {
      const placeId = await aliceSpot();
      for (const reporter of await oldAccounts(5, 'old')) {
        await report(reporter, placeId).expect(201);
      }
      expect((await place(placeId)).mapState).toBe('hidden');
      const report0 = await prisma.report.findFirstOrThrow({
        where: { targetId: placeId },
      });
      await as(admin)
        .patch(`/v1/admin/reports/${report0.id}`)
        .send({ action: 'dismiss' })
        .expect(200);
      expect((await place(placeId)).mapState).toBe('spark');
    });

    it('only takes fake_place for spots, and only spots of others', async () => {
      const placeId = await aliceSpot();
      const wrong = await as(bob)
        .post('/v1/reports')
        .send({ targetType: 'trip', targetId: trip.id, reason: 'fake_place' })
        .expect(400);
      expect(wrong.body.error.details.fields).toEqual({
        reason: ['notApplicable'],
      });
      await report(alice, placeId).expect(404);
    });

    it('suspends the maker at once on severe reports; they appeal or delete the account signed out', async () => {
      const placeId = await aliceSpot();
      for (const reporter of await oldAccounts(2, 'old')) {
        await report(reporter, placeId, 'hate').expect(201);
      }
      expect((await place(placeId)).mapState).toBe('hidden');
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } }))
          .status,
      ).toBe('suspended');

      const signIn = () =>
        request(app.getHttpServer())
          .post('/v1/auth/dev')
          .send({ subject: 'alice' });
      const refused = await signIn().expect(403);
      expect(refused.body.error).toMatchObject({
        code: 'ACCOUNT_SUSPENDED',
        details: {
          appealStatus: 'none',
          appealToken: expect.any(String),
          about: 'Benchie',
          username: (
            await prisma.user.findUniqueOrThrow({
              where: { id: alice.userId },
            })
          ).username,
        },
      });
      const token = refused.body.error.details.appealToken as string;

      await api(app)
        .anonymous.post('/v1/auth/appeal')
        .send({ appealToken: token, message: 'I meant no harm' })
        .expect(201);
      const twice = await api(app)
        .anonymous.post('/v1/auth/appeal')
        .send({ appealToken: token })
        .expect(409);
      expect(twice.body.error.code).toBe('ALREADY_APPEALED');
      expect((await signIn().expect(403)).body.error.details.appealStatus).toBe(
        'open',
      );

      expect(
        await prisma.userStrike.count({
          where: { userId: alice.userId, removedAt: null },
        }),
      ).toBe(1);
      const [appeal] = (await as(admin).get('/v1/admin/appeals').expect(200))
        .body.items as { id: string; targetType: string }[];
      expect(appeal.targetType).toBe('user');
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.id}`)
        .send({ decision: 'restore' })
        .expect(200);
      // A fresh start: the restore clears every strike.
      expect(
        await prisma.userStrike.count({
          where: { userId: alice.userId, removedAt: null },
        }),
      ).toBe(0);
      const back = await signIn().expect(200);
      const me = () =>
        request(app.getHttpServer())
          .get('/v1/me')
          .auth(back.body.accessToken as string, { type: 'bearer' })
          .expect(200);
      expect((await me()).body.welcomeBack).toBe(true);
      expect((await me()).body.welcomeBack).toBe(false);
      // Not suspended any more: the old token is worth nothing.
      const stale = await api(app)
        .anonymous.post('/v1/auth/appeal/delete-account')
        .send({ appealToken: token })
        .expect(401);
      expect(stale.body.error.code).toBe('APPEAL_TOKEN_INVALID');

      await prisma.user.update({
        where: { id: alice.userId },
        data: { status: 'suspended' },
      });
      const again = (await signIn().expect(403)).body.error.details
        .appealToken as string;
      await api(app)
        .anonymous.post('/v1/auth/appeal/delete-account')
        .send({ appealToken: again })
        .expect(202);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } }))
          .status,
      ).toBe('deleting');

      // The worker removes the sign-in with the account; the same sign-in can't sign up again.
      await prisma.authIdentity.deleteMany({ where: { userId: alice.userId } });
      const held = await signIn().expect(403);
      expect(held.body.error.code).toBe('SUSPENDED_ACCOUNT_DELETED');
      const [hold] = await prisma.signInHold.findMany();
      expect(hold.hash).not.toContain('alice');
      expect(hold.until.getTime()).toBeGreaterThan(Date.now() + 364 * DAY_MS);
      // Another sign-in is free, and the hold ends on its day.
      await request(app.getHttpServer())
        .post('/v1/auth/dev')
        .send({ subject: 'alice2' })
        .expect(200);
      await prisma.signInHold.updateMany({
        data: { until: new Date(Date.now() - 1000) },
      });
      await signIn().expect(200);
    });
  });
});
