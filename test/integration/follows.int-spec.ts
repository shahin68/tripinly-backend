import type { INestApplication } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import request from 'supertest';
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

interface UserPage {
  items: { id: string; username: string; displayName: string }[];
  nextCursor: string | null;
}

describe('Follows (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let anonymous: ReturnType<typeof api>['anonymous'];
  let ann: Session;
  let bea: Session;
  let cid: Session;

  beforeAll(async () => {
    app = await createTestApp();
    prisma = app.get(PrismaService);
    ({ as, anonymous } = api(app));
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await publishLegalDocuments(app);
    ann = await onboardedUser(app, 'ann');
    bea = await onboardedUser(app, 'bea');
    cid = await onboardedUser(app, 'cid');
  });

  const follow = (from: Session, to: Session) =>
    as(from).put(`/v1/users/${to.userId}/follow`).expect(204);

  const usernames = (page: UserPage) => page.items.map((u) => u.username);

  const list = async (session: Session, path: string): Promise<UserPage> =>
    (await as(session).get(path).expect(200)).body as UserPage;

  it('follows and unfollows idempotently and emits user.followed once', async () => {
    const emit = jest.spyOn(app.get(EventEmitter2), 'emit');
    await follow(ann, bea);
    await follow(ann, bea);
    expect(
      await prisma.follow.count({
        where: { followerId: ann.userId, followeeId: bea.userId },
      }),
    ).toBe(1);
    const followed = emit.mock.calls.filter(
      ([event]) => event === 'user.followed',
    );
    expect(followed).toHaveLength(1);
    expect(followed[0][1]).toMatchObject({
      actorId: ann.userId,
      data: { followeeId: bea.userId },
    });
    emit.mockRestore();

    expect(usernames(await list(ann, '/v1/me/following'))).toEqual(['bea']);
    expect(usernames(await list(bea, '/v1/me/followers'))).toEqual(['ann']);

    // Bea removes Ann as a follower; Ann unfollowing after that changes nothing.
    await as(bea).delete(`/v1/me/followers/${ann.userId}`).expect(204);
    await as(bea).delete(`/v1/me/followers/${ann.userId}`).expect(204);
    expect((await list(bea, '/v1/me/followers')).items).toEqual([]);
    await as(bea).delete(`/v1/me/followers/${bea.userId}`).expect(400);
    await as(ann).delete(`/v1/users/${bea.userId}/follow`).expect(204);
    expect(await prisma.follow.count()).toBe(0);
    expect((await list(ann, '/v1/me/following')).items).toEqual([]);
  });

  it('rejects following yourself, unknown, suspended and malformed ids', async () => {
    const self = await as(ann)
      .put(`/v1/users/${ann.userId}/follow`)
      .expect(400);
    expect(self.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { fields: { id: ['cannotFollowSelf'] } },
    });

    const unknown = await as(ann)
      .put('/v1/users/00000000-0000-4000-8000-000000000000/follow')
      .expect(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');

    await prisma.user.update({
      where: { id: cid.userId },
      data: { status: 'suspended' },
    });
    await as(ann).put(`/v1/users/${cid.userId}/follow`).expect(404);

    const malformed = await as(ann).put('/v1/users/nope/follow').expect(400);
    expect(malformed.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('answers 404 across a block in either direction', async () => {
    await as(ann).post(`/v1/users/${bea.userId}/block`).expect(204);
    const mine = await as(ann).put(`/v1/users/${bea.userId}/follow`);
    expect(mine.status).toBe(404);
    expect(mine.body.error.code).toBe('NOT_FOUND');
    await as(bea).put(`/v1/users/${ann.userId}/follow`).expect(404);
    expect(await prisma.follow.count()).toBe(0);
  });

  it('removes follows both ways when either side blocks', async () => {
    await follow(ann, bea);
    await follow(bea, ann);
    await follow(ann, cid);
    expect(usernames(await list(ann, '/v1/me/friends'))).toEqual(['bea']);

    await as(bea).post(`/v1/users/${ann.userId}/block`).expect(204);
    expect(await prisma.follow.count()).toBe(1);
    expect((await list(ann, '/v1/me/friends')).items).toEqual([]);
    expect(usernames(await list(ann, '/v1/me/following'))).toEqual(['cid']);

    // Unblocking doesn't bring the follows back.
    await as(bea).delete(`/v1/users/${ann.userId}/block`).expect(204);
    expect((await list(ann, '/v1/me/followers')).items).toEqual([]);
  });

  it('lists only mutual follows as friends', async () => {
    await follow(ann, bea);
    await follow(bea, ann);
    await follow(ann, cid); // one way: not a friend
    const friends = await list(ann, '/v1/me/friends');
    expect(friends).toEqual({
      items: [
        {
          id: bea.userId,
          username: 'bea',
          displayName: 'bea',
          avatarPhotoId: null,
          avatarThumbUrl: null,
          trusted: false,
        },
      ],
      nextCursor: null,
    });
    expect((await list(cid, '/v1/me/friends')).items).toEqual([]);
    expect(usernames(await list(cid, '/v1/me/followers'))).toEqual(['ann']);
    expect(usernames(await list(ann, '/v1/me/following')).sort()).toEqual([
      'bea',
      'cid',
    ]);
  });

  it('pages friends by display name and follows by recency', async () => {
    const names = ['dan', 'eve', 'fay', 'gus', 'hal'];
    for (const name of [...names].reverse()) {
      const other = await onboardedUser(app, name);
      await follow(ann, other);
      await follow(other, ann);
    }
    const first = await list(ann, '/v1/me/friends?limit=2');
    expect(usernames(first)).toEqual(['dan', 'eve']);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await list(
      ann,
      `/v1/me/friends?limit=2&cursor=${first.nextCursor}`,
    );
    expect(usernames(second)).toEqual(['fay', 'gus']);
    const third = await list(
      ann,
      `/v1/me/friends?limit=2&cursor=${second.nextCursor}`,
    );
    expect(third).toMatchObject({ nextCursor: null });
    expect(usernames(third)).toEqual(['hal']);

    // Following: most recently followed first (hal was followed first).
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: UserPage = await list(
        ann,
        `/v1/me/following?limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      seen.push(...usernames(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['dan', 'eve', 'fay', 'gus', 'hal']);

    await as(ann).get('/v1/me/friends?cursor=nope').expect(400);
    await as(ann).get('/v1/me/followers?limit=51').expect(400);
  });

  it('shows follow state and counts on the public profile', async () => {
    await follow(ann, bea);
    await follow(bea, ann);
    await follow(cid, bea);

    const profile = await as(ann).get('/v1/users/bea').expect(200);
    expect(profile.body).toMatchObject({
      user: { username: 'bea' },
      followerCount: 2,
      followingCount: 1,
      friendCount: 1,
      isFollowing: true,
      followsMe: true,
      isFriend: true,
    });

    const forCid = await as(cid).get('/v1/users/ann').expect(200);
    expect(forCid.body).toMatchObject({
      followerCount: 1,
      followingCount: 1,
      isFollowing: false,
      followsMe: false,
      isFriend: false,
    });

    // Counts leave out people with a block with the viewer.
    await as(cid).post(`/v1/users/${ann.userId}/block`).expect(204);
    const blockedView = await as(cid).get('/v1/users/bea').expect(200);
    expect(blockedView.body).toMatchObject({
      followerCount: 1,
      friendCount: 0,
      isFollowing: true,
      isFriend: false,
    });

    const own = await as(bea).get('/v1/users/bea').expect(200);
    expect(own.body).toMatchObject({
      isFollowing: false,
      followsMe: false,
      isFriend: false,
    });
  });

  it('needs a signed-in, onboarded user', async () => {
    for (const path of [
      '/v1/me/friends',
      '/v1/me/following',
      '/v1/me/followers',
    ]) {
      await anonymous.get(path).expect(401);
    }
    await request(app.getHttpServer())
      .put(`/v1/users/${bea.userId}/follow`)
      .expect(401);

    const newcomer = await devSignIn(app, 'newcomer');
    const blocked = await as(newcomer)
      .put(`/v1/users/${bea.userId}/follow`)
      .expect(403);
    expect(blocked.body.error.code).toBe('ONBOARDING_INCOMPLETE');
    const friends = await as(newcomer).get('/v1/me/friends').expect(403);
    expect(friends.body.error.code).toBe('ONBOARDING_INCOMPLETE');
  });

  describe('GET /v1/users/search (people)', () => {
    interface PeoplePage {
      items: {
        username: string;
        isFriend: boolean;
        isFollowing: boolean;
        followsMe: boolean;
      }[];
      total: number;
      nextCursor: string | null;
    }
    const VIENNA = { lat: 48.205, lng: 16.37 };
    const people = async (session: Session, query: string) =>
      (await as(session).get(`/v1/users/search${query}`).expect(200))
        .body as PeoplePage;

    let dan: Session;
    let eve: Session;
    let fay: Session;

    beforeEach(async () => {
      dan = await onboardedUser(app, 'dan');
      eve = await onboardedUser(app, 'eve');
      fay = await onboardedUser(app, 'fay');
      // Bea is Ann's friend, Cid follows Ann, Eve has a follower, Dan has a public trip in Vienna.
      await follow(ann, bea);
      await follow(bea, ann);
      await follow(cid, ann);
      await follow(bea, eve);
      const trip = (
        await as(dan)
          .post('/v1/trips')
          .send({
            title: 'Vienna',
            startDate: '2026-10-09',
            endDate: '2026-10-09',
            visibility: 'public',
          })
          .expect(201)
      ).body as TripBody;
      await as(dan)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Flat', location: { lat: 48.206, lng: 16.371 } })
        .expect(201);
    });

    it('shows the trust star only on the people who have it', async () => {
      // A raw query that left trustedAt out once gave everyone the star (Shahin, 2026-12-13).
      await prisma.user.update({
        where: { username: 'eve' },
        data: { trustedAt: new Date() },
      });
      const found = await people(ann, '');
      const starred = (
        found.items as unknown as { username: string; trusted: boolean }[]
      )
        .filter((p) => p.trusted)
        .map((p) => p.username);
      expect(starred).toEqual(['eve']);
    });

    it('ranks friends, follows, people around the point, then the most followed', async () => {
      const near = await people(ann, `?lat=${VIENNA.lat}&lng=${VIENNA.lng}`);
      expect(near.items.map((p) => p.username)).toEqual([
        'bea',
        'cid',
        'dan',
        'eve',
        'fay',
      ]);
      expect(near.total).toBe(5);
      expect(near.items[0]).toMatchObject({
        isFriend: true,
        isFollowing: true,
        followsMe: true,
      });
      // Cid follows Ann, so a follow back from Ann makes them friends.
      expect(near.items[1]).toMatchObject({
        isFriend: false,
        isFollowing: false,
        followsMe: true,
      });
      expect(near.items[2]).toMatchObject({ followsMe: false });

      // Without a point Dan is just one more person: Eve's follower ranks her first.
      const anywhere = await people(ann, '');
      expect(anywhere.items.map((p) => p.username)).toEqual([
        'bea',
        'cid',
        'eve',
        'dan',
        'fay',
      ]);

      // Ann follows Fay: a follow either way ranks with Cid, the more followed first.
      await follow(ann, fay);
      const after = await people(ann, '');
      expect(after.items.map((p) => p.username)).toEqual([
        'bea',
        'fay',
        'cid',
        'eve',
        'dan',
      ]);
      expect(after.items[1]).toMatchObject({
        isFriend: false,
        isFollowing: true,
        followsMe: false,
      });
    });

    it('pages by cursor, filters by prefix and leaves out blocks', async () => {
      const first = await people(ann, '?limit=2');
      expect(first.items.map((p) => p.username)).toEqual(['bea', 'cid']);
      const second = await people(
        ann,
        `?limit=2&cursor=${first.nextCursor ?? ''}`,
      );
      expect(second.items.map((p) => p.username)).toEqual(['eve', 'dan']);
      const last = await people(
        ann,
        `?limit=2&cursor=${second.nextCursor ?? ''}`,
      );
      expect(last.items.map((p) => p.username)).toEqual(['fay']);
      expect(last.nextCursor).toBeNull();
      expect(last.total).toBe(5);

      const eves = await people(ann, '?q=EV');
      expect(eves.items.map((p) => p.username)).toEqual(['eve']);
      expect(eves.total).toBe(1);

      await as(fay).post(`/v1/users/${ann.userId}/block`).expect(204);
      const unblocked = await people(ann, '');
      expect(unblocked.items.map((p) => p.username)).not.toContain('fay');
      expect(unblocked.total).toBe(4);
      expect(
        (await people(fay, '')).items.map((p) => p.username),
      ).not.toContain('ann');
    });

    it('rejects a bad cursor, a one-letter query and half a point', async () => {
      const cursor = await as(ann)
        .get('/v1/users/search?cursor=nope')
        .expect(400);
      expect(cursor.body.error.details.fields).toEqual({
        cursor: ['invalidCursor'],
      });
      await as(ann).get('/v1/users/search?q=e').expect(400);
      await as(ann).get('/v1/users/search?lat=48.2').expect(400);
      await anonymous.get('/v1/users/search').expect(401);
    });
  });
});
