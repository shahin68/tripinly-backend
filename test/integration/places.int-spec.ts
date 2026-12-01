import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { REDIS } from '../../src/common/redis/redis.module';
import { IN_VIEW_CACHE_VERSION_KEY } from '../../src/modules/places/places-cache';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api, type TripBody } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { startPhotonStub, type PhotonStub } from '../utils/photon-stub';
import { insertPlace } from '../utils/places';

/** A zoom-15 view of Vienna's centre. */
const VIEW = '16.36,48.20,16.38,48.21';
const CENTRE = { lat: 48.205, lng: 16.37 };

interface PlaceBody {
  id: string;
  name: string;
  category: string;
  isTripinly: boolean;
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
    it('lists Tripinly places by popularity, then OSM places, never unliked user places', async () => {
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
        isTripinly: true,
        hotCount: 9,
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
      });
      expect(body.places[2].isTripinly).toBe(false);
      expect(body.clusters).toEqual([]);
      expect(body.attribution).toBe('© OpenStreetMap contributors');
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

    it('shows only Tripinly places below zoom 14, clustered when over the limit', async () => {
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
      },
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
          isTripinly: false,
          hotCount: 0,
          prominence: 0,
          type: null,
          address: 'Maria-Theresien-Platz, Wien',
          osmType: 'node',
          osmId: '4242',
          brand: null,
        },
        expect.objectContaining({
          source: 'photon',
          id: null,
          name: 'Wien',
          osmType: 'relation',
          osmId: '109166',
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
        .get('/v1/places/search?q=stephans')
        .set('Accept-Language', 'hu')
        .expect(200);
      expect(names(body.items).sort()).toEqual([
        'Stephans Bakery',
        'Stephansdom',
      ]);
      // Hungarian has no Photon index: no lang parameter.
      expect(photon.requests[0].has('lang')).toBe(false);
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

  describe('GET /v1/places/nearby', () => {
    it('ranks liked places by popularity and distance, topped up with OSM sights', async () => {
      await insertPlace(app, {
        name: 'Popular far',
        lat: 48.225,
        lng: 16.37,
        popularity: 50,
      });
      await insertPlace(app, {
        name: 'Popular near',
        lat: 48.2055,
        lng: 16.37,
        popularity: 10,
      });
      await insertPlace(app, {
        name: 'Sight',
        category: 'historic',
        lat: 48.206,
        lng: 16.371,
      });
      await insertPlace(app, {
        name: 'Far sight',
        category: 'museum',
        lat: 48.21,
        lng: 16.37,
      });
      await insertPlace(app, {
        name: 'Cafe',
        category: 'cafe',
        lat: 48.2051,
        lng: 16.3701,
      });
      await insertPlace(app, {
        name: 'Out of range',
        lat: 48.4,
        lng: 16.37,
        popularity: 99,
      });

      const { body } = await as(alice)
        .get(`/v1/places/nearby?lat=${CENTRE.lat}&lng=${CENTRE.lng}&radiusKm=5`)
        .expect(200);

      // 50 / (1 + 2.2)^1.2 ≈ 12.4 beats 10 / (1 + 0.06)^1.2 ≈ 9.3.
      expect(names(body.items)).toEqual([
        'Popular far',
        'Popular near',
        'Sight',
        'Far sight',
      ]);
      expect(body.items[1].distanceMeters).toBeGreaterThan(40);
      expect(body.items[1].distanceMeters).toBeLessThan(70);
      expect(body.nextCursor).toBeNull();
    });

    it('lists hot spots, then new spots without flames too, then flamed OSM places, as the map does', async () => {
      await insertPlace(app, {
        name: 'Flamed near',
        lat: 48.2052,
        lng: 16.37,
        popularity: 3,
      });
      await insertPlace(app, {
        name: 'New spot',
        category: 'other',
        lat: 48.215,
        lng: 16.37,
        source: 'user',
        mapState: 'spark',
        createdById: bob.userId,
      });
      await insertPlace(app, {
        name: 'Hot far',
        lat: 48.23,
        lng: 16.37,
        popularity: 5,
      });
      await insertPlace(app, {
        name: 'Hot spot',
        category: 'other',
        lat: 48.225,
        lng: 16.37,
        source: 'user',
        popularity: 1,
        mapState: 'hot',
        createdById: bob.userId,
      });
      // Off the map, or only in private trips: never listed.
      await insertPlace(app, {
        name: 'Private spot',
        lat: 48.2051,
        lng: 16.37,
        source: 'user',
        createdById: bob.userId,
      });

      const { body } = await as(alice)
        .get(`/v1/places/nearby?lat=${CENTRE.lat}&lng=${CENTRE.lng}&radiusKm=5`)
        .expect(200);

      // Hot: 6 / 3.8^1.2 ≈ 1.2 beats 2 / 3.2^1.2 ≈ 0.5.
      expect(names(body.items)).toEqual([
        'Hot far',
        'Hot spot',
        'New spot',
        'Flamed near',
      ]);
    });

    it('pages through liked places without topping up', async () => {
      for (let i = 0; i < 12; i++) {
        await insertPlace(app, {
          name: `Liked ${i}`,
          lat: 48.205 + i * 0.001,
          lng: 16.37,
          popularity: 5,
        });
      }
      await insertPlace(app, {
        name: 'Sight',
        category: 'historic',
        lat: 48.2051,
        lng: 16.3701,
      });

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const query: string = cursor ? `&cursor=${cursor}` : '';
        const page = await as(alice)
          .get(
            `/v1/places/nearby?lat=${CENTRE.lat}&lng=${CENTRE.lng}&limit=5${query}`,
          )
          .expect(200);
        seen.push(...names(page.body.items as PlaceBody[]));
        cursor = page.body.nextCursor as string | null;
      } while (cursor);

      expect(seen).toHaveLength(12);
      expect(new Set(seen).size).toBe(12);
      expect(seen[0]).toBe('Liked 0');
      expect(seen).not.toContain('Sight');
    });

    it('rejects bad coordinates, radius and cursors', async () => {
      const { body } = await as(alice)
        .get('/v1/places/nearby?lat=95&lng=16&radiusKm=80')
        .expect(400);
      expect(Object.keys(body.error.details.fields).sort()).toEqual([
        'lat',
        'radiusKm',
      ]);
      await as(alice)
        .get('/v1/places/nearby?lat=48&lng=16&cursor=nope')
        .expect(400);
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

    it('is Tripinly Pro', async () => {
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
        mapState: 'spark',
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

    it('keeps Nearby, Popular and Around to our users places', async () => {
      await prisma.entitlement.create({
        data: { userId: alice.userId, feature: 'routes', source: 'manual' },
      });
      await osmPinsOff();
      const point = `lat=${CENTRE.lat}&lng=${CENTRE.lng}`;

      const nearby = await as(alice)
        .get(`/v1/places/nearby?${point}`)
        .expect(200);
      expect(names(nearby.body.items)).toEqual(['Users sight']);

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

  describe('GET /v1/places/spots', () => {
    interface SpotPage {
      items: (PlaceBody & {
        distanceMeters: number | null;
        city: string | null;
      })[];
      nextCursor: string | null;
      attribution: string;
    }
    const spots = async (query: string) =>
      (await as(alice).get(`/v1/places/spots${query}`).expect(200))
        .body as SpotPage;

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
      // A new custom spot far away ranks first without a point, last with one (Shahin, 2026-11-29).
      await insertPlace(app, {
        name: 'Stephans Garden',
        lat: 47.07,
        lng: 15.44,
        source: 'user',
        popularity: 3,
        mapState: 'spark',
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

    it('finds only our spots by name, hot spots first, with the city and no Photon', async () => {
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

    it('gives distances from a point and pages by cursor', async () => {
      const first = await spots(
        `?q=stephans&lat=${CENTRE.lat}&lng=${CENTRE.lng}&limit=2`,
      );
      expect(names(first.items).sort()).toEqual([
        'Stephansdom',
        'Stephansplatz Bar',
      ]);
      expect(first.items[1].distanceMeters).toEqual(expect.any(Number));
      expect(first.items[1].distanceMeters).toBeLessThan(1000);
      const second = await spots(
        `?q=stephans&lat=${CENTRE.lat}&lng=${CENTRE.lng}&limit=2&cursor=${first.nextCursor ?? ''}`,
      );
      expect(names(second.items)).toEqual(['Stephans Garden']);
      expect(second.nextCursor).toBeNull();
    });

    it('without q and a point lists the spots around it in the map order, with distances and the nearest city', async () => {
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

      // The hot spot, then the flamed OSM place, then OSM sights; the new spot in Graz is out of the 5 km.
      expect(names(body.items).slice(0, 2)).toEqual(['Hot near', 'Flamed OSM']);
      expect(names(body.items)).not.toContain('Stephans Garden');
      expect(names(body.items)).not.toContain('Stephans Flat');
      expect(body.items[0].distanceMeters).toEqual(expect.any(Number));
      // A custom spot has no address: the city of the nearest OSM place with one.
      expect(body.items[0].city).toBe('Wien');
      expect(photon.requests).toEqual([]);
    });

    it('without q or a point lists popular spots everywhere: hot, new, flamed OSM; most flames, then newest', async () => {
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
        'Hot one',
        'Stephans Garden',
      ]);
      expect(first.items.map((item) => item.distanceMeters)).toEqual([
        null,
        null,
        null,
      ]);
      const second = await spots(`?limit=3&cursor=${first.nextCursor ?? ''}`);
      // Plain OSM places without flames and spots only in trips never come.
      expect(names(second.items)).toEqual(['Older new spot', 'Flamed OSM']);
      expect(second.nextCursor).toBeNull();
    });

    it('treats an empty q as none and keeps the blocked maker out', async () => {
      await prisma.block.create({
        data: { blockerId: alice.userId, blockedId: bob.userId },
      });
      const body = await spots('?q=%20');
      expect(names(body.items)).toEqual([]);
    });

    it('rejects a one-letter query, half a point and a bad cursor', async () => {
      const short = await as(alice).get('/v1/places/spots?q=s').expect(400);
      expect(short.body.error.details.fields).toEqual({ q: ['isLength'] });
      await as(alice).get('/v1/places/spots?q=st&lat=48.2').expect(400);
      await as(alice).get('/v1/places/spots?q=st&cursor=nope').expect(400);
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
        isTripinly: false,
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
        photoThumbUrls: [],
        images: [],
        address: null,
        tripCount: 0,
        tripCovers: [],
        inMyTrips: false,
        addedBy: null,
        description: null,
        isMine: false,
        mySpot: null,
        spotDeleted: false,
        attribution: '© OpenStreetMap contributors',
      });
    });

    it('shows the OSM address and counts the public trips with the spot', async () => {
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
      // Alice's own trips never count for her: "In N other trips".
      expect(await detail(alice)).toMatchObject({
        tripCount: 0,
        inMyTrips: true,
      });
      // Trips without a cover leave no thumbnail on the row; Bob's private trip makes it one of his.
      expect(await detail(bob)).toMatchObject({
        inMyTrips: true,
        address: 'Stephansplatz 3, Wien',
        tripCount: 2,
        tripCovers: [],
      });
      // A block either way leaves the other's trips out.
      await as(bob).post(`/v1/users/${alice.userId}/block`).expect(204);
      expect((await detail(bob)).tripCount).toBe(0);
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
