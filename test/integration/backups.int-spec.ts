import type { INestApplication, INestApplicationContext } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { CoreModule } from '../../src/common/core.module';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { QueueModule } from '../../src/common/queue/queue.module';
import { StorageService } from '../../src/common/storage/storage.service';
import { PrismaClient } from '../../src/generated/prisma/client';
import { AccountWorkerModule } from '../../src/modules/account/account-worker.module';
import { EmailProvider } from '../../src/modules/notifications/email/email.provider';
import { EmailWorkerModule } from '../../src/modules/notifications/email/email-worker.module';
import { PhotosWorkerModule } from '../../src/modules/photos/photos-worker.module';
import { api, type TripBody } from '../utils/api';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { createTestApp } from '../utils/create-test-app';
import { FakeEmailProvider } from '../utils/fake-providers';
import { insertPlace } from '../utils/places';
import { eventually } from '../utils/realtime';

interface RestoreBody {
  dryRun: boolean;
  trips: {
    id: string;
    outcome: string;
    copied: Record<string, number>;
    skippedComments: number;
    skippedMembers: number;
  }[];
}

describe('Backups: deleted accounts and restores (integration)', () => {
  let app: INestApplication;
  let worker: INestApplicationContext;
  let prisma: PrismaService;
  let copy: PrismaClient;
  let as: ReturnType<typeof api>['as'];
  const email = new FakeEmailProvider();
  let placeId: string;
  let admin: Session;

  beforeAll(async () => {
    app = await createTestApp();
    const moduleRef = await Test.createTestingModule({
      imports: [
        CoreModule,
        EventEmitterModule.forRoot(),
        QueueModule,
        AccountWorkerModule,
        EmailWorkerModule,
        PhotosWorkerModule,
      ],
    })
      .overrideProvider(EmailProvider)
      .useValue(email)
      .compile();
    worker = await moduleRef.init();
    prisma = app.get(PrismaService);
    as = api(app).as;
    copy = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: process.env.RESTORE_DATABASE_URL!,
      }),
    });
  });

  afterAll(async () => {
    await copy.$disconnect();
    await worker.close();
    await app.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await copy.$executeRawUnsafe(
      'TRUNCATE "users", "places", "brands" RESTART IDENTITY CASCADE',
    );
    // Deletion notes from earlier tests.
    await app.get(StorageService).deletePrefix('deleted-accounts/');
    email.sent.length = 0;
    await publishLegalDocuments(app);
    placeId = await insertPlace(app, {
      name: 'Albertina',
      lat: 48.2046,
      lng: 16.3683,
    });
    admin = await onboardedUser(app, 'moderator1');
    await prisma.user.update({
      where: { id: admin.userId },
      data: { role: 'admin' },
    });
  });

  async function gone(userId: string): Promise<void> {
    await eventually(
      async () => (await prisma.user.count({ where: { id: userId } })) === 0,
      10_000,
      'account deleted',
    );
  }

  async function deleteAccount(session: Session): Promise<void> {
    await as(session).delete('/v1/me').expect(202);
    await gone(session.userId);
  }

  /** Copies people, the place and a trip into the restored copy, as a backup holds them. */
  async function backUp(userIds: string[], tripId: string): Promise<void> {
    await copy.user.createMany({
      data: await prisma.user.findMany({ where: { id: { in: userIds } } }),
      skipDuplicates: true,
    });
    await copy.place.createMany({
      data: (await prisma.place.findMany({
        where: { id: placeId },
      })) as never,
      skipDuplicates: true,
    });
    const where = { tripId };
    await copy.trip.create({
      data: await prisma.trip.findUniqueOrThrow({ where: { id: tripId } }),
    });
    await copy.tripDay.createMany({
      data: await prisma.tripDay.findMany({ where }),
    });
    await copy.marker.createMany({
      data: await prisma.marker.findMany({ where }),
    });
    await copy.tripMember.createMany({
      data: await prisma.tripMember.findMany({ where }),
    });
    const comments = await prisma.comment.findMany({
      where: { marker: { tripId } },
      orderBy: { createdAt: 'asc' },
    });
    await copy.comment.createMany({ data: comments });
    await copy.like.createMany({
      data: await prisma.like.findMany(),
      skipDuplicates: true,
    });
  }

  async function tripWithComment(
    owner: Session,
    commenter: Session,
  ): Promise<TripBody> {
    const trip = (
      await as(owner)
        .post('/v1/trips')
        .send({
          startDate: '2026-10-09',
          title: 'Vienna',
          visibility: 'public',
          memberUsernames: [],
        })
        .expect(201)
    ).body as TripBody;
    const marker = await as(owner)
      .post(`/v1/days/${trip.days[0].id}/markers`)
      .send({ placeId })
      .expect(201);
    await as(commenter)
      .post(`/v1/markers/${(marker.body as { id: string }).id}/comments`)
      .send({ body: 'Lovely' })
      .expect(201);
    await as(commenter).put(`/v1/likes/trip/${trip.id}`).expect(200);
    return trip;
  }

  describe('deleted accounts', () => {
    it('lists deleted accounts and deletes again the ones a backup brought back', async () => {
      const bob = await onboardedUser(app, 'bob');
      const bobRow = await prisma.user.findUniqueOrThrow({
        where: { id: bob.userId },
      });
      await deleteAccount(bob);
      const sentAfterDeletion = email.sent.length;

      const list = async () =>
        (await as(admin).get('/v1/admin/deleted-accounts').expect(200))
          .body as { items: { userId: string; state: string }[] };
      expect((await list()).items).toEqual([
        expect.objectContaining({ userId: bob.userId, state: 'gone' }),
      ]);

      // A full restore brings his row back.
      await prisma.user.create({ data: { ...bobRow, username: null } });
      expect((await list()).items[0].state).toBe('back');

      const { body } = await as(admin)
        .post('/v1/admin/deleted-accounts/delete-again')
        .expect(200);
      expect(body).toEqual({ accounts: 1 });
      await gone(bob.userId);
      expect((await list()).items[0].state).toBe('gone');
      expect(email.sent.length).toBe(sentAfterDeletion);
      expect(
        await prisma.adminAuditLog.count({
          where: { action: 'redelete_account', targetId: bob.userId },
        }),
      ).toBe(1);

      // Nothing back: nothing to do.
      await as(admin)
        .post('/v1/admin/deleted-accounts/delete-again')
        .expect(200, { accounts: 0 });
    });

    it('is for admins only', async () => {
      const bob = await onboardedUser(app, 'bob');
      await as(bob).get('/v1/admin/deleted-accounts').expect(403);
      await as(bob).post('/v1/admin/deleted-accounts/delete-again').expect(403);
    });
  });

  describe('restoring trips from a restored copy', () => {
    it('shows a dry run first, then copies a deleted trip back with its stop, comment and like', async () => {
      const alice = await onboardedUser(app, 'alice');
      const carol = await onboardedUser(app, 'carol');
      const trip = await tripWithComment(alice, carol);
      await backUp([alice.userId, carol.userId], trip.id);
      await as(alice).delete(`/v1/trips/${trip.id}`).expect(204);

      const dry = (
        await as(admin).post(`/v1/admin/restore/trips/${trip.id}`).expect(200)
      ).body as RestoreBody;
      expect(dry.dryRun).toBe(true);
      expect(dry.trips[0]).toMatchObject({
        outcome: 'would_restore',
        copied: { days: 1, stops: 1, places: 0, comments: 1, likes: 1 },
      });
      expect(await prisma.trip.count({ where: { id: trip.id } })).toBe(0);

      const done = (
        await as(admin)
          .post(`/v1/admin/restore/trips/${trip.id}`)
          .send({ dryRun: false })
          .expect(200)
      ).body as RestoreBody;
      expect(done.trips[0].outcome).toBe('restored');
      const back = (await as(alice).get(`/v1/trips/${trip.id}`).expect(200))
        .body as TripBody & { likeCount: number };
      expect(back.likeCount).toBe(1);
      const marker = await prisma.marker.findFirstOrThrow({
        where: { tripId: trip.id },
      });
      expect(marker.commentCount).toBe(1);
      expect(
        await prisma.adminAuditLog.count({
          where: { action: 'restore_trip', targetId: trip.id },
        }),
      ).toBe(1);

      // Still here now: nothing more is copied.
      const again = (
        await as(admin)
          .post(`/v1/admin/restore/trips/${trip.id}`)
          .send({ dryRun: false })
          .expect(200)
      ).body as RestoreBody;
      expect(again.trips[0].outcome).toBe('already_here');
    });

    it('leaves out people who deleted their account, and never brings back their trips', async () => {
      const alice = await onboardedUser(app, 'alice');
      const carol = await onboardedUser(app, 'carol');
      const trip = await tripWithComment(alice, carol);
      const carols = await tripWithComment(carol, alice);
      await backUp([alice.userId, carol.userId], trip.id);
      await backUp([], carols.id);
      await deleteAccount(carol);
      await as(alice).delete(`/v1/trips/${trip.id}`).expect(204);

      const restored = (
        await as(admin)
          .post(`/v1/admin/restore/trips/${trip.id}`)
          .send({ dryRun: false })
          .expect(200)
      ).body as RestoreBody;
      expect(restored.trips[0]).toMatchObject({
        outcome: 'restored',
        copied: { comments: 0, likes: 0 },
        skippedComments: 1,
      });

      const hers = (
        await as(admin)
          .post(`/v1/admin/restore/trips/${carols.id}`)
          .send({ dryRun: false })
          .expect(200)
      ).body as RestoreBody;
      expect(hers.trips[0].outcome).toBe('owner_gone');
      expect(await prisma.trip.count({ where: { id: carols.id } })).toBe(0);
      await as(admin)
        .post(`/v1/admin/restore/users/${carol.userId}/trips`)
        .expect(404);
    });

    it("copies back a person's trips", async () => {
      const alice = await onboardedUser(app, 'alice');
      const carol = await onboardedUser(app, 'carol');
      const trip = await tripWithComment(alice, carol);
      await backUp([alice.userId, carol.userId], trip.id);
      await as(alice).delete(`/v1/trips/${trip.id}`).expect(204);

      const { body } = await as(admin)
        .post(`/v1/admin/restore/users/${alice.userId}/trips`)
        .send({ dryRun: false })
        .expect(200);
      expect((body as RestoreBody).trips).toEqual([
        expect.objectContaining({ id: trip.id, outcome: 'restored' }),
      ]);
      await as(alice).get(`/v1/trips/${trip.id}`).expect(200);
    });

    it('answers 404 for a trip the copy lacks, and 403 to non-admins', async () => {
      const alice = await onboardedUser(app, 'alice');
      await as(admin)
        .post('/v1/admin/restore/trips/00000000-0000-4000-8000-000000000000')
        .expect(404);
      await as(alice)
        .post('/v1/admin/restore/trips/00000000-0000-4000-8000-000000000000')
        .expect(403);
    });
  });
});
