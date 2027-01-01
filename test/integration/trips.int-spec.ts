import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import {
  devSignIn,
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';

describe('Trips, days and members (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let owner: Session;
  let editor: Session;
  let stranger: Session;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    as = api(app).as;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await publishLegalDocuments(app);
    owner = await onboardedUser(app, 'owner');
    editor = await onboardedUser(app, 'editor');
    stranger = await onboardedUser(app, 'stranger');
  });

  async function createTrip(
    body: Record<string, unknown> = {},
    session = owner,
  ): Promise<TripBody> {
    const response = await as(session)
      .post('/v1/trips')
      .send({
        title: 'Vienna weekend',
        startDate: '2026-10-09',
        visibility: 'public',
        ...body,
      })
      .expect(201);
    return response.body as TripBody;
  }

  /** As the apps send it: no visibility, so the server picks. */
  async function createTripWithoutVisibility(
    session = owner,
  ): Promise<TripBody> {
    const response = await as(session)
      .post('/v1/trips')
      .send({ title: 'Vienna weekend', startDate: '2026-10-09' })
      .expect(201);
    return response.body as TripBody;
  }

  describe('POST /v1/trips', () => {
    it('creates one day per date, with the owner and initial editors as members', async () => {
      const trip = await createTrip({
        startDate: '2026-10-09',
        endDate: '2026-10-11',
        memberUsernames: ['Editor'],
      });
      expect(trip).toMatchObject({
        title: 'Vienna weekend',
        startDate: '2026-10-09',
        endDate: '2026-10-11',
        visibility: 'public',
        myRole: 'owner',
        likeCount: 0,
        saveCount: 0,
        savedByMe: false,
        myJoinRequest: null,
        pendingJoinRequestCount: 0,
        coverPhotoId: null,
        coverThumbUrl: null,
      });
      expect(trip).not.toHaveProperty('coverCardUrl');
      expect(trip.days.map((day) => [day.position, day.date])).toEqual([
        [0, '2026-10-09'],
        [1, '2026-10-10'],
        [2, '2026-10-11'],
      ]);
      expect(
        (trip.members as { role: string; user: { username: string } }[]).map(
          (m) => [m.user.username, m.role],
        ),
      ).toEqual([
        ['owner', 'owner'],
        ['editor', 'editor'],
      ]);
    });

    it('starts new trips private whatever the old default says (Shahin, 2026-12-25)', async () => {
      await as(owner)
        .patch('/v1/me')
        .send({ defaultTripVisibility: 'public' })
        .expect(200);
      expect((await createTripWithoutVisibility()).visibility).toBe('private');
      expect((await createTrip({ visibility: 'public' })).visibility).toBe(
        'public',
      );
    });

    it('starts a new account with private trips, one day without an end date', async () => {
      const newcomer = await onboardedUser(app, 'newcomer', 'private');
      const me = await as(newcomer).get('/v1/me').expect(200);
      expect(me.body.defaultTripVisibility).toBe('private');
      const trip = await createTripWithoutVisibility(newcomer);
      expect(trip).toMatchObject({
        startDate: '2026-10-09',
        endDate: '2026-10-09',
        destination: null,
        visibility: 'private',
      });
      expect(trip.days).toEqual([
        expect.objectContaining({
          position: 0,
          date: '2026-10-09',
          markers: [],
        }),
      ]);
    });

    it('keeps an optional destination', async () => {
      const trip = await createTrip({
        destination: {
          name: ' Paris ',
          location: { lat: 48.8566, lng: 2.3522 },
        },
      });
      expect(trip.destination).toEqual({
        name: 'Paris',
        location: { lat: 48.8566, lng: 2.3522 },
        // No destinations here: the app opens on the point.
        view: null,
      });
      const { body } = await as(owner).get(`/v1/trips/${trip.id}`).expect(200);
      expect(body.destination).toEqual(trip.destination);
    });

    it('validates dates, members and limits', async () => {
      const cases: [Record<string, unknown>, number, string, unknown?][] = [
        // Every trip has dates (Shahin 2026-12-03).
        [
          { startDate: undefined, endDate: '2026-10-11' },
          400,
          'VALIDATION_FAILED',
          { startDate: ['matches'] },
        ],
        [
          { startDate: '2026-10-11', endDate: '2026-10-09' },
          400,
          'VALIDATION_FAILED',
          { endDate: ['beforeStartDate'] },
        ],
        [
          { startDate: '2026-02-30' },
          400,
          'VALIDATION_FAILED',
          { startDate: ['isDate'] },
        ],
        [
          { startDate: '2026-10-01', endDate: '2026-10-21' },
          422,
          'LIMIT_REACHED',
        ],
        [
          { memberUsernames: ['editor', 'nobody_here'] },
          400,
          'VALIDATION_FAILED',
          { 'memberUsernames.1': ['notFound'] },
        ],
        [{ title: '' }, 400, 'VALIDATION_FAILED'],
        [{ destination: { name: 'Paris' } }, 400, 'VALIDATION_FAILED'],
        [
          { destination: { name: '', location: { lat: 48.8, lng: 2.3 } } },
          400,
          'VALIDATION_FAILED',
        ],
        [
          { destination: { name: 'Paris', location: { lat: 95, lng: 2.3 } } },
          400,
          'VALIDATION_FAILED',
        ],
      ];
      for (const [body, status, code, fields] of cases) {
        const response = await as(owner)
          .post('/v1/trips')
          .send({ title: 'T', startDate: '2026-10-09', ...body })
          .expect(status);
        expect(response.body.error.code).toBe(code);
        if (fields) expect(response.body.error.details.fields).toEqual(fields);
      }
      expect(await prisma.trip.count()).toBe(0);
    });

    it('refuses people who blocked the owner, and says "blocked" only to the blocker', async () => {
      await as(editor).post(`/v1/users/${owner.userId}/block`).expect(204);
      const hidden = await as(owner)
        .post('/v1/trips')
        .send({
          title: 'T',
          startDate: '2026-10-09',
          memberUsernames: ['editor'],
        })
        .expect(400);
      expect(hidden.body.error.details.fields).toEqual({
        'memberUsernames.0': ['notFound'],
      });

      await as(stranger).post(`/v1/users/${owner.userId}/block`).expect(204);
      await as(owner).post(`/v1/users/${editor.userId}/block`).expect(204);
      const blocked = await as(owner)
        .post('/v1/trips')
        .send({
          title: 'T',
          startDate: '2026-10-09',
          memberUsernames: ['editor'],
        })
        .expect(400);
      expect(blocked.body.error.details.fields).toEqual({
        'memberUsernames.0': ['blocked'],
      });
    });

    it('limits trips per free user; Pro has none; after Pro all count', async () => {
      await prisma.trip.createMany({
        data: Array.from({ length: 10 }, (_, i) => ({
          ownerId: owner.userId,
          title: `T${i}`,
          visibility: 'public' as const,
        })),
      });
      const response = await as(owner)
        .post('/v1/trips')
        .send({ title: 'One more', startDate: '2026-10-09' })
        .expect(422);
      expect(response.body.error).toMatchObject({
        code: 'LIMIT_REACHED',
        message: 'You reached the trip limit. Delete one or get Pro for more.',
        details: { resource: 'trips', max: 10, upgrade: true },
      });

      await prisma.entitlement.create({
        data: { userId: owner.userId, feature: 'routes', source: 'manual' },
      });
      await as(owner)
        .post('/v1/trips')
        .send({ title: 'Pro trip', startDate: '2026-10-09' })
        .expect(201);

      await prisma.entitlement.deleteMany({ where: { userId: owner.userId } });
      expect(
        await prisma.trip.count({ where: { ownerId: owner.userId } }),
      ).toBe(11);
      const after = await as(owner)
        .post('/v1/trips')
        .send({ title: 'After Pro', startDate: '2026-10-09' })
        .expect(422);
      expect(after.body.error.details).toEqual({
        resource: 'trips',
        max: 10,
        upgrade: true,
      });
    });

    it('requires a finished onboarding', async () => {
      const newbie = await devSignIn(app, 'newbie');
      const response = await as(newbie)
        .post('/v1/trips')
        .send({ title: 'T', startDate: '2026-10-09' })
        .expect(403);
      expect(response.body.error.code).toBe('ONBOARDING_INCOMPLETE');
      await api(app)
        .anonymous.post('/v1/trips')
        .send({ title: 'T', startDate: '2026-10-09' })
        .expect(401);
    });
  });

  describe('GET /v1/trips/:id', () => {
    it('shows public trips to anyone and private trips only to members', async () => {
      const publicTrip = await createTrip({ memberUsernames: ['editor'] });
      const privateTrip = await createTrip({
        visibility: 'private',
        memberUsernames: ['editor'],
      });

      const viewed = await as(stranger)
        .get(`/v1/trips/${publicTrip.id}`)
        .expect(200);
      expect(viewed.body.myRole).toBe('viewer');
      const asEditor = await as(editor)
        .get(`/v1/trips/${privateTrip.id}`)
        .expect(200);
      expect(asEditor.body.myRole).toBe('editor');

      const hidden = await as(stranger)
        .get(`/v1/trips/${privateTrip.id}`)
        .expect(404);
      expect(hidden.body.error.code).toBe('NOT_FOUND');
      await as(stranger)
        .get('/v1/trips/00000000-0000-4000-8000-000000000000')
        .expect(404);
      const malformed = await as(stranger)
        .get('/v1/trips/not-a-uuid')
        .expect(400);
      expect(malformed.body.error.details.fields.id).toEqual(['isUuid']);
    });

    it('hides trips across a block in either direction', async () => {
      const trip = await createTrip();
      await as(stranger).post(`/v1/users/${owner.userId}/block`).expect(204);
      await as(stranger).get(`/v1/trips/${trip.id}`).expect(404);
      await as(stranger).delete(`/v1/users/${owner.userId}/block`).expect(204);
      await as(stranger).get(`/v1/trips/${trip.id}`).expect(200);
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      await as(stranger).get(`/v1/trips/${trip.id}`).expect(404);
    });

    it('shows moderated trips only to the owner and admins', async () => {
      const trip = await createTrip({ memberUsernames: ['editor'] });
      await prisma.trip.update({
        where: { id: trip.id },
        data: { hiddenAt: new Date() },
      });
      await as(owner).get(`/v1/trips/${trip.id}`).expect(200);
      await as(editor).get(`/v1/trips/${trip.id}`).expect(404);
      await as(stranger).get(`/v1/trips/${trip.id}`).expect(404);
      await prisma.user.update({
        where: { id: stranger.userId },
        data: { role: 'admin' },
      });
      await as(stranger).get(`/v1/trips/${trip.id}`).expect(200);
    });
  });

  describe('PATCH and DELETE /v1/trips/:id', () => {
    it('lets only the owner manage the trip', async () => {
      const trip = await createTrip({ memberUsernames: ['editor'] });
      const updated = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ title: 'Budapest', visibility: 'private' })
        .expect(200);
      expect(updated.body).toMatchObject({
        title: 'Budapest',
        visibility: 'private',
      });

      const forbidden = await as(editor)
        .patch(`/v1/trips/${trip.id}`)
        .send({ title: 'x' })
        .expect(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');
      await as(stranger)
        .patch(`/v1/trips/${trip.id}`)
        .send({ title: 'x' })
        .expect(404);
      await as(editor).delete(`/v1/trips/${trip.id}`).expect(403);

      await as(owner).delete(`/v1/trips/${trip.id}`).expect(204);
      await as(owner).get(`/v1/trips/${trip.id}`).expect(404);
      expect(await prisma.tripDay.count()).toBe(0);
    });

    it('resizes the days when the dates change', async () => {
      const trip = await createTrip({
        startDate: '2036-10-09',
        endDate: '2036-10-10',
      });
      const longer = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ endDate: '2036-10-12' })
        .expect(200);
      expect(longer.body.days.map((d: { date: string }) => d.date)).toEqual([
        '2036-10-09',
        '2036-10-10',
        '2036-10-11',
        '2036-10-12',
      ]);

      const moved = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ startDate: '2036-11-01' })
        .expect(200);
      expect(moved.body).toMatchObject({
        startDate: '2036-11-01',
        endDate: '2036-11-04',
      });

      await as(owner)
        .post(`/v1/days/${longer.body.days[3].id}/markers`)
        .send({ name: 'Pin', location: { lat: 48.2, lng: 16.37 } })
        .expect(201);
      const blocked = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ endDate: '2036-11-02' })
        .expect(400);
      expect(blocked.body.error.details.fields).toEqual({
        endDate: ['daysNotEmpty'],
      });

      const shorter = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ startDate: '2036-11-01', endDate: '2036-11-04' })
        .expect(200);
      expect(shorter.body.days).toHaveLength(4);

      // Dates can't be removed (Shahin 2026-12-03).
      const undated = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ startDate: null })
        .expect(400);
      expect(undated.body.error.details.fields).toEqual({
        startDate: ['matches'],
      });
    });

    it('sets, changes and removes the destination', async () => {
      const trip = await createTrip();
      const paris = { name: 'Paris', location: { lat: 48.8566, lng: 2.3522 } };
      const set = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ destination: paris })
        .expect(200);
      expect(set.body.destination).toEqual({ ...paris, view: null });

      const titled = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ title: 'Paris in spring' })
        .expect(200);
      expect(titled.body.destination).toEqual({ ...paris, view: null });

      const cleared = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ destination: null })
        .expect(200);
      expect(cleared.body.destination).toBeNull();

      await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ destination: { name: 'Paris' } })
        .expect(400);
    });
  });

  describe('days', () => {
    it('appends and deletes days, keeping positions and dates in step', async () => {
      const trip = await createTrip({
        startDate: '2036-10-09',
        endDate: '2036-10-10',
        memberUsernames: ['editor'],
      });
      const added = await as(editor)
        .post(`/v1/trips/${trip.id}/days`)
        .expect(201);
      expect(added.body).toMatchObject({
        position: 2,
        date: '2036-10-11',
        markers: [],
      });

      await as(editor).delete(`/v1/days/${trip.days[0].id}`).expect(204);
      const after = await as(owner).get(`/v1/trips/${trip.id}`).expect(200);
      expect(after.body.endDate).toBe('2036-10-10');
      expect(
        after.body.days.map((d: { id: string; position: number }) => [
          d.id,
          d.position,
        ]),
      ).toEqual([
        [trip.days[1].id, 0],
        [added.body.id, 1],
      ]);

      await as(owner).delete(`/v1/days/${trip.days[1].id}`).expect(204);
      const last = await as(owner)
        .delete(`/v1/days/${added.body.id}`)
        .expect(400);
      expect(last.body.error.details.fields).toEqual({ id: ['lastDay'] });
      await as(stranger).post(`/v1/trips/${trip.id}/days`).expect(403);
    });

    it('locks the dates and days of an ended trip (Shahin, 2026-12-25)', async () => {
      const trip = await createTrip({
        startDate: '2026-10-09',
        endDate: '2026-10-10',
        memberUsernames: ['editor'],
      });
      expect(trip.daysLocked).toBe(true);
      const moved = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ startDate: '2036-10-09' })
        .expect(409);
      expect(moved.body.error.code).toBe('TRIP_DAYS_LOCKED');
      await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ endDate: '2026-10-11' })
        .expect(409);
      await as(editor).post(`/v1/trips/${trip.id}/days`).expect(409);
      await as(owner).delete(`/v1/days/${trip.days[1].id}`).expect(409);
      // The same dates again, the title and privacy still pass.
      const renamed = await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({
          title: 'Old weekend',
          startDate: '2026-10-09',
          visibility: 'private',
        })
        .expect(200);
      expect(renamed.body).toMatchObject({
        title: 'Old weekend',
        daysLocked: true,
      });
      expect(renamed.body.days).toHaveLength(2);
      const mine = await as(owner).get('/v1/me/trips').expect(200);
      expect(mine.body.items[0].daysLocked).toBe(true);

      const upcoming = await createTrip({ startDate: '2036-10-09' });
      expect(upcoming.daysLocked).toBe(false);
      const undated = await prisma.trip.update({
        where: { id: upcoming.id },
        data: { startDate: null, endDate: null },
      });
      const got = await as(owner).get(`/v1/trips/${undated.id}`).expect(200);
      expect(got.body.daysLocked).toBe(false);
    });

    it('limits days per trip', async () => {
      const trip = await createTrip({
        startDate: '2036-10-01',
        endDate: '2036-10-20',
      });
      const response = await as(owner)
        .post(`/v1/trips/${trip.id}/days`)
        .expect(422);
      expect(response.body.error.details).toEqual({
        resource: 'days',
        max: 20,
      });
    });

    it('follows APP_TRIP_MAX_DAYS for new dates, changed dates and Add day', async () => {
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      const spy = jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'APP_TRIP_MAX_DAYS' ? 3 : get(key, options as never),
        );
      try {
        const tooLong = await as(owner)
          .post('/v1/trips')
          .send({
            title: 'Vienna',
            startDate: '2036-12-01',
            endDate: '2036-12-04',
          })
          .expect(422);
        expect(tooLong.body.error).toMatchObject({
          code: 'LIMIT_REACHED',
          details: { resource: 'days', max: 3 },
        });
        const trip = await createTrip({
          startDate: '2036-12-01',
          endDate: '2036-12-03',
        });
        await as(owner)
          .patch(`/v1/trips/${trip.id}`)
          .send({ endDate: '2036-12-04' })
          .expect(422);
        await as(owner).post(`/v1/trips/${trip.id}/days`).expect(422);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('members', () => {
    it('adds editors by username, lets them leave and lets the owner remove them', async () => {
      const trip = await createTrip();
      const added = await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'Editor' })
        .expect(200);
      expect(added.body).toEqual({
        user: expect.objectContaining({ username: 'editor' }),
        role: 'editor',
      });
      await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'editor' })
        .expect(200);
      expect(
        await prisma.tripMember.count({ where: { tripId: trip.id } }),
      ).toBe(2);

      await as(editor)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'stranger' })
        .expect(403);
      await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'nobody' })
        .expect(404);

      await as(editor)
        .delete(`/v1/trips/${trip.id}/members/${editor.userId}`)
        .expect(204);
      await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'editor' })
        .expect(200);
      await as(owner)
        .delete(`/v1/trips/${trip.id}/members/${editor.userId}`)
        .expect(204);
      await as(owner)
        .delete(`/v1/trips/${trip.id}/members/${editor.userId}`)
        .expect(404);
      await as(owner)
        .delete(`/v1/trips/${trip.id}/members/${owner.userId}`)
        .expect(403);
    });

    it('respects blocks when adding', async () => {
      const trip = await createTrip();
      await as(owner).post(`/v1/users/${editor.userId}/block`).expect(204);
      const mine = await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'editor' })
        .expect(403);
      expect(mine.body.error.code).toBe('USER_BLOCKED');

      await as(stranger).post(`/v1/users/${owner.userId}/block`).expect(204);
      await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'stranger' })
        .expect(404);
    });
  });

  describe('POST /v1/trips/{id}/members/batch', () => {
    it('adds many editors at once and keeps people already in the trip', async () => {
      await onboardedUser(app, 'friend2');
      const trip = await createTrip({ memberUsernames: ['editor'] });
      const added = await as(owner)
        .post(`/v1/trips/${trip.id}/members/batch`)
        .send({ usernames: ['Stranger', 'editor', 'friend2', 'owner'] })
        .expect(200);
      expect(
        added.body.items.map(
          (m: { user: { username: string } }) => m.user.username,
        ),
      ).toEqual(['stranger', 'editor', 'friend2']);
      expect(
        await prisma.tripMember.count({ where: { tripId: trip.id } }),
      ).toBe(4);
      await as(owner)
        .post(`/v1/trips/${trip.id}/members/batch`)
        .send({ usernames: ['stranger'] })
        .expect(200);
      expect(
        await prisma.tripMember.count({ where: { tripId: trip.id } }),
      ).toBe(4);
    });

    it('is all or nothing, owner only, and validates the list', async () => {
      const trip = await createTrip();
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      const refused = await as(owner)
        .post(`/v1/trips/${trip.id}/members/batch`)
        .send({ usernames: ['editor', 'nobody_here', 'stranger'] })
        .expect(400);
      expect(refused.body.error.details.fields).toEqual({
        'usernames.1': ['notFound'],
        'usernames.2': ['blocked'],
      });
      expect(
        await prisma.tripMember.count({ where: { tripId: trip.id } }),
      ).toBe(1);

      await as(owner)
        .post(`/v1/trips/${trip.id}/members/batch`)
        .send({ usernames: [] })
        .expect(400);
      await as(owner)
        .post(`/v1/trips/${trip.id}/members/batch`)
        .send({ usernames: Array.from({ length: 201 }, (_, i) => `u${i}`) })
        .expect(400);
      await as(editor)
        .post(`/v1/trips/${trip.id}/members/batch`)
        .send({ usernames: ['editor'] })
        .expect(403);
    });

    it('stops at APP_TRIP_MAX_MEMBERS', async () => {
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      const spy = jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'APP_TRIP_MAX_MEMBERS' ? 2 : get(key, options as never),
        );
      try {
        const trip = await createTrip();
        const limited = await as(owner)
          .post(`/v1/trips/${trip.id}/members/batch`)
          .send({ usernames: ['editor', 'stranger'] })
          .expect(422);
        expect(limited.body.error).toMatchObject({
          code: 'LIMIT_REACHED',
          details: { resource: 'members', max: 2 },
        });
        await as(owner)
          .post(`/v1/trips/${trip.id}/members/batch`)
          .send({ usernames: ['editor'] })
          .expect(200);
        await as(owner)
          .post(`/v1/trips/${trip.id}/members`)
          .send({ username: 'stranger' })
          .expect(422);
        await as(owner)
          .post('/v1/trips')
          .send({
            title: 'T',
            startDate: '2026-10-09',
            memberUsernames: ['editor', 'stranger'],
          })
          .expect(422);
      } finally {
        spy.mockRestore();
      }
    });

    it("gives a Pro owner's trips the much higher hidden caps for members and days", async () => {
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      const caps: Record<string, number> = {
        APP_TRIP_MAX_MEMBERS: 2,
        APP_PRO_TRIP_MAX_MEMBERS: 3,
        APP_TRIP_MAX_DAYS: 2,
        APP_PRO_TRIP_MAX_DAYS: 4,
      };
      const spy = jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key in caps ? caps[key] : get(key, options as never),
        );
      try {
        await prisma.entitlement.create({
          data: { userId: owner.userId, feature: 'routes', source: 'manual' },
        });
        const me = await as(owner).get('/v1/me').expect(200);
        expect(me.body.tripMaxDays).toBe(4);
        const trip = (
          await as(owner)
            .post('/v1/trips')
            .send({
              title: 'T',
              startDate: '2036-10-09',
              endDate: '2036-10-12',
              memberUsernames: ['editor', 'stranger'],
            })
            .expect(201)
        ).body as TripBody;
        expect(trip.days).toHaveLength(4);
        const limited = await as(owner)
          .post(`/v1/trips/${trip.id}/days`)
          .expect(422);
        expect(limited.body.error.details).toMatchObject({ max: 4 });
        // Three people, over the free cap of 2: the trip is the Pro owner's.
        expect(
          await prisma.tripMember.count({ where: { tripId: trip.id } }),
        ).toBe(3);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('invites', () => {
    it('lets people join with a link until it is revoked or expires', async () => {
      const trip = await createTrip({ visibility: 'private' });
      const invite = await as(owner)
        .post(`/v1/trips/${trip.id}/invites`)
        .expect(201);
      expect(invite.body.url).toBe(
        `pindover://app/invites/${invite.body.token}`,
      );
      await as(editor).post(`/v1/trips/${trip.id}/invites`).expect(404);

      const preview = await as(editor)
        .get(`/v1/invites/${invite.body.token}`)
        .expect(200);
      expect(preview.body).toMatchObject({
        tripId: trip.id,
        title: 'Vienna weekend',
        alreadyMember: false,
      });

      const joined = await as(editor)
        .post(`/v1/invites/${invite.body.token}/accept`)
        .expect(200);
      expect(joined.body.myRole).toBe('editor');
      await as(editor)
        .post(`/v1/invites/${invite.body.token}/accept`)
        .expect(200);
      await as(owner)
        .post(`/v1/invites/${invite.body.token}/accept`)
        .expect(200);
      const member = await prisma.tripMember.findFirstOrThrow({
        where: { userId: editor.userId },
      });
      expect(member.addedById).toBe(owner.userId);

      const list = await as(owner)
        .get(`/v1/trips/${trip.id}/invites`)
        .expect(200);
      expect(list.body.items).toEqual([
        expect.objectContaining({ id: invite.body.id }),
      ]);
      expect(list.body.items[0].token).toBeUndefined();

      await as(owner)
        .delete(`/v1/trips/${trip.id}/invites/${invite.body.id}`)
        .expect(204);
      const revoked = await as(stranger)
        .post(`/v1/invites/${invite.body.token}/accept`)
        .expect(410);
      expect(revoked.body.error.code).toBe('INVITE_EXPIRED');

      const second = await as(owner)
        .post(`/v1/trips/${trip.id}/invites`)
        .expect(201);
      await prisma.tripInvite.update({
        where: { id: second.body.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await as(stranger).get(`/v1/invites/${second.body.token}`).expect(410);

      await as(stranger)
        .get(`/v1/invites/${'x'.repeat(43)}`)
        .expect(404);
    });

    it('limits open invites in a free trip; a Pro owner has none', async () => {
      const trip = await createTrip();
      await prisma.tripInvite.createMany({
        data: Array.from({ length: 20 }, (_, i) => ({
          tripId: trip.id,
          tokenHash: `hash-${i}`,
          createdById: owner.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
        })),
      });
      const limited = await as(owner)
        .post(`/v1/trips/${trip.id}/invites`)
        .expect(422);
      expect(limited.body.error).toMatchObject({
        code: 'LIMIT_REACHED',
        message:
          'You reached the invite link limit. Remove one or get Pro for more.',
        details: { resource: 'invites', max: 20, upgrade: true },
      });
      await prisma.entitlement.create({
        data: { userId: owner.userId, feature: 'routes', source: 'manual' },
      });
      const invite = await as(owner)
        .post(`/v1/trips/${trip.id}/invites`)
        .expect(201);
      // APP_INVITE_TTL_DAYS (7)
      const days =
        (new Date(invite.body.expiresAt).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThanOrEqual(7);
    });

    it('hides invites across a block with the owner', async () => {
      const trip = await createTrip();
      const invite = await as(owner)
        .post(`/v1/trips/${trip.id}/invites`)
        .expect(201);
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      await as(stranger).get(`/v1/invites/${invite.body.token}`).expect(404);
      await as(stranger)
        .post(`/v1/invites/${invite.body.token}/accept`)
        .expect(404);
    });
  });

  describe('blocking', () => {
    it('removes each user from the other’s trips and lists blocked users', async () => {
      const ownersTrip = await createTrip({ memberUsernames: ['editor'] });
      const editorsTrip = await createTrip(
        { memberUsernames: ['owner'] },
        editor,
      );

      await as(owner).post(`/v1/users/${editor.userId}/block`).expect(204);
      await as(owner).post(`/v1/users/${editor.userId}/block`).expect(204);
      expect(
        await prisma.tripMember.count({ where: { tripId: ownersTrip.id } }),
      ).toBe(1);
      expect(
        await prisma.tripMember.count({ where: { tripId: editorsTrip.id } }),
      ).toBe(1);

      const list = await as(owner).get('/v1/me/blocks').expect(200);
      expect(list.body).toEqual({
        items: [expect.objectContaining({ username: 'editor' })],
        nextCursor: null,
      });

      await as(owner).post(`/v1/users/${owner.userId}/block`).expect(400);
      await as(owner)
        .post('/v1/users/00000000-0000-4000-8000-000000000000/block')
        .expect(404);
    });
  });

  describe('my trips', () => {
    it('lists owned and shared trips, newest change first, with cursor pagination', async () => {
      const first = await createTrip({ title: 'First' });
      await createTrip({ title: 'Second' });
      await createTrip({ title: 'Shared', memberUsernames: ['owner'] }, editor);
      await createTrip({ title: 'Not mine' }, stranger);
      await as(owner)
        .patch(`/v1/trips/${first.id}`)
        .send({ title: 'First, renamed' })
        .expect(200);

      const page1 = await as(owner).get('/v1/me/trips?limit=2').expect(200);
      expect(
        page1.body.items.map((t: { title: string; role: string }) => [
          t.title,
          t.role,
        ]),
      ).toEqual([
        ['First, renamed', 'owner'],
        ['Shared', 'editor'],
      ]);
      expect(page1.body.items[0]).toMatchObject({
        dayCount: 1,
        markerCount: 0,
        editorCount: 0,
        coverPhotoId: null,
        coverThumbUrl: null,
        coverCardUrl: null,
      });
      // The owner of "Shared" added this user; the owner isn't counted.
      expect(page1.body.items[1]).toMatchObject({ editorCount: 1 });
      const page2 = await as(owner)
        .get(`/v1/me/trips?limit=2&cursor=${page1.body.nextCursor}`)
        .expect(200);
      expect(page2.body).toEqual({
        items: [expect.objectContaining({ title: 'Second' })],
        nextCursor: null,
      });

      const bad = await as(owner)
        .get('/v1/me/trips?cursor=garbage')
        .expect(400);
      expect(bad.body.error.details.fields).toEqual({
        cursor: ['invalidCursor'],
      });
      await as(owner).get('/v1/me/trips?limit=51').expect(400);

      const stats = await as(owner).get('/v1/me/stats').expect(200);
      expect(stats.body).toEqual({
        tripCount: 3,
        markerCount: 0,
        photoCount: 0,
      });
    });
  });

  describe('user search', () => {
    it('finds onboarded people by prefix, never yourself or blocked users', async () => {
      await onboardedUser(app, 'edith');
      await devSignIn(app, 'edgar_unfinished');
      const found = await as(owner).get('/v1/users/search?q=ed').expect(200);
      expect(
        found.body.items.map((u: { username: string }) => u.username),
      ).toEqual(['edith', 'editor']);

      await as(editor).post(`/v1/users/${owner.userId}/block`).expect(204);
      const afterBlock = await as(owner)
        .get('/v1/users/search?q=ED')
        .expect(200);
      expect(
        afterBlock.body.items.map((u: { username: string }) => u.username),
      ).toEqual(['edith']);

      await as(owner).get('/v1/users/search?q=o').expect(400);
      const self = await as(owner).get('/v1/users/search?q=own').expect(200);
      expect(self.body.items).toEqual([]);
    });
  });
});
