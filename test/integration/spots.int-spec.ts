import type { INestApplication } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { SpotStateService } from '../../src/modules/places/spot-state.service';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { jpegWithGps, readyPhoto, upload } from '../utils/photos';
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

  /** Alice's spot, new on the map. */
  async function aliceSpot(name = 'Benchie'): Promise<string> {
    const { body } = await addStop(alice, trip.days[0].id, {
      name,
      location: SPOT,
      putOnMap: true,
    }).expect(201);
    return body.placeId as string;
  }

  async function mySpot(session: Session, placeId: string): Promise<MySpot> {
    const { body } = await as(session).get(`/v1/places/${placeId}`).expect(200);
    return body.mySpot as MySpot;
  }

  async function place(id: string) {
    return prisma.place.findUniqueOrThrow({ where: { id } });
  }

  /** People whose reports count (accounts older than APP_REPORT_MIN_ACCOUNT_DAYS). */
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
        isTripinly: true,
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
      // Taken off the map (private again), it stays in my list and count, ranked like the rest (Shahin, 2026-12-01).
      await prisma.place.update({
        where: { id: placeId },
        data: { mapState: 'private' },
      });
      expect(
        (await as(alice).get(`/v1/users/${username}`).expect(200)).body
          .spotCount,
      ).toBe(1);
      const listed = await as(alice).get('/v1/me/spots').expect(200);
      expect(listed.body.items).toHaveLength(1);
      expect(listed.body.items[0]).toMatchObject({
        id: placeId,
        mySpot: { state: 'private', isPublic: false },
      });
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

    it('lists my spots hot first, then new, then public, then hidden, then private, most flames first in each', async () => {
      const spots: [
        string,
        'hot' | 'spark' | 'public' | 'hidden' | 'private',
        number,
      ][] = [
        ['Quiet', 'private', 50],
        ['Fresh', 'spark', 1],
        ['Warm', 'hot', 10],
        ['Gone', 'public', 5],
        ['Reported', 'hidden', 9],
        ['Hottest', 'hot', 20],
        ['Newer', 'spark', 3],
      ];
      for (const [name, mapState, popularity] of spots) {
        await prisma.place.create({
          data: {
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
        'Newer',
        'Fresh',
        'Gone',
        'Reported',
        'Quiet',
      ]);
      const username = (
        await prisma.user.findUniqueOrThrow({ where: { id: alice.userId } })
      ).username!;
      // Public after its days, it stays on their profile too (Shahin, 2026-12-04).
      expect(await names(bob, `/v1/users/${username}/spots`)).toEqual([
        'Hottest',
        'Warm',
        'Newer',
        'Fresh',
        'Gone',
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
        ['Newer', false],
        ['Fresh', false],
        ['Gone', false],
      ]);
    });

    it("gives another trip's stop at a spot its photo, the globe only on the maker's trip", async () => {
      const privateTrip = await createTrip(alice, 'private');
      const { body: made } = await addStop(alice, privateTrip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
        putOnMap: true,
        newSpotConfirmed: true,
      }).expect(201);
      await readyPhoto(app, alice, made.id as string);
      const placeId = made.placeId as string;
      expect((await place(placeId)).mapState).toBe('spark');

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

      const refused = await addStop(bob, bobsTrip.days[0].id, {
        name: 'Benchie',
        location: NEAR,
        putOnMap: true,
      }).expect(409);
      expect(refused.body.error.code).toBe('SIMILAR_SPOTS_FOUND');
      expect(refused.body.error.details.matches[0].id).toBe(placeId);
      expect(
        await prisma.marker.count({ where: { createdById: bob.userId } }),
      ).toBe(0);

      const mine = await addStop(bob, bobsTrip.days[0].id, {
        name: 'Benchie',
        location: NEAR,
        putOnMap: true,
        newSpotConfirmed: true,
      }).expect(201);
      expect(mine.body.placeId).not.toBe(placeId);
      expect((await place(mine.body.placeId as string)).mapState).toBe('spark');
    });

    it('keeps a second spot private in the week after the first, with the stop saved', async () => {
      await aliceSpot();
      const refused = await addStop(alice, trip.days[0].id, {
        name: 'Gelato corner',
        location: FAR,
        putOnMap: true,
      }).expect(403);
      expect(refused.body.error.code).toBe('SPOT_MAP_LIMIT');
      const marker = await prisma.marker.findUniqueOrThrow({
        where: { id: refused.body.error.details.markerId as string },
        include: { place: true },
      });
      expect(marker.place.mapState).toBe('private');
    });

    it('lets the first spot go back on the map during its week, another one not', async () => {
      const placeId = await aliceSpot();
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ public: false })
        .expect(200);
      expect((await place(placeId)).mapState).toBe('private');
      // Off and on again: no wait for a spot that was on the map before, its days run on.
      expect(await mySpot(alice, placeId)).toMatchObject({
        canPublish: true,
        sharedBefore: true,
      });
      const back = await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ public: true })
        .expect(200);
      expect(back.body.mySpot).toMatchObject({ isPublic: true });
      expect((await place(placeId)).mapState).toBe('spark');
      const me = await as(alice).get('/v1/me').expect(200);
      expect(me.body.spotShareWaitDays).toBe(7);

      const other = await addStop(alice, trip.days[0].id, {
        name: 'Gelato corner',
        location: FAR,
      }).expect(201);
      expect(await mySpot(alice, other.body.placeId as string)).toMatchObject({
        sharedBefore: false,
      });
      const refused = await as(alice)
        .post(`/v1/places/${other.body.placeId as string}/publish`)
        .send({ confirmed: true })
        .expect(403);
      expect(refused.body.error.code).toBe('SPOT_MAP_LIMIT');
    });

    it('puts a spot back with no similar check, and only a new one counts against the cap', async () => {
      const placeId = await aliceSpot();
      // Bob's spot of the same name right there: a first share would be stopped by it.
      const bobsTrip = await createTrip(bob, 'public');
      await addStop(bob, bobsTrip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
        putOnMap: true,
        newSpotConfirmed: true,
      }).expect(201);
      const toggle = (on: boolean) =>
        as(alice).patch(`/v1/places/${placeId}`).send({ public: on });
      await toggle(false).expect(200);
      await toggle(true).expect(200);
      expect((await place(placeId)).mapState).toBe('spark');

      // At the hidden cap a new spot stays private; a hot one goes back.
      const fillCap = () =>
        prisma.spotMapUse.createMany({
          data: Array.from({ length: 20 }, () => ({
            userId: alice.userId,
            placeId,
          })),
        });
      await toggle(false).expect(200);
      await fillCap();
      const refused = await toggle(true).expect(429);
      expect(refused.body.error.code).toBe('SPOT_MAP_COOLDOWN');
      expect((await place(placeId)).mapState).toBe('private');

      await prisma.spotMapUse.deleteMany({ where: { userId: alice.userId } });
      await toggle(true).expect(200);
      for (let i = 0; i < 5; i++) {
        const fan = await onboardedUser(app, `fan${i}`);
        await as(fan).put(`/v1/places/${placeId}/hot`).expect(200);
      }
      expect((await place(placeId)).mapState).toBe('hot');
      await toggle(false).expect(200);
      await fillCap();
      const uses = await prisma.spotMapUse.count({
        where: { userId: alice.userId },
      });
      const back = await toggle(true).expect(200);
      expect(back.body.mySpot).toMatchObject({ state: 'hot', isPublic: true });
      expect(
        await prisma.spotMapUse.count({ where: { userId: alice.userId } }),
      ).toBe(uses);
    });

    it('keeps the rest of an edit when Public on hits a share limit, the spot private', async () => {
      await aliceSpot();
      const other = await addStop(alice, trip.days[0].id, {
        name: 'Gelato corner',
        location: FAR,
      }).expect(201);
      const placeId = other.body.placeId as string;
      const refused = await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ public: true, description: 'Best pistachio' })
        .expect(403);
      expect(refused.body.error).toMatchObject({
        code: 'SPOT_MAP_LIMIT',
        details: { saved: true },
      });
      const saved = await place(placeId);
      expect(saved.description).toBe('Best pistachio');
      expect(saved.mapState).toBe('private');
    });

    it('deletes my spot for everyone; my stops go, others keep theirs on a copy nobody can edit or share', async () => {
      const placeId = await aliceSpot();
      const bobsTrip = await createTrip(bob, 'public');
      const bobsStop = await addStop(bob, bobsTrip.days[0].id, {
        placeId,
      }).expect(201);

      await as(bob).delete(`/v1/places/${placeId}`).expect(404);
      await as(alice).delete(`/v1/places/${placeId}`).expect(204);

      expect(await prisma.place.findUnique({ where: { id: placeId } })).toBe(
        null,
      );
      expect(
        await prisma.marker.count({ where: { createdById: alice.userId } }),
      ).toBe(0);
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
        .send({ name: 'Mine now', public: true })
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

    it("keeps the maker's photos with the spot when their stop goes; only Delete spot takes them", async () => {
      const photo = (id: string) =>
        prisma.photo.findUniqueOrThrow({ where: { id } });
      // Private first: Alice's photo sits on her stop until the spot goes on the map, then it is the spot's.
      const privateTrip = await createTrip(alice, 'private');
      const { body: made } = await addStop(alice, privateTrip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = made.placeId as string;
      const before = await readyPhoto(app, alice, made.id as string);
      expect(await photo(before)).toMatchObject({ markerId: made.id });
      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      expect(await photo(before)).toMatchObject({
        placeId,
        markerId: null,
        tripId: null,
      });
      // On the map: a new photo on her stop goes to the spot at once; an editor's stays on the stop.
      const after = await readyPhoto(app, alice, made.id as string);
      expect(await photo(after)).toMatchObject({ placeId, markerId: null });
      // Her stop's grid still shows them, and one still uploading at the top.
      const { photo: pending } = await upload(
        app,
        alice,
        made.id as string,
        await jpegWithGps(),
      );
      await as(alice).post(`/v1/photos/${pending.id}/complete`).expect(202);
      const grid = await as(alice)
        .get(`/v1/markers/${made.id as string}/photos`)
        .expect(200);
      expect(
        (grid.body as { id: string; status: string }[]).map((p) => [
          p.id,
          p.status,
        ]),
      ).toEqual(
        expect.arrayContaining([
          [pending.id, 'processing'],
          [before, 'ready'],
          [after, 'ready'],
        ]),
      );
      expect(grid.body[0].id).toBe(pending.id);
      await as(alice)
        .post(`/v1/trips/${privateTrip.id}/members`)
        .send({ username: 'bob' })
        .expect(200);
      const bobs = await readyPhoto(app, bob, made.id as string);
      expect(await photo(bobs)).toMatchObject({ markerId: made.id });

      // Her stop goes; the spot keeps her photos (and its pin), Bob's went with the stop.
      await as(alice)
        .delete(`/v1/markers/${made.id as string}?confirm=true`)
        .expect(204);
      expect((await place(placeId)).mapState).toBe('spark');
      const seen = await as(bob).get(`/v1/places/${placeId}`).expect(200);
      expect(
        (seen.body.images as { id: string }[]).map((image) => image.id).sort(),
      ).toEqual([before, after].sort());
      expect(await prisma.photo.findUnique({ where: { id: bobs } })).toBe(null);

      // Delete spot takes everything.
      await as(alice).delete(`/v1/places/${placeId}`).expect(204);
      expect(
        await prisma.photo.count({
          where: { id: { in: [before, after, pending.id] } },
        }),
      ).toBe(0);
    });

    it("my photo on my spot covers my stop and its trip's card", async () => {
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
      // On the map, her upload is the spot's, and still her stop's first photo: its cover.
      const first = await readyPhoto(app, alice, made.id as string);
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: first } }),
      ).toMatchObject({ placeId, markerId: null });
      expect(
        (
          await prisma.marker.findUniqueOrThrow({
            where: { id: made.id as string },
          })
        ).coverPhotoId,
      ).toBe(first);
      const trips = await as(alice).get('/v1/me/trips').expect(200);
      expect(
        (
          trips.body.items as { id: string; coverPhotoId: string | null }[]
        ).find((trip) => trip.id === mine.id)?.coverPhotoId,
      ).toBe(first);
      // A second photo doesn't take over: the first stays the cover.
      await readyPhoto(app, alice, made.id as string);
      const cover = async () =>
        (
          await prisma.marker.findUniqueOrThrow({
            where: { id: made.id as string },
          })
        ).coverPhotoId;
      expect(await cover()).toBe(first);

      // Stops from before this rule get the same cover from the migration.
      await prisma.marker.update({
        where: { id: made.id as string },
        data: { coverPhotoId: null },
      });
      await prisma.$executeRawUnsafe(
        readFileSync(
          'prisma/migrations/20261130170000_spot_photo_stop_covers/migration.sql',
          'utf8',
        ),
      );
      expect(await cover()).toBe(first);
    });

    it("lists other people's trips with a spot only while it is on the map, never one I own or joined", async () => {
      const { body } = await addStop(alice, trip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
      }).expect(201);
      const placeId = body.placeId as string;
      const trips = async () =>
        (await as(alice).get(`/v1/places/${placeId}`).expect(200)).body
          .tripCount as number;
      expect(await trips()).toBe(0);

      await as(alice)
        .post(`/v1/places/${placeId}/publish`)
        .send({ confirmed: true })
        .expect(200);
      // My own public trip doesn't count; someone else's does.
      expect(await trips()).toBe(0);
      const bobsTrip = await createTrip(bob, 'public');
      await addStop(bob, bobsTrip.days[0].id, { placeId }).expect(201);
      expect(await trips()).toBe(1);
      const sheet = await as(alice)
        .get(`/v1/places/${placeId}/trips`)
        .expect(200);
      expect((sheet.body.items as { id: string }[]).map((t) => t.id)).toEqual([
        bobsTrip.id,
      ]);
      // Bob's own trip is "other" for Alice only while she isn't in it.
      const member = await prisma.tripMember.create({
        data: { tripId: bobsTrip.id, userId: alice.userId, role: 'editor' },
      });
      expect(await trips()).toBe(0);
      expect(
        (await as(alice).get(`/v1/places/${placeId}/trips`).expect(200)).body
          .items,
      ).toEqual([]);
      await prisma.tripMember.delete({ where: { id: member.id } });
      expect(await trips()).toBe(1);
      // In one of my trips (Bob's own): "other"; not in any of Dave's: plain.
      const dave = await onboardedUser(app, 'dave');
      const view = async (session: Session) =>
        (await as(session).get(`/v1/places/${placeId}`).expect(200)).body as {
          tripCount: number;
          inMyTrips: boolean;
        };
      expect(await view(bob)).toMatchObject({ tripCount: 1, inMyTrips: true });
      expect(await view(dave)).toMatchObject({
        tripCount: 2,
        inMyTrips: false,
      });

      // A private trip never counts nor lists: Carol's from the start, Bob's once he makes it private.
      const carol = await onboardedUser(app, 'carol');
      const carolsTrip = await createTrip(carol, 'private');
      await addStop(carol, carolsTrip.days[0].id, { placeId }).expect(201);
      expect(await trips()).toBe(1);
      await as(bob)
        .patch(`/v1/trips/${bobsTrip.id}`)
        .send({ visibility: 'private' })
        .expect(200);
      expect(await trips()).toBe(0);
      const none = await as(alice)
        .get(`/v1/places/${placeId}/trips`)
        .expect(200);
      expect(none.body.items).toEqual([]);
    });

    it('never refuses an old app: without putOnMap the spot stays private', async () => {
      await aliceSpot();
      const bobsTrip = await createTrip(bob, 'public');
      const { body } = await addStop(bob, bobsTrip.days[0].id, {
        name: 'Benchie',
        location: NEAR,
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

      const refused = await addStop(alice, trip.days[0].id, {
        name: 'Sunset view',
        location: SPOT,
        putOnMap: true,
      }).expect(409);
      expect(refused.body.error.code).toBe('SIMILAR_SPOTS_FOUND');
      expect(refused.body.error.details.matches[0].isMine).toBe(true);
      // Mine is new: never blocked.
      await addStop(alice, trip.days[0].id, {
        name: 'Sunset view',
        location: SPOT,
        putOnMap: true,
        newSpotConfirmed: true,
      }).expect((res) => expect(res.status).not.toBe(409));
    });
  });

  describe('flames and days', () => {
    it("goes hot at the bar without its maker's flame, stays on in its days, and after them stays public, hot again with the flames", async () => {
      const placeId = await aliceSpot();
      await as(alice).put(`/v1/places/${placeId}/hot`).expect(200);
      const flamers: Session[] = [];
      for (let i = 0; i < 5; i++) {
        flamers.push(await onboardedUser(app, `fan${i}`));
      }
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

      // After them it stays public below the bar, hot again at it (Shahin, 2026-12-04).
      await prisma.place.update({
        where: { id: placeId },
        data: { sparkUntil: new Date(Date.now() - 1000) },
      });
      await as(flamers[4]).put(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('hot');
      await as(flamers[4]).delete(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('public');
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'public',
        isPublic: true,
      });
      await as(flamers[4]).put(`/v1/places/${placeId}/hot`).expect(200);
      expect((await place(placeId)).mapState).toBe('hot');
    });

    it('keeps a hot spot’s flames while it is private, and puts it back hot once its days are over', async () => {
      const privateTrip = await createTrip(alice, 'private');
      const { body: made } = await addStop(alice, privateTrip.days[0].id, {
        name: 'Benchie',
        location: SPOT,
        putOnMap: true,
        newSpotConfirmed: true,
      }).expect(201);
      const placeId = made.placeId as string;
      for (let i = 0; i < 5; i++) {
        const fan = await onboardedUser(app, `fan${i}`);
        await as(fan).put(`/v1/places/${placeId}/hot`).expect(200);
      }
      expect((await place(placeId)).mapState).toBe('hot');
      const toggle = (on: boolean) =>
        as(alice).patch(`/v1/places/${placeId}`).send({ public: on });
      await toggle(false).expect(200);
      // Days over: at its bar it goes back hot (Shahin, 2026-12-01: "Put back on public map").
      await prisma.place.update({
        where: { id: placeId },
        data: { sparkUntil: new Date(Date.now() - 1000) },
      });
      const details = await as(alice).get(`/v1/places/${placeId}`).expect(200);
      expect(details.body).toMatchObject({
        hotCount: 5,
        mySpot: { state: 'private', canPublish: true, sharedBefore: true },
      });
      const listed = await as(alice).get('/v1/me/spots').expect(200);
      expect(listed.body.items[0]).toMatchObject({ id: placeId, hotCount: 5 });
      const back = await toggle(true).expect(200);
      expect(back.body.mySpot).toMatchObject({ state: 'hot', isPublic: true });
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
      const stop = await prisma.marker.findFirstOrThrow({ where: { placeId } });
      await readyPhoto(app, alice, stop.id);
      expect(await rowSpot()).toMatchObject({
        coverThumbUrl: expect.any(String),
      });
      // Retry is gone (Shahin, 2026-12-04).
      await as(alice).post(`/v1/places/${placeId}/retrial`).expect(404);
    });

    it('ends a new spot’s days in the check, and keeps it with no stop left (only Delete spot removes it)', async () => {
      const placeId = await aliceSpot();
      await prisma.place.update({
        where: { id: placeId },
        data: { sparkUntil: new Date(Date.now() - 1000) },
      });
      await app.get(SpotStateService).check();
      expect((await place(placeId)).mapState).toBe('public');

      const stop = await prisma.marker.findFirstOrThrow({ where: { placeId } });
      await as(alice).delete(`/v1/markers/${stop.id}`).expect(204);
      await app.get(SpotStateService).check();
      // Shahin, 2026-12-04: "Only a delete action should delete a spot".
      expect((await place(placeId)).mapState).toBe('public');
      const { body } = await as(alice).get('/v1/me/spots').expect(200);
      expect(body.items.map((item: { id: string }) => item.id)).toContain(
        placeId,
      );

      // Taken off the map with no stop, it stays too, private.
      await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ public: false })
        .expect(200);
      expect((await place(placeId)).mapState).toBe('private');

      await as(alice).delete(`/v1/places/${placeId}`).expect(204);
      expect(await prisma.place.count({ where: { id: placeId } })).toBe(0);
    });

    it('takes a spot off the map when its maker turns Public off, keeping its stop', async () => {
      const placeId = await aliceSpot();
      const { body } = await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ public: false })
        .expect(200);
      expect(body.mySpot).toMatchObject({ state: 'private', isPublic: false });
      expect(await prisma.marker.count({ where: { placeId } })).toBe(1);
      const editor = await as(alice)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Best view of the river' })
        .expect(200);
      expect(editor.body.description).toBe('Best view of the river');
      await as(bob)
        .patch(`/v1/places/${placeId}`)
        .send({ description: 'Mine now' })
        .expect(404);
    });

    it('keeps a spot’s days through Public off and on; once they are over it goes back public', async () => {
      const placeId = await aliceSpot();
      await prisma.user.update({
        where: { id: alice.userId },
        data: { createdAt: new Date(Date.now() - 8 * DAY_MS) },
      });
      const toggle = (on: boolean) =>
        as(alice).patch(`/v1/places/${placeId}`).send({ public: on });
      // Day 7 of 14: off, then on again later, with the same 7 days left.
      const until = new Date(Date.now() + 7 * DAY_MS - 60_000);
      await prisma.place.update({
        where: { id: placeId },
        data: { sparkUntil: until },
      });
      const off = await toggle(false).expect(200);
      expect(off.body.mySpot).toMatchObject({
        state: 'private',
        daysLeft: 7,
        canPublish: true,
      });
      const on = await toggle(true).expect(200);
      expect(on.body.mySpot).toMatchObject({ state: 'new', daysLeft: 7 });
      expect((await place(placeId)).sparkUntil).toEqual(until);

      // Off until its days are over: Public on makes it public, ranked by flames on the map (Shahin, 2026-12-04).
      await toggle(false).expect(200);
      await prisma.place.update({
        where: { id: placeId },
        data: { sparkUntil: new Date(Date.now() - 1000) },
      });
      expect(await mySpot(alice, placeId)).toMatchObject({
        state: 'private',
        daysLeft: 0,
        canPublish: true,
      });
      const back = await toggle(true).expect(200);
      expect(back.body.mySpot).toMatchObject({
        state: 'public',
        isPublic: true,
      });
      expect((await place(placeId)).sparkUntil!.getTime()).toBeLessThan(
        Date.now(),
      );
      // The maker did it: no "days over" notice.
      expect(
        await prisma.notification.count({
          where: { recipientId: alice.userId, type: 'spot_days_over' },
        }),
      ).toBe(0);
      // Public, it can still be made private.
      const privateAgain = await toggle(false).expect(200);
      expect(privateAgain.body.mySpot).toMatchObject({
        state: 'private',
        isPublic: false,
      });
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
