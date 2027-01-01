import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import {
  type DestinationRow,
  saveDestinations,
} from '../../src/modules/osm-import/destinations';
import {
  onboardedUser,
  publishLegalDocuments,
  resetState,
  type Session,
} from '../utils/auth-helpers';
import { api } from '../utils/api';
import { createTestApp } from '../utils/create-test-app';
import { startPhotonStub, type PhotonStub } from '../utils/photon-stub';
import { insertPlace } from '../utils/places';

/** Our own cities, regions and countries in destination and map search (Shahin, 2026-12-15). */
describe('Destinations: our own cities, regions and countries (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let as: ReturnType<typeof api>['as'];
  let photon: PhotonStub;
  let alice: Session;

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
    photon.features = [];
    photon.mode = 'ok';
    photon.delayMs = 0;
    photon.requests = [];
  });

  /** A border as the OSM import saves it: a box-shaped outline. */
  const border = async (
    osmId: number,
    name: string,
    adminLevel: number,
    [west, south, east, north]: [number, number, number, number],
    extra: {
      names?: Record<string, string>;
      countryCode?: string;
      population?: number;
    } = {},
  ) => {
    const [{ id }] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO area_borders (id, "osmType", "osmId", name, "adminLevel", "countryCode", names, population, region)
      VALUES (gen_random_uuid(), 'relation', ${osmId}, ${name}, ${adminLevel}, ${extra.countryCode ?? null},
        ${JSON.stringify(extra.names ?? {})}::jsonb, ${extra.population ?? null}, 'europe/austria')
      RETURNING id`;
    await prisma.$executeRaw`
      INSERT INTO area_border_parts ("borderId", geom)
      VALUES (${id}::uuid, ST_MakeEnvelope(${west}, ${south}, ${east}, ${north}, 4326))`;
  };

  const naturalEarth = (
    kind: DestinationRow['kind'],
    name: string,
    names: Record<string, string>,
    [lng, lat]: [number, number],
    countryCode: string,
    population = 0,
    isCapital = false,
  ): DestinationRow => ({
    isCapital,
    kind,
    name,
    names,
    lat,
    lng,
    box: {
      minLat: lat - 0.1,
      minLng: lng - 0.1,
      maxLat: lat + 0.1,
      maxLng: lng + 0.1,
    },
    countryCode,
    population,
    osmType: null,
    osmId: null,
  });

  const save = async (rows: DestinationRow[] | null) => {
    const db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
      return await saveDestinations(db, rows);
    } finally {
      await db.end();
    }
  };

  const seed = async () => {
    await border(16239, 'Österreich', 2, [9.5, 46.4, 17.2, 49.0], {
      countryCode: 'AT',
    });
    await border(109166, 'Wien', 4, [16.18, 48.12, 16.58, 48.33], {
      names: { en: 'Vienna', hu: 'Bécs' },
      population: 1982097,
    });
    await border(1990594, 'Innere Stadt', 9, [16.35, 48.2, 16.39, 48.22]);
    await border(34719, 'Wiener Neustadt', 8, [16.15, 47.75, 16.3, 47.86], {
      population: 47000,
    });
    return save([
      naturalEarth(
        'country',
        'Austria',
        { en: 'Austria', de: 'Österreich', hu: 'Ausztria' },
        [14.1, 47.6],
        'AT',
        8_900_000,
      ),
      naturalEarth(
        'country',
        'France',
        { en: 'France', de: 'Frankreich', hu: 'Franciaország' },
        [2.5, 46.7],
        'FR',
        67_000_000,
      ),
      // Our Wien border already is this one.
      naturalEarth(
        'city',
        'Vienna',
        { en: 'Vienna', de: 'Wien', hu: 'Bécs' },
        [16.37, 48.2],
        'AT',
        2_400_000,
      ),
      naturalEarth(
        'city',
        'Paris',
        { en: 'Paris', hu: 'Párizs' },
        [2.33, 48.87],
        'FR',
        9_900_000,
      ),
    ]);
  };

  const search = (q: string, lang: string) =>
    as(alice)
      .get(`/v1/places/search?q=${encodeURIComponent(q)}&scope=destination`)
      .set('Accept-Language', lang)
      .expect(200);

  it('keeps our borders from state to district and Natural Earth, without what one of our borders already is', async () => {
    expect(await seed()).toEqual({ osm: 3, naturalEarth: 3 });
    // A second import without a new Natural Earth copy keeps the one we have.
    expect(await save(null)).toEqual({ osm: 3, naturalEarth: 3 });
  });

  it("puts a city on Natural Earth's centre, also after an import without a new copy, and others in the middle", async () => {
    await seed();
    const point = (name: string) =>
      prisma.destination.findFirstOrThrow({
        where: { name },
        select: { lat: true, lng: true },
      });
    expect(await point('Wien')).toEqual({ lat: 48.2, lng: 16.37 });

    await save(null);
    expect(await point('Wien')).toEqual({ lat: 48.2, lng: 16.37 });
    const town = await point('Wiener Neustadt');
    expect(town.lat).toBeCloseTo(47.805, 3);
    expect(town.lng).toBeCloseTo(16.225, 3);
  });

  it("prefers OpenStreetMap's own centre, and finds a town's people there", async () => {
    await seed();
    await prisma.areaBorder.updateMany({
      where: { name: 'Wien' },
      data: { osmCentreLat: 48.2084, osmCentreLng: 16.3725 },
    });
    await border(7, 'Rust', 6, [16.6, 47.75, 16.8, 47.85]);
    await prisma.areaBorder.updateMany({
      where: { name: 'Rust' },
      data: {
        osmCentreLat: 47.8003,
        osmCentreLng: 16.6749,
        osmCentrePopulation: 1980,
      },
    });
    await save(null);
    expect(
      await prisma.destination.findFirstOrThrow({ where: { name: 'Wien' } }),
    ).toMatchObject({
      lat: 48.2084,
      lng: 16.3725,
      population: 2_400_000,
      isCity: true,
    });
    expect(
      await prisma.destination.findFirstOrThrow({ where: { name: 'Rust' } }),
    ).toMatchObject({
      lat: 47.8003,
      lng: 16.6749,
      population: 1980,
      isCity: true,
    });
  });

  describe("an empty trip's view", () => {
    interface View {
      west: number;
      south: number;
      east: number;
      north: number;
    }
    /** What a trip to [name] at this point answers. */
    const viewOf = async (
      name: string,
      lng: number,
      lat: number,
    ): Promise<View | null> => {
      const { body } = await as(alice)
        .post('/v1/trips')
        .send({
          title: name,
          startDate: '2027-05-01',
          destination: { name, location: { lat, lng } },
        })
        .expect(201);
      expect(body.destination).toMatchObject({ name, location: { lat, lng } });
      return body.destination.view;
    };
    const km = (view: View | null) => ({
      tall: (view!.north - view!.south) * 111.2,
      wide:
        (view!.east - view!.west) *
        111.2 *
        Math.cos((((view!.north + view!.south) / 2) * Math.PI) / 180),
    });
    const middle = (view: View | null) => [
      (view!.east + view!.west) / 2,
      (view!.north + view!.south) / 2,
    ];

    it('shows a city around its centre, wider the more people live there', async () => {
      await seed();
      const vienna = await viewOf('Vienna', 16.37, 48.2);
      expect(km(vienna).wide).toBeCloseTo(11.8, 1);
      expect(km(vienna).tall).toBeCloseTo(11.8, 1);
      const town = await viewOf('Wiener Neustadt', 16.225, 47.805);
      expect(km(town).wide).toBeCloseTo(4.4, 1);
    });

    it('opens an old trip with a shifted point on the centre, in any language', async () => {
      await seed();
      const [lng, lat] = middle(await viewOf('Bécs', 16.3, 48.23));
      expect(lng).toBeCloseTo(16.37, 6);
      expect(lat).toBeCloseTo(48.2, 6);
    });

    it('keeps villages, towns nobody counted and giants within limits', async () => {
      await border(1, 'Dorf', 8, [15, 47, 15.1, 47.1], { population: 40 });
      await border(2, 'Ort', 8, [13, 47, 13.1, 47.1]);
      await save([
        naturalEarth('city', 'Tokyo', {}, [139.7, 35.7], 'JP', 37_000_000),
      ]);
      expect(km(await viewOf('Dorf', 15.05, 47.05)).wide).toBeCloseTo(1.5, 2);
      expect(km(await viewOf('Ort', 13.05, 47.05)).wide).toBeCloseTo(3, 2);
      expect(km(await viewOf('Tokyo', 139.7, 35.7)).wide).toBeCloseTo(20, 1);
    });

    it('shows a country or state whole, and the one picked when a city has its name', async () => {
      await border(1, 'Salzburg', 4, [12.1, 46.9, 14, 48.1]);
      await border(2, 'Salzburg', 8, [12.95, 47.3, 13.15, 47.6], {
        population: 150_000,
      });
      await seed();
      expect(await viewOf('Austria', 14.1, 47.6)).toEqual({
        west: 14,
        south: 47.5,
        east: 14.2,
        north: 47.7,
      });
      expect(km(await viewOf('Salzburg', 13.05, 47.45)).wide).toBeCloseTo(
        5.9,
        1,
      );
      const picked = await prisma.destination.findFirstOrThrow({
        where: { name: 'Salzburg', kind: 'state' },
      });
      const whole = await viewOf('Salzburg', picked.lng, picked.lat);
      expect(whole!.west).toBeCloseTo(12.1, 6);
      expect(whole!.north).toBeCloseTo(48.1, 6);
    });

    it('is only for a trip without stops', async () => {
      await seed();
      const { body: trip } = await as(alice)
        .post('/v1/trips')
        .send({
          title: 'Vienna',
          startDate: '2027-05-01',
          destination: {
            name: 'Vienna',
            location: { lat: 48.2, lng: 16.37 },
          },
        })
        .expect(201);
      expect(trip.destination.view).not.toBeNull();
      await as(alice)
        .post(`/v1/days/${trip.days[0].id}/markers`)
        .send({ name: 'Pin', location: { lat: 48.21, lng: 16.37 } })
        .expect(201);
      const { body } = await as(alice).get(`/v1/trips/${trip.id}`).expect(200);
      expect(body.destination).toMatchObject({ name: 'Vienna', view: null });
    });

    it("has none for a place we don't know, or one of the same name far away", async () => {
      await seed();
      expect(await viewOf('Nowhere', 16.37, 48.2)).toBeNull();
      expect(await viewOf('100%', 16.37, 48.2)).toBeNull();
      // Vienna, Virginia.
      expect(await viewOf('Vienna', -77.26, 38.9)).toBeNull();
    });
  });

  it("ranks a city without an OSM population by Natural Earth's, before it is typed out", async () => {
    await border(109166, 'Wien', 4, [16.18, 48.12, 16.58, 48.33], {
      names: { en: 'Vienna' },
    });
    await border(1, 'Viennay', 8, [-0.3, 46.6, -0.2, 46.7], {
      population: 300,
    });
    await border(2, 'Vienne', 6, [-0.1, 46.1, 1.2, 47.1], {
      population: 438000,
    });
    await save([
      naturalEarth(
        'city',
        'Vienna',
        { en: 'Vienna', de: 'Wien' },
        [16.37, 48.2],
        'AT',
        2_400_000,
      ),
    ]);
    const names = async () =>
      (await search('Vienn', 'en')).body.items.map(
        (item: { name: string }) => item.name,
      );
    expect(await names()).toEqual(['Vienna', 'Vienne', 'Viennay']);

    await save(null);
    expect(await names()).toEqual(['Vienna', 'Vienne', 'Viennay']);
  });

  it('lists capitals first, then big cities, countries and towns', async () => {
    // A city whose border is a state counts as a city; the state of the same name around a city does not.
    await border(1, 'Parburg', 4, [10, 53, 10.5, 54]);
    await border(2, 'Parsal', 4, [12, 47, 14, 48], { population: 600_000 });
    await border(3, 'Parsal', 8, [13, 47.7, 13.1, 47.9]);
    const at = (name: string, lng: number, lat: number, population: number) =>
      naturalEarth('city', name, {}, [lng, lat], 'XX', population);
    await save([
      naturalEarth('city', 'Paris', {}, [2, 48], 'FR', 400_000, true),
      naturalEarth('country', 'Paraguay', {}, [-58, -23], 'PY', 7_000_000),
      at('Parburg', 10.2, 53.5, 1_800_000),
      at('Parsal', 13.05, 47.8, 200_000),
      at('Parma', 10.3, 44.8, 190_000),
    ]);
    const found = async () =>
      (await search('par', 'en')).body.items.map(
        (item: { name: string; type: string }) => `${item.name} ${item.type}`,
      );
    const order = [
      'Paris city',
      'Parburg state',
      'Paraguay country',
      'Parsal state',
      'Parsal city',
      'Parma city',
    ];
    expect(await found()).toEqual(order);

    await save(null);
    expect(await found()).toEqual(order);
  });

  it('keeps the middle inside a bent border', async () => {
    // An L of two pieces: its middle lies outside both.
    await border(1, 'Winkel', 8, [15, 47, 15.1, 48]);
    const [{ id }] = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM area_borders WHERE name = 'Winkel'`;
    await prisma.$executeRaw`
      INSERT INTO area_border_parts ("borderId", geom)
      VALUES (${id}::uuid, ST_MakeEnvelope(15.1, 47, 16, 47.1, 4326))`;
    await save(null);

    const { lat, lng } = await prisma.destination.findFirstOrThrow({
      where: { name: 'Winkel' },
    });
    expect(lng <= 15.1 + 1e-9 || lat <= 47.1 + 1e-9).toBe(true);
    expect(lat).toBeGreaterThan(47.05);
    expect(lng).toBeGreaterThan(15.05);
  });

  it('finds a city from our borders in the asked language, without Photon', async () => {
    await seed();

    const { body } = await search('bec', 'hu');

    expect(body.items[0]).toMatchObject({
      source: 'photon',
      name: 'Bécs',
      type: 'state',
      address: 'Ausztria',
      osmType: 'relation',
      osmId: '109166',
      bounds: { west: 16.18, south: 48.12, east: 16.58, north: 48.33 },
      countryCode: 'AT',
    });
    expect(body.items).toHaveLength(1);
    expect(photon.requests).toHaveLength(0);
  });

  it('puts an exact name first, then names that start so, bigger first', async () => {
    await seed();

    const { body } = await search('wien', 'de');

    expect(body.items.map((item: { name: string }) => item.name)).toEqual([
      'Wien',
      'Wiener Neustadt',
    ]);
    expect(photon.requests).toHaveLength(0);
  });

  it('finds a world city and a country from Natural Earth, accents and case left aside', async () => {
    await seed();

    const paris = await search('PARIZ', 'hu');
    expect(paris.body.items[0]).toMatchObject({
      name: 'Párizs',
      type: 'city',
      address: 'Franciaország',
      osmType: null,
      countryCode: 'FR',
    });

    const france = await search('frank', 'de');
    expect(france.body.items[0]).toMatchObject({
      name: 'Frankreich',
      type: 'country',
      address: null,
      countryCode: 'FR',
    });
    expect(photon.requests).toHaveLength(0);
  });

  it('asks Photon when no name of ours starts with what was typed, and lists ours first', async () => {
    await seed();
    photon.features = [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [13.65, 47.56] },
        properties: {
          osm_type: 'R',
          osm_id: 77,
          name: 'Parisdorf',
          type: 'city',
          country: 'Austria',
        },
      },
    ];

    const { body } = await search('pariss', 'en');

    expect(body.items.map((item: { name: string }) => item.name)).toEqual([
      'Paris',
      'Parisdorf',
    ]);
    expect(photon.requests).toHaveLength(1);
  });

  it("frames the map search by our border's city, without Photon's two city calls", async () => {
    await seed();

    const { body } = await as(alice)
      .get('/v1/places/search?q=stephansdom&lat=48.208&lng=16.373')
      .expect(200);

    // The most local border from state to town: Wien, not its district.
    expect(body.city).toEqual({
      west: 16.18,
      south: 48.12,
      east: 16.58,
      north: 48.33,
    });
    // Only the name search went to Photon.
    expect(photon.requests).toHaveLength(1);
    expect(photon.requests[0].get('q')).toBe('stephansdom');
  });

  describe('streamed (our results first, Photon when it comes)', () => {
    const lines = (text: string) =>
      text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { items: { name: string }[] });

    it("sends our places and the map's city at once, then the full list once Photon is in", async () => {
      await seed();
      await insertPlace(app, {
        name: 'DC Flats',
        lat: 48.2333,
        lng: 16.4136,
      });
      photon.delayMs = 400;
      photon.features = [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16.4137, 48.2322] },
          properties: {
            osm_type: 'W',
            osm_id: 5,
            name: 'DC Tower 1',
            type: 'house',
            street: 'Donau-City-Straße',
            city: 'Wien',
            country: 'Austria',
          },
        },
      ];

      const response = await as(alice)
        .get('/v1/places/search/stream?q=dc&lat=48.233&lng=16.413')
        .buffer(true)
        .parse((res, done) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => done(null, text));
        })
        .expect(200)
        .expect('Content-Type', /application\/x-ndjson/);

      const [quick, full] = lines(response.body as string);
      expect(quick.items.map((item) => item.name)).toEqual(['DC Flats']);
      expect(full.items.map((item) => item.name).sort()).toEqual([
        'DC Flats',
        'DC Tower 1',
      ]);
      expect(quick).toMatchObject({
        city: { west: 16.18, south: 48.12, east: 16.58, north: 48.33 },
      });
    });

    it('ends with the full answer for a destination, and validates like the plain search', async () => {
      await seed();

      const response = await as(alice)
        .get('/v1/places/search/stream?q=par&scope=destination')
        .set('Accept-Language', 'en')
        .buffer(true)
        .parse((res, done) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => done(null, text));
        })
        .expect(200);

      const all = lines(response.body as string);
      expect(all.at(-1)?.items.map((item) => item.name)).toEqual(['Paris']);
      expect(photon.requests).toHaveLength(0);

      await as(alice)
        .get('/v1/places/search/stream?q=par&scope=street')
        .expect(400);
    });
  });
});
