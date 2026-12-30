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
import {
  MOTIS_FIXTURE_TIME,
  type MotisStub,
  startMotisStub,
} from '../utils/motis-stub';
import { insertPlace } from '../utils/places';

interface StepBody {
  kind: string;
  vehicle: string | null;
  line: { name: string; color: string | null } | null;
  from: { name: string | null; time: string };
  to: { name: string | null; time: string };
  polyline: string;
}
interface LegBody {
  fromMarkerId: string | null;
  toMarkerId: string | null;
  departure: string;
  arrival: string;
  steps: StepBody[];
}

// Leopold Museum to Café Sacher, as in the fixture.
const FROM = '48.2027,16.3594';
const TO = '48.2038,16.3697';
const GRAZ = '47.0707,15.4395';
const LINZ = '48.3064,14.2858';
const route = (query: string) =>
  `/v1/routes?from=${FROM}&to=${TO}&mode=transit&${query}`;

describe('Public transport routes (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  let motis: MotisStub;
  let as: ReturnType<typeof api>['as'];
  let owner: Session;
  let rider: Session;

  beforeAll(async () => {
    motis = await startMotisStub();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    redis = app.get<Redis>(REDIS);
    as = api(app).as;
  });

  afterAll(async () => {
    await app.close();
    await motis.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await publishLegalDocuments(app);
    motis.mode = 'ok';
    motis.rejectAfter = undefined;
    motis.requests = [];
    motis.stops = [];
    owner = await onboardedUser(app, 'owner');
    rider = await onboardedUser(app, 'rider');
    await prisma.entitlement.createMany({
      data: [owner, rider].map((user) => ({
        userId: user.userId,
        feature: 'routes',
        source: 'manual',
      })),
    });
  });

  describe('GET /v1/routes?mode=transit', () => {
    it('rides the U2 with its colour, walks at both ends, places only near the walks', async () => {
      // Beside the first walk, and above the U2 (riders can't stop there).
      const byWalk = await insertPlace(app, {
        name: 'Café by the walk',
        lat: 48.2029,
        lng: 16.36,
        category: 'cafe',
      });
      await insertPlace(app, {
        name: 'Above the U-Bahn',
        lat: 48.2018,
        lng: 16.3652,
        category: 'museum',
      });

      const { body } = await as(rider)
        .get(route(`departAt=${MOTIS_FIXTURE_TIME}`))
        .expect(200);

      expect(body.degraded).toBe(false);
      expect(body.attribution).toBe(
        'Wiener Linien, Datenquelle: Stadt Wien – data.wien.gv.at (CC BY 4.0) | © OpenStreetMap contributors',
      );
      expect(body.route).toMatchObject({
        departure: '2026-11-17T09:44:00.000Z',
        arrival: '2026-11-17T09:57:00.000Z',
        durationSeconds: 780,
        transfers: 0,
        typicalTimes: false,
      });
      const [leg] = body.route.legs as LegBody[];
      expect(leg.fromMarkerId).toBeNull();
      expect(leg.steps.map((step) => step.kind)).toEqual([
        'walk',
        'ride',
        'walk',
      ]);
      expect(leg.steps[1]).toMatchObject({
        vehicle: 'subway',
        line: { name: 'U2', color: '#A862A4', textColor: '#FFFFFF' },
        headsign: 'Wien Karlsplatz',
        from: { name: 'Museumsquartier' },
        to: { name: 'Karlsplatz' },
      });
      expect(decodePolyline(leg.steps[0].polyline)[0].lat).toBeCloseTo(
        48.2027,
        3,
      );
      expect(decodePolyline(body.route.polyline).length).toBeGreaterThan(3);
      expect(
        body.alongTheWay.map((a: { place: { id: string } }) => a.place.id),
      ).toEqual([byWalk]);

      // What went to the transit service.
      expect(motis.requests).toHaveLength(1);
      expect(Object.fromEntries(motis.requests[0])).toEqual({
        fromPlace: FROM,
        toPlace: TO,
        time: MOTIS_FIXTURE_TIME,
        arriveBy: 'false',
        maxPreTransitTime: '1800',
        maxPostTransitTime: '1800',
        maxDirectTime: '3600',
      });
    });

    it('shares the places along the way between the walks by length, so a busy first walk leaves room for the last', async () => {
      // A busy first walk (292 m) and one café by the last walk (415 m).
      const first: [number, number][] = [
        [48.202676, 16.359546],
        [48.202576, 16.359778],
        [48.202463, 16.359895],
        [48.202292, 16.360085],
        [48.202374, 16.360376],
        [48.20228, 16.360578],
        [48.202079, 16.360666],
        [48.202394, 16.360939],
        [48.202534, 16.360892],
        [48.202632, 16.361009],
        [48.202586, 16.361348],
        [48.202651, 16.361248],
      ];
      for (const [i, [lat, lng]] of first.entries()) {
        await insertPlace(app, {
          name: `Shop ${i}`,
          lat,
          lng,
          category: 'cafe',
        });
      }
      const last = await insertPlace(app, {
        name: 'Café by the last walk',
        lat: 48.202,
        lng: 16.3693,
        category: 'cafe',
      });
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'APP_ALONG_THE_WAY_MIN_PLACES' ||
          key === 'APP_ALONG_THE_WAY_MAX_PLACES'
            ? 10
            : get(key, options as never),
        );
      try {
        const { body } = await as(rider)
          .get(route(`departAt=${MOTIS_FIXTURE_TIME}`))
          .expect(200);
        const ids = (body.alongTheWay as { place: { id: string } }[]).map(
          (a) => a.place.id,
        );
        // 10 split by length: 4 for the first walk, 5 for the last.
        expect(ids).toHaveLength(5);
        expect(ids[ids.length - 1]).toBe(last);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('arrives by a time with the latest departure, and caches per minute', async () => {
      const { body } = await as(rider)
        .get(route('arriveBy=2026-11-17T10:00:00Z'))
        .expect(200);
      expect(body.route.legs[0].steps[1].line.name).toBe('2');
      expect(body.route.arrival).toBe('2026-11-17T10:00:00.000Z');
      expect(motis.requests[0].get('arriveBy')).toBe('true');

      await as(owner).get(route('arriveBy=2026-11-17T10:00:30Z')).expect(200);
      expect(motis.requests).toHaveLength(1);
    });

    it('answers TRANSIT_NO_COVERAGE with both ends outside the covered cities, without asking', async () => {
      const { body } = await as(rider)
        .get(`/v1/routes?from=${LINZ}&to=${GRAZ}&mode=transit`)
        .expect(422);
      expect(body.error.code).toBe('TRANSIT_NO_COVERAGE');
      expect(motis.requests).toHaveLength(0);
    });

    it('answers TRANSIT_NO_CONNECTION when nothing runs, even on typical times', async () => {
      motis.mode = 'empty';
      const { body } = await as(rider)
        .get(route(`departAt=${MOTIS_FIXTURE_TIME}`))
        .expect(422);
      expect(body.error.code).toBe('TRANSIT_NO_CONNECTION');
    });

    it('uses the coming week, then the past week, for dates beyond the timetable', async () => {
      // A date far ahead: the same weekday and clock time in the coming
      // week stands in, then the one in the past week (the timetable may
      // end within days).
      const far = new Date(Date.now() + 70 * 86_400_000);
      motis.mode = 'empty';
      await as(rider)
        .get(route(`departAt=${far.toISOString()}`))
        .expect(422);
      // Each time on foot, then with a car to and from the stops.
      expect(motis.requests).toHaveLength(6);
      expect(
        motis.requests.map((request) => request.has('postTransitModes')),
      ).toEqual([false, true, false, true, false, true]);
      const [coming, past] = [motis.requests[2], motis.requests[4]].map(
        (request) => Date.parse(request.get('time') ?? '') - Date.now(),
      );
      expect(coming).toBeGreaterThan(-3_600_000);
      expect(coming).toBeLessThan(7 * 86_400_000 + 3_600_000);
      expect(past).toBeLessThan(3_600_000);
      expect(past).toBeGreaterThan(-7 * 86_400_000 - 3_600_000);
    });

    it('rides as far as it can and drives the rest when walking to the stops finds nothing', async () => {
      motis.mode = 'car';
      const { body } = await as(rider)
        .get(route(`departAt=${MOTIS_FIXTURE_TIME}`))
        .expect(200);
      const steps = body.route.legs[0].steps as { kind: string }[];
      expect(steps.some((step) => step.kind === 'ride')).toBe(true);
      expect(steps[steps.length - 1].kind).toBe('drive');
      expect(body.degraded).toBe(false);
      expect(motis.requests).toHaveLength(2);
      expect(motis.requests[1].get('preTransitModes')).toBe('WALK,CAR');
      expect(motis.requests[1].get('maxPostTransitTime')).toBe('3600');
    });

    it.each([
      ['a pin nothing gets to', TO, true, { lat: 48.2008, lon: 16.3687 }],
      [
        'a pin outside the covered cities',
        GRAZ,
        false,
        { lat: 48.195, lon: 16.365 },
      ],
    ])(
      'shows the ride to the last stop before %s, and a straight walk for the rest',
      async (_, to, isCovered, stop) => {
        motis.mode = 'stops';
        motis.stops = [stop];
        const { body } = await as(rider)
          .get(
            `/v1/routes?from=${FROM}&to=${to}&mode=transit&departAt=${MOTIS_FIXTURE_TIME}`,
          )
          .expect(200);
        expect(body.degraded).toBe(true);
        const steps = (body.route.legs as LegBody[])[0].steps;
        expect(steps.map((step) => step.kind)).toEqual([
          'walk',
          'ride',
          'walk',
        ]);
        // The line starts where the U2 stops and ends at the pin.
        expect(steps[2].from.name).toBe('Karlsplatz');
        expect(steps[2].from.time).toBe(steps[1].to.time);
        const line = decodePolyline(steps[2].polyline);
        expect(line).toHaveLength(2);
        expect(`${line[1].lat},${line[1].lng}`).toBe(to);
        expect(body.route.arrival).toBe(steps[2].to.time);
        // The whole way is asked for only where both ends are covered.
        const asked = motis.requests.map((request) => request.get('toPlace'));
        expect(asked.includes(to)).toBe(isCovered);
      },
    );

    it('starts with the straight walk where the start is far from any stop', async () => {
      motis.mode = 'stops';
      motis.stops = [{ lat: 48.195, lon: 16.365 }];
      const { body } = await as(rider)
        .get(
          `/v1/routes?from=${GRAZ}&to=${TO}&mode=transit&arriveBy=2026-11-17T10:00:00Z`,
        )
        .expect(200);
      const steps = (body.route.legs as LegBody[])[0].steps;
      expect(steps[0].kind).toBe('walk');
      expect(steps[0].from.name).toBeNull();
      expect(body.degraded).toBe(true);
    });

    it('takes a time MOTIS turns down as no trip, and tries the stand-in weeks', async () => {
      // Past the days MOTIS loaded it answers 400; the past week still plans.
      motis.rejectAfter = Date.now() + 86_400_000;
      const far = new Date(Date.now() + 70 * 86_400_000);
      const { body } = await as(rider)
        .get(route(`departAt=${far.toISOString()}`))
        .expect(200);
      expect(body.route.typicalTimes).toBe(true);
      expect(Date.parse(body.route.departure)).toBeGreaterThanOrEqual(
        Date.parse(far.toISOString()) - 60_000,
      );
    });

    it('answers ROUTING_UNAVAILABLE when the transit service fails or its quota is used up', async () => {
      motis.mode = 'error';
      const failed = await as(rider).get(route('')).expect(503);
      expect(failed.body.error.code).toBe('ROUTING_UNAVAILABLE');
      expect(motis.requests).toHaveLength(2);

      motis.mode = 'ok';
      motis.requests = [];
      const day = new Date().toISOString().slice(0, 10);
      await redis.set(`transit:calls:${day}`, '20000');
      await as(rider).get(route('departAt=2026-11-17T08:00:00Z')).expect(503);
      expect(motis.requests).toHaveLength(0);
    });

    it('is Pindover Pro and validates the times', async () => {
      await prisma.entitlement.deleteMany({ where: { userId: rider.userId } });
      const pro = await as(rider).get(route('')).expect(403);
      expect(pro.body.error.code).toBe('PREMIUM_REQUIRED');

      const both = await as(owner)
        .get(
          route(
            `departAt=${MOTIS_FIXTURE_TIME}&arriveBy=${MOTIS_FIXTURE_TIME}`,
          ),
        )
        .expect(400);
      expect(both.body.error.details.fields.arriveBy).toEqual([
        'notWithDepartAt',
      ]);
      const walking = await as(owner)
        .get(`/v1/routes?from=${FROM}&to=${TO}&departAt=${MOTIS_FIXTURE_TIME}`)
        .expect(400);
      expect(walking.body.error.details.fields.departAt).toEqual([
        'transitOnly',
      ]);
      await as(owner).get(route('departAt=tomorrow')).expect(400);
      expect(motis.requests).toHaveLength(0);
    });
  });

  describe('GET /v1/days/:id/route?mode=transit', () => {
    it('leaves each leg when the one before arrives', async () => {
      const trip = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2026-10-09',
            title: 'Vienna',
            visibility: 'public',
          })
          .expect(201)
      ).body as TripBody;
      const dayId = trip.days[0].id;
      const ids: string[] = [];
      for (const [lat, lng] of [
        [48.2027, 16.3594],
        [48.2038, 16.3697],
        [48.21, 16.37],
      ]) {
        const { body } = await as(owner)
          .post(`/v1/days/${dayId}/markers`)
          .send({ name: `Pin ${lat}`, location: { lat, lng } })
          .expect(201);
        ids.push((body as { id: string }).id);
      }

      const { body } = await as(rider)
        .get(
          `/v1/days/${dayId}/route?mode=transit&departAt=${MOTIS_FIXTURE_TIME}`,
        )
        .expect(200);
      const legs = body.route.legs as LegBody[];
      expect(legs.map((leg) => [leg.fromMarkerId, leg.toMarkerId])).toEqual([
        [ids[0], ids[1]],
        [ids[1], ids[2]],
      ]);
      expect(motis.requests).toHaveLength(2);
      expect(motis.requests[1].get('time')).toBe(legs[0].arrival);
      expect(body.route.departure).toBe(legs[0].departure);
      expect(body.route.arrival).toBe(legs[1].arrival);

      // A stop outside Vienna keeps the covered legs: its own leg, with no
      // stop to ride to, is a straight walk estimate.
      await as(owner)
        .post(`/v1/days/${dayId}/markers`)
        .send({ name: 'Graz', location: { lat: 47.0707, lng: 15.4395 } })
        .expect(201);
      motis.requests.length = 0;
      const graz = await as(rider)
        .get(
          `/v1/days/${dayId}/route?mode=transit&departAt=${MOTIS_FIXTURE_TIME}`,
        )
        .expect(200);
      const grazLegs = graz.body.route.legs as LegBody[];
      expect(grazLegs).toHaveLength(3);
      expect(grazLegs[0].steps.some((step) => step.line)).toBe(true);
      expect(grazLegs[2].steps).toHaveLength(1);
      expect(grazLegs[2].steps[0].line).toBeFalsy();
      expect(graz.body.degraded).toBe(true);
      expect(
        motis.requests.some((request) =>
          request.get('toPlace')?.startsWith('47.0707'),
        ),
      ).toBe(false);

      // With a stop on the way it rides there first, and the next leg
      // leaves only once the straight walk is done.
      await as(owner)
        .post(`/v1/days/${dayId}/markers`)
        .send({ name: 'Back', location: { lat: 48.21, lng: 16.37 } })
        .expect(201);
      motis.stops = [{ lat: 48.195, lon: 16.365 }];
      const part = await as(rider)
        .get(
          `/v1/days/${dayId}/route?mode=transit&departAt=2026-11-17T09:43:00.000Z`,
        )
        .expect(200);
      const partLegs = part.body.route.legs as LegBody[];
      expect(partLegs[2].steps.map((step) => step.kind)).toEqual([
        'walk',
        'ride',
        'walk',
      ]);
      expect(Date.parse(partLegs[3].departure)).toBeGreaterThanOrEqual(
        Date.parse(partLegs[2].arrival),
      );
      expect(part.body.degraded).toBe(true);
    });

    it('is unavailable, not without a connection, when the service fails for a pin outside', async () => {
      motis.mode = 'error';
      const { body } = await as(rider)
        .get(
          `/v1/routes?from=${FROM}&to=${GRAZ}&mode=transit&departAt=2026-11-17T09:44:00.000Z`,
        )
        .expect(503);
      expect(body.error.code).toBe('ROUTING_UNAVAILABLE');
    });

    it('estimates a leg with no connection as a straight walk, degraded', async () => {
      const trip = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2026-10-09',
            title: 'Vienna',
            visibility: 'public',
          })
          .expect(201)
      ).body as TripBody;
      const dayId = trip.days[0].id;
      for (const [lat, lng] of [
        [48.2027, 16.3594],
        [48.2038, 16.3697],
      ]) {
        await as(owner)
          .post(`/v1/days/${dayId}/markers`)
          .send({ name: `Pin ${lat}`, location: { lat, lng } })
          .expect(201);
      }
      await as(owner)
        .post(`/v1/days/${dayId}/markers`)
        .send({ name: 'Pin 3', location: { lat: 48.21, lng: 16.37 } })
        .expect(201);
      motis.mode = 'empty';
      const { body } = await as(rider)
        .get(
          `/v1/days/${dayId}/route?mode=transit&departAt=${MOTIS_FIXTURE_TIME}`,
        )
        .expect(200);
      expect(body.degraded).toBe(true);
      const legs = body.route.legs as LegBody[];
      expect(legs.every((leg) => leg.steps.length === 1)).toBe(true);
      expect(legs[1].departure).toBe(legs[0].arrival);
    });
  });
});
