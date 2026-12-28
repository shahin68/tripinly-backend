import { jest } from '@jest/globals';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';
import sharp from 'sharp';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { StorageService } from '../../src/common/storage/storage.service';
import { PhotoCleanupService } from '../../src/modules/photos/photo-cleanup.service';
import { photoKeys } from '../../src/modules/photos/photo-keys';
import { PhotoProcessingModule } from '../../src/modules/photos/photo-processing.module';
import { PhotoProcessingService } from '../../src/modules/photos/photo-processing.service';
import { CardBackfillService } from '../../src/modules/photos/card-backfill.service';
import { ThumbCropBackfillService } from '../../src/modules/photos/thumb-crop-backfill.service';
import { pendingMigrations } from '../../src/common/prisma/migrations';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PhotoJobs, PHOTOS_QUEUE } from '../../src/modules/photos/photos.queue';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { jpegWithGps, png, readyPhoto, upload } from '../utils/photos';

interface PhotoBody {
  id: string;
  status: string;
  thumbUrl: string | null;
  displayUrl: string | null;
  width: number | null;
  height: number | null;
  thumbCrop: number | null;
  position: number;
  uploader: { username: string } | null;
}

describe('Photos (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: StorageService;
  let processing: PhotoProcessingService;
  let queue: Queue;
  let as: ReturnType<typeof api>['as'];
  let owner: Session;
  let editor: Session;
  let stranger: Session;
  let trip: TripBody;
  let markerId: string;

  beforeAll(async () => {
    app = await createTestApp({ imports: [PhotoProcessingModule] });
    prisma = app.get(PrismaService);
    storage = app.get(StorageService);
    processing = app.get(PhotoProcessingService);
    queue = app.get<Queue>(getQueueToken(PHOTOS_QUEUE));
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
    trip = (
      await as(owner)
        .post('/v1/trips')
        .send({
          title: 'Vienna',
          startDate: '2036-10-09',
          endDate: '2036-10-09',
          visibility: 'private',
          memberUsernames: ['editor'],
        })
        .expect(201)
    ).body as TripBody;
    markerId = (
      await as(owner)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Albertina', location: { lat: 48.2046, lng: 16.3683 } })
        .expect(201)
    ).body.id as string;
  });

  /** The stop's trip album. */
  const gallery = async (session: Session, id = markerId) =>
    (
      (await as(session).get(`/v1/markers/${id}/photos`).expect(200)).body as {
        trip: PhotoBody[];
      }
    ).trip;

  const queuedJobs = async (name: string) =>
    (await queue.getJobs(['waiting', 'delayed', 'prioritized'])).filter(
      (job) => job.name === name,
    );

  const makePublic = () =>
    as(owner)
      .patch(`/v1/trips/${trip.id}`)
      .send({ visibility: 'public' })
      .expect(200);

  describe('upload and processing', () => {
    it('uploads, strips metadata, and makes thumb and display', async () => {
      const file = await jpegWithGps();
      const start = await upload(app, editor, markerId, file);
      expect(start.photo).toEqual(
        expect.objectContaining({ status: 'pending_upload', position: 0 }),
      );
      expect(start.uploadHeaders).toEqual({
        'Content-Type': 'image/jpeg',
        'Content-Length': String(file.length),
      });

      const completed = await as(editor)
        .post(`/v1/photos/${start.photo.id}/complete`)
        .expect(202);
      expect(completed.body.status).toBe('processing');
      expect(await queuedJobs(PhotoJobs.PROCESS)).toHaveLength(1);

      await expect(processing.process(start.photo.id)).resolves.toBe('ready');
      // Running the job again changes nothing.
      await expect(processing.process(start.photo.id)).resolves.toBe('skipped');

      const [photo] = await gallery(owner);
      // Stored sideways with orientation 6: upright it is 200 × 400.
      expect(photo).toEqual(
        expect.objectContaining({
          id: start.photo.id,
          status: 'ready',
          width: 200,
          height: 400,
          // A tall picture: where its square thumb was cut, top to bottom.
          thumbCrop: expect.any(Number),
          uploader: expect.objectContaining({ username: 'editor' }),
        }),
      );
      const thumb = await fetch(photo.thumbUrl!);
      expect(thumb.status).toBe(200);
      const thumbMeta = await sharp(
        Buffer.from(await thumb.arrayBuffer()),
      ).metadata();
      expect([thumbMeta.format, thumbMeta.width, thumbMeta.height]).toEqual([
        'webp',
        256,
        256,
      ]);
      expect((await fetch(photo.displayUrl!)).status).toBe(200);

      // The kept original has no EXIF (no GPS) and is upright.
      const original = await storage.get(photoKeys(photo.id).original);
      const meta = await sharp(original).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.orientation).toBeUndefined();
      expect([meta.width, meta.height]).toEqual([200, 400]);

      // A photo from before thumbCrop gets it from the deploy's backfill, the same cut again.
      await prisma.photo.update({
        where: { id: photo.id },
        data: { thumbCrop: null },
      });
      await expect(app.get(ThumbCropBackfillService).run()).resolves.toEqual({
        filled: 1,
        skipped: 0,
      });
      expect(
        (await prisma.photo.findUniqueOrThrow({ where: { id: photo.id } }))
          .thumbCrop,
      ).toBe(photo.thumbCrop);

      // Explore's card copy is made with the photo, and by the deploy's backfill for one from before that size.
      const keys = photoKeys(photo.id);
      const card = await sharp(await storage.get(keys.card)).metadata();
      expect([card.format, card.width, card.height]).toEqual([
        'webp',
        200,
        200,
      ]);
      await storage.deletePrefix(keys.card);
      await prisma.photo.update({
        where: { id: photo.id },
        data: { hasCard: false },
      });
      const cards = app.get(CardBackfillService);
      await expect(cards.run()).resolves.toEqual({ made: 1, skipped: 0 });
      expect((await storage.get(keys.card)).length).toBeGreaterThan(0);
      await expect(cards.run()).resolves.toEqual({ made: 0, skipped: 0 });

      // Deleted while the backfill works on it: its new file goes too.
      await prisma.photo.update({
        where: { id: photo.id },
        data: { hasCard: false },
      });
      const put = jest
        .spyOn(storage, 'put')
        .mockImplementationOnce(async (key, body, type) => {
          await prisma.photo.update({
            where: { id: photo.id },
            data: { status: 'failed' },
          });
          await storage.put(key, body, type);
        });
      await expect(cards.run()).resolves.toEqual({ made: 0, skipped: 0 });
      put.mockRestore();
      expect(await storage.head(keys.card)).toBeNull();
      await prisma.photo.update({
        where: { id: photo.id },
        data: { status: 'ready', hasCard: true },
      });

      // The worker waits for its build's migrations: a deploy starts it while the api still updates the database.
      expect(await pendingMigrations(prisma)).toEqual([]);
      const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
      mkdirSync(join(dir, '20991231000000_not_run_yet'));
      expect(await pendingMigrations(prisma, dir)).toEqual([
        '20991231000000_not_run_yet',
      ]);

      // The stop's first photo becomes its cover by itself (Shahin,
      // 2026-11-30), so it is the trip card's image too.
      const marker = await as(owner).get(`/v1/markers/${markerId}`).expect(200);
      expect(marker.body).toEqual(
        expect.objectContaining({ coverPhotoId: photo.id, photoCount: 1 }),
      );
      const list = await as(owner).get('/v1/me/trips').expect(200);
      expect(list.body.items[0].coverPhotoId).toBe(photo.id);
      expect(list.body.items[0].coverCardUrl).toEqual(
        expect.stringContaining('/card.webp'),
      );
      expect(list.body.items[0].coverThumbUrl).toEqual(
        expect.stringContaining(photo.id),
      );
      const stats = await as(editor).get('/v1/me/stats').expect(200);
      expect(stats.body.photoCount).toBe(1);
    });

    it('keeps signed URLs stable within the hour so images cache', async () => {
      const id = await readyPhoto(app, owner, markerId);
      const [first] = await gallery(owner);
      const [second] = await gallery(owner);
      expect(first.thumbUrl).toBe(second.thumbUrl);
      expect(first.id).toBe(id);
    });

    it('checks type, size, the photo limit and edit rights', async () => {
      const unsupported = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/heic', bytes: 1000 })
        .expect(415);
      expect(unsupported.body.error).toEqual(
        expect.objectContaining({
          code: 'UNSUPPORTED_MEDIA_TYPE',
          details: { allowed: ['image/jpeg', 'image/png', 'image/webp'] },
        }),
      );
      const large = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 15 * 1024 * 1024 + 1 })
        .expect(413);
      expect(large.body.error.code).toBe('UPLOAD_TOO_LARGE');

      await as(stranger)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(404);
      await makePublic();
      await as(stranger)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(403);

      const uploaderId = owner.userId;
      const addPhotos = (from: number, count: number) =>
        prisma.photo.createMany({
          data: Array.from({ length: count }, (_, i) => ({
            kind: 'trip' as const,
            markerId,
            tripId: trip.id,
            uploaderId,
            mimeType: 'image/jpeg',
            bytes: 1000,
            position: from + i,
            status: 'ready' as const,
          })),
        });
      await addPhotos(0, 5);
      const free = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(422);
      expect(free.body.error).toEqual(
        expect.objectContaining({
          code: 'PHOTO_LIMIT_REACHED',
          message:
            'You reached the upload limit. Delete some or get Pro for more.',
          details: { scope: 'location', max: 5, upgrade: true },
        }),
      );

      // Per person: another member still adds to this stop.
      await as(editor)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(201);

      // Pro: APP_PRO_PHOTOS_PER_LOCATION (10), and no Pro offer at its end.
      await prisma.entitlement.create({
        data: { userId: uploaderId, feature: 'routes', source: 'manual' },
      });
      await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(201);
      await prisma.photo.createMany({
        data: Array.from({ length: 4 }, (_, i) => ({
          kind: 'trip' as const,
          markerId,
          tripId: trip.id,
          uploaderId,
          mimeType: 'image/jpeg',
          bytes: 1000,
          position: 6 + i,
          status: 'ready' as const,
        })),
      });
      const limit = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(422);
      expect(limit.body.error).toEqual(
        expect.objectContaining({
          code: 'PHOTO_LIMIT_REACHED',
          message: 'You reached the upload limit.',
          details: { scope: 'location', max: 10 },
        }),
      );

      // Pro ends: everything stays, and all of it counts against the free 5.
      await prisma.entitlement.deleteMany({ where: { userId: uploaderId } });
      const after = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(422);
      expect(after.body.error.details).toEqual({
        scope: 'location',
        max: 5,
        upgrade: true,
      });
      expect(
        await prisma.photo.count({
          where: { markerId, uploaderId },
        }),
      ).toBe(10);
    });

    it('completes only uploaded files of the right size, by the uploader, once', async () => {
      const file = await jpegWithGps();
      const { body: start } = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: file.length })
        .expect(201);
      const notUploaded = await as(owner)
        .post(`/v1/photos/${start.photo.id}/complete`)
        .expect(400);
      expect(notUploaded.body.error.details.fields).toEqual({
        upload: ['notUploaded'],
      });

      await storage.put(
        photoKeys(start.photo.id).original,
        file.subarray(0, 100),
        'image/jpeg',
      );
      const mismatch = await as(owner)
        .post(`/v1/photos/${start.photo.id}/complete`)
        .expect(400);
      expect(mismatch.body.error.details.fields).toEqual({
        upload: ['sizeMismatch'],
      });

      await storage.put(photoKeys(start.photo.id).original, file, 'image/jpeg');
      await as(editor)
        .post(`/v1/photos/${start.photo.id}/complete`)
        .expect(403);
      await as(stranger)
        .post(`/v1/photos/${start.photo.id}/complete`)
        .expect(404);
      await as(owner).post(`/v1/photos/${start.photo.id}/complete`).expect(202);
      const again = await as(owner)
        .post(`/v1/photos/${start.photo.id}/complete`)
        .expect(202);
      expect(again.body.status).toBe('processing');
      expect(await queuedJobs(PhotoJobs.PROCESS)).toHaveLength(1);
    });

    it('fails a file whose content is not the declared type', async () => {
      const { photo } = await upload(
        app,
        owner,
        markerId,
        await png(),
        'image/jpeg',
      );
      await as(owner).post(`/v1/photos/${photo.id}/complete`).expect(202);

      await expect(processing.process(photo.id)).rejects.toThrow(
        'does not match',
      );
      await processing.markFailed(photo.id, 'test');

      expect((await gallery(editor)).map((p) => p.status)).toEqual(['failed']);
      await makePublic();
      expect(await gallery(stranger)).toEqual([]);
      const marker = await as(owner).get(`/v1/markers/${markerId}`).expect(200);
      expect(marker.body).toEqual(
        expect.objectContaining({ coverPhotoId: null, photoCount: 0 }),
      );
    });

    it('shows photos to public viewers only when ready', async () => {
      await readyPhoto(
        app,
        owner,
        markerId,
        await png().then((b) => sharp(b).jpeg().toBuffer()),
      );
      const pending = await upload(app, owner, markerId, await jpegWithGps());
      await makePublic();

      expect((await gallery(stranger)).map((p) => p.status)).toEqual(['ready']);
      expect((await gallery(owner)).map((p) => p.id)).not.toContain(
        pending.photo.id,
      );
    });
  });

  describe('gallery order, cover and deletion', () => {
    it("orders the trip album: uploads in progress, the owner's photos, then others', each most liked first", async () => {
      const first = await readyPhoto(app, owner, markerId);
      const second = await readyPhoto(app, owner, markerId);
      const members = await readyPhoto(app, editor, markerId);
      const pending = await upload(app, owner, markerId, await jpegWithGps());
      await as(owner)
        .post(`/v1/photos/${pending.photo.id}/complete`)
        .expect(202);

      // First uploaded first while nobody liked them.
      expect((await gallery(owner)).map((p) => p.id)).toEqual([
        pending.photo.id,
        first,
        second,
        members,
      ]);
      await as(editor).put(`/v1/likes/photo/${second}`).expect(200);
      await as(owner).put(`/v1/likes/photo/${members}`).expect(200);
      await as(stranger).put(`/v1/likes/photo/${members}`).expect(404);
      const ranked = await gallery(owner);
      // A member's liked photo still comes after the owner's.
      expect(ranked.map((p) => p.id)).toEqual([
        pending.photo.id,
        second,
        first,
        members,
      ]);
      expect(ranked[1]).toMatchObject({ likeCount: 1, likedByMe: false });
      expect(ranked[3]).toMatchObject({ likeCount: 1, likedByMe: true });
      // The manual order is gone.
      await as(owner)
        .put(`/v1/markers/${markerId}/photo-order`)
        .send({ photoIds: [second, first] })
        .expect(404);
    });

    it("takes the trip card's image from its hottest stop with an image, place images too", async () => {
      // No photos anywhere yet: the card has no image.
      const cardOf = async () =>
        (await as(owner).get('/v1/me/trips').expect(200)).body.items[0];
      expect(await cardOf()).toMatchObject({ coverPhotoId: null });

      // A second stop whose place only has a Commons image: no photo of the trip needed.
      const hot = (
        await as(owner)
          .post(`/v1/days/${trip.days[0].id}/markers`)
          .send({ name: 'Hofburg', location: { lat: 48.2066, lng: 16.3654 } })
          .expect(201)
      ).body as { id: string; placeId: string };
      const commons = await prisma.placeImage.create({
        data: {
          placeId: hot.placeId,
          origin: 'wikidata_p18',
          commonsTitle: 'File:Hofburg.jpg',
          status: 'ready',
          width: 1280,
          height: 853,
        },
      });
      expect(await cardOf()).toMatchObject({ coverPhotoId: commons.id });

      // The first stop gets a photo (its cover), but the other stop's place is hotter: it keeps the card.
      const photo = await readyPhoto(app, owner, markerId);
      await prisma.place.update({
        where: { id: hot.placeId },
        data: { popularity: 3 },
      });
      const card = await cardOf();
      expect(card.coverPhotoId).toBe(commons.id);
      expect(card.coverThumbUrl).toEqual(
        expect.stringContaining(`place-images/${commons.id}/thumb.webp`),
      );
      const detail = await as(owner).get(`/v1/trips/${trip.id}`).expect(200);
      expect(detail.body.coverPhotoId).toBe(commons.id);

      // Equally hot: the earlier stop wins, with its photo.
      await prisma.place.update({
        where: { id: hot.placeId },
        data: { popularity: 0 },
      });
      expect((await cardOf()).coverPhotoId).toBe(photo);
    });

    it("keeps the album's best photo as the stop's cover, nobody picks it", async () => {
      const coverOf = async () =>
        (await as(owner).get(`/v1/markers/${markerId}`).expect(200)).body
          .coverPhotoId as string | null;
      const members = await readyPhoto(app, editor, markerId);
      // The only photo is the cover.
      expect(await coverOf()).toBe(members);
      const owners = await readyPhoto(app, owner, markerId);
      // The owner's photo comes first.
      expect(await coverOf()).toBe(owners);
      const liked = await readyPhoto(app, owner, markerId);
      await as(editor).put(`/v1/likes/photo/${liked}`).expect(200);
      expect(await coverOf()).toBe(liked);
      const detail = await as(owner).get(`/v1/trips/${trip.id}`).expect(200);
      expect(detail.body.days[0].markers[0].coverPhotoId).toBe(liked);
      expect(detail.body.coverPhotoId).toBe(liked);
      await as(editor).delete(`/v1/likes/photo/${liked}`).expect(200);
      expect(await coverOf()).toBe(owners);

      // Picking a cover is gone.
      await as(owner)
        .put(`/v1/markers/${markerId}/cover`)
        .send({ photoId: members })
        .expect(404);
    });

    it('only the uploader deletes; the cover moves on and the files go', async () => {
      const first = await readyPhoto(app, owner, markerId);
      const second = await readyPhoto(app, owner, markerId);

      // Not even an editor deletes someone else's photo.
      await as(editor).delete(`/v1/photos/${first}`).expect(403);
      await as(owner).delete(`/v1/photos/${first}`).expect(204);
      const marker = await as(owner).get(`/v1/markers/${markerId}`).expect(200);
      expect(marker.body).toEqual(
        expect.objectContaining({ coverPhotoId: second, photoCount: 1 }),
      );
      const [job] = await queuedJobs(PhotoJobs.DELETE_FILES);
      expect(job.data).toEqual({ photoIds: [first] });

      await app.get(PhotoCleanupService).deleteFiles([first]);
      expect(await storage.head(photoKeys(first).thumb)).toBeNull();
      expect(await storage.head(photoKeys(first).original)).toBeNull();
      expect(await storage.head(photoKeys(second).thumb)).not.toBeNull();

      await as(owner).delete(`/v1/photos/${second}`).expect(204);
      const empty = await as(owner).get(`/v1/markers/${markerId}`).expect(200);
      expect(empty.body).toEqual(
        expect.objectContaining({ coverPhotoId: null, coverThumbUrl: null }),
      );
    });

    it("takes a leaver's photos off the trip; they keep them and can delete them", async () => {
      const photo = await readyPhoto(app, editor, markerId);
      await as(stranger).delete(`/v1/photos/${photo}`).expect(404);
      await makePublic();
      await as(stranger).delete(`/v1/photos/${photo}`).expect(403);
      expect(
        (await as(owner).get(`/v1/markers/${markerId}`).expect(200)).body
          .coverPhotoId,
      ).toBe(photo);

      await as(editor)
        .delete(`/v1/trips/${trip.id}/members/${editor.userId}`)
        .expect(204);
      expect(await gallery(owner)).toEqual([]);
      expect(
        (await as(owner).get(`/v1/markers/${markerId}`).expect(200)).body
          .coverPhotoId,
      ).toBeNull();
      const mine = await as(editor).get('/v1/me/photos').expect(200);
      expect(mine.body.items).toEqual([
        expect.objectContaining({ id: photo, shownIn: null }),
      ]);
      expect(await queuedJobs(PhotoJobs.DELETE_FILES)).toEqual([]);
      await as(editor).delete(`/v1/photos/${photo}`).expect(204);
    });

    it("lets the owner take someone's photo off a stop without deleting it", async () => {
      const members = await readyPhoto(app, editor, markerId);
      const owners = await readyPhoto(app, owner, markerId);

      await as(editor)
        .delete(`/v1/markers/${markerId}/photos/${owners}`)
        .expect(403);
      await as(stranger)
        .delete(`/v1/markers/${markerId}/photos/${members}`)
        .expect(404);
      // Their own photo the owner deletes instead.
      await as(owner)
        .delete(`/v1/markers/${markerId}/photos/${owners}`)
        .expect(403);
      await as(owner)
        .delete(`/v1/markers/${markerId}/photos/${members}`)
        .expect(204);

      expect((await gallery(owner)).map((p) => p.id)).toEqual([owners]);
      expect(await queuedJobs(PhotoJobs.DELETE_FILES)).toEqual([]);
      const theirs = await as(editor).get('/v1/me/photos').expect(200);
      expect(theirs.body.items).toEqual([
        expect.objectContaining({ id: members, shownIn: null }),
      ]);
      // Gone from this stop: a second remove finds nothing.
      await as(owner)
        .delete(`/v1/markers/${markerId}/photos/${members}`)
        .expect(404);
    });

    it("keeps photos when a marker, day or trip goes; they wait in their uploader's profile", async () => {
      const onMarker = await readyPhoto(app, editor, markerId);
      // Their photos still ask first, though they stay with them.
      await as(owner).delete(`/v1/markers/${markerId}`).expect(409);
      await as(owner)
        .delete(`/v1/markers/${markerId}?confirm=true`)
        .expect(204);

      const day = await as(owner)
        .post(`/v1/trips/${trip.id}/days`)
        .send({})
        .expect(201);
      const dayMarker = await as(owner)
        .post(`/v1/days/${day.body.id}/markers`)
        .send({ name: 'Prater', location: { lat: 48.2166, lng: 16.3958 } })
        .expect(201);
      const onDay = await readyPhoto(app, editor, dayMarker.body.id);
      await as(owner)
        .delete(`/v1/days/${day.body.id}?confirm=true`)
        .expect(204);

      const lastMarker = await as(owner)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Hofburg', location: { lat: 48.2065, lng: 16.3654 } })
        .expect(201);
      const onTrip = await readyPhoto(app, editor, lastMarker.body.id);
      const shown = await as(editor).get('/v1/me/photos').expect(200);
      expect(shown.body.items[0]).toMatchObject({
        id: onTrip,
        shownIn: {
          kind: 'stop',
          tripId: trip.id,
          dayId: trip.days[0].id,
          markerId: lastMarker.body.id,
          name: 'Hofburg',
        },
      });
      await as(owner).delete(`/v1/trips/${trip.id}`).expect(204);

      expect(await queuedJobs(PhotoJobs.DELETE_FILES)).toEqual([]);
      const kept = await prisma.photo.findMany({
        select: { id: true, kind: true, markerId: true, tripId: true },
        orderBy: { createdAt: 'asc' },
      });
      expect(kept).toEqual(
        [onMarker, onDay, onTrip].map((id) => ({
          id,
          kind: 'trip',
          markerId: null,
          tripId: null,
        })),
      );
      const mine = await as(editor).get('/v1/me/photos').expect(200);
      expect(mine.body.items.map((p: { id: string }) => p.id)).toEqual([
        onTrip,
        onDay,
        onMarker,
      ]);
      expect(
        mine.body.items.every((p: { shownIn: unknown }) => p.shownIn === null),
      ).toBe(true);
    });

    it('removes stale uploads and failed photos after a day', async () => {
      const stale = await upload(app, owner, markerId, await jpegWithGps());
      const fresh = await upload(app, owner, markerId, await jpegWithGps());
      const ready = await readyPhoto(app, owner, markerId);
      await prisma.$executeRaw`UPDATE photos SET "updatedAt" = now() - interval '25 hours' WHERE id IN (${stale.photo.id}::uuid, ${ready}::uuid)`;

      await expect(app.get(PhotoCleanupService).removeStale()).resolves.toBe(1);

      const left = (await prisma.photo.findMany({ select: { id: true } }))
        .map((p) => p.id)
        .sort();
      expect(left).toEqual([fresh.photo.id, ready].sort());
      expect(await storage.head(photoKeys(stale.photo.id).original)).toBeNull();
    });
  });

  describe('blocking', () => {
    it("hides a blocked uploader's photos and cover", async () => {
      const photo = await readyPhoto(app, editor, markerId);
      await makePublic();
      expect(
        (await as(stranger).get(`/v1/markers/${markerId}`).expect(200)).body
          .coverPhotoId,
      ).toBe(photo);
      await as(stranger).post(`/v1/users/${editor.userId}/block`).expect(204);

      expect(await gallery(stranger)).toEqual([]);
      const marker = await as(stranger)
        .get(`/v1/markers/${markerId}`)
        .expect(200);
      expect(marker.body).toEqual(
        expect.objectContaining({ coverPhotoId: null, coverThumbUrl: null }),
      );
      const detail = await as(stranger).get(`/v1/trips/${trip.id}`).expect(200);
      expect(detail.body.days[0].markers[0].coverThumbUrl).toBeNull();
    });
  });
});
