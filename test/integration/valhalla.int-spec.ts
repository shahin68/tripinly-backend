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
import { startValhallaStub, type ValhallaStub } from '../utils/valhalla-stub';

const PATH = '/v1/routes?from=48.2,16.36&to=48.2,16.37';
/** What only the Valhalla stub answers. */
const OURS = 1234;

describe('Valhalla first, openrouteservice behind it (integration)', () => {
  let app: INestApplication;
  let redis: Redis;
  let ors: OrsStub;
  let valhalla: ValhallaStub;
  let user: Session;
  let as: ReturnType<typeof api>['as'];
  let settings: Record<string, unknown>;

  /** A new app each time: it remembers for a minute that Valhalla was awake. */
  beforeEach(async () => {
    [ors, valhalla, app] = await Promise.all([
      startOrsStub(),
      startValhallaStub(),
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
    settings = { VALHALLA_ENABLED: true, VALHALLA_TIMEOUT_MS: 1000 };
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
    await Promise.all([ors.close(), valhalla.close()]);
  });

  const answered = () =>
    redis.hgetall(`routing:answered:${new Date().toISOString().slice(0, 10)}`);

  it('takes routes from Valhalla, without openrouteservice', async () => {
    const { body } = await as(user).get(PATH).expect(200);
    expect(body.degraded).toBe(false);
    expect(body.attribution).toBe('© OpenStreetMap contributors');
    expect(body.route).toMatchObject({
      distanceMeters: 1500,
      durationSeconds: OURS,
    });
    expect(ors.requests).toHaveLength(0);
    expect(await answered()).toEqual({ valhalla: '1' });
  });

  it.each([
    ['asleep', ['/status'], 1000],
    ['no_way', ['/status', '/route', '/route'], 1000],
    ['hang', ['/status', '/route'], 2000],
  ] as const)(
    'takes the route from openrouteservice when Valhalla is: %s',
    async (mode, asked, withinMs) => {
      valhalla.mode = mode;
      const started = Date.now();
      const { body } = await as(user).get(PATH).expect(200);
      expect(Date.now() - started).toBeLessThan(withinMs);
      expect(body.degraded).toBe(false);
      expect(body.route.durationSeconds).not.toBe(OURS);
      expect(body.attribution).toContain('openrouteservice.org');
      expect(valhalla.requests).toEqual(asked);
      expect(ors.requests).toHaveLength(1);
      expect(await answered()).toEqual({ ors: '1' });
    },
  );

  it('goes back to Valhalla once it is awake', async () => {
    valhalla.mode = 'asleep';
    await as(user).get(PATH).expect(200);
    valhalla.mode = 'ok';
    const { body } = await as(user).get(`${PATH}&mode=cycling`).expect(200);
    expect(body.route.durationSeconds).toBe(OURS);
    expect(ors.requests).toHaveLength(1);
  });

  it('answers ROUTING_UNAVAILABLE only when both fail', async () => {
    valhalla.mode = 'no_way';
    ors.mode = 'error';
    const { body } = await as(user).get(PATH).expect(503);
    expect(body.error.code).toBe('ROUTING_UNAVAILABLE');
  });

  it('never asks Valhalla while it is switched off', async () => {
    settings.VALHALLA_ENABLED = false;
    await as(user).get(PATH).expect(200);
    expect(valhalla.requests).toHaveLength(0);
    expect(ors.requests).toHaveLength(1);
  });

  it('finds the best order with its travel times, or with those of openrouteservice', async () => {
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
    valhalla.mode = 'no_way';
    expect((await optimize()).body.mode).toBe('travel_time');
    expect(ors.requests[0].path).toBe('/v2/matrix/foot-walking');
  });
});
