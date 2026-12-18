import { DomainEvents } from '../../src/common/events/domain-events';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { PhotoProcessingModule } from '../../src/modules/photos/photo-processing.module';
import {
  oldEnough,
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { readyPhoto } from '../utils/photos';
import { insertPlace } from '../utils/places';
import { connect, realtimeUrl } from '../utils/realtime';

interface AdminReport {
  id: string;
  targetType: string;
  targetId: string;
  status: string;
  action: string | null;
  openReportCount: number;
  reporter: { username: string } | null;
  target: {
    exists: boolean;
    owner: { username: string } | null;
    text: string | null;
    hidden: boolean;
  };
}

describe('Moderation (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let admin: Session;
  let owner: Session;
  let reporter: Session;
  let other: Session;
  let trip: TripBody;
  let privateTrip: TripBody;
  let markerId: string;
  let placeId: string;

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
    admin = await onboardedUser(app, 'mia');
    await prisma.user.update({
      where: { id: admin.userId },
      data: { role: 'admin' },
    });
    owner = await onboardedUser(app, 'owner');
    reporter = await onboardedUser(app, 'reporter');
    other = await onboardedUser(app, 'other');
    placeId = await insertPlace(app, {
      name: 'Albertina',
      lat: 48.2046,
      lng: 16.3683,
    });
    trip = await createTrip('Vienna', 'public');
    privateTrip = await createTrip('Secret', 'private');
    markerId = (
      await as(owner)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ placeId })
        .expect(201)
    ).body.id as string;
  });

  async function createTrip(
    title: string,
    visibility: 'public' | 'private',
  ): Promise<TripBody> {
    return (
      await as(owner)
        .post('/v1/trips')
        .send({ startDate: '2026-10-09', title, visibility })
        .expect(201)
    ).body as TripBody;
  }

  function report(
    session: Session,
    targetType: string,
    targetId: string,
    reason = 'spam',
  ) {
    return as(session)
      .post('/v1/reports')
      .send({ targetType, targetId, reason });
  }

  /** [count] reports on it from accounts old enough to count. */
  async function reportedByOld(
    count: number,
    targetType: string,
    targetId: string,
    reason: string,
    prefix = 'old',
  ): Promise<void> {
    const reporters: Session[] = [];
    for (let i = 0; i < count; i++) {
      reporters.push(await onboardedUser(app, `${prefix}${i}`));
    }
    await oldEnough(app, ...reporters);
    for (const session of reporters) {
      await report(session, targetType, targetId, reason).expect(201);
    }
  }

  async function openReports(): Promise<AdminReport[]> {
    const { body } = await as(admin).get('/v1/admin/reports').expect(200);
    return (body as { items: AdminReport[] }).items;
  }

  describe('POST /reports', () => {
    it('accepts a report once per target, and only for what the reporter can see', async () => {
      const first = await report(reporter, 'trip', trip.id).expect(201);
      const again = await report(reporter, 'trip', trip.id, 'hate').expect(200);
      expect(again.body.id).toBe(first.body.id);
      expect(first.body).toMatchObject({
        targetType: 'trip',
        targetId: trip.id,
        reason: 'spam',
        status: 'open',
      });
      await report(reporter, 'trip', privateTrip.id).expect(404);
      await report(reporter, 'user', reporter.userId).expect(404);
      await report(reporter, 'marker', markerId).expect(201);
      await report(reporter, 'user', owner.userId).expect(201);

      const { body } = await as(reporter)
        .post('/v1/reports')
        .send({ targetType: 'place', targetId: trip.id, reason: 'rude' })
        .expect(400);
      expect(body.error.code).toBe('VALIDATION_FAILED');
    });

    it('lets someone report a user they blocked', async () => {
      await as(reporter).post(`/v1/users/${owner.userId}/block`).expect(204);
      await report(reporter, 'user', owner.userId).expect(201);
    });

    it('limits reports to 20 a day', async () => {
      const targets = await Promise.all(
        Array.from({ length: 21 }, (_, i) =>
          prisma.user.create({
            data: { username: `target${i}`, onboardedAt: new Date() },
          }),
        ),
      );
      for (const target of targets.slice(0, 20)) {
        await report(reporter, 'user', target.id).expect(201);
      }
      const { body } = await report(reporter, 'user', targets[20].id).expect(
        429,
      );
      expect(body.error.code).toBe('RATE_LIMITED');
    });
  });

  describe('admin review', () => {
    it('is for admins only', async () => {
      const { body } = await as(owner).get('/v1/admin/reports').expect(403);
      expect(body.error.code).toBe('FORBIDDEN');
      const reportId = (await report(reporter, 'trip', trip.id).expect(201))
        .body.id as string;
      await as(owner)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'dismiss' })
        .expect(403);
    });

    it('lists open reports oldest first with a target snapshot', async () => {
      await report(reporter, 'marker', markerId).expect(201);
      await report(other, 'marker', markerId).expect(201);
      await report(reporter, 'trip', trip.id).expect(201);
      const items = await openReports();
      expect(items.map((item) => item.targetType)).toEqual([
        'marker',
        'marker',
        'trip',
      ]);
      expect(items[0]).toMatchObject({
        reporter: { username: 'reporter' },
        openReportCount: 2,
        target: {
          exists: true,
          owner: { username: 'owner' },
          text: 'Albertina',
          hidden: false,
        },
      });
    });

    it('hides a marker: gone for others, audited, all reports resolved', async () => {
      await oldEnough(app, other);
      await as(other).put(`/v1/places/${placeId}/hot`).expect(200);
      expect(
        (await prisma.place.findUniqueOrThrow({ where: { id: placeId } }))
          .popularity,
      ).toBe(1);
      const reportId = (await report(reporter, 'marker', markerId).expect(201))
        .body.id as string;
      await report(other, 'marker', markerId).expect(201);

      const { body } = await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'hide_content', note: 'Offensive name' })
        .expect(200);
      expect(body).toMatchObject({
        status: 'actioned',
        action: 'hide_content',
        target: { hidden: true },
      });

      await as(other).get(`/v1/markers/${markerId}`).expect(404);
      await as(owner).get(`/v1/markers/${markerId}`).expect(200);
      // The like is the place's, which stays.
      expect(
        (await prisma.place.findUniqueOrThrow({ where: { id: placeId } }))
          .popularity,
      ).toBe(1);
      expect(await openReports()).toEqual([]);
      expect(await prisma.adminAuditLog.findMany()).toEqual([
        expect.objectContaining({
          adminId: admin.userId,
          action: 'hide_content',
          targetType: 'marker',
          targetId: markerId,
          reportId,
          note: 'Offensive name',
        }),
      ]);
    });

    it('suspends the author: signed out at once, kept out, gone from Explore', async () => {
      const exploreBefore = await as(other)
        .get('/v1/explore?kind=trips')
        .expect(200);
      expect(
        (exploreBefore.body.items as { trip: { id: string } }[]).map(
          (item) => item.trip.id,
        ),
      ).toContain(trip.id);
      const commentId = (
        await as(owner)
          .post(`/v1/markers/${markerId}/comments`)
          .send({ body: 'Buy my stuff' })
          .expect(201)
      ).body.id as string;
      const reportId = (
        await report(reporter, 'comment', commentId).expect(201)
      ).body.id as string;
      const socket = await connect(await realtimeUrl(app), owner);
      const disconnected = new Promise<string>((resolve) =>
        socket.socket.once('disconnect', resolve),
      );

      await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'suspend_user' })
        .expect(200);

      expect(await disconnected).toBe('io server disconnect');
      expect(socket.events('account.suspended')).toHaveLength(1);
      socket.close();
      const { body } = await as(owner).get('/v1/me').expect(403);
      expect(body.error.code).toBe('ACCOUNT_SUSPENDED');
      const refresh = await api(app)
        .anonymous.post('/v1/auth/refresh')
        .send({ refreshToken: owner.refreshToken })
        .expect(403);
      expect(refresh.body.error.code).toBe('ACCOUNT_SUSPENDED');
      const explore = await as(other).get('/v1/explore?kind=trips').expect(200);
      expect(
        (explore.body.items as { trip: { id: string } }[]).map(
          (item) => item.trip.id,
        ),
      ).not.toContain(trip.id);
      expect(await prisma.adminAuditLog.findFirst()).toMatchObject({
        action: 'suspend_user',
        targetType: 'user',
        targetId: owner.userId,
      });
    });

    it('deletes content through the normal service', async () => {
      const photoId = await readyPhoto(app, owner, markerId);
      const reportId = (await report(reporter, 'photo', photoId).expect(201))
        .body.id as string;
      const { body } = await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'delete_content' })
        .expect(200);
      expect(body).toMatchObject({
        action: 'delete_content',
        target: { exists: false },
      });
      expect(await prisma.photo.count({ where: { id: photoId } })).toBe(0);
      expect(
        (await prisma.marker.findUniqueOrThrow({ where: { id: markerId } }))
          .coverPhotoId,
      ).toBeNull();
    });

    it('leaves a removed comment as a grey line', async () => {
      const commentId = (
        await as(owner)
          .post(`/v1/markers/${markerId}/comments`)
          .send({ body: 'Buy my stuff' })
          .expect(201)
      ).body.id as string;
      const reportId = (
        await report(reporter, 'comment', commentId).expect(201)
      ).body.id as string;
      const { body } = await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'delete_content' })
        .expect(200);
      expect(body).toMatchObject({ target: { exists: false } });
      expect(
        await prisma.comment.findUniqueOrThrow({ where: { id: commentId } }),
      ).toMatchObject({ body: '', deletion: 'removed' });
    });

    it('refuses actions that do not fit the target, and suspending an admin', async () => {
      const userReport = (
        await report(reporter, 'user', owner.userId).expect(201)
      ).body.id as string;
      const { body } = await as(admin)
        .patch(`/v1/admin/reports/${userReport}`)
        .send({ action: 'hide_content' })
        .expect(400);
      expect(body.error.code).toBe('VALIDATION_FAILED');

      const adminReport = (
        await report(reporter, 'user', admin.userId).expect(201)
      ).body.id as string;
      await as(admin)
        .patch(`/v1/admin/reports/${adminReport}`)
        .send({ action: 'suspend_user' })
        .expect(403);
      await as(admin)
        .patch(`/v1/admin/reports/${adminReport}`)
        .send({ action: 'ban' })
        .expect(400);
      expect(await prisma.adminAuditLog.count()).toBe(0);
    });
    it('takes copyright reports on Commons place images; admins can hide them but not delete them', async () => {
      const image = await prisma.placeImage.create({
        data: {
          placeId,
          origin: 'wikidata_p18',
          commonsTitle: 'File:Albertina Wien.jpg',
          status: 'ready',
        },
      });
      const pending = await prisma.placeImage.create({
        data: {
          placeId,
          origin: 'osm_image',
          commonsTitle: 'File:Albertina Nacht.jpg',
        },
      });
      await report(reporter, 'place_image', pending.id).expect(404);
      const reportId = (
        await report(reporter, 'place_image', image.id, 'copyright').expect(201)
      ).body.id as string;

      const [item] = await openReports();
      expect(item).toMatchObject({
        targetType: 'place_image',
        target: {
          exists: true,
          owner: null,
          text: 'Albertina: File:Albertina Wien.jpg',
          hidden: false,
        },
      });
      await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'delete_content' })
        .expect(400);
      await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'suspend_user' })
        .expect(400);
      const { body } = await as(admin)
        .patch(`/v1/admin/reports/${reportId}`)
        .send({ action: 'hide_content' })
        .expect(200);
      expect(body).toMatchObject({
        reason: 'copyright',
        status: 'actioned',
        target: { hidden: true },
      });
      expect(
        (await prisma.placeImage.findUniqueOrThrow({ where: { id: image.id } }))
          .status,
      ).toBe('hidden');
      await report(other, 'place_image', image.id).expect(404);
    });
  });

  describe('trips hidden after reports', () => {
    const reportedBy = (count: number, prefix = 'old') =>
      reportedByOld(count, 'trip', trip.id, 'spam', prefix);

    const mine = async (session: Session) =>
      (
        (await as(session).get('/v1/me/trips').expect(200)).body.items as {
          id: string;
          hidden: unknown;
        }[]
      ).find((item) => item.id === trip.id);

    it('takes the trip off for everyone but its owner, strikes them, and marks it with its appeal', async () => {
      await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'other' })
        .expect(200);
      const told: unknown[] = [];
      app
        .get(EventEmitter2)
        .on(DomainEvents.CONTENT_HIDDEN, (event: { data: unknown }) =>
          told.push(event.data),
        );
      await reportedBy(4);
      expect((await mine(owner))?.hidden).toBeNull();
      await reportedBy(1, 'late');
      // Its owner hears it, with why (a notice they open to appeal).
      expect(told).toEqual([
        {
          ownerId: owner.userId,
          targetType: 'trip',
          targetId: trip.id,
          reason: 'spam',
        },
      ]);

      const row = await prisma.trip.findUniqueOrThrow({
        where: { id: trip.id },
      });
      expect(row.hiddenAt).not.toBeNull();
      expect(
        await prisma.userStrike.findMany({
          where: { userId: owner.userId, removedAt: null },
          select: { targetType: true, targetId: true, reason: true },
        }),
      ).toEqual([{ targetType: 'trip', targetId: trip.id, reason: 'spam' }]);

      // Only its owner still sees it: in the trip, my trips and my own profile, marked with why.
      const hidden = { reason: 'spam', appealStatus: null };
      expect(
        (await as(owner).get(`/v1/trips/${trip.id}`).expect(200)).body.hidden,
      ).toEqual(hidden);
      expect((await mine(owner))?.hidden).toEqual(hidden);
      const profile = await as(owner).get('/v1/users/owner').expect(200);
      expect(
        profile.body.trips.find((item: { id: string }) => item.id === trip.id)
          ?.hidden,
      ).toEqual(hidden);
      // Its members and everyone else don't.
      await as(other).get(`/v1/trips/${trip.id}`).expect(404);
      expect(await mine(other)).toBeUndefined();
      await as(reporter).get(`/v1/trips/${trip.id}`).expect(404);
      const theirs = await as(reporter).get('/v1/users/owner').expect(200);
      expect(
        theirs.body.trips.map((item: { id: string }) => item.id),
      ).not.toContain(trip.id);
      // A trip that isn't hidden carries no mark.
      expect(
        (await as(owner).get(`/v1/trips/${privateTrip.id}`).expect(200)).body
          .hidden,
      ).toBeNull();

      // Appeal: only the owner, once, and it brings everything back.
      await as(other)
        .post('/v1/appeals')
        .send({ targetType: 'trip', targetId: trip.id })
        .expect(404);
      await as(owner)
        .post('/v1/appeals')
        .send({ targetType: 'trip', targetId: privateTrip.id })
        .expect(404);
      const appeal = await as(owner)
        .post('/v1/appeals')
        .send({ targetType: 'trip', targetId: trip.id, message: 'Just a trip' })
        .expect(201);
      expect((await mine(owner))?.hidden).toEqual({
        reason: 'spam',
        appealStatus: 'open',
      });
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.body.id as string}`)
        .send({ decision: 'restore' })
        .expect(200);
      expect((await mine(owner))?.hidden).toBeNull();
      await as(other).get(`/v1/trips/${trip.id}`).expect(200);
      expect(
        await prisma.userStrike.count({
          where: { userId: owner.userId, removedAt: null },
        }),
      ).toBe(0);
    });

    it('keeps the trip hidden when the appeal is declined', async () => {
      await reportedBy(5);
      const appeal = await as(owner)
        .post('/v1/appeals')
        .send({ targetType: 'trip', targetId: trip.id })
        .expect(201);
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.body.id as string}`)
        .send({ decision: 'uphold' })
        .expect(200);
      expect((await mine(owner))?.hidden).toEqual({
        reason: 'spam',
        appealStatus: 'upheld',
      });
      await as(reporter).get(`/v1/trips/${trip.id}`).expect(404);
    });

    it('brings the trip back when an admin dismisses the reports that hid it', async () => {
      await reportedBy(5);
      const first = await prisma.report.findFirstOrThrow({
        where: { targetId: trip.id },
      });
      await as(admin)
        .patch(`/v1/admin/reports/${first.id}`)
        .send({ action: 'dismiss' })
        .expect(200);
      expect(
        (await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } }))
          .hiddenAt,
      ).toBeNull();
      await as(reporter).get(`/v1/trips/${trip.id}`).expect(200);
    });
  });

  describe('stops and profiles after reports', () => {
    const stopOf = async (session: Session) => {
      const { body } = await as(session)
        .get(`/v1/trips/${trip.id}`)
        .expect(200);
      return (
        body as { days: { markers: { id: string; hidden: unknown }[] }[] }
      ).days
        .flatMap((day) => day.markers)
        .find((marker) => marker.id === markerId);
    };

    it('hides a stop for everyone but whoever added it, strikes them, and brings it back on appeal', async () => {
      await as(owner)
        .post(`/v1/trips/${trip.id}/members`)
        .send({ username: 'other' })
        .expect(200);
      expect((await stopOf(owner))?.hidden).toBeNull();
      await reportedByOld(5, 'marker', markerId, 'spam');

      expect(
        await prisma.userStrike.count({
          where: {
            userId: owner.userId,
            targetType: 'marker',
            removedAt: null,
          },
        }),
      ).toBe(1);
      expect((await stopOf(owner))?.hidden).toEqual({
        reason: 'spam',
        appealStatus: null,
      });
      expect(
        (await as(owner).get(`/v1/markers/${markerId}`).expect(200)).body
          .hidden,
      ).toEqual({ reason: 'spam', appealStatus: null });
      expect(await stopOf(other)).toBeUndefined();
      expect(await stopOf(reporter)).toBeUndefined();
      await as(other).get(`/v1/markers/${markerId}`).expect(404);

      await as(other)
        .post('/v1/appeals')
        .send({ targetType: 'marker', targetId: markerId })
        .expect(404);
      const appeal = await as(owner)
        .post('/v1/appeals')
        .send({ targetType: 'marker', targetId: markerId })
        .expect(201);
      expect((await stopOf(owner))?.hidden).toEqual({
        reason: 'spam',
        appealStatus: 'open',
      });
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.body.id as string}`)
        .send({ decision: 'restore' })
        .expect(200);
      expect((await stopOf(owner))?.hidden).toBeNull();
      expect(await stopOf(other)).toBeDefined();
      expect(
        await prisma.userStrike.count({
          where: { userId: owner.userId, removedAt: null },
        }),
      ).toBe(0);
    });

    it('hides a comment after reports: a grey line for others, marked for its writer, back on appeal', async () => {
      const commentId = (
        await as(other)
          .post(`/v1/markers/${markerId}/comments`)
          .send({ body: 'Buy my stuff' })
          .expect(201)
      ).body.id as string;
      await as(owner)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'No thanks', parentId: commentId })
        .expect(201);
      type Item = {
        id: string;
        body: string;
        author: unknown;
        deletion: string | null;
        hidden: unknown;
        replyCount: number;
      };
      const commentFor = async (session: Session) =>
        (
          (
            await as(session)
              .get(`/v1/markers/${markerId}/comments`)
              .expect(200)
          ).body as { items: Item[] }
        ).items.find((item) => item.id === commentId);
      const countOf = async () =>
        (
          await prisma.marker.findUniqueOrThrow({
            where: { id: markerId },
            select: { commentCount: true },
          })
        ).commentCount;
      // The comment and its reply.
      expect(await countOf()).toBe(2);

      await reportedByOld(5, 'comment', commentId, 'spam');

      expect(await commentFor(other)).toMatchObject({
        body: 'Buy my stuff',
        deletion: null,
        hidden: { reason: 'spam', appealStatus: null },
      });
      expect(await commentFor(reporter)).toMatchObject({
        body: '',
        author: null,
        deletion: 'removed',
        hidden: null,
        replyCount: 1,
      });
      // Its replies keep their place under the grey line.
      const replies = await as(reporter)
        .get(`/v1/comments/${commentId}/replies`)
        .expect(200);
      expect((replies.body as { items: unknown[] }).items).toHaveLength(1);
      expect(await countOf()).toBe(1);
      expect(
        await prisma.userStrike.count({
          where: { userId: other.userId, targetType: 'comment' },
        }),
      ).toBe(1);
      await as(reporter)
        .post('/v1/appeals')
        .send({ targetType: 'comment', targetId: commentId })
        .expect(404);
      const appeal = await as(other)
        .post('/v1/appeals')
        .send({ targetType: 'comment', targetId: commentId })
        .expect(201);
      expect((await commentFor(other))?.hidden).toEqual({
        reason: 'spam',
        appealStatus: 'open',
      });
      await as(admin)
        .patch(`/v1/admin/appeals/${appeal.body.id as string}`)
        .send({ decision: 'restore' })
        .expect(200);
      expect(await commentFor(reporter)).toMatchObject({
        body: 'Buy my stuff',
        deletion: null,
        hidden: null,
      });
      expect((await commentFor(other))?.hidden).toBeNull();
      expect(await countOf()).toBe(2);
      expect(
        await prisma.userStrike.count({
          where: { userId: other.userId, removedAt: null },
        }),
      ).toBe(0);
    });

    it('keeps the count right when a hidden comment is deleted', async () => {
      const commentId = (
        await as(other)
          .post(`/v1/markers/${markerId}/comments`)
          .send({ body: 'Buy my stuff' })
          .expect(201)
      ).body.id as string;
      await reportedByOld(5, 'comment', commentId, 'spam');
      await as(other).delete(`/v1/comments/${commentId}`).expect(204);
      expect(
        (
          await prisma.marker.findUniqueOrThrow({
            where: { id: markerId },
            select: { commentCount: true },
          })
        ).commentCount,
      ).toBe(0);
    });

    it('suspends a profile at once on severe reports; plain reports wait for an admin', async () => {
      await reportedByOld(5, 'user', other.userId, 'spam');
      await as(other).get('/v1/me').expect(200);

      await reportedByOld(2, 'user', owner.userId, 'child_safety', 'severe');
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } }))
          .status,
      ).toBe('suspended');
      await as(owner).get('/v1/me').expect(403);
      expect(
        await prisma.adminAuditLog.count({
          where: {
            action: 'suspend_user',
            targetId: owner.userId,
            adminId: null,
          },
        }),
      ).toBe(1);
      // The reports stay open for an admin.
      expect(
        await prisma.report.count({
          where: { targetId: owner.userId, status: 'open' },
        }),
      ).toBe(2);
    });
  });

  describe('admin strikes and suspensions', () => {
    it('strikes anyone by hand, and the third strike suspends', async () => {
      await as(reporter)
        .post(`/v1/admin/users/${other.userId}/strike`)
        .send({ reason: 'spam' })
        .expect(403);
      const strike = () =>
        as(admin)
          .post(`/v1/admin/users/${reporter.userId}/strike`)
          .send({ reason: 'harassment', note: 'False reports with others' });
      expect((await strike().expect(201)).body).toEqual({
        activeStrikes: 1,
        suspended: false,
      });
      expect((await strike().expect(201)).body.suspended).toBe(false);
      expect((await strike().expect(201)).body).toEqual({
        activeStrikes: 3,
        suspended: true,
      });
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: reporter.userId },
      });
      expect(user.status).toBe('suspended');
      expect(
        await prisma.adminAuditLog.count({
          where: { action: 'strike_user', targetId: reporter.userId },
        }),
      ).toBe(3);
      await as(reporter).get('/v1/me').expect(403);
    });

    it('suspends anyone at once with no report, never another admin', async () => {
      await as(admin)
        .post(`/v1/admin/users/${other.userId}/suspend`)
        .send({ note: 'Ganged up on owner' })
        .expect(204);
      await as(admin)
        .post(`/v1/admin/users/${other.userId}/suspend`)
        .send({})
        .expect(204);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: other.userId } }))
          .status,
      ).toBe('suspended');
      expect(
        await prisma.adminAuditLog.count({
          where: { action: 'suspend_user', targetId: other.userId },
        }),
      ).toBe(1);
      await as(other).get('/v1/me').expect(403);

      const second = await onboardedUser(app, 'zoe');
      await prisma.user.update({
        where: { id: second.userId },
        data: { role: 'admin' },
      });
      await as(admin)
        .post(`/v1/admin/users/${second.userId}/suspend`)
        .send({})
        .expect(403);
      await as(admin)
        .post(`/v1/admin/users/${second.userId}/strike`)
        .send({ reason: 'spam' })
        .expect(403);
      await as(admin)
        .post('/v1/admin/users/00000000-0000-4000-8000-000000000000/strike')
        .send({ reason: 'spam' })
        .expect(404);
      await as(admin)
        .post(`/v1/admin/users/${owner.userId}/strike`)
        .send({ reason: 'nonsense' })
        .expect(400);
    });
  });
});
