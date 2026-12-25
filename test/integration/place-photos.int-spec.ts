import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { PhotoProcessingModule } from '../../src/modules/photos/photo-processing.module';
import { PhotoJobs, PHOTOS_QUEUE } from '../../src/modules/photos/photos.queue';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { readyPhoto, readyPlacePhoto } from '../utils/photos';
import { insertPlace } from '../utils/places';

interface PhotoBody {
  id: string;
  markerId: string | null;
  placeId: string | null;
  status: string;
  likeCount: number;
  likedByMe: boolean;
  uploader: { username: string } | null;
  source: string;
  credit: { author: string | null; license: string } | null;
}

const SPOT = { lat: 48.2085, lng: 16.3721 };

describe('Place photos and stop deletion (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let queue: Queue;
  let as: ReturnType<typeof api>['as'];
  let owner: Session;
  let editor: Session;
  let stranger: Session;
  let trip: TripBody;
  let placeId: string;

  beforeAll(async () => {
    app = await createTestApp({ imports: [PhotoProcessingModule] });
    prisma = app.get(PrismaService);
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
    placeId = await insertPlace(app, { name: 'Stephansdom', ...SPOT });
    trip = (
      await as(owner)
        .post('/v1/trips')
        .send({
          title: 'Vienna',
          startDate: '2036-10-09',
          endDate: '2036-10-10',
          visibility: 'public',
          memberUsernames: ['editor'],
        })
        .expect(201)
    ).body as TripBody;
  });

  const placeGallery = async (session: Session, id = placeId) =>
    (await as(session).get(`/v1/places/${id}/photos`).expect(200))
      .body as PhotoBody[];

  const addStop = async (
    session: Session,
    body: Record<string, unknown>,
    day = trip.days[0].id,
  ) =>
    (await as(session).post(`/v1/days/${day}/markers`).send(body).expect(201))
      .body as { id: string; placeId: string };

  const queuedDeletes = async () =>
    (await queue.getJobs(['waiting', 'delayed', 'prioritized']))
      .filter((job) => job.name === PhotoJobs.DELETE_FILES)
      .flatMap((job) => (job.data as { photoIds: string[] }).photoIds);

  describe('place photos', () => {
    it('lets anyone add a photo to a place, most liked first', async () => {
      const first = await readyPlacePhoto(app, stranger, placeId);
      const second = await readyPlacePhoto(app, editor, placeId);
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: first } }),
      ).toMatchObject({ placeId, markerId: null, tripId: null });

      // First uploaded first while nobody liked them.
      expect((await placeGallery(owner)).map((p) => p.id)).toEqual([
        first,
        second,
      ]);
      await as(owner).put(`/v1/likes/photo/${second}`).expect(200);
      const gallery = await placeGallery(owner);
      expect(gallery.map((p) => p.id)).toEqual([second, first]);
      expect(gallery[0]).toMatchObject({
        placeId,
        markerId: null,
        status: 'ready',
        likeCount: 1,
        likedByMe: true,
        uploader: expect.objectContaining({ username: 'editor' }),
      });
    });

    it('never shows trip album photos, not even from public trips', async () => {
      const stop = await addStop(owner, { placeId });
      const tripPhoto = await readyPhoto(app, owner, stop.id);
      await as(stranger).put(`/v1/likes/photo/${tripPhoto}`).expect(200);
      const placePhoto = await readyPlacePhoto(app, editor, placeId);

      expect((await placeGallery(stranger)).map((p) => p.id)).toEqual([
        placePhoto,
      ]);
    });

    it('never shows trip photos from private trips', async () => {
      const privateTrip = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2036-10-09',
            title: 'Secret',
            visibility: 'private',
          })
          .expect(201)
      ).body as TripBody;
      const stop = await addStop(owner, { placeId }, privateTrip.days[0].id);
      const photo = await readyPhoto(app, owner, stop.id);
      const fan = await onboardedUser(app, 'fan');
      for (const session of [editor, stranger, fan]) {
        await prisma.like.create({
          data: {
            userId: session.userId,
            targetType: 'photo',
            targetId: photo,
          },
        });
      }
      await prisma.photo.update({
        where: { id: photo },
        data: { likeCount: 3 },
      });
      expect(await placeGallery(stranger)).toEqual([]);
    });

    it("shows the place's Commons images after people's photos, and lets people like them", async () => {
      const commonsImage = (commonsTitle: string, rank: number) =>
        prisma.placeImage.create({
          data: {
            placeId,
            origin: 'wikidata_p18',
            commonsTitle,
            rank,
            status: 'ready',
            authorText: 'Jane Doe',
            licenseCode: 'cc-by-sa-4.0',
            licenseShortName: 'CC BY-SA 4.0',
          },
        });
      const first = await commonsImage('File:Stephansdom.jpg', 0);
      const second = await commonsImage('File:Stephansdom innen.jpg', 1);
      const pending = await prisma.placeImage.create({
        data: { placeId, origin: 'osm_image', commonsTitle: 'File:Later.jpg' },
      });
      const photo = await readyPlacePhoto(app, stranger, placeId);

      expect((await placeGallery(owner)).map((p) => p.id)).toEqual([
        photo,
        first.id,
        second.id,
      ]);
      await as(owner).put(`/v1/likes/place_image/${second.id}`).expect(200);
      await as(editor).put(`/v1/likes/place_image/${second.id}`).expect(200);
      // Liking twice changes nothing.
      const liked = await as(editor)
        .put(`/v1/likes/place_image/${second.id}`)
        .expect(200);
      expect(liked.body).toMatchObject({ liked: true, likeCount: 2 });

      // People's photos stay on top, however liked the Commons images are.
      const gallery = await placeGallery(owner);
      expect(gallery.map((p) => p.id)).toEqual([photo, second.id, first.id]);
      expect(gallery[0]).toMatchObject({ source: 'user', credit: null });
      expect(gallery[1]).toEqual({
        id: second.id,
        markerId: null,
        placeId,
        status: 'ready',
        thumbUrl: expect.stringContaining(
          `place-images/${second.id}/thumb.webp`,
        ),
        displayUrl: expect.stringContaining(
          `place-images/${second.id}/display.webp`,
        ),
        width: null,
        height: null,
        thumbCrop: null,
        position: 0,
        likeCount: 2,
        likedByMe: true,
        uploader: null,
        createdAt: expect.any(String),
        source: 'commons',
        hidden: null,
        credit: expect.objectContaining({
          author: 'Jane Doe',
          license: 'CC BY-SA 4.0',
        }),
      });
      // The most liked Commons image becomes the cover while no photo qualifies.
      const place = await as(stranger).get(`/v1/places/${placeId}`).expect(200);
      expect(place.body).toMatchObject({
        coverImageId: second.id,
        coverSource: 'commons',
      });

      await as(owner).delete(`/v1/likes/place_image/${second.id}`).expect(200);
      expect(
        await prisma.placeImage.findUniqueOrThrow({ where: { id: second.id } }),
      ).toMatchObject({ likeCount: 1 });
      // Images not shown can't be liked.
      await as(owner).put(`/v1/likes/place_image/${pending.id}`).expect(404);
      // Their likes go with them.
      await prisma.placeImage.delete({ where: { id: second.id } });
      expect(
        await prisma.like.count({ where: { targetType: 'place_image' } }),
      ).toBe(0);
    });

    it("shows the place's public album beside a stop's trip album, and its pin takes the public album's best until the stop has a photo", async () => {
      const fan = await onboardedUser(app, 'fan');
      const commons = await prisma.placeImage.create({
        data: {
          placeId,
          origin: 'wikidata_p18',
          commonsTitle: 'File:Stephansdom.jpg',
          status: 'ready',
          licenseShortName: 'CC BY-SA 4.0',
        },
      });
      const popular = await readyPlacePhoto(app, stranger, placeId);
      for (const session of [owner, editor, fan]) {
        await as(session).put(`/v1/likes/photo/${popular}`).expect(200);
      }

      const stop = await addStop(owner, { placeId });
      const markerCover = async () =>
        (await as(owner).get(`/v1/markers/${stop.id}`).expect(200)).body as {
          coverPhotoId: string | null;
          coverThumbUrl: string | null;
        };
      // No photo of its own yet: the pin shows the place's image, its popular public photo.
      expect(await markerCover()).toMatchObject({ coverPhotoId: popular });
      const trip_ = await as(owner).get(`/v1/trips/${trip.id}`).expect(200);
      expect(trip_.body.days[0].markers[0].coverPhotoId).toBe(popular);
      // Its first photo becomes its cover by itself.
      const mine = await readyPhoto(app, owner, stop.id);
      expect(await markerCover()).toMatchObject({ coverPhotoId: mine });

      // A Commons image with more likes still comes after people's photos.
      await as(fan).put(`/v1/likes/place_image/${commons.id}`).expect(200);
      await as(editor).put(`/v1/likes/place_image/${commons.id}`).expect(200);
      await as(owner).put(`/v1/likes/place_image/${commons.id}`).expect(200);
      await as(stranger).put(`/v1/likes/place_image/${commons.id}`).expect(200);
      const albums = (
        await as(owner).get(`/v1/markers/${stop.id}/photos`).expect(200)
      ).body as { trip: PhotoBody[]; public: PhotoBody[] };
      expect(albums).toMatchObject({ hasPublicAlbum: true });
      expect(albums.trip.map((p) => p.id)).toEqual([mine]);
      expect(albums.public.map((p) => p.id)).toEqual([popular, commons.id]);
      expect(albums.public[0]).toMatchObject({
        placeId,
        markerId: null,
        likeCount: 3,
        likedByMe: true,
      });
      expect(albums.public[1]).toMatchObject({
        source: 'commons',
        markerId: null,
      });
      // My trip photo never reaches the place's public album.
      expect((await placeGallery(stranger)).map((p) => p.id)).toEqual([
        popular,
        commons.id,
      ]);
    });

    it('takes no public photos for a spot that is not on the map', async () => {
      const privateTrip = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2036-10-09',
            title: 'Secret',
            visibility: 'private',
          })
          .expect(201)
      ).body as TripBody;
      const spot = await addStop(
        owner,
        { name: 'Our bench', location: { lat: 48.21, lng: 16.37 } },
        privateTrip.days[0].id,
      );
      await as(owner)
        .post(`/v1/places/${spot.placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(403);
      expect(
        (await as(owner).get(`/v1/markers/${spot.id}/photos`).expect(200))
          .body as { public: PhotoBody[]; hasPublicAlbum: boolean },
      ).toMatchObject({ public: [], hasPublicAlbum: false });
    });

    it('pages the album with no total cap', async () => {
      await prisma.photo.createMany({
        data: Array.from({ length: 7 }, (_, i) => ({
          kind: 'place' as const,
          placeId,
          uploaderId: editor.userId,
          mimeType: 'image/jpeg',
          bytes: 10,
          position: 0,
          likeCount: i,
          status: 'ready' as const,
        })),
      });
      const ids = async (query: string) =>
        (
          (
            await as(owner)
              .get(`/v1/places/${placeId}/photos${query}`)
              .expect(200)
          ).body as PhotoBody[]
        ).map((photo) => photo.id);
      const all = await ids('');
      expect(all.length).toBeGreaterThanOrEqual(7);
      expect(await ids('?limit=3')).toEqual(all.slice(0, 3));
      expect(await ids('?offset=3&limit=3')).toEqual(all.slice(3, 6));
      expect(await ids(`?offset=6&limit=100`)).toEqual(all.slice(6));
      await as(owner).get(`/v1/places/${placeId}/photos?limit=101`).expect(400);
    });

    it('limits photos per person at a place and per account', async () => {
      const seed = (count: number, at: string | null) =>
        prisma.photo.createMany({
          data: Array.from({ length: count }, () => ({
            kind: at ? ('place' as const) : ('trip' as const),
            placeId: at,
            uploaderId: stranger.userId,
            mimeType: 'image/jpeg',
            bytes: 10,
            position: 0,
            status: 'ready' as const,
          })),
        });
      await seed(4, placeId);
      // 4 here: one more fits (APP_PHOTOS_PER_LOCATION, 5).
      await readyPlacePhoto(app, stranger, placeId);
      const refused = await as(stranger)
        .post(`/v1/places/${placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(422);
      expect(refused.body.error).toMatchObject({
        code: 'PHOTO_LIMIT_REACHED',
        message:
          'You reached the upload limit. Delete some or get Pro for more.',
        details: { scope: 'location', max: 5, upgrade: true },
      });
      // Someone else still adds here: the place itself has no cap.
      await readyPlacePhoto(app, editor, placeId);

      // 195 more of theirs elsewhere: 200 in all (APP_PHOTOS_PER_ACCOUNT).
      await seed(195, null);
      const otherPlace = await insertPlace(app, {
        name: 'Karlskirche',
        lat: 48.1982,
        lng: 16.3718,
      });
      const full = await as(stranger)
        .post(`/v1/places/${otherPlace}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(422);
      expect(full.body.error.details).toEqual({
        scope: 'account',
        max: 200,
        upgrade: true,
      });
      const blocked = await as(stranger)
        .post(`/v1/places/${placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(422);
      expect(blocked.body.error.details.scope).toBe('location');
    });

    it('is deleted only by its uploader and stays when stops go', async () => {
      const stop = await addStop(owner, { placeId });
      const photo = await readyPlacePhoto(app, editor, placeId);
      await as(owner).delete(`/v1/photos/${photo}`).expect(403);
      await as(owner).delete(`/v1/markers/${stop.id}`).expect(204);
      expect(await prisma.photo.count({ where: { id: photo } })).toBe(1);

      await as(editor).delete(`/v1/photos/${photo}`).expect(204);
      expect(await placeGallery(editor)).toEqual([]);
      expect(await queuedDeletes()).toContain(photo);
    });

    it("hides user places nobody may see, and blocked people's photos", async () => {
      const privateTrip = (
        await as(owner)
          .post('/v1/trips')
          .send({
            startDate: '2036-10-09',
            title: 'Secret',
            visibility: 'private',
          })
          .expect(201)
      ).body as TripBody;
      const secret = await addStop(
        owner,
        { name: 'Our bench', location: { lat: 48.21, lng: 16.37 } },
        privateTrip.days[0].id,
      );
      await as(stranger).get(`/v1/places/${secret.placeId}/photos`).expect(404);
      await as(stranger)
        .post(`/v1/places/${secret.placeId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(404);

      const photo = await readyPlacePhoto(app, editor, placeId);
      await as(stranger).post(`/v1/users/${editor.userId}/block`).expect(204);
      // A block either way hides their public photos for each other.
      expect(await placeGallery(stranger)).toEqual([]);
      expect((await placeGallery(owner)).map((p) => p.id)).toEqual([photo]);
      await as(stranger).put(`/v1/likes/photo/${photo}`).expect(404);
    });

    it('stays with a custom spot after its last stop goes, and keeps it from being deleted', async () => {
      const spot = { name: 'Hot bench', location: { lat: 48.2, lng: 16.36 } };
      const mine = await addStop(owner, spot);
      const other = (
        await as(stranger)
          .post('/v1/trips')
          .send({
            startDate: '2036-10-09',
            title: 'Mine',
            visibility: 'public',
          })
          .expect(201)
      ).body as TripBody;
      // A private spot isn't matched by name for others; they add it from the public trip.
      const theirs = await addStop(
        stranger,
        { placeId: mine.placeId },
        other.days[0].id,
      );
      expect(theirs.placeId).toBe(mine.placeId);
      await prisma.place.update({
        where: { id: mine.placeId },
        data: { mapState: 'hot', photosOpenAt: new Date() },
      });
      // Once it was hot anyone adds public photos (Two worlds, 2026-12-13).
      const photo = await readyPlacePhoto(app, editor, mine.placeId);

      await as(owner).delete(`/v1/markers/${mine.id}`).expect(204);
      expect(await prisma.place.count({ where: { id: mine.placeId } })).toBe(1);

      await as(stranger).delete(`/v1/trips/${other.id}`).expect(204);
      // Only a delete action deletes a spot (Shahin, 2026-12-04).
      expect(await prisma.place.count({ where: { id: mine.placeId } })).toBe(1);
      expect(await prisma.photo.count({ where: { id: photo } })).toBe(1);

      // Someone else's photo is their work: the maker can't delete the spot, only leave it.
      const refused = await as(owner)
        .delete(`/v1/places/${mine.placeId}`)
        .expect(409);
      expect(refused.body.error.code).toBe('SPOT_HAS_CONTRIBUTIONS');
      await as(owner).post(`/v1/places/${mine.placeId}/leave`).expect(204);
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: photo } }),
      ).toMatchObject({ kind: 'place', placeId: mine.placeId });
      expect(await queuedDeletes()).not.toContain(photo);
      // OSM places stay without stops.
      expect(await prisma.place.count({ where: { id: placeId } })).toBe(1);
    });
  });

  describe('profile photos', () => {
    it("lists my photos with where they show, and someone's public photos only", async () => {
      const stop = await addStop(owner, { placeId });
      const tripPhoto = await readyPhoto(app, owner, stop.id);
      const placePhoto = await readyPlacePhoto(app, owner, placeId);

      const mine = await as(owner).get('/v1/me/photos').expect(200);
      expect(mine.body).toMatchObject({ nextCursor: null });
      expect(mine.body.items).toEqual([
        expect.objectContaining({
          id: placePhoto,
          shownIn: {
            kind: 'place',
            tripId: null,
            dayId: null,
            markerId: null,
            placeId,
            name: 'Stephansdom',
          },
        }),
        expect.objectContaining({
          id: tripPhoto,
          shownIn: expect.objectContaining({
            kind: 'stop',
            tripId: trip.id,
            markerId: stop.id,
            placeId,
          }),
        }),
      ]);
      // One a page: the cursor goes on without skipping or doubling.
      const first = await as(owner).get('/v1/me/photos?limit=1').expect(200);
      expect(first.body.items.map((p: { id: string }) => p.id)).toEqual([
        placePhoto,
      ]);
      const second = await as(owner)
        .get(`/v1/me/photos?limit=1&cursor=${first.body.nextCursor}`)
        .expect(200);
      expect(second.body.items.map((p: { id: string }) => p.id)).toEqual([
        tripPhoto,
      ]);
      expect(second.body.nextCursor).toBeNull();

      // Others see only the public album photo, also from a public trip.
      const theirs = await as(stranger)
        .get('/v1/users/Owner/photos')
        .expect(200);
      expect(theirs.body.items.map((p: { id: string }) => p.id)).toEqual([
        placePhoto,
      ]);
      await as(stranger).get('/v1/users/nobody/photos').expect(404);
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      await as(stranger).get('/v1/users/owner/photos').expect(404);
      await as(owner).get('/v1/users/stranger/photos').expect(404);
    });

    it('shows me my photo hidden after reports, with why and its appeal, shown nowhere', async () => {
      const placePhoto = await readyPlacePhoto(app, owner, placeId);
      await prisma.photo.update({
        where: { id: placePhoto },
        data: { hiddenAt: new Date() },
      });
      await prisma.userStrike.create({
        data: {
          userId: owner.userId,
          targetType: 'photo',
          targetId: placePhoto,
          reason: 'spam',
        },
      });
      const hidden = async () =>
        (await as(owner).get('/v1/me/photos').expect(200)).body.items.find(
          (p: { id: string }) => p.id === placePhoto,
        );
      expect(await hidden()).toMatchObject({
        shownIn: null,
        hidden: { reason: 'spam', appealStatus: null },
      });
      await as(owner)
        .post('/v1/appeals')
        .send({
          targetType: 'photo',
          targetId: placePhoto,
          message: 'It is mine',
        })
        .expect(201);
      expect((await hidden()).hidden).toEqual({
        reason: 'spam',
        appealStatus: 'open',
      });
      // Its public album shows it to me only, marked the same way.
      const album = await as(owner)
        .get(`/v1/places/${placeId}/photos`)
        .expect(200);
      expect(
        album.body.find((p: { id: string }) => p.id === placePhoto),
      ).toMatchObject({ hidden: { reason: 'spam', appealStatus: 'open' } });
      const strangers = await as(stranger)
        .get(`/v1/places/${placeId}/photos`)
        .expect(200);
      expect(strangers.body.map((p: { id: string }) => p.id)).not.toContain(
        placePhoto,
      );
      // Nobody else sees it, in my public photos neither.
      const theirs = await as(stranger)
        .get('/v1/users/owner/photos')
        .expect(200);
      expect(theirs.body.items.map((p: { id: string }) => p.id)).not.toContain(
        placePhoto,
      );
    });
  });

  describe('stop deletion', () => {
    it("lets only the stop's creator or the trip owner delete it", async () => {
      const ownersStop = await addStop(owner, { placeId });
      const editorsStop = await addStop(editor, {
        name: 'Gelato',
        location: { lat: 48.209, lng: 16.373 },
      });
      await as(editor).delete(`/v1/markers/${ownersStop.id}`).expect(403);
      await as(editor).delete(`/v1/markers/${editorsStop.id}`).expect(204);

      const another = await addStop(editor, { placeId });
      await as(owner).delete(`/v1/markers/${another.id}`).expect(204);
    });

    it("warns about other people's photos, comments and likes; only comments and likes go", async () => {
      const stop = await addStop(owner, { placeId });
      const editorsPhoto = await readyPhoto(app, editor, stop.id);
      // Their photo alone asks first too, though it stays with them.
      const ownersPhoto = await readyPhoto(app, owner, stop.id);
      await as(stranger).put(`/v1/likes/photo/${ownersPhoto}`).expect(200);
      const lonely = await addStop(owner, {
        name: 'Gelato',
        location: { lat: 48.209, lng: 16.373 },
      });
      await readyPhoto(app, editor, lonely.id);
      const photoOnly = await as(owner)
        .delete(`/v1/markers/${lonely.id}`)
        .expect(409);
      expect(photoOnly.body.error.details).toEqual({
        photos: 1,
        comments: 0,
        likes: 0,
      });

      await as(editor)
        .post(`/v1/markers/${stop.id}/comments`)
        .send({ body: 'Lovely' })
        .expect(201);
      const ownersComment = (
        await as(owner)
          .post(`/v1/markers/${stop.id}/comments`)
          .send({ body: 'Mine' })
          .expect(201)
      ).body.id as string;
      await as(stranger).put(`/v1/likes/comment/${ownersComment}`).expect(200);
      // A like on the stop's place isn't on the stop: it stays.
      await as(stranger).put(`/v1/places/${placeId}/hot`).expect(200);

      const warned = await as(owner)
        .delete(`/v1/markers/${stop.id}`)
        .expect(409);
      expect(warned.body.error).toMatchObject({
        code: 'STOP_HAS_OTHERS_CONTENT',
        details: { photos: 1, comments: 1, likes: 1 },
      });
      await as(owner)
        .delete(`/v1/markers/${stop.id}?confirm=maybe`)
        .expect(400);
      await as(owner).delete(`/v1/markers/${stop.id}?confirm=true`).expect(204);
      expect(await prisma.marker.count({ where: { id: stop.id } })).toBe(0);
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: editorsPhoto } }),
      ).toMatchObject({ markerId: null, tripId: null });
      // The photo's like stays with the photo.
      expect(
        await prisma.photo.findUniqueOrThrow({ where: { id: ownersPhoto } }),
      ).toMatchObject({ likeCount: 1 });
    });

    it('applies the same rules to clearing and deleting a day', async () => {
      const day = trip.days[1].id;
      const stop = await addStop(owner, { placeId }, day);
      await as(editor).delete(`/v1/days/${day}/markers`).expect(403);
      await as(editor).delete(`/v1/days/${day}`).expect(403);
      await as(editor)
        .post(`/v1/markers/${stop.id}/comments`)
        .send({ body: 'Hi' })
        .expect(201);
      await as(owner).delete(`/v1/days/${day}`).expect(409);
      await as(owner).delete(`/v1/days/${day}/markers`).expect(409);
      await as(owner)
        .delete(`/v1/days/${day}/markers?confirm=true`)
        .expect(204);

      await addStop(editor, { placeId }, day);
      await as(editor).delete(`/v1/days/${day}`).expect(204);
    });

    it('lets anyone else remove only their own content', async () => {
      const stop = await addStop(owner, { placeId });
      const ownersPhoto = await readyPhoto(app, owner, stop.id);
      const editorsPhoto = await readyPhoto(app, editor, stop.id);
      const ownersComment = (
        await as(owner)
          .post(`/v1/markers/${stop.id}/comments`)
          .send({ body: 'Mine' })
          .expect(201)
      ).body.id as string;
      await as(editor)
        .post(`/v1/markers/${stop.id}/comments`)
        .send({ body: 'Theirs' })
        .expect(201);
      await as(editor).put(`/v1/likes/photo/${ownersPhoto}`).expect(200);
      await as(editor).put(`/v1/likes/comment/${ownersComment}`).expect(200);
      await as(editor).put(`/v1/places/${placeId}/hot`).expect(200);

      await as(editor).delete(`/v1/markers/${stop.id}/mine`).expect(204);

      const marker = await prisma.marker.findUniqueOrThrow({
        where: { id: stop.id },
      });
      expect(marker).toMatchObject({
        commentCount: 1,
        coverPhotoId: ownersPhoto,
      });
      expect(
        (await prisma.photo.findMany({ where: { markerId: stop.id } })).map(
          (p) => [p.id, p.likeCount],
        ),
      ).toEqual([[ownersPhoto, 0]]);
      expect(
        await prisma.comment.findUniqueOrThrow({
          where: { id: ownersComment },
        }),
      ).toMatchObject({ likeCount: 0 });
      // The editor's comment stays as a grey line.
      expect(
        await prisma.comment.findFirstOrThrow({
          where: { markerId: stop.id, authorId: editor.userId },
        }),
      ).toMatchObject({ body: '', deletion: 'deleted' });
      // Only the like on the place is left: it's the place's, not the stop's.
      expect(
        await prisma.like.findMany({
          where: { userId: editor.userId },
          select: { targetType: true },
        }),
      ).toEqual([{ targetType: 'place' }]);
      expect(await queuedDeletes()).toContain(editorsPhoto);
    });
  });
});
