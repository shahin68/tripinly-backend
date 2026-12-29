import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { REDIS } from '../../src/common/redis/redis.module';
import { PhotonClient } from '../../src/modules/places/photon.client';
import { PLACE_AREAS_QUEUE } from '../../src/modules/places/place-areas.queue';
import { PlaceAreasService } from '../../src/modules/places/place-areas.service';
import { IN_VIEW_CACHE_VERSION_KEY } from '../../src/modules/places/places-cache';
import {
  oldEnough,
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { startPhotonStub, type PhotonStub } from '../utils/photon-stub';
import { insertPlace } from '../utils/places';
import { eventually } from '../utils/realtime';

/** A zoom-15 view of Vienna's centre. */
const VIEW = '16.36,48.20,16.38,48.21';
const CENTRE = { lat: 48.205, lng: 16.37 };

interface PlaceBody {
  id: string;
  name: string;
  category: string;
  isPindover: boolean;
  hotCount: number;
  distanceMeters?: number;
}

describe('Places: in-view, search, nearby, popular (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let photon: PhotonStub;
  let alice: Session;
  let bob: Session;

  beforeAll(async () => {
    photon = await startPhotonStub();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    as = api(app).as;
  });

  afterAll(async () => {
    await app.close();
    await photon.close();
  });

  beforeEach(async () => {
    await resetState(app);
    await publishLegalDocuments(app);
    alice = await onboardedUser(app, 'alice');
    bob = await onboardedUser(app, 'bob');
    photon.features = [];
    photon.mode = 'ok';
    photon.requests = [];
  });

  const createTrip = async (session: Session, visibility = 'private') =>
    (
      await as(session)
        .post('/v1/trips')
        .send({
          title: 'Vienna',
          startDate: '2026-10-09',
          endDate: '2026-10-09',
          visibility,
        })
        .expect(201)
    ).body as TripBody;

  const names = (items: PlaceBody[]) => items.map((item) => item.name);

  describe("saving each place's country, region and city (Explore's picked place)", () => {
    const vienna = {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [16.3725, 48.2083] },
      properties: {
        type: 'house',
        city: 'Wien',
        state: 'Wien',
        countrycode: 'AT',
      },
    };

    it('backfills user places, flamed places and places with a stop, once each; a failed lookup is skipped and tried again next time', async () => {
      const areas = new PlaceAreasService(prisma, app.get(PhotonClient));
      const spot = await insertPlace(app, {
        name: 'Bench',
        ...CENTRE,
        source: 'user',
      });
      const flamed = await insertPlace(app, {
        name: 'Café',
        ...CENTRE,
        popularity: 2,
      });
      const stopped = await insertPlace(app, { name: 'Museum', ...CENTRE });
      const quiet = await insertPlace(app, { name: 'Unseen', ...CENTRE });
      const trip = await createTrip(alice);
      await as(alice)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ placeId: stopped })
        .expect(201);

      // A few failed lookups: each place is skipped and the run still ends.
      photon.mode = 'error';
      expect(await areas.backfill(0)).toEqual({ filled: 0, skipped: 3 });
      // Failing every time in a row: Photon looks down, the job fails (and BullMQ tries again).
      await expect(areas.backfill(0, 2)).rejects.toThrow(
        /Photon failed 2 times in a row/,
      );

      photon.mode = 'ok';
      photon.features = [vienna];
      expect(await areas.backfill(0)).toEqual({ filled: 3, skipped: 0 });
      const saved = await prisma.place.findMany({
        where: { id: { in: [spot, flamed, stopped, quiet] } },
        select: { name: true, countryCode: true, region: true, city: true },
        orderBy: { name: 'asc' },
      });
      expect(saved).toEqual([
        { name: 'Bench', countryCode: 'AT', region: 'Wien', city: 'Wien' },
        { name: 'Café', countryCode: 'AT', region: 'Wien', city: 'Wien' },
        { name: 'Museum', countryCode: 'AT', region: 'Wien', city: 'Wien' },
        // Explore never shows it: no lookup.
        { name: 'Unseen', countryCode: null, region: null, city: null },
      ]);
      // In local spelling: no language asked.
      expect(photon.requests.at(-1)?.get('lang')).toBeNull();

      // Looked up once: the next deploy's backfill and a single fill have nothing to do.
      photon.requests = [];
      expect(await areas.backfill(0)).toEqual({ filled: 0, skipped: 0 });
      expect(await areas.fillPlace(stopped)).toBe(false);
      expect(photon.requests).toEqual([]);
    });

    it('queues the lookup of a place that just got a stop or a flame, only while it has no country', async () => {
      const queue = app.get<Queue>(getQueueToken(PLACE_AREAS_QUEUE));
      const stopped = await insertPlace(app, { name: 'Gallery', ...CENTRE });
      const flamed = await insertPlace(app, { name: 'Bakery', ...CENTRE });
      const known = await insertPlace(app, { name: 'Tower', ...CENTRE });
      await prisma.place.update({
        where: { id: known },
        data: { countryCode: 'AT' },
      });
      const trip = await createTrip(alice);
      for (const placeId of [stopped, known]) {
        await as(alice)
          .post(`/v1/days/${trip.days[0].id}/markers`)
          .send({ placeId })
          .expect(201);
      }
      await as(bob).put(`/v1/places/${flamed}/hot`).expect(200);

      // Listeners run after the answer.
      const queued = (placeId: string) =>
        eventually(() => queue.getJob(`fill-place-${placeId}`));
      expect((await queued(stopped)).data).toEqual({ placeId: stopped });
      expect((await queued(flamed)).data).toEqual({ placeId: flamed });
      expect(await queue.getJob(`fill-place-${known}`)).toBeUndefined();
    });

    it('marks a place Photon names no country for (out at sea) as looked up', async () => {
      const areas = new PlaceAreasService(prisma, app.get(PhotonClient));
      const boat = await insertPlace(app, {
        name: 'Boat',
        ...CENTRE,
        source: 'user',
      });
      photon.features = [];
      expect(await areas.fillPlace(boat)).toBe(true);
      expect(
        await prisma.place.findUnique({
          where: { id: boat },
          select: { countryCode: true },
        }),
      ).toEqual({ countryCode: '' });
    });
  });

  describe('GET /v1/places/tiles', () => {
    // Zoom-13 squares are 360 / 2^13 ≈ 0.0439° a side; these two sit on top of each other in Vienna.
    const SOUTH = '13/372/1096';
    const NORTH = '13/372/1097';

    it('returns for each square what in-view returns for it, in one request', async () => {
      await insertPlace(app, { name: 'South', lat: 48.2, lng: 16.37 });
      await insertPlace(app, { name: 'North', lat: 48.21, lng: 16.37 });

      const { body } = await as(alice)
        .get(`/v1/places/tiles?tiles=${SOUTH},${NORTH}&zoom=15`)
        .expect(200);

      expect(body.tiles.map((tile: { tile: string }) => tile.tile)).toEqual([
        SOUTH,
        NORTH,
      ]);
      expect(names(body.tiles[0].places)).toEqual(['South']);
      expect(names(body.tiles[1].places)).toEqual(['North']);
      expect(body.attribution).toBe('© OpenStreetMap contributors');

      const side = 360 / 2 ** 13;
      const south = await as(alice)
        .get(
          `/v1/places/in-view?bbox=${372 * side},${1096 * side},${373 * side},${1097 * side}&zoom=15`,
        )
        .expect(200);
      expect(body.tiles[0].places).toEqual(south.body.places);
    });

    it('with q, lists only places named so, at any zoom, hot first', async () => {
      await insertPlace(app, {
        name: 'KFC',
        lat: 48.2,
        lng: 16.37,
        category: 'fast_food',
      });
      await insertPlace(app, {
        name: 'KFC',
        lat: 48.201,
        lng: 16.371,
        category: 'fast_food',
        popularity: 2,
      });
      await insertPlace(app, { name: 'Café Sacher', lat: 48.202, lng: 16.372 });
      // A look-alike name isn't a match (Shahin, 2026-11-20).
      await insertPlace(app, { name: 'KFF Kebab', lat: 48.2015, lng: 16.3715 });
      await insertPlace(app, {
        name: 'KFC Home',
        lat: 48.203,
        lng: 16.373,
        source: 'user',
      });

      const { body } = await as(alice)
        .get(`/v1/places/tiles?tiles=${SOUTH}&zoom=11&q=kfc&categories=cafe`)
        .expect(200);
      expect(
        body.tiles[0].places.map(
          (place: { hotCount: number }) => place.hotCount,
        ),
      ).toEqual([2, 0]);
      expect(names(body.tiles[0].places)).toEqual(['KFC', 'KFC']);
      expect(body.tiles[0].clusters).toEqual([]);

      const short = await as(alice)
        .get(`/v1/places/tiles?tiles=${SOUTH}&zoom=11&q=k`)
        .expect(400);
      expect(short.body.error.details.fields).toEqual({ q: ['isLength'] });
    });

    it('on a trip map lists only OSM places and hot spots, on Spotlight every listed spot, by name too', async () => {
      const spot = (name: string, mapState: 'spark' | 'hot' | 'public') =>
        insertPlace(app, {
          name,
          lat: 48.2,
          lng:
            16.37 +
            (mapState === 'spark' ? 0 : mapState === 'hot' ? 0.001 : 0.002),
          source: 'user',
          mapState,
          popularity: mapState === 'hot' ? 9 : 0,
          createdById: bob.userId,
        });
      await spot('Bench new', 'spark');
      await spot('Bench hot', 'hot');
      await spot('Bench approved', 'public');
      await insertPlace(app, { name: 'Bench OSM', lat: 48.2, lng: 16.373 });

      const shown = async (query: string) =>
        names(
          (
            await as(alice)
              .get(`/v1/places/tiles?tiles=${SOUTH}&zoom=15${query}`)
              .expect(200)
          ).body.tiles[0].places,
        ).sort();
      expect(await shown('')).toEqual(['Bench OSM', 'Bench hot']);
      expect(await shown('&map=trip&q=bench')).toEqual([
        'Bench OSM',
        'Bench hot',
      ]);
      expect(await shown('&map=spotlight')).toEqual([
        'Bench OSM',
        'Bench approved',
        'Bench hot',
        'Bench new',
      ]);
      expect(await shown('&map=spotlight&q=bench')).toHaveLength(4);
      await as(alice)
        .get(`/v1/places/tiles?tiles=${SOUTH}&zoom=15&map=world`)
        .expect(400);
    });

    it('rejects malformed squares, too many, and squares too large for the zoom', async () => {
      const malformed = await as(alice)
        .get('/v1/places/tiles?tiles=abc&zoom=15')
        .expect(400);
      expect(malformed.body.error.details.fields).toEqual({
        tiles: ['matches'],
      });

      const many = Array.from({ length: 17 }, (_, i) => `13/${i}/1096`).join(
        ',',
      );
      await as(alice).get(`/v1/places/tiles?tiles=${many}&zoom=15`).expect(400);

      const outside = await as(alice)
        .get('/v1/places/tiles?tiles=13/5000/1096&zoom=15')
        .expect(400);
      expect(outside.body.error.details.fields).toEqual({
        tiles: ['invalidTiles'],
      });

      const large = await as(alice)
        .get('/v1/places/tiles?tiles=10/46/137&zoom=15')
        .expect(400);
      expect(large.body.error.code).toBe('BBOX_TOO_LARGE');
    });
  });

  describe('GET /v1/places/in-view', () => {
    it('lists Pindover places by popularity, then OSM places, never unliked user places', async () => {
      await insertPlace(app, {
        name: 'Liked a little',
        lat: 48.205,
        lng: 16.37,
        popularity: 2,
      });
      await insertPlace(app, {
        name: 'Liked a lot',
        lat: 48.206,
        lng: 16.371,
        popularity: 9,
      });
      await insertPlace(app, { name: 'OSM sight', lat: 48.204, lng: 16.372 });
      await insertPlace(app, {
        name: 'Private custom pin',
        lat: 48.2051,
        lng: 16.3701,
        source: 'user',
      });
      await insertPlace(app, {
        name: 'Gone from OSM',
        lat: 48.2052,
        lng: 16.3702,
        isActive: false,
      });
      await insertPlace(app, { name: 'Outside', lat: 48.3, lng: 16.5 });

      const { body } = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(200);

      expect(names(body.places)).toEqual([
        'Liked a lot',
        'Liked a little',
        'OSM sight',
      ]);
      expect(body.places[0]).toEqual({
        id: expect.any(String),
        name: 'Liked a lot',
        category: 'attraction',
        location: { lat: 48.206, lng: 16.371 },
        isPindover: true,
        hotCount: 9,
        prominence: 0,
        coverPhotoId: null,
        coverImageId: null,
        coverSource: null,
        coverThumbUrl: null,
        hotByMe: false,
        showsHot: true,
        canMarkHot: true,
        isMine: false,
        isNew: false,
        brand: null,
      });
      expect(body.places[2].isPindover).toBe(false);
      expect(body.clusters).toEqual([]);
      expect(body.attribution).toBe('© OpenStreetMap contributors');
    });

    it('marks my own spots as mine, only for me', async () => {
      await insertPlace(app, {
        name: 'Alice spot',
        lat: 48.206,
        lng: 16.371,
        source: 'user',
        popularity: 9,
        mapState: 'hot',
        createdById: alice.userId,
      });
      await insertPlace(app, { name: 'OSM sight', lat: 48.204, lng: 16.372 });

      const mine = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(200);
      expect(
        mine.body.places.map((p: PlaceBody & { isMine: boolean }) => [
          p.name,
          p.isMine,
        ]),
      ).toEqual([
        ['Alice spot', true],
        ['OSM sight', false],
      ]);
      // The cache is shared: the second viewer gets the same places, none of them theirs.
      const theirs = await as(bob)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(200);
      expect(
        theirs.body.places.map(
          (p: PlaceBody & { isMine: boolean }) => p.isMine,
        ),
      ).toEqual([false, false]);
    });

    it('filters by category and localizes names', async () => {
      await insertPlace(app, {
        name: 'Kunsthistorisches Museum',
        names: { 'name:hu': 'Szépművészeti Múzeum Bécs' },
        category: 'museum',
        lat: 48.2037,
        lng: 16.3618,
      });
      await insertPlace(app, {
        name: 'Café',
        category: 'cafe',
        lat: 48.205,
        lng: 16.37,
      });

      const { body } = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15&categories=museum,park`)
        .set('Accept-Language', 'hu-HU')
        .expect(200);

      expect(names(body.places)).toEqual(['Szépművészeti Múzeum Bécs']);
    });

    it('spreads OSM places over the view, sights first', async () => {
      // A cluster of cafés in the south-west corner and one museum in the north-east.
      for (let i = 0; i < 12; i++) {
        await insertPlace(app, {
          name: `Café ${i}`,
          category: 'cafe',
          lat: 48.2005 + i * 0.0001,
          lng: 16.3605,
        });
      }
      await insertPlace(app, {
        name: 'Museum',
        category: 'museum',
        lat: 48.2095,
        lng: 16.3795,
      });
      await insertPlace(app, {
        name: 'Café NE',
        category: 'cafe',
        lat: 48.2094,
        lng: 16.3794,
      });

      const { body } = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15&limit=10`)
        .expect(200);

      expect(body.places).toHaveLength(10);
      // Round-robin over cells: the museum and one café per occupied cell come first.
      expect(names(body.places).slice(0, 2)).toEqual(
        expect.arrayContaining(['Museum']),
      );
      expect(names(body.places)).toContain('Café NE');
    });

    it('keeps the same picks when the view moves a little', async () => {
      for (let i = 0; i < 30; i++) {
        await insertPlace(app, {
          name: `Café ${i}`,
          category: 'cafe',
          lat: 48.2005 + (i % 6) * 0.0015,
          lng: 16.3605 + Math.floor(i / 6) * 0.003,
        });
      }
      const picks = async (bbox: string) => {
        const { body } = await as(alice)
          .get(`/v1/places/in-view?bbox=${bbox}&zoom=15&limit=10`)
          .expect(200);
        return body.places as { name: string; location: { lng: number } }[];
      };

      const before = await picks(VIEW);
      // Half a tile east: the two western columns of cafés leave the view.
      const after = new Set(
        (await picks('16.366,48.20,16.386,48.21')).map((p) => p.name),
      );
      const stillInView = before.filter((p) => p.location.lng >= 16.366);
      expect(stillInView.length).toBeGreaterThan(0);
      // Every pick still in view stays picked.
      expect(
        stillInView.map((p) => p.name).filter((n) => !after.has(n)),
      ).toEqual([]);
    });

    it('picks the best-known OSM place first', async () => {
      await insertPlace(app, {
        name: 'Corner café',
        category: 'cafe',
        lat: 48.2051,
        lng: 16.3701,
      });
      await insertPlace(app, {
        name: 'Café Sacher',
        category: 'cafe',
        lat: 48.2052,
        lng: 16.3702,
        prominence: 70,
      });

      const { body } = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(200);

      expect(names(body.places)).toEqual(['Café Sacher', 'Corner café']);
    });

    it('ranks hot places by flames from APP_PLACE_RANK_MIN_HOT_COUNT on, then flamed places, then by prominence', async () => {
      const at = (
        lat: number,
        name: string,
        popularity: number,
        prominence = 0,
      ) =>
        insertPlace(app, { name, lat, lng: 16.3701, popularity, prominence });
      await at(48.2051, 'Liked twice', 6);
      await at(48.2052, 'Liked once', 5);
      await at(48.2053, 'Stephansdom', 0, 90);
      const inView = async () =>
        names(
          (
            await as(alice)
              .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
              .expect(200)
          ).body.places,
        );

      expect(await inView()).toEqual([
        'Liked twice',
        'Liked once',
        'Stephansdom',
      ]);

      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'APP_PLACE_RANK_MIN_HOT_COUNT'
            ? 6
            : get(key, options as never),
        );
      try {
        await app.get<Redis>(REDIS).incr(IN_VIEW_CACHE_VERSION_KEY);
        // Below the bar it is a flamed OSM place: after hot spots, before the rest (Shahin, 2026-11-29).
        expect(await inView()).toEqual([
          'Liked twice',
          'Liked once',
          'Stephansdom',
        ]);
      } finally {
        jest.restoreAllMocks();
      }
    });

    it('keeps a well-known place at every closer zoom, with its prominence', async () => {
      const famous: string[] = [];
      for (let i = 0; i < 10; i++) {
        famous.push(`Famous ${i}`);
        await insertPlace(app, {
          name: `Famous ${i}`,
          lat: 48.2051 + i * 0.0001,
          lng: 16.3701,
          prominence: 90 - i,
        });
      }
      // Lesser sights, each in its own cell of the street-level spread.
      for (const [lat, lng] of [
        [48.201, 16.362],
        [48.203, 16.366],
        [48.207, 16.374],
        [48.209, 16.378],
      ]) {
        await insertPlace(app, { name: `Sight ${lat}`, lat, lng });
      }
      const at = async (zoom: number) =>
        (
          await as(alice)
            .get(`/v1/places/in-view?bbox=${VIEW}&zoom=${zoom}&limit=10`)
            .expect(200)
        ).body.places as (PlaceBody & { prominence: number })[];

      const city = await at(12);
      const street = await at(15);

      expect(names(city)).toEqual(famous);
      expect(names(street)).toEqual(famous);
      expect(street[0].prominence).toBe(90);
    });

    it('fills the map with well-known OSM places below zoom 14 while hot spots are few', async () => {
      await insertPlace(app, {
        name: 'Stephansdom',
        lat: 48.2085,
        lng: 16.3731,
        tags: { wikidata: 'Q167592' },
        prominence: 84,
      });
      // A Wikidata entry alone isn't fame: every listed monument has one.
      await insertPlace(app, {
        name: 'Listed doorway',
        category: 'historic',
        lat: 48.2087,
        lng: 16.3735,
        tags: { wikidata: 'Q99999999' },
        prominence: 12,
      });
      await insertPlace(app, {
        name: 'Corner café',
        category: 'cafe',
        lat: 48.209,
        lng: 16.374,
      });
      await insertPlace(app, {
        name: 'Hot spot',
        lat: 48.21,
        lng: 16.37,
        popularity: 5,
      });
      const bbox = '16.1,48.1,16.6,48.4';

      const zoomedOut = await as(alice)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=11`)
        .expect(200);
      expect(names(zoomedOut.body.places)).toEqual(['Hot spot', 'Stephansdom']);

      const farOut = await as(alice)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=9`)
        .expect(200);
      expect(names(farOut.body.places)).toEqual(['Hot spot']);
    });

    it('tops up a picked category with its lower-ranked places when zoomed out, and leaves the map without a category exactly as it was', async () => {
      await insertPlace(app, {
        name: 'Stephansdom',
        category: 'historic',
        lat: 48.2085,
        lng: 16.3731,
        prominence: 95,
      });
      for (let i = 0; i < 12; i++) {
        await insertPlace(app, {
          name: `Pharmacy ${i}`,
          category: 'pharmacy',
          lat: 48.12 + i * 0.02,
          lng: 16.15 + i * 0.035,
          prominence: 10 + i,
        });
      }
      await insertPlace(app, {
        name: 'Famous pharmacy',
        category: 'pharmacy',
        lat: 48.21,
        lng: 16.37,
        prominence: 70,
      });
      const bbox = '16.1,48.1,16.6,48.4';
      const get = (query: string) =>
        as(alice).get(`/v1/places/in-view?bbox=${bbox}&${query}`).expect(200);

      // Guard: without a category only the well-known places show below zoom 14, as before.
      const plain = await get('zoom=11');
      expect(names(plain.body.places)).toEqual([
        'Stephansdom',
        'Famous pharmacy',
      ]);

      // A picked category: the well-known one first, then the rest of its places.
      const picked = await get('zoom=11&categories=pharmacy');
      expect(names(picked.body.places)[0]).toBe('Famous pharmacy');
      expect(picked.body.places).toHaveLength(13);

      // Never past the request's limit.
      const capped = await get('zoom=11&categories=pharmacy&limit=10');
      expect(names(capped.body.places)[0]).toBe('Famous pharmacy');
      expect(capped.body.places).toHaveLength(10);

      // Below zoom 10 no OSM places, filter or not.
      const farOut = await get('zoom=9&categories=pharmacy');
      expect(farOut.body.places).toEqual([]);

      // Clearing the filter gives the same map as before it was picked.
      const cleared = await get('zoom=11');
      expect(cleared.body).toEqual(plain.body);
    });

    it('shows fuel, money, toilets and rental from OpenStreetMap only while their filter is on', async () => {
      await insertPlace(app, {
        name: 'Café Central',
        category: 'cafe',
        lat: 48.2104,
        lng: 16.3655,
      });
      await insertPlace(app, {
        name: 'Toilets',
        names: { 'name:de': 'Toiletten' },
        category: 'toilets',
        lat: 48.2106,
        lng: 16.3657,
      });
      await insertPlace(app, {
        name: 'Erste Bank',
        category: 'money',
        lat: 48.2102,
        lng: 16.3653,
        prominence: 40,
      });
      const get = (query: string) =>
        as(alice)
          .get(
            `/v1/places/in-view?bbox=16.36,48.205,16.37,48.215&zoom=16${query}`,
          )
          .expect(200);

      // The map without a filter stays as it was.
      expect(names((await get('')).body.places)).toEqual(['Café Central']);
      // A nameless one goes by what it is, in the asked language.
      const toilets = await get('&categories=toilets').set(
        'Accept-Language',
        'de',
      );
      expect(toilets.body.places).toEqual([
        expect.objectContaining({ name: 'Toiletten', category: 'toilets' }),
      ]);
      expect(
        names((await get('&categories=money,cafe')).body.places).sort(),
      ).toEqual(['Café Central', 'Erste Bank']);
    });

    it('shows only Pindover places below zoom 14, clustered when over the limit', async () => {
      for (let i = 0; i < 8; i++) {
        await insertPlace(app, {
          name: `West ${i}`,
          lat: 48.2 + i * 0.001,
          lng: 16.3,
          popularity: 5,
        });
        await insertPlace(app, {
          name: `East ${i}`,
          lat: 48.2 + i * 0.001,
          lng: 16.45,
          popularity: 5,
        });
      }
      await insertPlace(app, {
        name: 'Lonely',
        lat: 48.15,
        lng: 16.2,
        popularity: 9,
      });
      await insertPlace(app, { name: 'OSM only', lat: 48.201, lng: 16.301 });
      const bbox = '16.1,48.1,16.6,48.4';

      const few = await as(alice)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=11&limit=50`)
        .expect(200);
      expect(few.body.places).toHaveLength(17);
      expect(names(few.body.places)).not.toContain('OSM only');
      expect(few.body.clusters).toEqual([]);

      const clustered = await as(alice)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=11&limit=10`)
        .expect(200);
      expect(names(clustered.body.places)).toEqual(['Lonely']);
      expect(clustered.body.clusters).toHaveLength(2);
      expect(
        clustered.body.clusters.map((c: { count: number }) => c.count),
      ).toEqual([8, 8]);
      expect(clustered.body.clusters[0].location).toEqual({
        lat: expect.any(Number),
        lng: expect.any(Number),
      });
    });

    it('gives new spots at most a third of the pins below zoom 14, all at street level, and fills with public spots by flames', async () => {
      const spot = (
        name: string,
        mapState: 'spark' | 'hot' | 'public' | 'private',
        popularity: number,
        lng: number,
      ) =>
        insertPlace(app, {
          name,
          lat: 48.205,
          lng,
          source: 'user',
          mapState,
          popularity,
          createdById: alice.userId,
        });
      for (let i = 0; i < 5; i++) {
        await spot(`New ${i}`, 'spark', i, 16.371 + i * 0.001);
      }
      await spot('Hot', 'hot', 9, 16.377);
      await spot('Flamed public', 'public', 2, 16.378);
      await spot('Quiet public', 'public', 0, 16.379);
      await spot('Secret', 'private', 7, 16.38);
      await insertPlace(app, {
        name: 'Stephansdom',
        lat: 48.2085,
        lng: 16.3735,
        prominence: 90,
      });
      const bbox = '16.36,48.19,16.40,48.22';

      // limit 10, APP_MAP_NEW_SPOT_SHARE 33: three new spots, the most flamed (Shahin, 2026-12-04).
      const overview = await as(bob)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=11&limit=10&map=spotlight`)
        .expect(200);
      expect(names(overview.body.places)).toEqual([
        'Hot',
        'New 4',
        'New 3',
        'New 2',
        'Flamed public',
        'Stephansdom',
        'Quiet public',
      ]);

      // Zooming in opens the cap: every new spot in view.
      const street = await as(bob)
        .get(`/v1/places/in-view?bbox=${bbox}&zoom=15&limit=10&map=spotlight`)
        .expect(200);
      const shown = names(street.body.places);
      expect(shown.slice(0, 7)).toEqual([
        'Hot',
        'New 4',
        'New 3',
        'New 2',
        'New 1',
        'New 0',
        'Flamed public',
      ]);
      expect(shown).toEqual(
        expect.arrayContaining(['Stephansdom', 'Quiet public']),
      );
      expect(shown).not.toContain('Secret');

      // A trip map shows only places people can rely on (Two worlds, 2026-12-13): OSM places and hot spots.
      for (const zoom of [11, 15]) {
        const trip = await as(bob)
          .get(`/v1/places/in-view?bbox=${bbox}&zoom=${zoom}&limit=10`)
          .expect(200);
        expect(names(trip.body.places)).toEqual(['Hot', 'Stephansdom']);
      }
    });

    it('rejects a bbox too large for the zoom, and malformed ones', async () => {
      const large = await as(alice)
        .get('/v1/places/in-view?bbox=16.0,48.0,16.5,48.3&zoom=15')
        .expect(400);
      expect(large.body.error.code).toBe('BBOX_TOO_LARGE');
      expect(large.body.error.details.maxSpanDegrees).toBeCloseTo(0.0879, 3);

      const inverted = await as(alice)
        .get('/v1/places/in-view?bbox=16.38,48.20,16.36,48.21&zoom=15')
        .expect(400);
      expect(inverted.body.error.details.fields).toEqual({
        bbox: ['invalidBbox'],
      });

      const malformed = await as(alice)
        .get('/v1/places/in-view?bbox=abc&zoom=99&categories=shops')
        .expect(400);
      expect(Object.keys(malformed.body.error.details.fields).sort()).toEqual([
        'bbox',
        'categories',
        'zoom',
      ]);
    });

    it('caches results until the next import bumps the version', async () => {
      await insertPlace(app, { name: 'First', lat: 48.205, lng: 16.37 });
      const url = `/v1/places/in-view?bbox=${VIEW}&zoom=15`;
      await as(alice).get(url).expect(200);
      await insertPlace(app, { name: 'Second', lat: 48.2055, lng: 16.3705 });

      const cached = await as(bob).get(url).expect(200);
      expect(names(cached.body.places)).toEqual(['First']);

      await app.get<Redis>(REDIS).incr(IN_VIEW_CACHE_VERSION_KEY);
      const fresh = await as(bob).get(url).expect(200);
      expect(names(fresh.body.places).sort()).toEqual(['First', 'Second']);
    });

    it('requires sign-in', async () => {
      await api(app)
        .anonymous.get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(401);
    });
  });

  describe('GET /v1/me/spots/in-view', () => {
    it('shows me every spot of mine in the view, private ones too, and nobody else’s', async () => {
      const mine = async (
        name: string,
        mapState: 'spark' | 'public' | 'private' | 'hidden',
        lng = 16.37,
      ) =>
        insertPlace(app, {
          name,
          lat: 48.205,
          lng,
          source: 'user',
          mapState,
          createdById: alice.userId,
        });
      await mine('Fresh', 'spark');
      await mine('Settled', 'public');
      await mine('Secret', 'private');
      await mine('Hidden', 'hidden');
      await mine('Far away', 'public', 17.5);
      await insertPlace(app, {
        name: 'Bob’s',
        lat: 48.205,
        lng: 16.371,
        source: 'user',
        mapState: 'spark',
        createdById: bob.userId,
      });
      await insertPlace(app, { name: 'OSM', lat: 48.205, lng: 16.372 });
      const url = `/v1/me/spots/in-view?bbox=${VIEW}`;

      const { body } = await as(alice).get(url).expect(200);
      expect(names(body.places).sort()).toEqual([
        'Fresh',
        'Hidden',
        'Secret',
        'Settled',
      ]);
      expect(body.places[0]).toMatchObject({ hotCount: 0 });
      // Only ever mine: Bob sees his own.
      expect(names((await as(bob).get(url).expect(200)).body.places)).toEqual([
        'Bob’s',
      ]);
    });

    it('rejects a bad view and requires sign-in', async () => {
      const inverted = await as(alice)
        .get('/v1/me/spots/in-view?bbox=16.38,48.20,16.36,48.21')
        .expect(400);
      expect(inverted.body.error.details.fields).toEqual({
        bbox: ['invalidBbox'],
      });
      await as(alice).get('/v1/me/spots/in-view').expect(400);
      await api(app)
        .anonymous.get(`/v1/me/spots/in-view?bbox=${VIEW}`)
        .expect(401);
    });
  });

  describe('GET /v1/places/search', () => {
    const photonCity = {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [16.3725, 48.2083] },
      properties: {
        osm_type: 'R',
        osm_id: 109166,
        name: 'Wien',
        type: 'city',
        country: 'Österreich',
        extent: [16.18, 48.32, 16.58, 48.12],
      },
    };
    /** Wien's box: what Explore takes as `bbox` when the city is picked. */
    const PHOTON_CITY_BOUNDS = {
      west: 16.18,
      south: 48.12,
      east: 16.58,
      north: 48.32,
    };

    it('merges our places (any language) with Photon, dropping duplicates', async () => {
      await insertPlace(app, {
        name: 'Kunsthistorisches Museum',
        names: { 'name:en': 'Museum of Art History' },
        category: 'museum',
        lat: 48.2037,
        lng: 16.3618,
        osmId: 4242,
        tags: { 'addr:street': 'Maria-Theresien-Platz', 'addr:city': 'Wien' },
      });
      await insertPlace(app, {
        name: 'Museum Custom',
        lat: 48.2,
        lng: 16.3,
        source: 'user',
      });
      photon.features = [
        photonCity,
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16.3618, 48.2037] },
          properties: {
            osm_type: 'N',
            osm_id: 4242,
            name: 'Kunsthistorisches Museum',
            type: 'house',
          },
        },
      ];

      const { body } = await as(alice)
        .get('/v1/places/search?q=museum%20of%20art&lat=48.2&lng=16.37')
        .set('Accept-Language', 'en')
        .expect(200);

      expect(body.items).toEqual([
        {
          source: 'place',
          id: expect.any(String),
          name: 'Museum of Art History',
          category: 'museum',
          location: { lat: 48.2037, lng: 16.3618 },
          isPindover: false,
          hotCount: 0,
          prominence: 0,
          type: null,
          address: 'Maria-Theresien-Platz, Wien',
          osmType: 'node',
          osmId: '4242',
          brand: null,
          bounds: null,
          // Only Photon results carry it.
          countryCode: null,
        },
        expect.objectContaining({
          source: 'photon',
          id: null,
          name: 'Wien',
          osmType: 'relation',
          osmId: '109166',
          bounds: PHOTON_CITY_BOUNDS,
        }),
      ]);
      const sent = photon.requests.find(
        (request) => request.get('q') === 'museum of art',
      )!;
      expect(sent.get('q')).toBe('museum of art');
      expect(sent.get('lang')).toBe('en');
      expect(sent.get('lat')).toBe('48.2');
      expect(sent.get('lon')).toBe('16.37');
    });

    it('finds partial names and never lists unliked user places', async () => {
      await insertPlace(app, {
        name: 'Stephansdom',
        lat: 48.2085,
        lng: 16.373,
      });
      await insertPlace(app, {
        name: 'Stephans Home',
        lat: 48.2,
        lng: 16.3,
        source: 'user',
      });
      await insertPlace(app, {
        name: 'Stephans Bakery',
        lat: 48.2,
        lng: 16.3,
        source: 'user',
        popularity: 3,
        mapState: 'spark',
        createdById: bob.userId,
      });

      const { body } = await as(alice)
        .get('/v1/places/search?q=stephans&map=spotlight')
        .set('Accept-Language', 'hu')
        .expect(200);
      expect(names(body.items).sort()).toEqual([
        'Stephans Bakery',
        'Stephansdom',
      ]);
      // Hungarian has no Photon index: no lang parameter.
      expect(photon.requests[0].has('lang')).toBe(false);

      // A trip map finds what its pins show (Shahin, 2026-12-13): no new spots.
      const trip = await as(alice)
        .get('/v1/places/search?q=stephans')
        .expect(200);
      expect(names(trip.body.items)).toEqual(['Stephansdom']);
    });

    it('ranks the best known name starts first, not the closest exact word', async () => {
      await insertPlace(app, {
        name: 'Franz-Stephan-Denkmal',
        lat: 48.2059,
        lng: 16.3612,
        prominence: 20,
      });
      await insertPlace(app, {
        name: 'Stephansdom',
        names: { 'name:en': "St. Stephen's Cathedral" },
        lat: 48.2085,
        lng: 16.373,
        prominence: 95,
      });
      await insertPlace(app, {
        name: 'Stephansplatz',
        lat: 48.2084,
        lng: 16.3721,
        prominence: 70,
      });
      await insertPlace(app, {
        name: 'Café Stephan',
        lat: 48.2051,
        lng: 16.3702,
      });
      photon.features = [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16.3721, 48.2084] },
          properties: { name: 'Stephansplatz', type: 'street', city: 'Wien' },
        },
      ];

      for (const q of ['steph', 'stephan', 'Stephan']) {
        const { body } = await as(alice)
          .get(`/v1/places/search?q=${q}&lat=48.2050&lng=16.3700`)
          .set('Accept-Language', 'de')
          .expect(200);
        expect(names(body.items)).toEqual([
          'Stephansdom',
          'Stephansplatz',
          'Stephansplatz',
          'Franz-Stephan-Denkmal',
          'Café Stephan',
        ]);
        // The street comes after the places starting with its name.
        expect(body.items[2]).toEqual(
          expect.objectContaining({ source: 'photon', name: 'Stephansplatz' }),
        );
        expect(body.items[0].prominence).toBe(95);
      }

      const english = await as(alice)
        .get('/v1/places/search?q=st%20stephen')
        .set('Accept-Language', 'en')
        .expect(200);
      expect(names(english.body.items)[0]).toBe("St. Stephen's Cathedral");
    });

    it('puts hot spots ahead and addresses first for a house number', async () => {
      await insertPlace(app, {
        name: 'Graben Bakery',
        lat: 48.2087,
        lng: 16.3695,
        source: 'user',
        popularity: 12,
        mapState: 'hot',
        createdById: bob.userId,
      });
      await insertPlace(app, {
        name: 'Graben Gallery',
        lat: 48.2087,
        lng: 16.3695,
        prominence: 30,
      });
      const address = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [16.3695, 48.2087] },
        properties: {
          name: undefined,
          street: 'Graben',
          housenumber: '12',
          type: 'house',
          city: 'Wien',
        },
      };
      photon.features = [address];

      const plain = await as(alice)
        .get('/v1/places/search?q=graben')
        .expect(200);
      expect(names(plain.body.items)).toEqual([
        'Graben Bakery',
        'Graben Gallery',
        'Graben 12',
      ]);

      const numbered = await as(alice)
        .get('/v1/places/search?q=graben%2012')
        .expect(200);
      expect(names(numbered.body.items)[0]).toBe('Graben 12');
    });

    it("keeps places to the map's city and drops look-alike names", async () => {
      const vienna = {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [16.3725, 48.2083] },
        properties: {
          osm_type: 'R',
          osm_id: 109166,
          name: 'Wien',
          type: 'city',
          extent: [16.18, 48.32, 16.58, 48.12],
        },
      };
      const shop = (name: string, [lng, lat]: [number, number]) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lng, lat] },
        properties: { name, type: 'other', osm_type: 'N', osm_id: 1 },
      });
      await insertPlace(app, {
        name: 'Zara',
        category: 'shopping',
        lat: 48.1987,
        lng: 16.3489,
      });
      await insertPlace(app, { name: 'Dr. Zarza', lat: 48.2, lng: 16.36 });
      await insertPlace(app, { name: 'Café Zartl', lat: 48.21, lng: 16.39 });
      await insertPlace(app, {
        name: 'Zara',
        category: 'shopping',
        lat: 47.4979,
        lng: 19.0402,
      });
      // Our users' public spots are found wherever they are; one nobody can see yet is not.
      await insertPlace(app, {
        name: 'Zara Corner',
        lat: 47.5,
        lng: 19.05,
        source: 'user',
        mapState: 'hot',
        popularity: 5,
        createdById: bob.userId,
      });
      await insertPlace(app, {
        name: 'Zara Hideaway',
        lat: 47.5,
        lng: 19.05,
        source: 'user',
        createdById: bob.userId,
      });
      // The stub answers every request alike: the reverse lookup names Wien,
      // the city search gives its bounds, the search lists the rest.
      photon.features = [
        vienna,
        shop('Zara', [16.3762, 48.2079]),
        shop('Zarándokszállás', [19.06, 47.5]),
        shop('Zarza Bistro', [16.37, 48.2]),
      ];

      const { body } = await as(alice)
        .get('/v1/places/search?q=zara&lat=48.2050&lng=16.3700')
        .expect(200);

      expect(names(body.items).sort()).toEqual([
        'Wien',
        'Zara',
        'Zara',
        'Zara Corner',
      ]);
      // Only our users' spot comes from another city.
      expect(
        body.items
          .filter(
            (item: { location: { lat: number } }) => item.location.lat < 48,
          )
          .map((item: { name: string }) => item.name),
      ).toEqual(['Zara Corner']);
      expect(body.city).toEqual({
        west: 16.18,
        south: 48.12,
        east: 16.58,
        north: 48.32,
      });

      // Without a map centre there's no city: anywhere goes, look-alikes still don't.
      const anywhere = await as(alice)
        .get('/v1/places/search?q=zara')
        .expect(200);
      expect(anywhere.body.city).toBeNull();
      expect(names(anywhere.body.items)).not.toContain('Dr. Zarza');
      expect(names(anywhere.body.items)).toContain('Zarándokszállás');

      // Nothing by that name in Wien: places from other cities, so the camera can go there.
      const elsewhere = await as(alice)
        .get('/v1/places/search?q=zarándok&lat=48.2050&lng=16.3700')
        .expect(200);
      // (The stub answers Wien to every query; areas come from anywhere.)
      expect(names(elsewhere.body.items).sort()).toEqual([
        'Wien',
        'Zarándokszállás',
      ]);
      expect(elsewhere.body.city).toEqual(body.city);
    });

    it('returns our places when Photon fails or times out', async () => {
      await insertPlace(app, {
        name: 'Wiener Riesenrad',
        lat: 48.2166,
        lng: 16.3958,
      });
      photon.mode = 'error';
      photon.requests.length = 0;
      const failed = await as(alice)
        .get('/v1/places/search?q=riesenrad')
        .expect(200);
      expect(names(failed.body.items)).toEqual(['Wiener Riesenrad']);
      // A 5xx is tried once more.
      expect(photon.requests).toHaveLength(2);

      photon.mode = 'hang';
      const started = Date.now();
      const slow = await as(alice)
        .get('/v1/places/search?q=riesenrad')
        .expect(200);
      expect(names(slow.body.items)).toEqual(['Wiener Riesenrad']);
      // The 4 s timeout isn't retried.
      expect(Date.now() - started).toBeLessThan(6_000);
    });

    it('answers a single letter with Photon results only', async () => {
      await insertPlace(app, {
        name: 'Wiener Riesenrad',
        lat: 48.2166,
        lng: 16.3959,
      });
      photon.features = [photonCity];

      const { body } = await as(alice).get('/v1/places/search?q=w').expect(200);

      expect(names(body.items)).toEqual(['Wien']);
      expect(photon.requests[0].get('q')).toBe('w');
    });

    it('answers a destination search with areas only, cities before districts', async () => {
      await insertPlace(app, {
        name: 'Café Vienna',
        lat: 48.2085,
        lng: 16.3721,
      });
      const area = (
        name: string,
        type: string,
        [lng, lat]: [number, number],
        osmId: number,
      ) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lng, lat] },
        properties: {
          osm_type: 'R',
          osm_id: osmId,
          name,
          type,
          country: 'Austria',
        },
      });
      photon.features = [
        area('Vienna', 'district', [16.37, 48.21], 1),
        area('Vienna', 'city', [16.3725, 48.2083], 109166),
        area('Vienna', 'state', [16.37, 48.22], 2),
        area('Vienna', 'city', [-77.26, 38.9], 3),
      ];

      const { body } = await as(alice)
        .get('/v1/places/search?q=vienn&scope=destination')
        .set('Accept-Language', 'en')
        .expect(200);

      // No cafés, and Vienna once (the city), then Vienna in Virginia.
      expect(
        body.items.map((item: { osmId: string; source: string }) => [
          item.source,
          item.osmId,
        ]),
      ).toEqual([
        ['photon', '109166'],
        ['photon', '3'],
      ]);
      expect(photon.requests[0].getAll('layer')).toEqual([
        'country',
        'state',
        'county',
        'city',
        'district',
      ]);

      await as(alice).get('/v1/places/search?q=vienn&scope=street').expect(400);
    });

    it('validates the query', async () => {
      const { body } = await as(alice)
        .get('/v1/places/search?q=%20&lat=48.2')
        .expect(400);
      expect(Object.keys(body.error.details.fields).sort()).toEqual([
        'lng',
        'q',
      ]);
    });
  });

  describe('old Search and Nearby lists', () => {
    it('ask builds from before the one Explore tab to update (Shahin 2026-12-03)', async () => {
      for (const path of [
        '/v1/places/nearby?lat=48&lng=16',
        '/v1/places/spots',
      ]) {
        const { body } = await as(alice).get(path).expect(410);
        expect(body.error.code).toBe('APP_UPDATE_REQUIRED');
        expect(body.error.message).toEqual(expect.any(String));
      }
    });
  });

  describe('GET /v1/places/around', () => {
    const around = (query = '') =>
      `/v1/places/around?lat=${CENTRE.lat}&lng=${CENTRE.lng}${query}`;
    const grantPro = (session: Session) =>
      prisma.entitlement.create({
        data: { userId: session.userId, feature: 'routes', source: 'manual' },
      });

    it('lists hot spots first, our spots before OSM, then nearest, with counts per kind', async () => {
      await grantPro(alice);
      await insertPlace(app, {
        name: 'Near café',
        category: 'cafe',
        lat: 48.2051,
        lng: 16.3701,
      });
      await insertPlace(app, {
        name: 'Farther café',
        category: 'cafe',
        lat: 48.207,
        lng: 16.37,
      });
      await insertPlace(app, {
        name: 'Hot museum',
        category: 'museum',
        lat: 48.208,
        lng: 16.37,
        popularity: 5,
      });
      await insertPlace(app, {
        name: 'Liked spot',
        category: 'other',
        lat: 48.2075,
        lng: 16.37,
        source: 'user',
        popularity: 1,
        mapState: 'hot',
        createdById: bob.userId,
      });
      // Around opens on trip maps: a new spot shows only on Spotlight (Two worlds, 2026-12-13).
      await insertPlace(app, {
        name: 'New spot',
        category: 'other',
        lat: 48.2076,
        lng: 16.37,
        source: 'user',
        popularity: 1,
        mapState: 'spark',
        createdById: bob.userId,
      });
      // A custom pin nobody liked (or only on a private trip) never shows.
      await insertPlace(app, {
        name: 'Our flat',
        lat: 48.2052,
        lng: 16.37,
        source: 'user',
      });
      await insertPlace(app, {
        name: 'Outside',
        category: 'cafe',
        lat: 48.215,
        lng: 16.37,
      });

      const { body } = await as(alice)
        .get(around('&radiusMeters=500'))
        .expect(200);
      expect(names(body.items)).toEqual([
        'Hot museum',
        'Liked spot',
        'Near café',
        'Farther café',
      ]);
      expect(body.items[2].distanceMeters).toBeLessThan(20);
      expect(body.categoryCounts).toEqual([
        { category: 'cafe', count: 2 },
        { category: 'museum', count: 1 },
        { category: 'other', count: 1 },
      ]);
      expect(body.attribution).toBe('© OpenStreetMap contributors');

      // Filtering keeps the counts, so every chip keeps its number.
      const cafes = await as(alice)
        .get(around('&radiusMeters=500&categories=cafe&limit=1'))
        .expect(200);
      expect(names(cafes.body.items)).toEqual(['Near café']);
      expect(cafes.body.categoryCounts).toEqual(body.categoryCounts);
    });

    it('spreads its places over the ring when it holds more than fit', async () => {
      await grantPro(alice);
      for (const [i, lng] of [16.3701, 16.3702, 16.3703].entries()) {
        await insertPlace(app, {
          name: `Corner café ${i + 1}`,
          category: 'cafe',
          lat: 48.2051,
          lng,
        });
      }
      await insertPlace(app, {
        name: 'Edge café',
        category: 'cafe',
        lat: 48.209,
        lng: 16.37,
      });

      // Two fit: the nearest of the crowded corner, and the one out at the edge rather than the corner's others.
      const { body } = await as(alice)
        .get(around('&radiusMeters=500&limit=2'))
        .expect(200);
      expect(names(body.items)).toEqual(['Corner café 1', 'Edge café']);
      expect(body.categoryCounts).toEqual([{ category: 'cafe', count: 4 }]);
      await as(alice).get(around('&limit=501')).expect(400);
    });

    it('leaves out the pin the ring is around, from the list and the counts', async () => {
      await grantPro(alice);
      const pin = await insertPlace(app, {
        name: 'The pin',
        category: 'toilets',
        lat: CENTRE.lat,
        lng: CENTRE.lng,
      });
      await insertPlace(app, {
        name: 'Near café',
        category: 'cafe',
        lat: 48.2051,
        lng: 16.3701,
      });

      const { body } = await as(alice)
        .get(around(`&radiusMeters=500&excludePlaceId=${pin}`))
        .expect(200);
      expect(names(body.items)).toEqual(['Near café']);
      expect(body.categoryCounts).toEqual([{ category: 'cafe', count: 1 }]);
      await as(alice).get(around('&excludePlaceId=nope')).expect(400);
    });

    it('is Pindover Pro', async () => {
      const { body } = await as(bob).get(around()).expect(403);
      expect(body.error.code).toBe('PREMIUM_REQUIRED');
    });

    it('validates the point, radius and categories', async () => {
      await grantPro(alice);
      const { body } = await as(alice)
        .get('/v1/places/around?lat=95&lng=16&radiusMeters=10&categories=moon')
        .expect(400);
      expect(Object.keys(body.error.details.fields).sort()).toEqual([
        'categories',
        'lat',
        'radiusMeters',
      ]);
      await as(alice).get(around('&radiusMeters=5001')).expect(400);
    });

    it('requires sign-in', async () => {
      await api(app).anonymous.get(around()).expect(401);
    });
  });

  describe('GET /v1/places/popular', () => {
    it("lists liked places in the view, leaving out the trip's own places", async () => {
      const inTrip = await insertPlace(app, {
        name: 'In trip',
        lat: 48.205,
        lng: 16.37,
      });
      const notInTrip = await insertPlace(app, {
        name: 'Not in trip',
        lat: 48.206,
        lng: 16.371,
      });
      await insertPlace(app, { name: 'OSM only', lat: 48.207, lng: 16.372 });
      await oldEnough(app, alice, bob);
      for (const session of [alice, bob]) {
        await as(session).put(`/v1/places/${inTrip}/hot`).expect(200);
      }
      await as(bob).put(`/v1/places/${notInTrip}/hot`).expect(200);
      const trip = await createTrip(alice);
      await as(alice)
        .post(`/v1/places/${inTrip}/add-to-trip`)
        .send({ dayId: trip.days[0].id })
        .expect(201);

      const all = await as(alice)
        .get(`/v1/places/popular?bbox=${VIEW}`)
        .expect(200);
      expect(names(all.body.items)).toEqual(['In trip', 'Not in trip']);

      const excluded = await as(alice)
        .get(`/v1/places/popular?bbox=${VIEW}&excludeTripId=${trip.id}`)
        .expect(200);
      expect(names(excluded.body.items)).toEqual(['Not in trip']);

      // Someone else's private trip can't be probed.
      await as(bob)
        .get(`/v1/places/popular?bbox=${VIEW}&excludeTripId=${trip.id}`)
        .expect(404);
    });
  });

  describe('while OSM pins are off (OSM_PINS_ENABLED=false)', () => {
    const osmPinsOff = async () => {
      const config = app.get(ConfigService);
      const get = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key: string, options?: unknown) =>
          key === 'OSM_PINS_ENABLED' ? false : get(key, options as never),
        );
    };

    beforeEach(async () => {
      await insertPlace(app, { name: 'OSM sight', lat: 48.205, lng: 16.37 });
      await insertPlace(app, {
        name: 'OSM sight liked',
        lat: 48.2052,
        lng: 16.3702,
        popularity: 3,
      });
      await insertPlace(app, {
        name: 'Users sight',
        lat: 48.2054,
        lng: 16.3704,
        source: 'user',
        popularity: 2,
        mapState: 'hot',
        createdById: bob.userId,
      });
    });

    afterEach(() => jest.restoreAllMocks());

    it('lists only our users places on the map, in squares and by name', async () => {
      const before = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(200);
      expect(names(before.body.places)).toContain('OSM sight');

      await osmPinsOff();
      // A cached answer from before the switch is not reused.
      const detailed = await as(alice)
        .get(`/v1/places/in-view?bbox=${VIEW}&zoom=15`)
        .expect(200);
      expect(names(detailed.body.places)).toEqual(['Users sight']);
      const overview = await as(alice)
        .get('/v1/places/in-view?bbox=16.2,48.1,16.5,48.3&zoom=11')
        .expect(200);
      expect(names(overview.body.places)).toEqual(['Users sight']);
      const named = await as(alice)
        .get('/v1/places/tiles?tiles=13/372/1096&zoom=15&q=sight')
        .expect(200);
      expect(names(named.body.tiles[0].places)).toEqual(['Users sight']);
    });

    it('searches only our users places, without Photon addresses', async () => {
      photon.features = [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16.37, 48.2] },
          properties: {
            osm_type: 'N',
            osm_id: 77,
            name: 'Sightstreet',
            type: 'street',
          },
        },
      ];
      await osmPinsOff();
      const { body } = await as(alice)
        .get('/v1/places/search?q=sight')
        .expect(200);
      expect(body.items.map((item: { name: string }) => item.name)).toEqual([
        'Users sight',
      ]);
      expect(photon.requests).toHaveLength(0);
    });

    it('keeps Explore, Popular and Around to our users places', async () => {
      await prisma.entitlement.create({
        data: { userId: alice.userId, feature: 'routes', source: 'manual' },
      });
      await osmPinsOff();
      const point = `lat=${CENTRE.lat}&lng=${CENTRE.lng}`;

      const explore = await as(alice)
        .get(`/v1/explore?kind=spots&${point}`)
        .expect(200);
      expect(
        names(explore.body.items.map((item: { spot: PlaceBody }) => item.spot)),
      ).toEqual(['Users sight']);

      const popular = await as(alice)
        .get(`/v1/places/popular?bbox=${VIEW}`)
        .expect(200);
      expect(names(popular.body.items)).toEqual(['Users sight']);

      const around = await as(alice)
        .get(`/v1/places/around?${point}`)
        .expect(200);
      expect(names(around.body.items)).toEqual(['Users sight']);
      expect(around.body.categoryCounts).toEqual([
        { category: 'attraction', count: 1 },
      ]);
    });
  });

  describe('GET /v1/explore?kind=spots', () => {
    interface SpotPage {
      items: (PlaceBody & {
        distanceMeters: number | null;
        city: string | null;
      })[];
      nextCursor: string | null;
      attribution: string;
    }
    const spots = async (query: string) => {
      const { body } = await as(alice)
        .get(`/v1/explore?kind=spots${query.replace('?', '&')}`)
        .expect(200);
      return {
        ...body,
        items: body.items.map((item: { spot: unknown }) => item.spot),
      } as SpotPage;
    };

    beforeEach(async () => {
      await insertPlace(app, {
        name: 'Stephansplatz Bar',
        lat: 48.2081,
        lng: 16.3721,
        category: 'bar',
      });
      await insertPlace(app, {
        name: 'Stephansdom',
        lat: 48.2085,
        lng: 16.3731,
        prominence: 90,
        tags: { 'addr:city': 'Wien' },
      });
      // An approved custom spot in Graz, out of Near me's 50 km around Vienna.
      await insertPlace(app, {
        name: 'Stephans Garden',
        lat: 47.07,
        lng: 15.44,
        source: 'user',
        popularity: 3,
        mapState: 'public',
        createdById: bob.userId,
      });
      // A custom spot only in private trips never shows.
      await insertPlace(app, {
        name: 'Stephans Flat',
        lat: 48.2,
        lng: 16.37,
        source: 'user',
      });
    });

    it('finds only our spots by name, the best name match first, then most flames, with the city and no Photon', async () => {
      const body = await spots('?q=stephans');
      expect(names(body.items)).toEqual([
        'Stephans Garden',
        'Stephansdom',
        'Stephansplatz Bar',
      ]);
      expect(body.items.map((item) => item.distanceMeters)).toEqual([
        null,
        null,
        null,
      ]);
      expect(body.items[1].city).toBe('Wien');
      expect(body.items[0].city).toBeNull();
      expect(body.nextCursor).toBeNull();
      expect(body.attribution).toBe('© OpenStreetMap contributors');
      expect(photon.requests).toEqual([]);
    });

    // Shahin's phrases on production, 2026-12-27: the famous place first among equal flames.
    describe('famous places first', () => {
      const PLACES: [string, number, Record<string, string>?][] = [
        ['Tour Eiffel', 100, { 'name:en': 'Eiffel Tower' }],
        ['Eiffel', 0],
        ['Eiffel Tower Diner', 0],
        ['Université Gustave Eiffel', 75],
        ['Colosseo', 100, { 'name:en': 'Colosseum' }],
        ['Colosseum', 43],
        ['Colosseum kino', 63],
        [
          'Basílica de la Sagrada Família',
          100,
          { 'name:en': 'Sagrada Família' },
        ],
        [
          'Escoles de la Sagrada Família',
          71,
          { 'name:en': 'Sagrada Família Schools' },
        ],
        ['Sagrada Família', 65],
        ['Fontana di Trevi', 100, { 'name:en': 'Trevi Fountain' }],
        ['Trevi', 43],
        [
          'Cathédrale Notre-Dame de Paris',
          100,
          { 'name:en': 'Notre-Dame de Paris' },
        ],
        ['Notre-Dame', 22],
        ['Széchenyi gyógyfürdő', 85, { 'name:fr': 'Bains Széchenyi' }],
      ];

      beforeEach(async () => {
        for (const [index, [name, prominence, names]] of PLACES.entries()) {
          await insertPlace(app, {
            name,
            prominence,
            names,
            lat: 45 + index / 100,
            lng: 9,
          });
        }
      });

      it.each([
        ['eiff', 'Eiffel Tower'],
        ['eiffel tower', 'Eiffel Tower'],
        ['colosseum', 'Colosseum'],
        ['sagrada', 'Sagrada Família'],
        ['trevi', 'Trevi Fountain'],
        ['notre dame', 'Notre-Dame de Paris'],
        ['bains szechenyi', 'Széchenyi gyógyfürdő'],
      ])('%s: %s', async (phrase, first) => {
        const explore = await spots(`?q=${encodeURIComponent(phrase)}`);
        const famous = expect.objectContaining({
          name: first,
          prominence: first === 'Széchenyi gyógyfürdő' ? 85 : 100,
        });
        expect(explore.items[0]).toEqual(famous);
        const map = await as(alice)
          .get(`/v1/places/search?q=${encodeURIComponent(phrase)}`)
          .expect(200);
        expect(map.body.items[0]).toEqual(famous);
      });

      it('puts a flame before any fame in Explore, within the same name match', async () => {
        for (const name of ['Eiffel Tower Diner', 'Université Gustave Eiffel'])
          await prisma.place.updateMany({
            where: { name },
            data: { popularity: name === 'Eiffel Tower Diner' ? 1 : 50 },
          });
        expect(names((await spots('?q=eiffel')).items)).toEqual([
          'Eiffel Tower Diner',
          'Eiffel Tower',
          'Eiffel',
          'Université Gustave Eiffel',
        ]);
      });

      it('pages a search without skipping or doubling', async () => {
        const all = names((await spots('?q=eiffel')).items);
        expect(all).toHaveLength(4);
        const paged: string[] = [];
        let cursor = '';
        do {
          const page = await spots(
            `?q=eiffel&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
          );
          paged.push(...names(page.items));
          cursor = page.nextCursor ?? '';
        } while (cursor);
        expect(paged).toEqual(all);
      });

      it('orders equally known places by page views, and pages through the ties', async () => {
        const views: Record<string, number> = {
          'Tour Eiffel': 4_143_494,
          Colosseo: 3_143_812,
          'Basílica de la Sagrada Família': 5_974_115,
          'Fontana di Trevi': 1_169_185,
          'Cathédrale Notre-Dame de Paris': 2_219_718,
          // Views of something else: they don't count without the fame.
          Eiffel: 34_114_501,
        };
        for (const [name, qrank] of Object.entries(views)) {
          await prisma.place.updateMany({ where: { name }, data: { qrank } });
        }
        const paged: string[] = [];
        let cursor = '';
        for (let page = 0; page < 3; page++) {
          const body = await spots(
            `?bbox=8,44,10,46&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
          );
          paged.push(...names(body.items));
          cursor = body.nextCursor ?? '';
        }
        expect(paged).toEqual([
          'Sagrada Família',
          'Eiffel Tower',
          'Colosseum',
          'Notre-Dame de Paris',
          'Trevi Fountain',
          'Széchenyi gyógyfürdő',
        ]);
      });
    });

    it('keeps Near me to the radius, with distances, and pages by cursor', async () => {
      const first = await spots(
        `?q=stephans&lat=${CENTRE.lat}&lng=${CENTRE.lng}&limit=1`,
      );
      expect(first.items).toHaveLength(1);
      expect(first.items[0].distanceMeters).toEqual(expect.any(Number));
      expect(first.items[0].distanceMeters).toBeLessThan(1000);
      const second = await spots(
        `?q=stephans&lat=${CENTRE.lat}&lng=${CENTRE.lng}&limit=1&cursor=${first.nextCursor ?? ''}`,
      );
      expect(second.nextCursor).toBeNull();
      // Stephans Garden in Graz is out of the 50 km.
      expect(names([...first.items, ...second.items]).sort()).toEqual([
        'Stephansdom',
        'Stephansplatz Bar',
      ]);
    });

    it('keeps a picked place to its bounds', async () => {
      const graz = await spots('?q=stephans&bbox=15.3,47.0,15.6,47.2');
      expect(names(graz.items)).toEqual(['Stephans Garden']);
      expect(graz.items[0].distanceMeters).toBeNull();
    });

    it('without q, near a point: flamed and new spots first, most flames first, then every other place by prominence, with distances and the nearest city', async () => {
      await insertPlace(app, {
        name: 'Hot near',
        lat: 48.2083,
        lng: 16.3725,
        source: 'user',
        popularity: 2,
        mapState: 'hot',
        createdById: bob.userId,
      });
      await insertPlace(app, {
        name: 'Flamed OSM',
        lat: 48.209,
        lng: 16.373,
        popularity: 1,
      });

      const body = await spots(`?lat=${CENTRE.lat}&lng=${CENTRE.lng}`);

      // Places without flames come last, best known first. Spots only in private trips and
      // spots out of the radius never come.
      expect(names(body.items)).toEqual([
        'Hot near',
        'Flamed OSM',
        'Stephansdom',
        'Stephansplatz Bar',
      ]);
      expect(body.items[0].distanceMeters).toEqual(expect.any(Number));
      // A custom spot has no address: the city of the nearest OSM place with one.
      expect(body.items[0].city).toBe('Wien');
      expect(photon.requests).toEqual([]);

      // Page by page the same order: a full page of places without flames comes from the next best known
      // places, a short one from the place's own rows.
      const paged: string[] = [];
      let cursor = '';
      do {
        const page = await spots(
          `?lat=${CENTRE.lat}&lng=${CENTRE.lng}&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
        );
        paged.push(...names(page.items));
        cursor = page.nextCursor ?? '';
      } while (cursor);
      expect(paged).toEqual(names(body.items));
    });

    it('without q or a place lists spots everywhere: most flames, then newest, then every other place, never new spots', async () => {
      await insertPlace(app, {
        name: 'Hot one',
        lat: 48.3,
        lng: 16.4,
        source: 'user',
        popularity: 1,
        mapState: 'hot',
        createdById: bob.userId,
      });
      await insertPlace(app, {
        name: 'Hot two',
        lat: 48.3,
        lng: 16.41,
        source: 'user',
        popularity: 4,
        mapState: 'hot',
        createdById: bob.userId,
      });
      await insertPlace(app, {
        name: 'Older new spot',
        lat: 47.1,
        lng: 15.4,
        source: 'user',
        mapState: 'spark',
        createdById: bob.userId,
      });
      await prisma.$executeRaw`UPDATE places SET "createdAt" = now() - interval '2 days' WHERE name = 'Older new spot'`;
      await insertPlace(app, {
        name: 'Flamed OSM',
        lat: 46.6,
        lng: 14.3,
        popularity: 2,
      });

      const first = await spots('?limit=3');
      expect(names(first.items)).toEqual([
        'Hot two',
        'Stephans Garden',
        'Flamed OSM',
      ]);
      expect(first.items.map((item) => item.distanceMeters)).toEqual([
        null,
        null,
        null,
      ]);
      // A flame given while scrolling doesn't move the list (frozen at the first page).
      // Two flames for Hot one, as the hot endpoint stores them.
      const hotOne = await prisma.place.findFirstOrThrow({
        where: { name: 'Hot one' },
      });
      await prisma.like.createMany({
        data: [alice, bob].map((session) => ({
          userId: session.userId,
          targetType: 'place' as const,
          targetId: hotOne.id,
        })),
      });
      await prisma.place.update({
        where: { id: hotOne.id },
        data: { popularity: 3 },
      });
      const second = await spots(`?limit=3&cursor=${first.nextCursor ?? ''}`);
      // A new spot shows only on Spotlight (Two worlds, 2026-12-13).
      expect(names(second.items)).toEqual([
        'Hot one',
        'Stephansdom',
        'Stephansplatz Bar',
      ]);
      expect(second.nextCursor).toBeNull();
    });

    it('treats an empty q as none and keeps the blocked maker out', async () => {
      await prisma.block.create({
        data: { blockerId: alice.userId, blockedId: bob.userId },
      });
      const body = await spots('?q=%20');
      // Only the places without flames are left: bob's spots are out.
      expect(names(body.items)).toEqual(['Stephansdom', 'Stephansplatz Bar']);
    });

    it('rejects a one-letter query, half a point, a point with bounds and a bad cursor', async () => {
      const short = await as(alice).get('/v1/explore?q=s').expect(400);
      expect(short.body.error.details.fields).toEqual({ q: ['isLength'] });
      await as(alice).get('/v1/explore?q=st&lat=48.2').expect(400);
      const both = await as(alice)
        .get('/v1/explore?lat=48.2&lng=16.3&bbox=16,48,17,49')
        .expect(400);
      expect(both.body.error.details.fields).toEqual({
        bbox: ['notWithLocation'],
      });
      await as(alice).get('/v1/explore?q=st&cursor=nope').expect(400);
      // A cursor made for other filters.
      const page = await spots('?q=stephans&limit=1');
      expect(page.nextCursor).toEqual(expect.any(String));
      const other = await as(alice)
        .get(`/v1/explore?q=stephans&limit=1&cursor=${page.nextCursor}`)
        .expect(400);
      expect(other.body.error.details.fields).toEqual({
        cursor: ['invalidCursor'],
      });
    });
  });

  describe('GET /v1/places/:id and add-to-trip', () => {
    it('shows OSM places with tags and attribution', async () => {
      const id = await insertPlace(app, {
        name: 'Café Central',
        category: 'cafe',
        lat: 48.2104,
        lng: 16.3655,
        osmId: 77,
        tags: {
          website: 'https://example.com',
          opening_hours: 'Mo-Su 08:00-21:00',
        },
      });

      const { body } = await as(alice).get(`/v1/places/${id}`).expect(200);
      expect(body).toEqual({
        id,
        name: 'Café Central',
        category: 'cafe',
        location: { lat: 48.2104, lng: 16.3655 },
        isPindover: false,
        hotCount: 0,
        prominence: 0,
        coverPhotoId: null,
        coverImageId: null,
        coverSource: null,
        coverThumbUrl: null,
        hotByMe: false,
        showsHot: true,
        canMarkHot: true,
        isNew: false,
        brand: null,
        source: 'osm',
        isActive: true,
        osmType: 'node',
        osmId: '77',
        tags: {
          website: 'https://example.com',
          openingHours: 'Mo-Su 08:00-21:00',
          cuisine: null,
          wikidata: null,
        },
        openingHours: {
          schedule: [{ days: 'Every day', hours: ['08:00 – 21:00'] }],
        },
        photoThumbUrls: [],
        images: [],
        address: null,
        tripCount: 0,
        tripCovers: [],
        addedBy: null,
        description: null,
        isSpot: false,
        isMine: false,
        mySpot: null,
        spotDeleted: false,
        realQuestion: null,
        approved: false,
        hot: false,
        community: false,
        canAddPhotos: true,
        commentCount: 0,
        attribution: '© OpenStreetMap contributors',
      });
    });

    it("shows the opening hours of the day asked for, as a text when they can't be read", async () => {
      const add = (name: string, opening_hours: string) =>
        insertPlace(app, {
          name,
          lat: 48.21,
          lng: 16.38,
          tags: { opening_hours },
        });
      const hours = async (id: string, date: string, lang = 'en') =>
        (
          await as(alice)
            .get(`/v1/places/${id}?date=${date}`)
            .set('Accept-Language', lang)
            .expect(200)
        ).body.openingHours as unknown;

      const bar = await add('Strandbar', 'May-Sep Mo-Su 10:00-22:00');
      expect(await hours(bar, '2027-07-14')).toEqual({
        schedule: [{ days: 'Every day', hours: ['10:00 – 22:00'] }],
      });
      expect(await hours(bar, '2027-01-14')).toEqual({
        schedule: [
          { days: 'Every day', hours: ['Closed at this time of year'] },
        ],
      });
      expect(await hours(bar, '2027-07-14', 'de-AT')).toEqual({
        schedule: [{ days: 'Täglich', hours: ['10:00 – 22:00'] }],
      });
      await as(alice).get(`/v1/places/${bar}?date=summer`).expect(400);
      await as(alice).get(`/v1/places/${bar}?date=2027-02-30`).expect(400);

      const park = await add('Park', 'Mo-Su 06:30-sunset; PH "ring the bell"');
      expect(await hours(park, '2027-07-14', 'de')).toEqual({
        text: 'Mo – So 06:30 – Sonnenuntergang\nFeiertage ring the bell',
      });
      expect(await hours(await add('Atelier', '""'), '2027-07-14')).toBeNull();
    });

    it('shows the OSM address and counts my trips and public trips with the spot', async () => {
      const id = await insertPlace(app, {
        name: 'Stephansdom',
        lat: 48.2085,
        lng: 16.3731,
        tags: {
          'addr:street': 'Stephansplatz',
          'addr:housenumber': '3',
          'addr:city': 'Wien',
        },
      });
      const add = async (session: Session, visibility: string) => {
        const trip = await createTrip(session, visibility);
        await as(session)
          .post(`/v1/days/${trip.days[0].id}/markers`)
          .send({ placeId: id })
          .expect(201);
      };
      await add(alice, 'public');
      await add(alice, 'public');
      await add(bob, 'private');

      const detail = async (viewer: Session) =>
        (await as(viewer).get(`/v1/places/${id}`).expect(200)).body as {
          address: string | null;
          tripCount: number;
          tripCovers: string[];
        };
      // My own trips count, private too; others' private trips never do.
      expect(await detail(alice)).toMatchObject({ tripCount: 2 });
      // Trips without a cover leave no thumbnail on the row.
      expect(await detail(bob)).toMatchObject({
        address: 'Stephansplatz 3, Wien',
        tripCount: 3,
        tripCovers: [],
      });
      // A block either way leaves the other's trips out.
      await as(bob).post(`/v1/users/${alice.userId}/block`).expect(204);
      expect((await detail(bob)).tripCount).toBe(1);
    });

    it("credits a custom spot's creator only while one of their public trips has it", async () => {
      const aliceTrip = await createTrip(alice, 'public');
      const marker = await as(alice)
        .post(`/v1/days/${aliceTrip.days[0].id}/markers`)
        .send({ name: 'Secret garden', location: { lat: 48.19, lng: 16.35 } })
        .expect(201);
      const placeId = marker.body.placeId as string;
      const addedBy = async () =>
        (await as(bob).get(`/v1/places/${placeId}`).expect(200)).body.addedBy;

      expect(await addedBy()).toEqual({
        id: alice.userId,
        username: 'alice',
        displayName: expect.any(String),
        avatarPhotoId: null,
        avatarThumbUrl: null,
        trusted: false,
      });

      // Bob's public trip keeps the spot visible; Alice's private one doesn't name her.
      const bobTrip = await createTrip(bob, 'public');
      await as(bob)
        .post(`/v1/days/${bobTrip.days[0].id}/markers`)
        .send({ placeId })
        .expect(201);
      await as(alice)
        .patch(`/v1/trips/${aliceTrip.id}`)
        .send({ visibility: 'private' })
        .expect(200);
      expect(await addedBy()).toBeNull();

      // Public again, but a block hides her name.
      await as(alice)
        .patch(`/v1/trips/${aliceTrip.id}`)
        .send({ visibility: 'public' })
        .expect(200);
      expect(await addedBy()).toEqual(
        expect.objectContaining({ username: 'alice' }),
      );
      await as(bob).post(`/v1/users/${alice.userId}/block`).expect(204);
      expect(await addedBy()).toBeNull();
    });

    it('names no maker on an address from search, and it is no spot', async () => {
      const trip = await createTrip(alice, 'public');
      const marker = await as(alice)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({
          name: 'Herminengasse 11',
          location: { lat: 48.2201, lng: 16.3702 },
          osmType: 'node',
          osmId: '9911',
        })
        .expect(201);
      const placeId = marker.body.placeId as string;
      for (const viewer of [alice, bob]) {
        const body = (await as(viewer).get(`/v1/places/${placeId}`).expect(200))
          .body as Record<string, unknown>;
        expect(body).toMatchObject({
          isSpot: false,
          addedBy: null,
          isMine: false,
          mySpot: null,
        });
      }
      const spot = await as(alice)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Secret bench', location: { lat: 48.19, lng: 16.35 } })
        .expect(201);
      expect(
        (await as(bob).get(`/v1/places/${spot.body.placeId}`).expect(200)).body,
      ).toMatchObject({ isSpot: true });
    });

    it("keeps a custom pin from a private trip to that trip's members", async () => {
      const trip = await createTrip(alice);
      const marker = await as(alice)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Our flat', location: { lat: 48.19, lng: 16.35 } })
        .expect(201);
      const placeId = marker.body.placeId as string;

      await as(alice).get(`/v1/places/${placeId}`).expect(200);
      await as(bob).get(`/v1/places/${placeId}`).expect(404);

      const bobTrip = await createTrip(bob);
      const viaAdd = await as(bob)
        .post(`/v1/places/${placeId}/add-to-trip`)
        .send({ dayId: bobTrip.days[0].id })
        .expect(400);
      expect(viaAdd.body.error.details.fields).toEqual({
        placeId: ['notFound'],
      });
      await as(bob)
        .post(`/v1/days/${bobTrip.days[0].id}/markers`)
        .send({ placeId })
        .expect(400);

      // Once the trip is public, the pin is visible through it.
      await as(alice)
        .patch(`/v1/trips/${trip.id}`)
        .send({ visibility: 'public' })
        .expect(200);
      await as(bob).get(`/v1/places/${placeId}`).expect(200);
    });

    it('adds a place to a day as a marker', async () => {
      const id = await insertPlace(app, {
        name: 'Albertina',
        category: 'museum',
        lat: 48.2046,
        lng: 16.3683,
      });
      const trip = await createTrip(alice);

      const { body } = await as(alice)
        .post(`/v1/places/${id}/add-to-trip`)
        .send({ dayId: trip.days[0].id, time: '10:30' })
        .expect(201);
      expect(body).toEqual(
        expect.objectContaining({
          placeId: id,
          name: 'Albertina',
          location: { lat: 48.2046, lng: 16.3683 },
          time: '10:30',
          position: 0,
        }),
      );

      // Only editors can add, and the place must exist.
      await as(bob)
        .post(`/v1/places/${id}/add-to-trip`)
        .send({ dayId: trip.days[0].id })
        .expect(404);
      await as(alice)
        .post(`/v1/places/${id}/add-to-trip`)
        .send({ dayId: 'not-a-uuid' })
        .expect(400);
    });

    it('returns 404 for unknown places', async () => {
      await as(alice)
        .get('/v1/places/00000000-0000-4000-8000-000000000000')
        .expect(404);
      expect(await prisma.place.count()).toBe(0);
    });
  });
});
