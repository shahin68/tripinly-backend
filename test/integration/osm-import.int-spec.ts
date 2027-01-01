import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { REDIS } from '../../src/common/redis/redis.module';
import { OsmImportModule } from '../../src/modules/osm-import/osm-import.module';
import { OsmImportService } from '../../src/modules/osm-import/osm-import.service';
import { FameService } from '../../src/modules/osm-import/fame.service';
import { IN_VIEW_CACHE_VERSION_KEY } from '../../src/modules/places/places-cache';
import { WikimediaClient } from '../../src/modules/places/wikimedia.client';
import { resetState } from '../utils/auth-helpers';
import { createTestApp } from '../utils/create-test-app';

const FIXTURE = join(__dirname, '..', 'fixtures', 'osm', 'sample.osm');
const REGION = 'europe/test';
const OTHER_REGION = 'test/other';

/** Needs osmium-tool on the PATH (CI installs it; `apt install osmium-tool` locally). */
describe('OSM import (integration)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let imports: OsmImportService;
  let workDir: string;
  /** Where Wikidata says each item is; one it doesn't list is no place. */
  let topics: Record<string, { lat: number; lng: number }>;
  const wikimedia = {
    wikidataLocations: jest.fn((ids: string[]) =>
      Promise.resolve(
        new Map(ids.filter((id) => topics[id]).map((id) => [id, topics[id]])),
      ),
    ),
    // Vienna is the only town here.
    wikidataPopulated: jest.fn((ids: string[]) =>
      Promise.resolve(new Set(ids.filter((id) => id === 'Q1741'))),
    ),
  };

  beforeAll(async () => {
    app = await createTestApp({
      imports: [OsmImportModule],
      override: (builder) =>
        builder.overrideProvider(WikimediaClient).useValue(wikimedia),
    });
    prisma = app.get(PrismaService);
    imports = app.get(OsmImportService);
    workDir = mkdtempSync(join(tmpdir(), 'osm-fixture-'));
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await resetState(app);
    wikimedia.wikidataLocations.mockClear();
    topics = { Q167679: { lat: 48.2085, lng: 16.3731 } };
  });

  /** The sample with edits applied, written to a temp file. */
  const variant = (name: string, edit: (xml: string) => string): string => {
    const path = join(workDir, `${name}.osm`);
    writeFileSync(path, edit(readFileSync(FIXTURE, 'utf8')));
    return path;
  };
  /** A qrank.csv.gz with these ranks. */
  const qrank = (name: string, ranks: Record<string, number>): string => {
    const path = join(workDir, `${name}.csv.gz`);
    const rows = Object.entries(ranks).map(([id, rank]) => `${id},${rank}`);
    writeFileSync(path, gzipSync(['Entity,QRank', ...rows, ''].join('\n')));
    return path;
  };
  const ranks = () =>
    prisma.place.findMany({
      orderBy: { name: 'asc' },
      select: {
        name: true,
        qrank: true,
        prominence: true,
        imageTagsHash: true,
      },
    });
  const withoutNode = (xml: string, id: number) =>
    xml.replace(new RegExp(`  <node id="${id}" [^]*?</node>\\n`), '');

  const places = () =>
    prisma.place.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        category: true,
        source: true,
        osmType: true,
        osmId: true,
        osmRegion: true,
        names: true,
        tags: true,
        lat: true,
        lng: true,
        isActive: true,
        popularity: true,
        searchText: true,
      },
    });

  it('imports named, mapped features with localized names and a point per area', async () => {
    const result = await imports.runRegion(REGION, { sourceFile: FIXTURE });

    expect(result).toEqual(
      expect.objectContaining({
        region: REGION,
        status: 'succeeded',
        seen: 7,
        inserted: 7,
        updated: 0,
        deactivated: 0,
      }),
    );
    const rows = await places();
    expect(rows.map((p) => [p.name, p.category, p.osmType, p.osmId])).toEqual([
      ['Augarten', 'park', 'relation', 30n],
      ['Bakery', 'bakery', 'node', 3n],
      ['Café Central', 'cafe', 'node', 1n],
      ['Griechenbeisl', 'restaurant', 'node', 6n],
      ['Kunsthistorisches Museum', 'museum', 'way', 10n],
      ['Stadtmauer', 'historic', 'way', 40n],
      ['Stephansdom', 'landmark', 'node', 5n],
    ]);
    const cafe = rows.find((p) => p.name === 'Café Central')!;
    expect(cafe).toEqual(
      expect.objectContaining({
        source: 'osm',
        osmRegion: REGION,
        names: { 'name:de': 'Café Central', 'name:hu': 'Central kávéház' },
        tags: {
          website: 'https://example.com',
          opening_hours: 'Mo-Su 08:00-21:00',
        },
        searchText: 'cafe central central kavehaz',
        lat: 48.2085,
        lng: 16.3731,
      }),
    );
    // The L-shaped museum's point lies inside the L, not in its notch.
    const museum = rows.find((p) => p.osmType === 'way' && p.osmId === 10n)!;
    const inWideArm = museum.lat >= 48.2 && museum.lat <= 48.201;
    const inTallArm = museum.lng >= 16.36 && museum.lng <= 16.361;
    expect(inWideArm || inTallArm).toBe(true);

    const run = await prisma.osmImportRun.findUniqueOrThrow({
      where: { id: result.runId },
    });
    expect(run).toEqual(
      expect.objectContaining({
        status: 'succeeded',
        seen: 7,
        finishedAt: expect.any(Date),
      }),
    );
    expect(await app.get<Redis>(REDIS).get(IN_VIEW_CACHE_VERSION_KEY)).toBe(
      '1',
    );
  });

  it('keeps a tag holding a line separator in one record (Node 24 readline split it)', async () => {
    const file = variant('line-separator', (xml) =>
      xml.replace('Mo-Su 08:00-21:00', 'Mo-Su 08:00-21:00&#x2028;PH off'),
    );

    const result = await imports.runRegion(REGION, { sourceFile: file });

    expect(result).toEqual(
      expect.objectContaining({ status: 'succeeded', seen: 7 }),
    );
    const cafe = (await places()).find((p) => p.name === 'Café Central')!;
    expect(cafe.tags).toEqual(
      expect.objectContaining({
        opening_hours: 'Mo-Su 08:00-21:00 PH off',
      }),
    );
  });

  it('changes nothing when the same extract runs again', async () => {
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    const before = await places();

    const again = await imports.runRegion(REGION, { sourceFile: FIXTURE });

    expect(again).toEqual(
      expect.objectContaining({ inserted: 0, updated: 0, deactivated: 0 }),
    );
    expect(await places()).toEqual(before);
  });

  it('updates changed places, keeping their ids and popularity', async () => {
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    const cafe = await prisma.place.findFirstOrThrow({ where: { osmId: 1n } });
    await prisma.place.update({
      where: { id: cafe.id },
      data: { popularity: 7 },
    });

    const renamed = variant('renamed', (xml) =>
      xml.replace(
        '<tag k="name" v="Café Central"/>',
        '<tag k="name" v="Café Central Wien"/>',
      ),
    );
    const result = await imports.runRegion(REGION, { sourceFile: renamed });

    expect(result).toEqual(
      expect.objectContaining({ inserted: 0, updated: 1 }),
    );
    const after = await prisma.place.findUniqueOrThrow({
      where: { id: cafe.id },
    });
    expect(after.name).toBe('Café Central Wien');
    expect(after.popularity).toBe(7);
  });

  it('adds brands from brand:wikidata and ties the shops to them', async () => {
    const branded = variant('branded', (xml) =>
      xml.replace(
        '<tag k="name" v="Bakery"/>',
        '<tag k="name" v="Bakery"/>\n    <tag k="brand" v="Anker"/>\n    <tag k="brand:wikidata" v="Q566915;Q1"/>',
      ),
    );
    await imports.runRegion(REGION, { sourceFile: branded });
    const brand = await prisma.brand.findUniqueOrThrow({
      where: { wikidataId: 'Q566915' },
    });
    expect(brand.name).toBe('Anker');
    const bakery = await prisma.place.findFirstOrThrow({
      where: { osmId: 3n },
    });
    expect(bakery.brandId).toBe(brand.id);

    // Our name stays once the brand is ours; a second run changes nothing.
    await prisma.brand.update({
      where: { id: brand.id },
      data: { name: 'Anker Brot' },
    });
    await imports.runRegion(REGION, { sourceFile: branded });
    expect(await prisma.brand.count()).toBe(1);
    expect(
      (await prisma.brand.findUniqueOrThrow({ where: { id: brand.id } })).name,
    ).toBe('Anker Brot');

    // The tag gone, the shop is let go; the brand stays.
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    expect(
      (await prisma.place.findFirstOrThrow({ where: { osmId: 3n } })).brandId,
    ).toBeNull();
    expect(await prisma.brand.count()).toBe(1);
  });

  it('ranks places by QRank and by their tags', async () => {
    // Stephansdom's tag lists two items; the better known one counts.
    const twoItems = variant('two-items', (xml) =>
      xml.replace('v="Q167679"', 'v="Q1;Q167679"'),
    );
    await imports.runRegion(REGION, {
      sourceFile: twoItems,
      qrankFile: qrank('ranks', { Q1: 5, Q167679: 250_000, Q42: 9 }),
    });

    const byName = new Map((await ranks()).map((p) => [p.name, p]));
    // 100 × log10(1 + 250,000) / 6
    expect(byName.get('Stephansdom')).toEqual(
      expect.objectContaining({
        qrank: 250_000,
        prominence: 90,
        imageTagsHash: expect.any(String),
      }),
    );
    // No Wikidata item: two names in other languages give 2 × 2.
    expect(byName.get('Café Central')).toEqual(
      expect.objectContaining({
        qrank: null,
        prominence: 4,
        imageTagsHash: null,
      }),
    );
  });

  it('takes no fame from an item that is no place, or one in another town', async () => {
    const dom = async () =>
      prisma.place.findFirstOrThrow({ where: { name: 'Stephansdom' } });
    const run = () =>
      imports.runRegion(REGION, {
        sourceFile: FIXTURE,
        qrankFile: qrank('fame', { Q167679: 250_000 }),
      });
    // No coordinates: a person, a brand, a model. The views stay, their fame doesn't.
    topics = {};
    await run();
    const borrowed = await dom();
    expect(borrowed.qrank).toBe(250_000);
    expect(borrowed.prominence).toBeLessThanOrEqual(50);

    // Looked up once: the next import doesn't ask again.
    await run();
    expect(wikimedia.wikidataLocations).toHaveBeenCalledTimes(1);

    await prisma.wikidataTopic.deleteMany();
    topics = { Q167679: { lat: 47.07, lng: 15.44 } };
    await run();
    expect((await dom()).prominence).toBeLessThanOrEqual(50);

    await prisma.wikidataTopic.deleteMany();
    topics = { Q167679: { lat: 48.2085, lng: 16.3731 } };
    await run();
    expect((await dom()).prominence).toBe(90);
  });

  it('keeps the fame while Wikidata is down, and corrects it without a new import', async () => {
    wikimedia.wikidataLocations.mockRejectedValueOnce(new Error('HTTP 503'));
    await imports.runRegion(REGION, {
      sourceFile: FIXTURE,
      qrankFile: qrank('down', { Q167679: 250_000 }),
    });
    const dom = async () =>
      prisma.place.findFirstOrThrow({ where: { name: 'Stephansdom' } });
    expect((await dom()).prominence).toBe(90);

    topics = {};
    const fame = app.get(FameService);
    expect(await fame.correctPlaces()).toEqual({ checked: 1, corrected: 1 });
    expect((await dom()).prominence).toBeLessThanOrEqual(50);
    expect(await fame.correctPlaces()).toEqual({ checked: 0, corrected: 0 });
  });

  it('leaves a place that has its own fame alone', async () => {
    await imports.runRegion(REGION, {
      sourceFile: FIXTURE,
      qrankFile: qrank('own', { Q167679: 250_000 }),
    });
    await prisma.wikidataTopic.deleteMany();
    expect(await app.get(FameService).correctPlaces()).toEqual({
      checked: 1,
      corrected: 0,
    });
  });

  describe('one place per item', () => {
    const tag = (xml: string, name: string, tags: Record<string, string>) =>
      xml.replace(
        `<tag k="name" v="${name}"/>`,
        (own) =>
          own +
          Object.entries(tags)
            .map(([k, v]) => `<tag k="${k}" v="${v}"/>`)
            .join(''),
      );
    const run = (file: string, edit: (xml: string) => string) =>
      imports.runRegion(REGION, {
        sourceFile: variant(file, edit),
        qrankFile: qrank(file, { Q167679: 250_000, Q1741: 900_000 }),
      });
    const famous = async () =>
      (await ranks()).filter((p) => p.prominence > 50).map((p) => p.name);

    it('gives the fame to the closest place, not to a far one with more languages', async () => {
      await run('far', (xml) =>
        tag(xml, 'Stadtmauer', {
          wikidata: 'Q167679',
          'name:en': 'City wall',
          'name:fr': 'Rempart',
        }),
      );
      expect(await famous()).toEqual(['Stephansdom']);
    });

    it('gives it to the one with the most languages on the same spot, and moves it when that one goes', async () => {
      await run('near', (xml) =>
        tag(xml, 'Small Chapel', {
          wikidata: 'Q167679',
          'name:en': 'Small Chapel',
        }),
      );
      expect(await famous()).toEqual(['Small Chapel']);

      await prisma.place.updateMany({
        where: { name: 'Small Chapel' },
        data: { isActive: false },
      });
      expect(await app.get(FameService).correctPlaces()).toEqual({
        checked: 0,
        corrected: 2,
      });
      expect(await famous()).toEqual(['Stephansdom']);
    });

    it("never gives a town's fame to a café, but to a sight", async () => {
      topics.Q1741 = { lat: 48.2083, lng: 16.3725 };
      await run('town', (xml) =>
        tag(tag(xml, 'Café Central', { wikidata: 'Q1741' }), 'Small Chapel', {
          wikidata: 'Q1741',
        }),
      );
      expect(await famous()).toEqual(['Small Chapel', 'Stephansdom']);
    });
  });

  describe("a city's centre", () => {
    /** The sample with a square border around it, its members, and place points. */
    const withBorder = (
      name: string,
      level: number,
      members: string,
      places: [id: number, name: string, place: string, lat: number][],
    ) =>
      variant('centre', (xml) =>
        xml
          .replace(
            '  <way id="10"',
            places
              .map(
                ([id, placeName, place, lat]) =>
                  `  <node id="${id}" version="1" lat="${lat}" lon="16.395"><tag k="name" v="${placeName}"/><tag k="place" v="${place}"/><tag k="population" v="900"/></node>\n`,
              )
              .join('') + '  <way id="10"',
          )
          .replace(
            '</osm>',
            `  <relation id="50" version="1"><member type="way" ref="20" role="outer"/>${members}<tag k="type" v="boundary"/><tag k="boundary" v="administrative"/><tag k="admin_level" v="${level}"/><tag k="name" v="${name}"/></relation>\n</osm>`,
          ),
      );
    const centre = async (file: string) => {
      const { status } = await imports.runRegion(REGION, { sourceFile: file });
      expect(status).toBe('succeeded');
      const { osmCentreLat, osmCentrePopulation } =
        await prisma.areaBorder.findFirstOrThrow({ where: { osmId: 50n } });
      return [osmCentreLat, osmCentrePopulation];
    };
    const newCentre = async (file: string) => {
      await prisma.areaBorder.deleteMany({ where: { osmId: 50n } });
      return centre(file);
    };
    const ADMIN = '<member type="node" ref="400" role="admin_centre"/>';
    const LABEL = '<member type="node" ref="401" role="label"/>';

    it("is the border's admin_centre, then its label, then the place of its name inside it", async () => {
      const places: [number, string, string, number][] = [
        [400, 'Hauptort', 'village', 48.221],
        [401, 'Augarten', 'suburb', 48.222],
        [402, 'Augarten', 'hamlet', 48.223],
        [403, 'Augarten', 'town', 48.224],
        [404, 'Augarten', 'city', 48.9],
      ];
      expect(
        await centre(withBorder('Augarten', 8, LABEL + ADMIN, places)),
      ).toEqual([48.221, 900]);
      expect(await centre(withBorder('Augarten', 8, LABEL, places))).toEqual([
        48.222, 900,
      ]);
      expect(await centre(withBorder('Augarten', 8, '', places))).toEqual([
        48.224, 900,
      ]);
      // An extract that cuts the centre off keeps the one we have.
      expect(await centre(withBorder('Augarten', 8, '', []))).toEqual([
        48.224, 900,
      ]);
      // A border town that the neighbouring country's import saw first.
      await prisma.areaBorder.updateMany({
        where: { osmId: 50n },
        data: { region: 'europe/neighbour', osmCentreLat: null },
      });
      expect(await centre(withBorder('Augarten', 8, ADMIN, places))).toEqual([
        48.221, 900,
      ]);
    });

    it('is only for a border that is the city itself, not a district around it', async () => {
      const places: [number, string, string, number][] = [
        [400, 'Graz', 'city', 48.221],
      ];
      expect(await centre(withBorder('Graz', 6, ADMIN, places))).toEqual([
        48.221, 900,
      ]);
      expect(await centre(withBorder('Graz am See', 6, ADMIN, places))).toEqual(
        [48.221, 900],
      );
      expect(
        await newCentre(withBorder('Graz-Umgebung', 6, ADMIN, places)),
      ).toEqual([null, null]);
      expect(
        await newCentre(withBorder('Bezirk Graz', 6, ADMIN, places)),
      ).toEqual([null, null]);
    });
  });

  it('updates ranks without counting the place as changed', async () => {
    await imports.runRegion(REGION, {
      sourceFile: FIXTURE,
      qrankFile: qrank('before', { Q167679: 250_000 }),
    });
    const before = await prisma.place.findFirstOrThrow({
      where: { name: 'Stephansdom' },
    });

    const result = await imports.runRegion(REGION, {
      sourceFile: FIXTURE,
      qrankFile: qrank('after', { Q167679: 999 }),
    });

    expect(result).toEqual(
      expect.objectContaining({ inserted: 0, updated: 0 }),
    );
    const after = await prisma.place.findUniqueOrThrow({
      where: { id: before.id },
    });
    expect(after).toEqual(
      expect.objectContaining({ qrank: 999, prominence: 50 }),
    );
    expect(after.importedAt).toEqual(before.importedAt);
  });

  it('keeps the ranks it has when QRank cannot be read', async () => {
    await imports.runRegion(REGION, {
      sourceFile: FIXTURE,
      qrankFile: qrank('ranks', { Q167679: 250_000 }),
    });
    const broken = join(workDir, 'broken.csv.gz');
    writeFileSync(broken, 'not gzip');

    const result = await imports.runRegion(REGION, {
      sourceFile: FIXTURE,
      qrankFile: broken,
    });
    // A run from a local extract alone downloads nothing either.
    await imports.runRegion(REGION, { sourceFile: FIXTURE });

    expect(result.status).toBe('succeeded');
    expect(
      await prisma.place.findFirstOrThrow({ where: { name: 'Stephansdom' } }),
    ).toEqual(expect.objectContaining({ qrank: 250_000, prominence: 90 }));
  });

  it('gives user places that carry the same OSM ids the tags, nothing else', async () => {
    const userPlace = await prisma.place.create({
      data: {
        name: 'Our café',
        normalizedName: 'our cafe',
        category: 'other',
        lat: 48.2,
        lng: 16.3,
        source: 'user',
        osmType: 'node',
        osmId: 1n,
      },
    });

    const result = await imports.runRegion(REGION, { sourceFile: FIXTURE });

    expect(result).toEqual(
      expect.objectContaining({ seen: 7, inserted: 6, updated: 0 }),
    );
    expect(
      await prisma.place.findUniqueOrThrow({ where: { id: userPlace.id } }),
    ).toEqual({
      ...userPlace,
      tags: {
        website: 'https://example.com',
        opening_hours: 'Mo-Su 08:00-21:00',
      },
      prominence: 4,
      updatedAt: expect.any(Date),
    });
  });

  it('deactivates places that left the region, never deleting them', async () => {
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    const result = await imports.runRegion(REGION, {
      sourceFile: variant('fewer', (xml) => withoutNode(xml, 6)),
    });

    expect(result).toEqual(
      expect.objectContaining({ status: 'succeeded', seen: 6, deactivated: 1 }),
    );
    const gone = await prisma.place.findFirstOrThrow({
      where: { osmId: 6n, osmType: 'node' },
    });
    expect(gone.isActive).toBe(false);

    // Back in the next extract: active again.
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    expect(
      (await prisma.place.findUniqueOrThrow({ where: { id: gone.id } }))
        .isActive,
    ).toBe(true);
  });

  it('leaves a place two extracts share to the region that had it first', async () => {
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    const before = await places();

    // The mirror's UK file also holds Northern Ireland, Geofabrik's next one doesn't.
    const wide = await imports.runRegion(OTHER_REGION, { sourceFile: FIXTURE });
    expect(wide).toEqual(expect.objectContaining({ inserted: 0, updated: 0 }));
    const narrow = await imports.runRegion(OTHER_REGION, {
      sourceFile: variant('narrow', (xml) => withoutNode(xml, 6)),
    });

    expect(narrow.deactivated).toBe(0);
    expect(await places()).toEqual(before);
  });

  it('skips deactivation when an extract shrinks by more than 20%', async () => {
    await imports.runRegion(REGION, { sourceFile: FIXTURE });
    const truncated = variant('truncated', (xml) =>
      [5, 6]
        .reduce(withoutNode, xml)
        .replace(/  <relation [^]*?<\/relation>\n/, ''),
    );

    const result = await imports.runRegion(REGION, { sourceFile: truncated });

    expect(result).toEqual(
      expect.objectContaining({ status: 'degraded', seen: 4, deactivated: 0 }),
    );
    expect(await prisma.place.count({ where: { isActive: false } })).toBe(0);
  });

  it('records a failed run', async () => {
    await expect(
      imports.runRegion(REGION, {
        sourceFile: join(workDir, 'missing.osm.pbf'),
      }),
    ).rejects.toThrow();
    const run = await prisma.osmImportRun.findFirstOrThrow({
      where: { region: REGION },
    });
    expect(run.status).toBe('failed');
    expect(run.error).toEqual(expect.any(String));
  });
});
