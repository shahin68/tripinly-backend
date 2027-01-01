import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { REDIS } from '../../src/common/redis/redis.module';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { startOrsStub, type OrsStub } from '../utils/ors-stub';
import { startOwnOrsStub, type OwnOrsStub } from '../utils/own-ors-stub';

const PATH = '/v1/routes?from=48.2,16.36&to=48.2,16.37';
/** What only our stub answers. */
const OURS = 1234;
const ROUTE = '/ors/v2/directions/europe-austria-foot-walking/geojson';

describe('Our own openrouteservice first, the free one behind it (integration)', () => {
  let app: INestApplication;
  let redis: Redis;
  let ors: OrsStub;
  let own: OwnOrsStub;
  let user: Session;
  let as: ReturnType<typeof api>['as'];
  let settings: Record<string, unknown>;

  /** A new app each time: it remembers for a minute that ours was awake. */
  beforeEach(async () => {
    [ors, own, app] = await Promise.all([
      startOrsStub(),
      startOwnOrsStub(),
      createTestApp(),
    ]);
    redis = app.get<Redis>(REDIS);
    as = api(app).as;
    await resetState(app);
    await publishLegalDocuments(app);
    user = await onboardedUser(app, 'traveller');
    await app.get(PrismaService).entitlement.create({
      data: { userId: user.userId, feature: 'routes', source: 'manual' },
    });
    settings = { OWN_ORS_ENABLED: true, OWN_ORS_TIMEOUT_MS: 1000 };
    const config = app.get(ConfigService);
    const get = config.get.bind(config);
    jest
      .spyOn(config, 'get')
      .mockImplementation((key: string, options?: unknown) =>
        key in settings ? settings[key] : get(key, options as never),
      );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
    await Promise.all([ors.close(), own.close()]);
  });

  const answered = () =>
    redis.hgetall(`routing:answered:${new Date().toISOString().slice(0, 10)}`);

  it('takes routes from ours, without asking the free one', async () => {
    const { body } = await as(user).get(PATH).expect(200);
    expect(body.degraded).toBe(false);
    expect(body.route).toMatchObject({
      distanceMeters: 1500,
      durationSeconds: OURS,
    });
    expect(ors.requests).toHaveLength(0);
    expect(await answered()).toEqual({ own: '1' });
  });

  it.each([
    ['asleep', ['/countries'], 1000],
    ['no_way', ['/countries', ROUTE], 1000],
    ['hang', ['/countries', ROUTE], 2000],
  ] as const)(
    'takes the route from the free one when ours is: %s',
    async (mode, asked, withinMs) => {
      own.mode = mode;
      const started = Date.now();
      const { body } = await as(user).get(PATH).expect(200);
      expect(Date.now() - started).toBeLessThan(withinMs);
      expect(body.degraded).toBe(false);
      expect(body.route.durationSeconds).not.toBe(OURS);
      expect(own.requests).toEqual(asked);
      expect(ors.requests).toHaveLength(1);
      expect(await answered()).toEqual({ free: '1' });
    },
  );

  it('leaves a route to the free one when a way outside the map may be faster', async () => {
    // 47.21 is 1 km from the southern edge: 1234 s on foot could get there and back.
    const { body } = await as(user)
      .get('/v1/routes?from=47.21,16.36&to=47.21,16.37')
      .expect(200);
    expect(body.route.durationSeconds).not.toBe(OURS);
    expect(own.requests).toEqual(['/countries', ROUTE]);
    expect(ors.requests).toHaveLength(1);
  });

  it('asks the map that goes on farthest around both stops', async () => {
    await as(user).get('/v1/routes?from=48.2,17.3&to=48.2,17.35').expect(200);
    expect(own.requests.at(-1)).toContain('/europe-slovakia-foot-walking/');
    expect(ors.requests).toHaveLength(0);
  });

  it('asks ours nothing about other countries once it knows them', async () => {
    for (const lng of [2.35, 2.36]) {
      await as(user)
        .get(`/v1/routes?from=48.85,2.34&to=48.85,${lng}`)
        .expect(200);
    }
    expect(own.requests).toEqual(['/countries']);
    expect(ors.requests).toHaveLength(2);
    expect(await answered()).toEqual({});
  });

  it('goes back to ours once it is awake', async () => {
    own.mode = 'asleep';
    await as(user).get(PATH).expect(200);
    own.mode = 'ok';
    const { body } = await as(user).get(`${PATH}&mode=cycling`).expect(200);
    expect(body.route.durationSeconds).toBe(OURS);
    expect(ors.requests).toHaveLength(1);
  });

  it('answers ROUTING_UNAVAILABLE only when both fail', async () => {
    own.mode = 'no_way';
    ors.mode = 'error';
    const { body } = await as(user).get(PATH).expect(503);
    expect(body.error.code).toBe('ROUTING_UNAVAILABLE');
  });

  it('never asks ours while it is switched off', async () => {
    settings.OWN_ORS_ENABLED = false;
    await as(user).get(PATH).expect(200);
    expect(own.requests).toHaveLength(0);
    expect(ors.requests).toHaveLength(1);
  });

  it('finds the best order with its travel times, or with those of the free one', async () => {
    const trip = (
      await as(user)
        .post('/v1/trips')
        .send({ startDate: '2027-05-01', title: 'Vienna' })
        .expect(201)
    ).body as TripBody;
    const day = trip.days[0].id;
    for (const lng of [16.36, 16.37, 16.38]) {
      await as(user)
        .post(`/v1/days/${day}/markers`)
        .send({ name: `At ${lng}`, location: { lat: 48.2, lng } })
        .expect(201);
    }
    const optimize = () =>
      as(user).post(`/v1/days/${day}/optimize`).expect(200);
    expect((await optimize()).body.mode).toBe('travel_time');
    expect(ors.requests).toHaveLength(0);
    own.mode = 'no_way';
    expect((await optimize()).body.mode).toBe('travel_time');
    expect(ors.requests[0].path).toBe('/v2/matrix/foot-walking');
  });
});
