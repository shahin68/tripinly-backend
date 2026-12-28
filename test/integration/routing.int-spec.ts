import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { REDIS } from '../../src/common/redis/redis.module';
import { decodePolyline } from '../../src/modules/routing/geo';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { ORS_STUB_KEY, startOrsStub, type OrsStub } from '../utils/ors-stub';
import { insertPlace } from '../utils/places';

interface AlongBody {
  place: { id: string; name: string; prominence: number };
  distanceFromRouteMeters: number;
  positionAlongRoute: number;
  etaFromStartSeconds: number;
}

// An east-west line through Vienna, about 1.5 km long.
const FROM = { lat: 48.2, lng: 16.36 };
const TO = { lat: 48.2, lng: 16.38 };
const point = (p: { lat: number; lng: number }) => `${p.lat},${p.lng}`;

describe('Routing (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  let ors: OrsStub;
  let as: ReturnType<typeof api>['as'];
  let owner: Session;
  let stranger: Session;
  let trip: TripBody;
  let near: string;
  let far: string;

  beforeAll(async () => {
    ors = await startOrsStub();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    redis = app.get<Redis>(REDIS);
    as = api(app).as;
  });

  afterAll(async () => {
    await app.close();
    await ors.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await publishLegalDocuments(app);
    ors.mode = 'ok';
    ors.matrix = null;
    ors.requests = [];
    owner = await onboardedUser(app, 'owner');
    stranger = await onboardedUser(app, 'stranger');
    // Routes are Pindover Pro; both have it unless a test takes it away.
    await prisma.entitlement.createMany({
      data: [owner, stranger].map((user) => ({
        userId: user.userId,
        feature: 'routes',
        source: 'manual',
      })),
    });
    // ~110 m north of the line, and ~1.1 km north of it.
    near = await insertPlace(app, {
      name: 'Café Near',
      lat: 48.201,
      lng: 16.365,
      category: 'cafe',
    });
    far = await insertPlace(app, {
      name: 'Museum Far',
      lat: 48.21,
      lng: 16.37,
      category: 'museum',
    });
    trip = (
      await as(owner)
        .post('/v1/trips')
        .send({
          startDate: '2026-10-09',
          title: 'Vienna',
          visibility: 'public',
        })
        .expect(201)
    ).body as TripBody;
  });

  async function addMarker(
    lat: number,
    lng: number,
    name = `Pin ${lat},${lng}`,
  ): Promise<string> {
    const { body } = await as(owner)
      .post(`/v1/days/${trip.days[0].id}/markers`)
      .send({ name, location: { lat, lng } })
      .expect(201);
    return (body as { id: string }).id;
  }

  describe('GET /v1/routes', () => {
    it('returns the route line and listed places along the way', async () => {
      // A custom pin nobody liked is never listed.
      await insertPlace(app, {
        name: 'Our flat',
        lat: 48.2005,
        lng: 16.37,
        source: 'user',
      });
      const { body } = await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}`)
        .expect(200);

      expect(body.degraded).toBe(false);
      expect(body.attribution).toBe(
        '© openrouteservice.org | © OpenStreetMap contributors',
      );
      expect(decodePolyline(body.route.polyline)).toEqual([
        FROM,
        { lat: 48.2, lng: 16.37 },
        TO,
      ]);
      expect(body.route.distanceMeters).toBeGreaterThan(1700);
      expect(body.route.legs).toEqual([
        {
          fromMarkerId: null,
          toMarkerId: null,
          distanceMeters: body.route.distanceMeters,
          durationSeconds: body.route.durationSeconds,
        },
      ]);
      expect(body.alongTheWay.map((a: AlongBody) => a.place.id)).toEqual([
        near,
      ]);
      const [cafe] = body.alongTheWay as AlongBody[];
      // Every PlaceItem field is there, or the app can't read the answer.
      expect(cafe.place.prominence).toEqual(expect.any(Number));
      expect(cafe.distanceFromRouteMeters).toBeGreaterThan(90);
      expect(cafe.distanceFromRouteMeters).toBeLessThan(130);
      expect(cafe.positionAlongRoute).toBeCloseTo(0.25, 1);
      expect(cafe.etaFromStartSeconds).toBeCloseTo(
        body.route.durationSeconds * cafe.positionAlongRoute,
        -1,
      );

      // What went to openrouteservice: [lng, lat] and the key.
      expect(ors.requests).toHaveLength(1);
      expect(ors.requests[0].path).toBe('/v2/directions/foot-walking/geojson');
      expect(ors.requests[0].authorization).toBe(ORS_STUB_KEY);
      expect(ors.requests[0].body.coordinates).toEqual([
        [FROM.lng, FROM.lat],
        [TO.lng, TO.lat],
      ]);
    });

    it("leaves out the places at the route's ends by their ids", async () => {
      const start = await insertPlace(app, {
        name: 'Start',
        ...FROM,
        category: 'cafe',
      });
      const end = await insertPlace(app, {
        name: 'End',
        ...TO,
        category: 'museum',
      });
      const all = await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}`)
        .expect(200);
      expect(
        all.body.alongTheWay.map((a: AlongBody) => a.place.id).sort(),
      ).toEqual([start, near, end].sort());

      const { body } = await as(stranger)
        .get(
          `/v1/routes?from=${point(FROM)}&to=${point(TO)}&fromPlaceId=${start}&toPlaceId=${end}`,
        )
        .expect(200);
      expect(body.alongTheWay.map((a: AlongBody) => a.place.id)).toEqual([
        near,
      ]);
    });

    it('reaches as far from the line as the setting says', async () => {
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'APP_ALONG_THE_WAY_WALKING_METERS'
            ? 1200
            : get(key, options as never),
        );
      try {
        const { body } = await as(stranger)
          .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}`)
          .expect(200);
        expect(
          body.alongTheWay.map((a: AlongBody) => a.place.id).sort(),
        ).toEqual([near, far].sort());
        // The filter chips count the same places.
        expect(body.alongTheWayCounts).toContainEqual({
          category: 'museum',
          count: 1,
        });
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('widens the search when driving and filters by category', async () => {
      const driving = await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}&mode=driving`)
        .expect(200);
      expect(
        driving.body.alongTheWay.map((a: AlongBody) => a.place.id).sort(),
      ).toEqual([near, far].sort());
      expect(ors.requests[0].path).toBe('/v2/directions/driving-car/geojson');

      const museums = await as(stranger)
        .get(
          `/v1/routes?from=${point(FROM)}&to=${point(TO)}&mode=driving&categories=museum`,
        )
        .expect(200);
      expect(
        museums.body.alongTheWay.map((a: AlongBody) => a.place.id),
      ).toEqual([far]);
    });

    it('counts places along the way per kind, whatever the filter', async () => {
      await insertPlace(app, {
        name: 'Second café',
        lat: 48.2008,
        lng: 16.368,
        category: 'cafe',
      });
      const all = `/v1/routes?from=${point(FROM)}&to=${point(TO)}&mode=driving`;
      const expected = [
        { category: 'cafe', count: 2 },
        { category: 'museum', count: 1 },
      ];
      const { body } = await as(stranger).get(all).expect(200);
      expect(body.alongTheWayCounts).toEqual(expected);

      // Filtering the list keeps the counts, so every chip keeps its number.
      const museums = await as(stranger)
        .get(`${all}&categories=museum`)
        .expect(200);
      expect(museums.body.alongTheWay).toHaveLength(1);
      expect(museums.body.alongTheWayCounts).toEqual(expected);
    });

    it('lists only our users places along the way while OSM pins are off', async () => {
      await insertPlace(app, {
        name: 'Users café',
        lat: 48.2008,
        lng: 16.368,
        category: 'cafe',
        source: 'user',
        popularity: 1,
        mapState: 'hot',
        createdById: owner.userId,
      });
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'OSM_PINS_ENABLED' ? false : get(key, options as never),
        );
      try {
        const { body } = await as(stranger)
          .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}&mode=driving`)
          .expect(200);
        expect(
          (body.alongTheWay as AlongBody[]).map((along) => along.place.name),
        ).toEqual(['Users café']);
        expect(body.alongTheWayCounts).toEqual([
          { category: 'cafe', count: 1 },
        ]);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it("lists hot spots along the way, never new or approved ones (trip maps, Two worlds 2026-12-13), taken-off ones or a blocked maker's", async () => {
      await insertPlace(app, {
        name: 'Hot spot',
        lat: 48.2008,
        lng: 16.368,
        category: 'cafe',
        source: 'user',
        popularity: 5,
        mapState: 'hot',
        createdById: owner.userId,
      });
      await insertPlace(app, {
        name: 'New spot',
        lat: 48.2007,
        lng: 16.3675,
        category: 'cafe',
        source: 'user',
        mapState: 'spark',
        createdById: owner.userId,
      });
      await insertPlace(app, {
        name: 'Approved spot',
        lat: 48.2006,
        lng: 16.367,
        category: 'cafe',
        source: 'user',
        mapState: 'public',
        createdById: owner.userId,
      });
      // Flamed before its maker took it off the map: it stays off.
      await insertPlace(app, {
        name: 'Taken off',
        lat: 48.2009,
        lng: 16.369,
        category: 'cafe',
        source: 'user',
        popularity: 4,
        mapState: 'private',
        createdById: owner.userId,
      });
      const path = `/v1/routes?from=${point(FROM)}&to=${point(TO)}&mode=driving`;

      const { body } = await as(stranger).get(path).expect(200);
      const listed = (body.alongTheWay as AlongBody[]).map(
        (along) => along.place.name,
      );
      expect(listed).toContain('Hot spot');
      expect(listed).not.toContain('New spot');
      expect(listed).not.toContain('Approved spot');
      expect(listed).not.toContain('Taken off');
      expect(body.alongTheWayCounts).toContainEqual({
        category: 'cafe',
        count: 2,
      });

      await prisma.block.create({
        data: { blockerId: owner.userId, blockedId: stranger.userId },
      });
      const blocked = await as(stranger).get(path).expect(200);
      expect(
        (blocked.body.alongTheWay as AlongBody[]).map(
          (along) => along.place.name,
        ),
      ).not.toContain('Hot spot');
      expect(blocked.body.alongTheWayCounts).toContainEqual({
        category: 'cafe',
        count: 1,
      });
    });

    it('caches routes by coordinates and mode', async () => {
      const path = `/v1/routes?from=${point(FROM)}&to=${point(TO)}`;
      await as(stranger).get(path).expect(200);
      await as(owner).get(path).expect(200);
      expect(ors.requests).toHaveLength(1);
      await as(owner).get(`${path}&mode=cycling`).expect(200);
      expect(ors.requests).toHaveLength(2);
    });

    it('answers ROUTING_UNAVAILABLE when openrouteservice fails', async () => {
      ors.mode = 'error';
      const failed = await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}`)
        .expect(503);
      expect(failed.body.error.code).toBe('ROUTING_UNAVAILABLE');
      // One retry on 5xx.
      expect(ors.requests).toHaveLength(2);

      ors.requests = [];
      ors.mode = 'rate_limited';
      await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=48.2,16.39`)
        .expect(503);
      expect(ors.requests).toHaveLength(1);
    });

    it('falls back to straight lines once the daily quota is used up', async () => {
      const day = new Date().toISOString().slice(0, 10);
      await redis.set(`ors:calls:directions:${day}`, '2000');
      const { body } = await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}`)
        .expect(200);
      expect(body.degraded).toBe(true);
      expect(decodePolyline(body.route.polyline)).toEqual([FROM, TO]);
      expect(body.route.distanceMeters).toBeGreaterThan(1400);
      expect(body.route.distanceMeters).toBeLessThan(1550);
      expect(body.alongTheWay).toHaveLength(1);
      expect(ors.requests).toHaveLength(0);
    });

    it('validates points and checks excludeTripId access', async () => {
      const bad = await as(stranger)
        .get(`/v1/routes?from=48.2&to=${point(TO)}`)
        .expect(400);
      expect(bad.body.error.details.fields.from).toBeDefined();
      await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}&mode=flying`)
        .expect(400);
      await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}&toPlaceId=nope`)
        .expect(400);

      const secret = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2026-10-09',
            title: 'Secret',
            visibility: 'private',
          })
          .expect(201)
      ).body as TripBody;
      await as(stranger)
        .get(
          `/v1/routes?from=${point(FROM)}&to=${point(TO)}&excludeTripId=${secret.id}`,
        )
        .expect(404);
    });
  });

  describe('Pindover Pro', () => {
    it('routes only with an active routes entitlement', async () => {
      await addMarker(48.2, 16.36);
      await addMarker(48.2, 16.38);
      const me = await as(owner).get('/v1/me').expect(200);
      expect(me.body.entitlements).toEqual(['routes']);

      await prisma.entitlement.deleteMany({
        where: { userId: stranger.userId },
      });
      const day = await as(stranger)
        .get(`/v1/days/${trip.days[0].id}/route`)
        .expect(403);
      expect(day.body.error.code).toBe('PREMIUM_REQUIRED');
      const points = await as(stranger)
        .get(`/v1/routes?from=${point(FROM)}&to=${point(TO)}`)
        .expect(403);
      expect(points.body.error.code).toBe('PREMIUM_REQUIRED');

      // Expired entitlements don't count.
      await prisma.entitlement.updateMany({
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await as(owner).get(`/v1/days/${trip.days[0].id}/route`).expect(403);
      expect(ors.requests).toHaveLength(0);
    });
  });

  describe('GET /v1/days/:id/route', () => {
    it("routes through the day's markers and leaves the trip's places out", async () => {
      const a = await addMarker(FROM.lat, FROM.lng, 'Start');
      await as(owner)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ placeId: near })
        .expect(201);
      const c = await addMarker(TO.lat, TO.lng, 'End');
      const b = (
        await prisma.marker.findFirstOrThrow({ where: { placeId: near } })
      ).id;

      const { body } = await as(stranger)
        .get(`/v1/days/${trip.days[0].id}/route?mode=driving`)
        .expect(200);
      expect(
        body.route.legs.map(
          (leg: { fromMarkerId: string; toMarkerId: string }) => [
            leg.fromMarkerId,
            leg.toMarkerId,
          ],
        ),
      ).toEqual([
        [a, b],
        [b, c],
      ]);
      expect(body.alongTheWay.map((x: AlongBody) => x.place.id)).toEqual([far]);
    });

    it('returns no route for fewer than two markers', async () => {
      await addMarker(FROM.lat, FROM.lng);
      const { body } = await as(owner)
        .get(`/v1/days/${trip.days[0].id}/route`)
        .expect(200);
      expect(body).toMatchObject({
        route: null,
        alongTheWay: [],
        alongTheWayCounts: [],
        degraded: false,
      });
      expect(ors.requests).toHaveLength(0);
    });

    it('keeps private trips to members', async () => {
      const secret = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2026-10-09',
            title: 'Secret',
            visibility: 'private',
          })
          .expect(201)
      ).body as TripBody;
      await as(stranger).get(`/v1/days/${secret.days[0].id}/route`).expect(404);
    });
  });

  describe('POST /v1/days/:id/optimize', () => {
    /** Markers in the day order A, B, C along the line. */
    async function lineOfThree(): Promise<string[]> {
      return [
        await addMarker(48.2, 16.36, 'A'),
        await addMarker(48.2, 16.365, 'B'),
        await addMarker(48.2, 16.37, 'C'),
      ];
    }

    it('orders by travel time for everyone, first marker fixed', async () => {
      const [a, b, c] = await lineOfThree();
      // By travel time, C is on the way to B.
      ors.matrix = [
        [0, 1000, 100],
        [1000, 0, 1000],
        [100, 100, 0],
      ];

      // No Pro needed: the stranger can see the public trip.
      const { body } = await as(stranger)
        .post(`/v1/days/${trip.days[0].id}/optimize?mode=cycling`)
        .expect(200);
      expect(body).toEqual({
        dayId: trip.days[0].id,
        markerIds: [a, c, b],
        mode: 'travel_time',
        savedMinutes: 30,
        degraded: false,
        applied: false,
      });
      expect(ors.requests[0].path).toBe('/v2/matrix/cycling-regular');

      // Viewers get a proposal; saving it takes an owner or editor.
      await as(stranger)
        .post(`/v1/days/${trip.days[0].id}/optimize?apply=true`)
        .expect(403);
      const applied = await as(owner)
        .post(`/v1/days/${trip.days[0].id}/optimize?apply=true`)
        .expect(200);
      expect(applied.body.applied).toBe(true);
      const saved = await as(owner).get(`/v1/trips/${trip.id}`);
      expect(
        saved.body.days[0].markers.map((m: { id: string }) => m.id),
      ).toEqual([a, c, b]);
    });

    it('orders by straight line when travel times are unavailable', async () => {
      const a = await addMarker(48.2, 16.36, 'A');
      const c = await addMarker(48.2, 16.38, 'C');
      const b = await addMarker(48.2, 16.37, 'B');
      ors.mode = 'error';

      const { body } = await as(owner)
        .post(`/v1/days/${trip.days[0].id}/optimize`)
        .expect(200);
      expect(body).toMatchObject({
        markerIds: [a, b, c],
        mode: 'straight_line',
        savedMinutes: null,
        degraded: true,
      });
    });

    it('optimizes a day of more than 25 markers', async () => {
      for (let i = 0; i < 26; i++) {
        await addMarker(48.2 + i * 0.001, 16.36);
      }
      const { body } = await as(owner)
        .post(`/v1/days/${trip.days[0].id}/optimize`)
        .expect(200);
      expect(body.markerIds).toHaveLength(26);
    });
  });
});
