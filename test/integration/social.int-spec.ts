import type { INestApplication } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import { Client } from 'pg';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { REDIS } from '../../src/common/redis/redis.module';
import { saveBorders } from '../../src/modules/osm-import/borders';
import { PhotoProcessingModule } from '../../src/modules/photos/photo-processing.module';
import { CountersService } from '../../src/modules/social/counters.service';
import { PopularityService } from '../../src/modules/places/popularity.service';
import {
  oldEnough,
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { readyPhoto, readyPlacePhoto } from '../utils/photos';
import { insertPlace } from '../utils/places';

interface CommentBody {
  id: string;
  body: string;
  author: { username: string } | null;
  deletion: 'deleted' | 'removed' | null;
  likeCount: number;
  likedByMe: boolean;
  canDelete: boolean;
  parentId: string | null;
  replyCount: number;
  mentions: { userId: string; username: string }[];
}

const ALBERTINA = { lat: 48.2046, lng: 16.3683 };

describe('Social (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let owner: Session;
  let editor: Session;
  let stranger: Session;
  let trip: TripBody;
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
    owner = await onboardedUser(app, 'owner');
    editor = await onboardedUser(app, 'editor');
    stranger = await onboardedUser(app, 'stranger');
    await oldEnough(app, owner, editor, stranger);
    placeId = await insertPlace(app, { name: 'Albertina', ...ALBERTINA });
    trip = await createTrip(owner, 'Vienna', 'public', ['editor']);
    markerId = await addMarker(owner, trip.days[0].id, placeId);
  });

  async function createTrip(
    session: Session,
    title: string,
    visibility: 'public' | 'private',
    memberUsernames: string[] = [],
  ): Promise<TripBody> {
    return (
      await as(session)
        .post('/v1/trips')
        .send({
          title,
          startDate: '2026-10-09',
          endDate: '2026-10-10',
          visibility,
          memberUsernames,
        })
        .expect(201)
    ).body as TripBody;
  }

  async function addMarker(
    session: Session,
    dayId: string,
    place: string,
  ): Promise<string> {
    const { body } = await as(session)
      .post(`/v1/days/${dayId}/markers`)
      .send({ placeId: place, time: '10:00' })
      .expect(201);
    return (body as { id: string }).id;
  }

  const popularity = async (id = placeId) =>
    (await prisma.place.findUniqueOrThrow({ where: { id } })).popularity;

  describe('likes', () => {
    it("marks a stop's place hot: every stop there shows its count", async () => {
      const first = await as(stranger)
        .put(`/v1/places/${placeId}/hot`)
        .expect(200);
      expect(first.body).toEqual({ placeId, hot: true, hotCount: 1 });
      // Idempotent: one hot mark per person per place.
      await as(stranger).put(`/v1/places/${placeId}/hot`).expect(200);
      const marker = await as(stranger).get(`/v1/markers/${markerId}`);
      expect(marker.body).toMatchObject({
        hotCount: 1,
        hotByMe: true,
        canMarkHot: true,
      });
      const forOwner = await as(owner).get(`/v1/trips/${trip.id}`);
      expect(forOwner.body.days[0].markers[0]).toMatchObject({
        hotCount: 1,
        hotByMe: false,
      });
      // Another trip's stop at the same place shows the same count.
      const other = await createTrip(stranger, 'Vienna too', 'public');
      const otherMarker = await addMarker(stranger, other.days[0].id, placeId);
      expect(
        (await as(stranger).get(`/v1/markers/${otherMarker}`)).body,
      ).toMatchObject({ hotCount: 1, hotByMe: true });
      expect(await popularity()).toBe(1);

      const place = await as(stranger).get(`/v1/places/${placeId}`);
      expect(place.body).toMatchObject({ isPindover: true, hotCount: 1 });

      const removed = await as(stranger)
        .delete(`/v1/places/${placeId}/hot`)
        .expect(200);
      expect(removed.body).toEqual({ placeId, hot: false, hotCount: 0 });
      await as(stranger).delete(`/v1/places/${placeId}/hot`).expect(200);
      expect(await popularity()).toBe(0);
    });

    it('likes trips and fills likedByMe on the trip and in lists', async () => {
      await as(stranger).put(`/v1/likes/trip/${trip.id}`).expect(200);
      await as(editor).put(`/v1/likes/trip/${trip.id}`).expect(200);
      const detail = await as(stranger).get(`/v1/trips/${trip.id}`);
      expect(detail.body).toMatchObject({ likeCount: 2, likedByMe: true });
      const mine = await as(editor).get('/v1/me/trips');
      expect(mine.body.items[0]).toMatchObject({
        id: trip.id,
        likeCount: 2,
        likedByMe: true,
      });
      // A like doesn't count as a change to the trip.
      expect(mine.body.items[0].updatedAt).toBe(detail.body.updatedAt);
    });

    it('keeps private trips to members, and their custom spots without a flame', async () => {
      const secret = await createTrip(owner, 'Secret', 'private', ['editor']);
      const secretMarker = await addMarker(owner, secret.days[0].id, placeId);
      await as(stranger).put(`/v1/likes/trip/${secret.id}`).expect(404);
      await as(stranger).get(`/v1/markers/${secretMarker}`).expect(404);

      // An OSM place is anyone's to mark hot, from a private trip too.
      await as(editor).put(`/v1/places/${placeId}/hot`).expect(200);
      expect(await popularity()).toBe(1);

      // A custom spot only in private trips has no flame button.
      const pin = await as(owner)
        .post(`/v1/days/${secret.days[0].id}/markers`)
        .send({ name: 'Our flat', location: { lat: 48.19, lng: 16.35 } })
        .expect(201);
      expect(pin.body).toMatchObject({
        showsHot: false,
        canMarkHot: false,
        hotCount: 0,
      });
      await as(editor).put(`/v1/places/${pin.body.placeId}/hot`).expect(404);

      // Going public gives it a flame; private again takes its marks out of the count.
      await as(owner)
        .patch(`/v1/trips/${secret.id}`)
        .send({ visibility: 'public' })
        .expect(200);
      expect(
        (await as(editor).get(`/v1/markers/${pin.body.id}`)).body,
      ).toMatchObject({ showsHot: true, canMarkHot: true });
      expect(
        (await as(editor).get(`/v1/places/${pin.body.placeId}`)).body,
      ).toMatchObject({ showsHot: true, canMarkHot: true });
      // Its maker sees the flame and count, but can't flame it.
      expect(
        (await as(owner).get(`/v1/markers/${pin.body.id}`)).body,
      ).toMatchObject({ showsHot: true, canMarkHot: false });
      expect(
        (await as(owner).get(`/v1/places/${pin.body.placeId}`)).body,
      ).toMatchObject({ showsHot: true, canMarkHot: false });
      await as(editor).put(`/v1/places/${pin.body.placeId}/hot`).expect(200);
      expect(await popularity(pin.body.placeId)).toBe(1);
      await as(owner)
        .patch(`/v1/trips/${secret.id}`)
        .send({ visibility: 'private' })
        .expect(200);
      expect(await popularity(pin.body.placeId)).toBe(0);
      expect(
        (await as(editor).get(`/v1/markers/${pin.body.id}`)).body,
      ).toMatchObject({ showsHot: false, canMarkHot: false, hotCount: 0 });
      await as(stranger).get(`/v1/places/${pin.body.placeId}`).expect(404);
      expect(await popularity()).toBe(1);
    });

    it('marks places hot directly, only places the caller may see', async () => {
      const marked = await as(stranger)
        .put(`/v1/places/${placeId}/hot`)
        .expect(200);
      expect(marked.body).toMatchObject({ hot: true, hotCount: 1 });
      const detail = await as(stranger).get(`/v1/places/${placeId}`);
      expect(detail.body).toMatchObject({ hotByMe: true, hotCount: 1 });

      // A custom pin in a private trip isn't visible to others.
      const secret = await createTrip(owner, 'Secret', 'private');
      const pin = await as(owner)
        .post(`/v1/days/${secret.days[0].id}/markers`)
        .send({ name: 'Our flat', location: { lat: 48.19, lng: 16.35 } })
        .expect(201);
      await as(stranger).put(`/v1/places/${pin.body.placeId}/hot`).expect(404);
    });

    it('keeps hot marks when stops move or go, until the place goes', async () => {
      await as(stranger).put(`/v1/places/${placeId}/hot`).expect(200);
      const other = await insertPlace(app, {
        name: 'Hofburg',
        lat: 48.2065,
        lng: 16.3654,
      });
      await as(owner)
        .patch(`/v1/markers/${markerId}`)
        .send({ placeId: other })
        .expect(200);
      expect(await popularity()).toBe(1);
      expect(await popularity(other)).toBe(0);
      await as(owner).delete(`/v1/markers/${markerId}`).expect(204);
      expect(await popularity()).toBe(1);

      // A trip spot never put on Spotlight goes with its last stop, with its
      // hot marks (Shahin, 2026-12-13).
      const pin = await as(owner)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Hot bench', location: { lat: 48.19, lng: 16.35 } })
        .expect(201);
      await as(stranger).put(`/v1/places/${pin.body.placeId}/hot`).expect(200);
      expect(await prisma.like.count()).toBe(2);
      await as(owner).delete(`/v1/markers/${pin.body.id}`).expect(204);
      expect(
        await prisma.place.findUnique({ where: { id: pin.body.placeId } }),
      ).toBeNull();
      expect(await prisma.like.count()).toBe(1);
    });

    it('removes every like with a deleted trip', async () => {
      await as(stranger).put(`/v1/likes/trip/${trip.id}`).expect(200);
      await as(stranger).put(`/v1/places/${placeId}/hot`).expect(200);
      const comment = await as(stranger)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'Lovely' })
        .expect(201);
      await as(owner).put(`/v1/likes/comment/${comment.body.id}`).expect(200);
      expect(await prisma.like.count()).toBe(3);

      await as(owner).delete(`/v1/trips/${trip.id}`).expect(204);
      // The place's hot mark belongs to the place, which stays.
      expect(await prisma.like.count()).toBe(1);
      expect(await popularity()).toBe(1);
    });

    it('likes ready photos only and removes their likes with them', async () => {
      const photoId = await readyPhoto(app, owner, markerId);
      await as(stranger).put(`/v1/likes/photo/${photoId}`).expect(200);
      const gallery = await as(stranger).get(`/v1/markers/${markerId}/photos`);
      expect(gallery.body.trip[0]).toMatchObject({
        likeCount: 1,
        likedByMe: true,
      });

      const pending = await as(owner)
        .post(`/v1/markers/${markerId}/photos/upload-url`)
        .send({ mimeType: 'image/jpeg', bytes: 1000 })
        .expect(201);
      await as(owner)
        .put(`/v1/likes/photo/${pending.body.photo.id}`)
        .expect(404);

      await as(owner).delete(`/v1/photos/${photoId}`).expect(204);
      expect(await prisma.like.count()).toBe(0);
    });

    it('hides content across a block', async () => {
      const comment = await as(editor)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'Go early' })
        .expect(201);
      await as(stranger).post(`/v1/users/${editor.userId}/block`).expect(204);
      await as(stranger)
        .put(`/v1/likes/comment/${comment.body.id}`)
        .expect(404);
    });

    it('validates the target', async () => {
      const bad = await as(stranger)
        .put(`/v1/likes/user/${stranger.userId}`)
        .expect(400);
      expect(bad.body.error.details.fields.targetType).toBeDefined();
      // Stops have no likes of their own, and places are marked hot instead.
      await as(stranger).put(`/v1/likes/marker/${markerId}`).expect(400);
      await as(stranger).put(`/v1/likes/place/${placeId}`).expect(400);
      await as(stranger)
        .put('/v1/places/00000000-0000-4000-8000-000000000000/hot')
        .expect(404);
    });
  });

  describe('comments', () => {
    it('lists main comments most liked first, then newest first, with pagination', async () => {
      const ids: Record<string, string> = {};
      for (const body of ['First', 'Second', 'Third']) {
        const { body: comment } = await as(stranger)
          .post(`/v1/markers/${markerId}/comments`)
          .send({ body: `  ${body}  ` })
          .expect(201);
        ids[body] = (comment as CommentBody).id;
      }
      await as(owner).put(`/v1/likes/comment/${ids.First}`).expect(200);
      const page1 = await as(owner)
        .get(`/v1/markers/${markerId}/comments?limit=2`)
        .expect(200);
      expect(page1.body.items.map((c: CommentBody) => c.body)).toEqual([
        'First',
        'Third',
      ]);
      expect(page1.body.items[0]).toMatchObject({
        author: { username: 'stranger' },
        canDelete: true,
        likedByMe: true,
        likeCount: 1,
        parentId: null,
        replyCount: 0,
        mentions: [],
      });
      const page2 = await as(owner)
        .get(
          `/v1/markers/${markerId}/comments?limit=2&cursor=${page1.body.nextCursor}`,
        )
        .expect(200);
      expect(page2.body.items.map((c: CommentBody) => c.body)).toEqual([
        'Second',
      ]);
      expect(page2.body.nextCursor).toBeNull();

      const asEditor = await as(editor).get(`/v1/markers/${markerId}/comments`);
      expect(asEditor.body.items[0].canDelete).toBe(false);
      const marker = await as(owner).get(`/v1/markers/${markerId}`);
      expect(marker.body.commentCount).toBe(3);
    });

    it('keeps replies one level deep, oldest first, and under a deleted main comment', async () => {
      const post = async (session: Session, body: string, parentId?: string) =>
        (
          await as(session)
            .post(`/v1/markers/${markerId}/comments`)
            .send({ body, parentId })
            .expect(201)
        ).body as CommentBody;
      const main = await post(stranger, 'Worth it?');
      const first = await post(editor, 'Yes', main.id);
      // A reply to a reply goes under the same main comment.
      const second = await post(owner, '@editor agreed', first.id);
      expect(first.parentId).toBe(main.id);
      expect(second).toMatchObject({
        parentId: main.id,
        mentions: [{ userId: editor.userId, username: 'editor' }],
      });

      const list = await as(owner).get(`/v1/markers/${markerId}/comments`);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).toMatchObject({ id: main.id, replyCount: 2 });
      const replies = await as(owner)
        .get(`/v1/comments/${main.id}/replies?limit=1`)
        .expect(200);
      expect(replies.body.items.map((c: CommentBody) => c.body)).toEqual([
        'Yes',
      ]);
      const rest = await as(owner)
        .get(
          `/v1/comments/${main.id}/replies?cursor=${replies.body.nextCursor}`,
        )
        .expect(200);
      expect(rest.body.items.map((c: CommentBody) => c.body)).toEqual([
        '@editor agreed',
      ]);

      // Not on another stop's comment.
      const otherMarker = await addMarker(owner, trip.days[1].id, placeId);
      await as(owner)
        .post(`/v1/markers/${otherMarker}/comments`)
        .send({ body: 'x', parentId: main.id })
        .expect(404);

      // Deleted, it stays as a grey line and its replies keep their place.
      await as(stranger).delete(`/v1/comments/${main.id}`).expect(204);
      const after = await as(editor).get(`/v1/markers/${markerId}/comments`);
      expect(after.body.items).toEqual([
        expect.objectContaining({
          id: main.id,
          body: '',
          author: null,
          deletion: 'deleted',
          canDelete: false,
          replyCount: 2,
        }),
      ]);
      const kept = await as(editor).get(`/v1/comments/${main.id}/replies`);
      expect(kept.body.items.map((c: CommentBody) => c.body)).toEqual([
        'Yes',
        '@editor agreed',
      ]);
      // Its thread stays open.
      await post(editor, 'Still open', main.id);

      // A deleted reply stays too, without its mention.
      await as(owner).delete(`/v1/comments/${second.id}`).expect(204);
      const replies2 = await as(stranger).get(
        `/v1/comments/${main.id}/replies`,
      );
      expect(replies2.body.items[1]).toMatchObject({
        id: second.id,
        body: '',
        author: null,
        deletion: 'deleted',
        mentions: [],
      });
      expect(await prisma.commentMention.count()).toBe(0);
      const marker = await as(owner).get(`/v1/markers/${markerId}`);
      expect(marker.body.commentCount).toBe(2);
    });

    it('keeps no text, likes or reports on a deleted comment', async () => {
      const { body } = await as(stranger)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'Rude words @owner' })
        .expect(201);
      const id = (body as CommentBody).id;
      await as(editor).put(`/v1/likes/comment/${id}`).expect(200);
      await as(owner).delete(`/v1/comments/${id}`).expect(204);

      expect(
        await prisma.comment.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ body: '', likeCount: 0, deletion: 'removed' });
      expect(
        await prisma.like.count({ where: { targetType: 'comment' } }),
      ).toBe(0);
      const list = await as(stranger).get(`/v1/markers/${markerId}/comments`);
      expect(list.body.items[0]).toMatchObject({
        id,
        deletion: 'removed',
        likeCount: 0,
        likedByMe: false,
        canDelete: false,
      });
      await as(editor).put(`/v1/likes/comment/${id}`).expect(404);
      await as(editor)
        .post('/v1/reports')
        .send({ targetType: 'comment', targetId: id, reason: 'spam' })
        .expect(404);
      await as(stranger).delete(`/v1/comments/${id}`).expect(404);
    });

    it('mentions only the trip’s people, never myself or across a block', async () => {
      const { body } = await as(stranger)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: '@owner @Editor @stranger @nobody mail@owner.com' })
        .expect(201);
      expect(
        (body as CommentBody).mentions.map((m) => m.username).sort(),
      ).toEqual(['editor', 'owner']);
      await as(editor).post(`/v1/users/${owner.userId}/block`).expect(204);
      const { body: blocked } = await as(owner)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'hey @editor' })
        .expect(201);
      expect((blocked as CommentBody).mentions).toEqual([]);
    });

    it('mentions my friends on a public trip, never on a private one or one-way follows', async () => {
      const outsider = await onboardedUser(app, 'outsider');
      const mention = async (marker: string) =>
        (
          (
            await as(owner)
              .post(`/v1/markers/${marker}/comments`)
              .send({ body: 'look @outsider' })
              .expect(201)
          ).body as CommentBody
        ).mentions.map((m) => m.username);

      // Following them is not enough: friends follow each other.
      await as(owner).put(`/v1/users/${outsider.userId}/follow`).expect(204);
      expect(await mention(markerId)).toEqual([]);
      await as(outsider).put(`/v1/users/${owner.userId}/follow`).expect(204);
      expect(await mention(markerId)).toEqual(['outsider']);

      // A private trip's comment never names someone who can't see it.
      const secret = await createTrip(owner, 'Secret', 'private', ['editor']);
      const secretMarker = await addMarker(owner, secret.days[0].id, placeId);
      expect(await mention(secretMarker)).toEqual([]);
    });

    it('validates the body', async () => {
      for (const body of ['', '   ', 'x'.repeat(1001)]) {
        const response = await as(stranger)
          .post(`/v1/markers/${markerId}/comments`)
          .send({ body })
          .expect(400);
        expect(response.body.error.details.fields.body).toBeDefined();
      }
    });

    it('keeps comments on private trips to members', async () => {
      const secret = await createTrip(owner, 'Secret', 'private', ['editor']);
      const secretMarker = await addMarker(owner, secret.days[0].id, placeId);
      await as(stranger)
        .post(`/v1/markers/${secretMarker}/comments`)
        .send({ body: 'Hi' })
        .expect(404);
      await as(stranger)
        .get(`/v1/markers/${secretMarker}/comments`)
        .expect(404);
      await as(editor)
        .post(`/v1/markers/${secretMarker}/comments`)
        .send({ body: 'Booked' })
        .expect(201);
    });

    it('filters and refuses comments across a block', async () => {
      await as(editor)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'From the editor' })
        .expect(201);
      await as(stranger)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'From a stranger' })
        .expect(201);
      await as(stranger).post(`/v1/users/${editor.userId}/block`).expect(204);

      const list = await as(stranger).get(`/v1/markers/${markerId}/comments`);
      expect(list.body.items.map((c: CommentBody) => c.body)).toEqual([
        'From a stranger',
      ]);

      // The editor's own marker: the stranger can't comment on it.
      const editorsMarker = await addMarker(editor, trip.days[1].id, placeId);
      await as(stranger)
        .post(`/v1/markers/${editorsMarker}/comments`)
        .send({ body: 'Hm' })
        .expect(403);
    });

    it('lets the author and the trip owner delete', async () => {
      const make = async (session: Session) =>
        (
          await as(session)
            .post(`/v1/markers/${markerId}/comments`)
            .send({ body: 'x' })
            .expect(201)
        ).body as CommentBody;
      const byStranger = await make(stranger);
      const byEditor = await make(editor);

      await as(editor).delete(`/v1/comments/${byStranger.id}`).expect(403);
      await as(owner).delete(`/v1/comments/${byStranger.id}`).expect(204);
      await as(editor).delete(`/v1/comments/${byEditor.id}`).expect(204);
      await as(owner).delete(`/v1/comments/${byEditor.id}`).expect(404);

      // Removed by the owner, deleted by its writer; grey lines don't count.
      const list = await as(stranger).get(`/v1/markers/${markerId}/comments`);
      const deletions = Object.fromEntries(
        list.body.items.map((c: CommentBody) => [c.id, c.deletion]),
      );
      expect(deletions).toEqual({
        [byStranger.id]: 'removed',
        [byEditor.id]: 'deleted',
      });
      const marker = await as(owner).get(`/v1/markers/${markerId}`);
      expect(marker.body.commentCount).toBe(0);
    });
  });

  describe('saving and joining trips, copying markers', () => {
    it('saves someone else’s public trip as the live original, never a copy', async () => {
      await as(stranger).put(`/v1/trips/${trip.id}/save`).expect(204);
      await as(stranger).put(`/v1/trips/${trip.id}/save`).expect(204);
      expect(await prisma.trip.count()).toBe(1);

      const mine = await as(stranger).get('/v1/me/trips').expect(200);
      expect(mine.body.items).toEqual([
        expect.objectContaining({
          id: trip.id,
          owner: expect.objectContaining({ username: 'owner' }),
          role: 'viewer',
          savedByMe: true,
          saveCount: 1,
        }),
      ]);
      const detail = await as(stranger).get(`/v1/trips/${trip.id}`);
      expect(detail.body).toMatchObject({
        myRole: 'viewer',
        savedByMe: true,
        saveCount: 1,
      });
      // Saving is read-only.
      await as(stranger)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ placeId })
        .expect(403);

      // A private trip isn't listed but the save is kept for when it's public again.
      await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ visibility: 'private' })
        .expect(200);
      expect(
        (await as(stranger).get('/v1/me/trips').expect(200)).body.items,
      ).toEqual([]);
      await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ visibility: 'public' })
        .expect(200);
      expect(
        (await as(stranger).get('/v1/me/trips').expect(200)).body.items,
      ).toHaveLength(1);

      await as(stranger).delete(`/v1/trips/${trip.id}/save`).expect(204);
      await as(stranger).delete(`/v1/trips/${trip.id}/save`).expect(204);
      expect(
        (await as(stranger).get('/v1/me/trips').expect(200)).body.items,
      ).toEqual([]);
    });

    it('refuses saving own, member and private trips, and across a block', async () => {
      await as(owner).put(`/v1/trips/${trip.id}/save`).expect(403);
      await as(editor).put(`/v1/trips/${trip.id}/save`).expect(403);
      const secret = await createTrip(owner, 'Secret', 'private');
      await as(stranger).put(`/v1/trips/${secret.id}/save`).expect(404);

      await as(stranger).put(`/v1/trips/${trip.id}/save`).expect(204);
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      expect(await prisma.tripSave.count()).toBe(0);
      await as(stranger).put(`/v1/trips/${trip.id}/save`).expect(404);
    });

    it('joins as an editor only once the owner accepts', async () => {
      const { body: request } = await as(stranger)
        .post(`/v1/trips/${trip.id}/join-request`)
        .expect(200);
      expect(request).toMatchObject({
        tripId: trip.id,
        user: { username: 'stranger' },
        status: 'pending',
      });
      // Idempotent while pending.
      const again = await as(stranger)
        .post(`/v1/trips/${trip.id}/join-request`)
        .expect(200);
      expect(again.body.id).toBe(request.id);
      expect(
        (await as(stranger).get(`/v1/trips/${trip.id}`)).body,
      ).toMatchObject({ myRole: 'viewer', myJoinRequest: 'pending' });
      // Not a member yet.
      await as(stranger)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ placeId })
        .expect(403);

      // Only the owner sees and decides requests.
      await as(editor).get(`/v1/trips/${trip.id}/join-requests`).expect(403);
      await as(editor)
        .post(`/v1/join-requests/${request.id}/accept`)
        .expect(404);
      const ownersView = await as(owner).get(`/v1/trips/${trip.id}`);
      expect(ownersView.body.pendingJoinRequestCount).toBe(1);
      const list = await as(owner)
        .get(`/v1/trips/${trip.id}/join-requests`)
        .expect(200);
      expect(list.body).toEqual({
        items: [expect.objectContaining({ id: request.id, status: 'pending' })],
        nextCursor: null,
      });

      await as(stranger).put(`/v1/trips/${trip.id}/save`).expect(204);
      const { body: member } = await as(owner)
        .post(`/v1/join-requests/${request.id}/accept`)
        .expect(200);
      expect(member).toMatchObject({
        user: { username: 'stranger' },
        role: 'editor',
      });
      await as(owner)
        .post(`/v1/join-requests/${request.id}/accept`)
        .expect(404);

      // Same trip, same owner; the save made way for the membership.
      expect(await prisma.trip.count()).toBe(1);
      expect(await prisma.tripSave.count()).toBe(0);
      const joined = await as(stranger).get(`/v1/trips/${trip.id}`);
      expect(joined.body).toMatchObject({
        myRole: 'editor',
        myJoinRequest: null,
        savedByMe: false,
        owner: { username: 'owner' },
      });
      await as(stranger)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ placeId })
        .expect(201);
      // A member keeps access when the trip turns private.
      await as(owner)
        .patch(`/v1/trips/${trip.id}`)
        .send({ visibility: 'private' })
        .expect(200);
      await as(stranger).get(`/v1/trips/${trip.id}`).expect(200);
      await as(stranger).post(`/v1/trips/${trip.id}/join-request`).expect(403);
    });

    it('keeps a declined request declined, and lets a pending one be withdrawn', async () => {
      const { body: request } = await as(stranger)
        .post(`/v1/trips/${trip.id}/join-request`)
        .expect(200);
      await as(owner)
        .post(`/v1/join-requests/${request.id}/decline`)
        .expect(204);
      const refused = await as(stranger)
        .post(`/v1/trips/${trip.id}/join-request`)
        .expect(409);
      expect(refused.body.error.code).toBe('JOIN_REQUEST_DECLINED');
      // Withdrawing doesn't erase a decline.
      await as(stranger)
        .delete(`/v1/trips/${trip.id}/join-request`)
        .expect(204);
      expect(
        (await as(stranger).get(`/v1/trips/${trip.id}`)).body.myJoinRequest,
      ).toBe('declined');
      expect(
        (await as(owner).get(`/v1/trips/${trip.id}/join-requests`)).body.items,
      ).toEqual([]);

      const other = await onboardedUser(app, 'other');
      await as(other).post(`/v1/trips/${trip.id}/join-request`).expect(200);
      await as(other).delete(`/v1/trips/${trip.id}/join-request`).expect(204);
      expect(
        (await as(other).get(`/v1/trips/${trip.id}`)).body.myJoinRequest,
      ).toBeNull();
    });

    it('refuses joining own, member and private trips, and across a block', async () => {
      await as(owner).post(`/v1/trips/${trip.id}/join-request`).expect(403);
      await as(editor).post(`/v1/trips/${trip.id}/join-request`).expect(403);
      const secret = await createTrip(owner, 'Secret', 'private');
      await as(stranger)
        .post(`/v1/trips/${secret.id}/join-request`)
        .expect(404);

      const { body: request } = await as(stranger)
        .post(`/v1/trips/${trip.id}/join-request`)
        .expect(200);
      await as(stranger).post(`/v1/users/${owner.userId}/block`).expect(204);
      expect(await prisma.tripJoinRequest.count()).toBe(0);
      await as(owner)
        .post(`/v1/join-requests/${request.id}/accept`)
        .expect(404);
    });

    it('no longer copies whole trips', async () => {
      await as(stranger).post(`/v1/trips/${trip.id}/copy`).expect(404);
    });

    it('copies a marker into one of my trips', async () => {
      const mine = await createTrip(stranger, 'My Vienna', 'private');
      const { body: copied } = await as(stranger)
        .post(`/v1/markers/${markerId}/copy`)
        .send({ dayId: mine.days[1].id })
        .expect(201);
      expect(copied).toMatchObject({
        tripId: mine.id,
        dayId: mine.days[1].id,
        placeId,
        name: 'Albertina',
        time: '10:00',
        position: 0,
        createdBy: { username: 'stranger' },
      });
      const row = await prisma.marker.findUniqueOrThrow({
        where: { id: copied.id },
      });
      expect(row.copiedFromMarkerId).toBe(markerId);

      // Not into someone else's trip, not from my own trip.
      await as(stranger)
        .post(`/v1/markers/${markerId}/copy`)
        .send({ dayId: trip.days[0].id })
        .expect(403);
      const own = await as(owner)
        .post(`/v1/markers/${markerId}/copy`)
        .send({ dayId: trip.days[1].id })
        .expect(403);
      expect(own.body.error.code).toBe('TRIP_NOT_COPYABLE');
      await as(stranger)
        .post(`/v1/markers/${markerId}/copy`)
        .send({ dayId: 'nope' })
        .expect(400);
    });
  });

  describe('explore', () => {
    interface ExploreItem {
      type: 'trip' | 'spot';
      trip: { id: string; title: string; role: string } | null;
      spot: { id: string; name: string } | null;
    }
    const explore = async (session: Session, query = '') =>
      (await as(session).get(`/v1/explore?${query}`).expect(200)).body as {
        items: ExploreItem[];
        nextCursor: string | null;
        attribution: string;
      };
    const titles = async (query: string, session = stranger) =>
      (await explore(session, `kind=trips&${query}`)).items.map(
        (item) => item.trip!.title,
      );
    /** Today in UTC plus [days], as the server counts it. */
    const day = (days: number) =>
      new Date(
        Date.UTC(
          new Date().getUTCFullYear(),
          new Date().getUTCMonth(),
          new Date().getUTCDate() + days,
        ),
      );
    const setDates = (id: string, from: number, to: number) =>
      prisma.trip.update({
        where: { id },
        data: { startDate: day(from), endDate: day(to) },
      });
    const publicTrip = async (title: string, place = placeId) => {
      const created = await createTrip(editor, title, 'public');
      await addMarker(editor, created.days[0].id, place);
      return created;
    };

    it('ranks public trips (mine too) by likes only, newest on ties', async () => {
      const second = await publicTrip('Budapest');
      const third = await publicTrip('Graz');
      // Not listed: without stops, private. Listed: my own, as owner.
      await createTrip(editor, 'Empty', 'public');
      const secret = await createTrip(editor, 'Secret', 'private');
      await addMarker(editor, secret.days[0].id, placeId);
      const own = await createTrip(stranger, 'Mine', 'public');
      await addMarker(stranger, own.days[0].id, placeId);

      await as(stranger).put(`/v1/likes/trip/${third.id}`).expect(200);
      await as(owner).put(`/v1/likes/trip/${third.id}`).expect(200);
      await as(stranger).put(`/v1/trips/${trip.id}/save`).expect(204);

      const all = await explore(stranger, 'kind=trips');
      // Graz: 2 likes; the rest none (a save doesn't count), newest first.
      expect(all.items.map((item) => item.trip!.title)).toEqual([
        'Graz',
        'Mine',
        'Budapest',
        'Vienna',
      ]);
      expect(
        all.items.every((item) => item.type === 'trip' && !item.spot),
      ).toBe(true);
      expect(all.items[1].trip).toMatchObject({
        role: 'owner',
        savedByMe: false,
      });
      expect(all.items[0].trip).toMatchObject({
        likedByMe: true,
        likeCount: 2,
        role: 'viewer',
      });
      expect(all.attribution).toBe('© OpenStreetMap contributors');

      // Pages continue the ranking frozen at the first page: a like given meanwhile moves nothing.
      const page1 = await explore(stranger, 'kind=trips&limit=2');
      await as(owner).put(`/v1/likes/trip/${second.id}`).expect(200);
      await as(stranger).put(`/v1/likes/trip/${trip.id}`).expect(200);
      const page2 = await explore(
        stranger,
        `kind=trips&limit=2&cursor=${page1.nextCursor}`,
      );
      expect(
        [...page1.items, ...page2.items].map((item) => item.trip!.title),
      ).toEqual(['Graz', 'Mine', 'Budapest', 'Vienna']);
      expect(page2.nextCursor).toBeNull();

      await as(stranger).post(`/v1/users/${editor.userId}/block`).expect(204);
      expect(await titles('')).toEqual(['Vienna', 'Mine']);

      await as(stranger).get('/v1/explore?cursor=nope').expect(400);
    });

    it('filters by time, never shows a running trip, and by place', async () => {
      const pest = await insertPlace(app, {
        name: 'Parliament',
        lat: 47.507,
        lng: 19.0456,
      });
      const budapest = await publicTrip('Budapest', pest);
      const endedYesterday = await publicTrip('Ended yesterday', pest);
      const startsTomorrow = await publicTrip('Starts tomorrow', pest);
      const soon = await publicTrip('Soon', pest);
      const later = await publicTrip('Later', pest);
      const laterLiked = await publicTrip('Later liked', pest);
      const undated = await publicTrip('Undated', pest);
      // Vienna ended 40 days ago and has 2 likes, Budapest 3 days ago with 1.
      await setDates(trip.id, -42, -40);
      await setDates(budapest.id, -5, -3);
      // Running: from the day before the start to the day after the end.
      await setDates(endedYesterday.id, -3, -1);
      await setDates(startsTomorrow.id, 1, 3);
      await setDates(soon.id, 2, 3);
      await setDates(later.id, 5, 6);
      await setDates(laterLiked.id, 5, 7);
      await prisma.trip.update({
        where: { id: undated.id },
        data: { startDate: null, endDate: null },
      });
      await as(stranger).put(`/v1/likes/trip/${trip.id}`).expect(200);
      await as(editor).put(`/v1/likes/trip/${trip.id}`).expect(200);
      await as(stranger).put(`/v1/likes/trip/${budapest.id}`).expect(200);
      await as(stranger).put(`/v1/likes/trip/${laterLiked.id}`).expect(200);

      // All: finished and upcoming, most liked first.
      expect(await titles('period=all')).toEqual([
        'Vienna',
        'Later liked',
        'Budapest',
        'Later',
        'Soon',
      ]);
      // Week, month and year: trips that ended in that window.
      expect(await titles('period=week')).toEqual(['Budapest']);
      expect(await titles('period=month')).toEqual(['Budapest']);
      expect(await titles('period=year')).toEqual(['Vienna', 'Budapest']);
      // Upcoming: soonest first, then most liked.
      expect(await titles('period=upcoming')).toEqual([
        'Soon',
        'Later liked',
        'Later',
      ]);

      // Near me: a stop within the radius (50 km), with any period.
      const near = `lat=${ALBERTINA.lat}&lng=${ALBERTINA.lng}`;
      expect(await titles(near)).toEqual(['Vienna']);
      expect(await titles(`${near}&period=year`)).toEqual(['Vienna']);
      expect(await titles(`${near}&period=week`)).toEqual([]);
      expect(await titles('lat=47.5&lng=19.05&period=week')).toEqual([
        'Budapest',
      ]);
      // A picked place: a stop inside its bounds.
      expect(await titles('bbox=16.18,48.12,16.58,48.32')).toEqual(['Vienna']);
      // A wide one, like the United States' (-179° to 179°), is read as a map shows it, not shrunk
      // to a strip at the date line (Shahin, 2026-12-06).
      expect(await titles('bbox=-179.2,18.9,179.9,71.4')).toContain('Vienna');
      expect(await titles('bbox=-170,40,170,60')).toContain('Vienna');

      // The period only applies to trips.
      expect(
        (await explore(stranger, 'kind=all&period=week')).items.map(
          (item) => item.trip?.title,
        ),
      ).toContain('Vienna');

      await as(stranger).get('/v1/explore?period=day').expect(400);
      await as(stranger).get('/v1/explore?period=season').expect(400);
      await as(stranger).get('/v1/explore?kind=people').expect(400);
      await as(stranger).get('/v1/explore?lat=48.2').expect(400);
      await as(stranger).get('/v1/explore?lat=200&lng=16').expect(400);
      await as(stranger).get('/v1/explore?bbox=16,48,17').expect(400);
    });

    it('matches a picked country, region or city by what each place saved, never a box', async () => {
      // Shahin 2026-12-06: Austria's box takes in Munich; a picked country never does.
      const marienplatz = await insertPlace(app, {
        name: 'Marienplatz',
        lat: 48.1374,
        lng: 11.5755,
      });
      const graz = await insertPlace(app, {
        name: 'Uhrturm',
        lat: 47.0737,
        lng: 15.4375,
      });
      await publicTrip('Munich', marienplatz);
      await publicTrip('Graz', graz);
      const saved = (
        id: string,
        countryCode: string,
        region: string,
        city: string,
      ) =>
        prisma.place.update({
          where: { id },
          data: { countryCode, region, city },
        });
      await saved(placeId, 'AT', 'Wien', 'Wien');
      await saved(graz, 'AT', 'Steiermark', 'Graz');
      await saved(marienplatz, 'DE', 'Bayern', 'München');

      expect(await titles('bbox=9.53,46.37,17.16,49.02')).toEqual(
        expect.arrayContaining(['Vienna', 'Munich', 'Graz']),
      );
      expect((await titles('country=AT')).sort()).toEqual(['Graz', 'Vienna']);
      expect(await titles('country=DE')).toEqual(['Munich']);
      expect(await titles('country=FR')).toEqual([]);

      // A region or city is named by the server at the picked result's location, in the spelling places
      // saved. Photon isn't reachable in tests, so the names are cached here as a lookup would.
      const redis = app.get<Redis>(REDIS);
      await redis.set('explore:area:city:48.2083,16.3725', 'Wien');
      await redis.set('explore:area:region:47.2500,14.7500', 'Steiermark');
      expect(
        await titles('country=AT&area=city&areaLat=48.2083&areaLng=16.3725'),
      ).toEqual(['Vienna']);
      expect(
        await titles('country=AT&area=region&areaLat=47.25&areaLng=14.75'),
      ).toEqual(['Graz']);
      // A small place's box stays inside its country.
      expect(await titles('country=DE&bbox=9.53,46.37,17.16,49.02')).toEqual([
        'Munich',
      ]);
      // Spots too.
      await prisma.place.update({
        where: { id: marienplatz },
        data: { popularity: 3 },
      });
      expect(
        (await explore(stranger, 'kind=spots&country=AT')).items.map(
          (item) => item.spot!.name,
        ),
      ).not.toContain('Marienplatz');

      await as(stranger).get('/v1/explore?country=at').expect(400);
      await as(stranger)
        .get('/v1/explore?country=AT&lat=48.2&lng=16.3')
        .expect(400);
      await as(stranger)
        .get('/v1/explore?area=city&areaLat=48.2&areaLng=16.3')
        .expect(400);
      await as(stranger).get('/v1/explore?country=AT&area=city').expect(400);
    });

    it('keeps exactly what lies inside an imported border, typed search too', async () => {
      // Shahin 2026-12-06: plain OSM places in a picked Budapest or Wien, found by typing, never across a border.
      const polygon = (ring: number[][]) => ({
        type: 'Polygon',
        coordinates: [ring],
      });
      // A triangle across Vienna's box: the Albertina is inside, the box's north-east corner isn't.
      const wien = polygon([
        [16.18, 48.12],
        [16.58, 48.12],
        [16.18, 48.32],
        [16.18, 48.12],
      ]);
      const austria = polygon([
        [9.5, 46.3],
        [17.2, 46.3],
        [17.2, 49.1],
        [9.5, 49.1],
        [9.5, 46.3],
      ]);
      const feature = (
        relation: number,
        level: string,
        name: string,
        geometry: unknown,
      ) =>
        JSON.stringify({
          type: 'Feature',
          id: `a${2 * relation + 1}`,
          geometry,
          properties: { boundary: 'administrative', admin_level: level, name },
        });
      const dir = await mkdtemp(join(tmpdir(), 'borders-'));
      const file = join(dir, 'borders.geojsonseq');
      await writeFile(
        file,
        [
          feature(109166, '4', 'Wien', wien),
          feature(16239, '2', 'Österreich', austria),
        ].join('\n'),
      );
      const db = new Client({ connectionString: process.env.DATABASE_URL });
      await db.connect();
      try {
        expect(await saveBorders(db, 'europe/austria', file)).toBe(2);
      } finally {
        await db.end();
        await rm(dir, { recursive: true, force: true });
      }

      const corner = await insertPlace(app, {
        name: 'Corner',
        lat: 48.3,
        lng: 16.55,
      });
      // 'Vienna' (the trip every test starts with) has its stop at the Albertina.
      await publicTrip('Outskirts', corner);
      expect((await titles('bbox=16.18,48.12,16.58,48.32')).sort()).toEqual([
        'Outskirts',
        'Vienna',
      ]);
      // The border wins over the country, area and box sent with it.
      expect(await titles('border=relation/109166')).toEqual(['Vienna']);
      expect(
        await titles(
          'border=relation/109166&country=DE&bbox=16.18,48.12,16.58,48.32',
        ),
      ).toEqual(['Vienna']);
      expect((await titles('border=relation/16239')).sort()).toEqual([
        'Outskirts',
        'Vienna',
      ]);
      // A border we don't have (a country we don't import): the box decides.
      expect(
        (await titles('border=relation/1&bbox=16.18,48.12,16.58,48.32')).sort(),
      ).toEqual(['Outskirts', 'Vienna']);

      // Typed search finds plain OSM places (no flames) inside the border only.
      await insertPlace(app, { name: 'Hofburg', lat: 48.2066, lng: 16.3655 });
      await insertPlace(app, {
        name: 'Hofburg Innsbruck',
        lat: 47.2687,
        lng: 11.3946,
      });
      const spots = async (query: string) =>
        (await explore(stranger, `kind=spots&${query}`)).items.map(
          (item) => item.spot!.name,
        );
      expect(await spots('q=Hofburg&border=relation/109166')).toEqual([
        'Hofburg',
      ]);
      expect((await spots('q=Hofburg&border=relation/16239')).sort()).toEqual([
        'Hofburg',
        'Hofburg Innsbruck',
      ]);

      await as(stranger).get('/v1/explore?border=node/5').expect(400);
      await as(stranger)
        .get('/v1/explore?border=relation/109166&lat=48.2&lng=16.3')
        .expect(400);
    });

    it('uses the imported border around a pick that comes without its own', async () => {
      // Shahin 2026-12-06: Photon knows many towns only as a point, older recents keep no border; plain OSM
      // places have no saved country or city, so without a border they vanished from a picked Hungary.
      const polygon = (ring: number[][]) => ({
        type: 'Polygon',
        coordinates: [ring],
      });
      const feature = (
        relation: number,
        level: string,
        name: string,
        ring: number[][],
        iso?: string,
      ) =>
        JSON.stringify({
          type: 'Feature',
          id: `a${2 * relation + 1}`,
          geometry: polygon(ring),
          properties: {
            boundary: 'administrative',
            admin_level: level,
            name,
            ...(iso ? { 'ISO3166-1': iso } : {}),
          },
        });
      const dir = await mkdtemp(join(tmpdir(), 'borders-'));
      const file = join(dir, 'borders.geojsonseq');
      await writeFile(
        file,
        [
          // Vienna's triangle: the Albertina is inside, Corner isn't.
          feature(109166, '4', 'Wien', [
            [16.18, 48.12],
            [16.58, 48.12],
            [16.18, 48.32],
            [16.18, 48.12],
          ]),
          feature(
            16239,
            '2',
            'Österreich',
            [
              [9.5, 46.3],
              [17.2, 46.3],
              [17.2, 49.1],
              [9.5, 49.1],
              [9.5, 46.3],
            ],
            'AT',
          ),
        ].join('\n'),
      );
      const db = new Client({ connectionString: process.env.DATABASE_URL });
      await db.connect();
      try {
        expect(await saveBorders(db, 'europe/austria', file)).toBe(2);
      } finally {
        await db.end();
        await rm(dir, { recursive: true, force: true });
      }
      const corner = await insertPlace(app, {
        name: 'Corner',
        lat: 48.3,
        lng: 16.55,
      });
      await publicTrip('Outskirts', corner);
      // No place has a saved country: only the borders can place them.

      // A country code alone: our country border, by its ISO code.
      expect((await titles('country=AT')).sort()).toEqual([
        'Outskirts',
        'Vienna',
      ]);
      // A city Photon names at the picked point: the imported border there with that name.
      await app
        .get<Redis>(REDIS)
        .set('explore:area:city:48.2083,16.3725', 'Wien');
      expect(
        await titles('country=AT&area=city&areaLat=48.2083&areaLng=16.3725'),
      ).toEqual(['Vienna']);
      // A small pick's box: the smallest border at its middle.
      expect(await titles('country=AT&bbox=16.36,48.2,16.37,48.21')).toEqual([
        'Vienna',
      ]);
      // Plain OSM places count for spots too, typed or not.
      expect(
        (await explore(stranger, 'kind=spots&q=Corner&country=AT')).items.map(
          (item) => item.spot!.name,
        ),
      ).toEqual(['Corner']);
      // A country we don't import has no border: its saved names decide, as before.
      expect(await titles('country=US')).toEqual([]);
    });

    it('lists unflamed places after the flamed ones, the best known first, page after page', async () => {
      // Shahin 2026-12-06: "showing nothing is worse than showing something".
      await insertPlace(app, {
        name: 'Flamed',
        lat: 48.3,
        lng: 16.4,
        popularity: 2,
      });
      await insertPlace(app, {
        name: 'New spot',
        lat: 48.3,
        lng: 16.41,
        source: 'user',
        mapState: 'spark',
        createdById: owner.userId,
      });
      for (let i = 0; i < 6; i++) {
        await insertPlace(app, {
          name: `Known ${i}`,
          lat: 48.2,
          lng: 16.3 + i * 0.01,
          prominence: 90 - i * 10,
        });
      }
      await insertPlace(app, {
        name: 'Gone',
        lat: 48.2,
        lng: 16.5,
        prominence: 99,
        isActive: false,
      });
      await insertPlace(app, {
        name: 'Private spot',
        lat: 48.2,
        lng: 16.51,
        source: 'user',
        mapState: 'private',
        createdById: owner.userId,
      });

      const names: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await explore(
          stranger,
          `kind=spots&limit=3${cursor ? `&cursor=${cursor}` : ''}`,
        );
        names.push(...page.items.map((item) => item.spot!.name));
        cursor = page.nextCursor;
      } while (cursor);
      // Albertina (prominence 0) is the stop every test starts with.
      // A new spot shows only on Spotlight (Two worlds, 2026-12-13).
      expect(names).toEqual([
        'Flamed',
        'Known 0',
        'Known 1',
        'Known 2',
        'Known 3',
        'Known 4',
        'Known 5',
        'Albertina',
      ]);
    });

    it('finds new spots in a search, never private or out ones (Shahin 2026-12-13)', async () => {
      // New spots need visibility the most: Explore's list leaves them out, a search finds them.
      for (const [name, mapState] of [
        ['Swan pond', 'spark'],
        ['Swan corner', 'private'],
        ['Swan bench', 'out'],
      ] as const) {
        await insertPlace(app, {
          name,
          lat: 48.3,
          lng: 16.41,
          source: 'user',
          mapState,
          createdById: owner.userId,
        });
      }
      const names = async (query: string) =>
        (await explore(stranger, `kind=spots&${query}`)).items.map(
          (item) => item.spot!.name,
        );
      expect(await names('q=swan')).toEqual(['Swan pond']);
      expect(await names('limit=50')).not.toContain('Swan pond');
    });

    it('mixes trips and spots under All, each kind with its share of a page', async () => {
      const big = await publicTrip('Big');
      const mid = await publicTrip('Mid');
      const small = await publicTrip('Small');
      for (const [id, likeCount] of [
        [big.id, 100],
        [mid.id, 50],
        [small.id, 10],
      ] as const) {
        await prisma.trip.update({ where: { id }, data: { likeCount } });
      }
      await insertPlace(app, {
        name: 'Flamed',
        lat: 48.3,
        lng: 16.4,
        popularity: 5,
      });
      await insertPlace(app, {
        name: 'Warm',
        lat: 48.3,
        lng: 16.5,
        popularity: 1,
      });

      // limit 4: at least two of each (APP_EXPLORE_MIN_PER_KIND, at most half a page), ordered by the plain count.
      const first = await explore(stranger, 'limit=4');
      expect(
        first.items.map((item) => item.trip?.title ?? item.spot?.name),
      ).toEqual(['Big', 'Mid', 'Flamed', 'Warm']);
      expect(first.items.map((item) => item.type)).toEqual([
        'trip',
        'trip',
        'spot',
        'spot',
      ]);
      const second = await explore(
        stranger,
        `limit=4&cursor=${first.nextCursor}`,
      );
      // The unflamed Albertina comes last among the spots, taking turns with the 0-like Vienna.
      expect(
        second.items.map((item) => item.trip?.title ?? item.spot?.name),
      ).toEqual(['Small', 'Albertina', 'Vienna']);
      expect(second.nextCursor).toBeNull();
    });

    it('searches titles and names, the best name match first, inside the filters', async () => {
      await publicTrip('Sperl');
      const liked = await publicTrip('Coffee at Sperl');
      await prisma.trip.update({
        where: { id: liked.id },
        data: { likeCount: 40 },
      });
      await insertPlace(app, {
        name: 'Café Sperl',
        lat: 48.2,
        lng: 16.36,
        popularity: 9,
      });

      const all = await explore(stranger, 'q=sperl');
      expect(
        all.items.map((item) => item.trip?.title ?? item.spot?.name),
      ).toEqual(['Sperl', 'Coffee at Sperl', 'Café Sperl']);
      // Kind narrows a search: trips only.
      expect(await titles('q=SPERL')).toEqual(['Sperl', 'Coffee at Sperl']);
      expect(await titles('q=nothing')).toEqual([]);
    });

    // Shahin's own trip on production, 2026-12-27: stuck behind 30 famous places, even with 20 likes.
    it('takes turns between trips and spots of equal count in a search, and one like goes first', async () => {
      const mine = await publicTrip('Paris New Year 2026');
      for (const [i, name] of ['Paris', 'Paris Museum', 'Paris Bar'].entries())
        await insertPlace(app, {
          name,
          lat: 48.8 + i / 100,
          lng: 2.3,
          prominence: 100 - i,
        });
      const order = async () =>
        (await explore(stranger, 'q=paris')).items.map(
          (item) => item.trip?.title ?? item.spot?.name,
        );
      expect(await order()).toEqual([
        'Paris New Year 2026',
        'Paris',
        'Paris Museum',
        'Paris Bar',
      ]);
      await prisma.place.updateMany({
        where: { name: 'Paris Bar' },
        data: { popularity: 1 },
      });
      expect(await order()).toEqual([
        'Paris Bar',
        'Paris New Year 2026',
        'Paris',
        'Paris Museum',
      ]);
      await prisma.trip.update({
        where: { id: mine.id },
        data: { likeCount: 2 },
      });
      expect((await order())[0]).toBe('Paris New Year 2026');
    });

    it('keeps a matching trip on the first page of a search however many better spots match', async () => {
      await publicTrip('Coffee at Sperl');
      for (let i = 0; i < 6; i++) {
        await insertPlace(app, {
          name: `Sperl ${i}`,
          lat: 48.2 + i / 100,
          lng: 16.36,
          popularity: 9,
        });
      }
      const first = await explore(stranger, 'q=sperl&limit=4');
      expect(first.items.map((item) => item.type)).toEqual([
        'spot',
        'spot',
        'spot',
        'trip',
      ]);
      const second = await explore(
        stranger,
        `q=sperl&limit=4&cursor=${first.nextCursor}`,
      );
      expect(second.items.map((item) => item.type)).toEqual([
        'spot',
        'spot',
        'spot',
      ]);
    });

    it('asks builds with the old Explore list to update', async () => {
      const { body } = await as(stranger).get('/v1/explore/trips').expect(410);
      expect(body.error.code).toBe('APP_UPDATE_REQUIRED');
    });
  });

  describe('profiles', () => {
    it('shows public trips and hides profiles across a block', async () => {
      const secret = await createTrip(owner, 'Secret', 'private');
      const profile = await as(stranger).get('/v1/users/Owner').expect(200);
      expect(profile.body).toMatchObject({
        user: { username: 'owner' },
        publicTripCount: 1,
        nextCursor: null,
      });
      expect(profile.body.trips.map((t: { id: string }) => t.id)).toEqual([
        trip.id,
      ]);

      // My own profile lists my private trips too; the count stays public.
      const mine = await as(owner).get('/v1/users/owner').expect(200);
      expect(mine.body.publicTripCount).toBe(1);
      expect(
        (mine.body.trips as { id: string }[]).map((t) => t.id).sort(),
      ).toEqual([trip.id, secret.id].sort());

      // Fixed paths under /users still resolve.
      await as(stranger).get('/v1/users/search?q=ow').expect(200);
      await as(stranger).get('/v1/users/nobody').expect(404);
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      await as(stranger).get('/v1/users/owner').expect(404);
    });
  });

  describe('places', () => {
    const bbox = '16.36,48.20,16.38,48.21';

    const inViewItem = async (viewer: Session) => {
      const { body } = await as(viewer)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=15`)
        .expect(200);
      return (body.places as { id: string }[]).find(
        (p) => p.id === placeId,
      ) as Record<string, unknown>;
    };

    const detail = async (viewer: Session) =>
      (await as(viewer).get(`/v1/places/${placeId}`).expect(200)).body as {
        coverPhotoId: string | null;
        coverThumbUrl: string | null;
        photoThumbUrls: string[];
        images: {
          id: string;
          source: string;
          credit: unknown;
          uploader: { id: string } | null;
        }[];
      };

    const likePhoto = (session: Session, photoId: string) =>
      as(session).put(`/v1/likes/photo/${photoId}`).expect(200);

    const people = (...subjects: string[]) =>
      Promise.all(subjects.map((subject) => onboardedUser(app, subject)));

    it('shows a photo nobody liked yet as the cover and a detail photo (no likes needed)', async () => {
      // Trip photos never represent a place, also from public trips.
      await readyPhoto(app, owner, markerId);
      expect(await detail(stranger)).toMatchObject({
        coverPhotoId: null,
        photoThumbUrls: [],
      });
      const photoId = await readyPlacePhoto(app, owner, placeId);
      await as(stranger).put(`/v1/places/${placeId}/hot`).expect(200);

      const item = await inViewItem(stranger);
      expect(item).toMatchObject({
        hotCount: 1,
        hotByMe: true,
        coverPhotoId: photoId,
      });
      const place = await detail(stranger);
      expect(place.coverPhotoId).toBe(photoId);
      expect(place.photoThumbUrls).toHaveLength(1);
    });

    it('shows a liked photo in every place shape', async () => {
      const photoId = await readyPlacePhoto(app, owner, placeId);
      const [other] = await people('other');
      await likePhoto(stranger, photoId);
      await likePhoto(editor, photoId);
      await likePhoto(other, photoId);
      await oldEnough(app, other);
      await as(other).put(`/v1/places/${placeId}/hot`).expect(200);

      const item = await inViewItem(stranger);
      expect(item).toMatchObject({
        coverPhotoId: photoId,
        coverSource: 'trip',
      });
      expect(item.coverThumbUrl).toContain(`photos/${photoId}/thumb.webp`);
      const place = await detail(stranger);
      expect(place.coverPhotoId).toBe(photoId);
      expect(place.photoThumbUrls).toHaveLength(1);

      // Cached for everyone, personalized per viewer.
      expect(await inViewItem(editor)).toMatchObject({
        coverPhotoId: photoId,
        hotByMe: false,
      });

      const popular = await as(stranger)
        .get(`/v1/places/popular?bbox=${bbox}`)
        .expect(200);
      expect(popular.body.items).toEqual([
        expect.objectContaining({ id: placeId, coverPhotoId: photoId }),
      ]);
      const explore = await as(stranger)
        .get(`/v1/explore?kind=spots&lat=${ALBERTINA.lat}&lng=${ALBERTINA.lng}`)
        .expect(200);
      const exploreSpot = (body: { items: { spot: { id: string } }[] }) =>
        body.items.find((item) => item.spot.id === placeId)?.spot;
      expect(exploreSpot(explore.body)).toMatchObject({
        coverPhotoId: photoId,
        coverCardUrl: expect.stringContaining(`photos/${photoId}/card.webp`),
      });
      await app.get(PrismaService).photo.update({
        where: { id: photoId },
        data: { hasCard: false },
      });
      // No card copy yet: the app shows the thumb.
      const older = await as(stranger)
        .get(`/v1/explore?kind=spots&lat=${ALBERTINA.lat}&lng=${ALBERTINA.lng}`)
        .expect(200);
      expect(exploreSpot(older.body)).toMatchObject({
        coverPhotoId: photoId,
        coverCardUrl: null,
      });
      // The map's places don't carry it.
      expect(await inViewItem(stranger)).not.toHaveProperty('coverCardUrl');
    });

    it("keeps the Commons image, with its credit, until one of people's photos has a like", async () => {
      const commons = await app.get(PrismaService).placeImage.create({
        data: {
          placeId,
          origin: 'wikidata_p18',
          commonsTitle: 'File:Albertina Wien.jpg',
          status: 'ready',
          width: 1280,
          height: 853,
          authorText: 'Jane Doe',
          licenseCode: 'cc-by-sa-3.0-at',
          licenseShortName: 'CC BY-SA 3.0 at',
          licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/at',
        },
      });
      // Not ready yet: never shown.
      await app.get(PrismaService).placeImage.create({
        data: { placeId, origin: 'osm_image', commonsTitle: 'File:Other.jpg' },
      });

      expect(await inViewItem(stranger)).toMatchObject({
        coverPhotoId: null,
        coverImageId: commons.id,
        coverSource: 'commons',
        coverThumbUrl: expect.stringContaining(
          `place-images/${commons.id}/thumb.webp`,
        ),
      });
      const before = await detail(stranger);
      expect(before.images).toEqual([
        {
          id: commons.id,
          source: 'commons',
          thumbUrl: expect.stringContaining(
            `place-images/${commons.id}/thumb.webp`,
          ),
          displayUrl: expect.stringContaining(
            `place-images/${commons.id}/display.webp`,
          ),
          width: 1280,
          height: 853,
          thumbCrop: null,
          credit: {
            author: 'Jane Doe',
            title: 'Albertina Wien',
            license: 'CC BY-SA 3.0 at',
            licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/at',
            sourceUrl:
              'https://commons.wikimedia.org/wiki/File:Albertina_Wien.jpg',
          },
          uploader: null,
        },
      ]);

      const photoId = await readyPlacePhoto(app, owner, placeId);
      // A photo nobody liked yet comes after the Commons image.
      expect(await inViewItem(stranger)).toMatchObject({
        coverImageId: commons.id,
        coverSource: 'commons',
      });
      expect((await detail(stranger)).images.map((image) => image.id)).toEqual([
        commons.id,
        photoId,
      ]);

      const [ada] = await people('ada');
      await likePhoto(ada, photoId);
      expect(await inViewItem(stranger)).toMatchObject({
        coverPhotoId: photoId,
        coverImageId: photoId,
        coverSource: 'trip',
      });
      const after = await detail(stranger);
      expect(after.images.map((image) => [image.id, image.source])).toEqual([
        [photoId, 'trip'],
        [commons.id, 'commons'],
      ]);
      expect(after.images[0].credit).toBeNull();
      // People's photos credit their uploader; a Commons image has none.
      expect(after.images[0].uploader).toMatchObject({ id: owner.userId });
      expect(after.images[1].uploader).toBeNull();
    });

    it('picks the most liked public album photo, the first uploaded on a tie, never a trip photo', async () => {
      const [a, b, c] = await people('ada', 'ben', 'cal');
      const tripPhoto = await readyPhoto(app, owner, markerId);
      for (const session of [a, b, c]) await likePhoto(session, tripPhoto);
      const best = await readyPlacePhoto(app, stranger, placeId);
      for (const session of [a, b, c, editor]) await likePhoto(session, best);
      const newer = await readyPlacePhoto(app, editor, placeId);
      for (const session of [a, b, c]) await likePhoto(session, newer);

      const place = await detail(owner);
      expect(place.coverPhotoId).toBe(best);
      expect(place.images.map((image) => [image.id, image.source])).toEqual([
        [best, 'trip'],
        [newer, 'trip'],
      ]);
      expect(place.images[0].uploader).toMatchObject({ id: stranger.userId });
      // A block hides their photo; the next one takes the place's image.
      await as(owner).post(`/v1/users/${stranger.userId}/block`).expect(204);
      const blocked = await detail(owner);
      expect(blocked.coverPhotoId).toBe(newer);
      expect(blocked.images.map((image) => image.id)).toEqual([newer]);
    });

    it('leaves out photos of suspended people', async () => {
      const photoId = await readyPlacePhoto(app, editor, placeId);
      for (const session of await people('ada', 'ben', 'cal'))
        await likePhoto(session, photoId);
      expect((await detail(stranger)).coverPhotoId).toBe(photoId);

      await prisma.user.update({
        where: { id: editor.userId },
        data: { status: 'suspended' },
      });
      expect((await detail(stranger)).coverPhotoId).toBeNull();
    });

    it("leaves out a blocked person's photos for the viewer only", async () => {
      const likers = await people('ada', 'ben', 'cal');
      const photoId = await readyPlacePhoto(app, editor, placeId);
      for (const session of likers) await likePhoto(session, photoId);
      expect((await detail(stranger)).coverPhotoId).toBe(photoId);

      await as(editor).post(`/v1/users/${stranger.userId}/block`).expect(204);
      expect(await detail(stranger)).toMatchObject({
        coverPhotoId: null,
        coverThumbUrl: null,
        photoThumbUrls: [],
      });
      // Others still see it.
      expect((await detail(likers[0])).coverPhotoId).toBe(photoId);
    });
  });

  describe('counters', () => {
    it('rebuilds drifted counters from source rows', async () => {
      await as(stranger).put(`/v1/places/${placeId}/hot`).expect(200);
      await as(stranger)
        .post(`/v1/markers/${markerId}/comments`)
        .send({ body: 'Hi' })
        .expect(201);
      await prisma.marker.update({
        where: { id: markerId },
        data: { commentCount: 9 },
      });
      await prisma.place.update({
        where: { id: placeId },
        data: { popularity: 42 },
      });
      await prisma.trip.update({
        where: { id: trip.id },
        data: { likeCount: 3 },
      });

      const fixed = await new CountersService(
        prisma,
        app.get(PopularityService),
      ).recountAll();
      expect(fixed).toMatchObject({
        'trips.likeCount': 1,
        'markers.commentCount': 1,
        'places.popularity': 1,
      });
      const marker = await prisma.marker.findUniqueOrThrow({
        where: { id: markerId },
      });
      expect(marker).toMatchObject({ commentCount: 1 });
      expect(await popularity()).toBe(1);
      expect(
        (await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } }))
          .likeCount,
      ).toBe(0);
    });
  });
});
