import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { Client } from 'pg';
import type { Env } from '../../common/config/env';
import { describeError } from '../../common/logging/describe-error';
import { extractUrls, fromFirstThatWorks } from '../../common/osm/osm-extracts';
import { PrismaService } from '../../common/prisma/prisma.service';
import { linesOf } from '../../common/text/lines';
import { REDIS } from '../../common/redis/redis.module';
import { OsmImportStatus } from '../../generated/prisma/client';
import { clearInViewCache } from '../places/places-cache';
import { BORDER_TAG_FILTER, saveBorders } from './borders';
import { CENTRE_PLACE_FILTER, saveCentres } from './centres';
import {
  type DestinationRow,
  fetchNaturalEarth,
  naturalEarthIsFresh,
  saveDestinations,
} from './destinations';
import { FAMOUS_QRANK, topicIsElsewhere } from './fame';
import { FameService } from './fame.service';
import {
  OSMIUM_TAG_FILTERS,
  type StagedPlace,
  transformFeature,
} from './osm-transform';

const run = promisify(execFile);

/** Deactivation is skipped when a run sees this much less than the previous one. */
export const MAX_SEEN_DROP = 0.2;
const STAGING_BATCH = 5_000;
const QRANK_BATCH = 5_000;
/** Wikimedia's User-Agent policy asks for a contact (Shahin's OK, 2026-10-11). */
const QRANK_USER_AGENT = 'Pindover-OSM-import/1.0 (hello@pindover.com)';
const MAX_INT = 2_147_483_647;
const UPSERT_BATCH = 10_000;
const OSMIUM_TIMEOUT_MS = 60 * 60 * 1000;
/** Any value works as long as every import uses it; pg advisory locks are per database. */
const IMPORT_LOCK_KEY = 72_310_001;

/**
 * Geofabrik's MD5 of an extract: next to the file actually served (`-latest`
 * may redirect to a dated file), else next to the name asked for. Null when
 * neither exists (Shahin, 2026-11-20: Austria's `.md5` answered 404 all day);
 * other HTTP errors throw.
 */
export async function fetchExpectedMd5(
  requestedUrl: string,
  servedUrl: string,
  headers: Record<string, string>,
): Promise<string | null> {
  const candidates = [
    ...new Set([servedUrl, requestedUrl].filter(Boolean)),
  ].map((file) => `${file}.md5`);
  for (const candidate of candidates) {
    const checksum = await fetch(candidate, { headers });
    if (checksum.ok) return (await checksum.text()).trim().split(/\s+/)[0];
    if (checksum.status !== 404) {
      throw new Error(`checksum download failed with HTTP ${checksum.status}`);
    }
  }
  return null;
}

export interface OsmImportResult {
  runId: string;
  region: string;
  status: OsmImportStatus;
  seen: number;
  inserted: number;
  updated: number;
  deactivated: number;
}

export interface OsmImportOptions {
  /**
   * A local .osm.pbf (or .osm) to import instead of downloading the region.
   * Such a run downloads nothing: without [qrankFile] places keep their QRank, and destinations keep the Natural
   * Earth copy they have.
   */
  sourceFile?: string;
  /** A local qrank.csv.gz to rank places with instead of downloading it. */
  qrankFile?: string;
}

/**
 * Imports one Geofabrik region into `places` (osm-import skill): download,
 * filter and export with osmium, stream-transform into a temp staging table,
 * upsert by (osmType, osmId), then deactivate what the region no longer has.
 * Idempotent; never touches user places, popularity or place IDs.
 */
@Injectable()
export class OsmImportService {
  private readonly logger = new Logger(OsmImportService.name);

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly fame: FameService,
  ) {}

  async runRegion(
    region: string,
    options: OsmImportOptions = {},
  ): Promise<OsmImportResult> {
    const importRun = await this.prisma.osmImportRun.create({
      data: { region },
    });
    const db = new Client({
      connectionString: this.config.get('DATABASE_URL', { infer: true }),
    });
    let workDir: string | undefined;
    let locked = false;
    try {
      await db.connect();
      const lock = await db.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [IMPORT_LOCK_KEY],
      );
      locked = lock.rows[0].locked;
      if (!locked) throw new Error('another OSM import is running');

      workDir = await mkdtemp(
        join(
          this.config.get('OSM_IMPORT_TMP_DIR', { infer: true }) ?? tmpdir(),
          'osm-',
        ),
      );
      let source = options.sourceFile;
      let extractAt: Date | null = null;
      if (!source) {
        this.logger.log(`OSM import of ${region}: downloading`);
        ({ path: source, extractAt } = await this.download(region, workDir));
      }
      this.logger.log(`OSM import of ${region}: filtering with osmium`);
      const features = await this.extract(source, workDir);

      await createStaging(db);
      const seen = await this.stage(db, features);
      if (seen === 0) throw new Error('the extract contained no places');
      this.logger.log(`OSM import of ${region}: ${seen} places staged, saving`);

      const { inserted, updated } = await upsert(db, region);
      const hasQrank = await this.stageQrank(db, region, options);
      if (hasQrank) await this.checkTopics(db, region);
      await rank(db, hasQrank);
      await linkBrands(db);
      await this.importBorders(db, region, source, workDir);
      await this.saveDestinations(db, region, !options.sourceFile);

      const previous = await this.prisma.osmImportRun.findFirst({
        where: {
          region,
          id: { not: importRun.id },
          status: { in: ['succeeded', 'degraded'] },
        },
        orderBy: { startedAt: 'desc' },
        select: { seen: true },
      });
      let status: OsmImportStatus = OsmImportStatus.succeeded;
      let deactivated = 0;
      if (previous && seen < previous.seen * (1 - MAX_SEEN_DROP)) {
        status = OsmImportStatus.degraded;
        this.logger.error(
          `OSM import of ${region} saw ${seen} places, previous run ${previous.seen}; ` +
            'skipped deactivation. Check the extract before the next run.',
        );
      } else {
        deactivated = await deactivateMissing(db, region);
      }

      await db.query('ANALYZE places');
      await clearInViewCache(this.redis);

      await this.prisma.osmImportRun.update({
        where: { id: importRun.id },
        data: {
          status,
          extractAt,
          seen,
          inserted,
          updated,
          deactivated,
          finishedAt: new Date(),
        },
      });
      this.logger.log(
        `OSM import of ${region} ${status}: seen ${seen}, inserted ${inserted}, ` +
          `updated ${updated}, deactivated ${deactivated}`,
      );
      return {
        runId: importRun.id,
        region,
        status,
        seen,
        inserted,
        updated,
        deactivated,
      };
    } catch (error) {
      const message = describeError(error);
      // The run row keeps the error too, but the logs are what people look at first.
      this.logger.error(`OSM import of ${region} failed: ${message}`);
      await this.prisma.osmImportRun.update({
        where: { id: importRun.id },
        data: {
          status: 'failed',
          error: message.slice(0, 500),
          finishedAt: new Date(),
        },
      });
      throw error;
    } finally {
      if (locked) {
        await db
          .query('SELECT pg_advisory_unlock($1)', [IMPORT_LOCK_KEY])
          .catch(() => undefined);
      }
      await db.end().catch(() => undefined);
      if (workDir) await rm(workDir, { recursive: true, force: true });
    }
  }

  /**
   * Downloads `<region>-latest.osm.pbf` from Geofabrik, or from the mirror when
   * Geofabrik fails (Shahin, 2026-12-01: it refused Railway for a night).
   */
  private download(
    region: string,
    workDir: string,
  ): Promise<{ path: string; extractAt: Date | null }> {
    const urls = extractUrls(
      region,
      this.config.get('GEOFABRIK_BASE_URL', { infer: true }),
      this.config.get('OSM_EXTRACT_FALLBACK_URL', { infer: true }),
    );
    return fromFirstThatWorks(
      urls,
      (url) => this.downloadFrom(url, region, workDir),
      (failed, error, next) =>
        this.logger.warn(
          `OSM import of ${region}: ${failed} failed (${describeError(error)}), trying ${next}`,
        ),
    );
  }

  /** Downloads [url] and checks it against the .md5 next to it, where one is published. */
  private async downloadFrom(
    url: string,
    region: string,
    workDir: string,
  ): Promise<{ path: string; extractAt: Date | null }> {
    const headers = { 'User-Agent': 'Pindover-OSM-import/1.0' };
    const path = join(workDir, 'extract.osm.pbf');

    const response = await fetch(url, { headers });
    if (!response.ok || !response.body) {
      throw new Error(
        `download of ${region} failed with HTTP ${response.status}`,
      );
    }
    const size = Number(response.headers.get('content-length'));
    if (size) {
      this.logger.log(
        `OSM import of ${region}: ${Math.round(size / 1_048_576)} MB to download`,
      );
    }
    const md5 = createHash('md5');
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          md5.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(path),
    );

    const expected = await fetchExpectedMd5(url, response.url, headers);
    if (expected === null) {
      // osmium still refuses a broken file: every PBF block carries its own checksum.
      this.logger.warn(
        `OSM import of ${region}: no checksum is published for it, importing unchecked`,
      );
    } else if (expected !== md5.digest('hex')) {
      throw new Error(`checksum mismatch for ${region}`);
    }

    const lastModified = response.headers.get('last-modified');
    const extractAt = lastModified ? new Date(lastModified) : null;
    return {
      path,
      extractAt:
        extractAt && !Number.isNaN(extractAt.getTime()) ? extractAt : null,
    };
  }

  /** osmium: keep the tags we import, then export as a GeoJSON sequence (areas as polygons). */
  private async extract(source: string, workDir: string): Promise<string> {
    const filtered = join(workDir, 'poi.osm.pbf');
    const exported = join(workDir, 'poi.geojsonseq');
    await run(
      'osmium',
      [
        'tags-filter',
        source,
        ...OSMIUM_TAG_FILTERS,
        '-o',
        filtered,
        '--overwrite',
      ],
      { timeout: OSMIUM_TIMEOUT_MS },
    );
    await run(
      'osmium',
      [
        'export',
        filtered,
        '-f',
        'geojsonseq',
        '--add-unique-id=type_id',
        '-o',
        exported,
        '--overwrite',
      ],
      { timeout: OSMIUM_TIMEOUT_MS },
    );
    return exported;
  }

  /**
   * The region's administrative borders for Explore's picked place (borders.ts). A failure leaves the borders it
   * had and doesn't fail the import: places matter more, and the next run tries again.
   */
  private async importBorders(
    db: Client,
    region: string,
    source: string,
    workDir: string,
  ): Promise<void> {
    try {
      const filtered = join(workDir, 'borders.osm.pbf');
      const exported = join(workDir, 'borders.geojsonseq');
      await run(
        'osmium',
        [
          'tags-filter',
          source,
          BORDER_TAG_FILTER,
          CENTRE_PLACE_FILTER,
          '-o',
          filtered,
          '--overwrite',
        ],
        { timeout: OSMIUM_TIMEOUT_MS },
      );
      await run(
        'osmium',
        [
          'export',
          filtered,
          '-f',
          'geojsonseq',
          '--geometry-types=polygon',
          '--add-unique-id=type_id',
          '-o',
          exported,
          '--overwrite',
        ],
        { timeout: OSMIUM_TIMEOUT_MS },
      );
      const saved = await saveBorders(db, region, exported);
      if (saved > 0) await this.importCentres(db, region, filtered, workDir);
      if (saved === 0) {
        this.logger.warn(
          `OSM import of ${region}: the extract had no borders; kept the ones we have`,
        );
      } else {
        this.logger.log(`OSM import of ${region}: ${saved} borders saved`);
      }
    } catch (error) {
      this.logger.error(
        `OSM import of ${region}: borders failed (${describeError(error)}); kept the ones we have`,
      );
    }
  }

  /**
   * The cities' and towns' centres from the filtered borders and places (centres.ts). A failure keeps the centres it
   * had: the borders themselves are saved.
   */
  private async importCentres(
    db: Client,
    region: string,
    filtered: string,
    workDir: string,
  ): Promise<void> {
    try {
      const centres = join(workDir, 'centres.opl');
      await run(
        'osmium',
        [
          'tags-filter',
          '--omit-referenced',
          filtered,
          'r/boundary=administrative',
          CENTRE_PLACE_FILTER,
          '-o',
          centres,
          '--overwrite',
        ],
        { timeout: OSMIUM_TIMEOUT_MS },
      );
      const saved = await saveCentres(db, centres);
      this.logger.log(`OSM import of ${region}: ${saved} city centres saved`);
    } catch (error) {
      this.logger.error(
        `OSM import of ${region}: city centres failed (${describeError(error)}); kept the ones we have`,
      );
    }
  }

  /**
   * Rebuilds destination search's cities, regions and countries from our borders, and from Natural Earth when the
   * copy we have is older than NATURAL_EARTH_MAX_AGE_DAYS (destinations.ts). A failure keeps the ones we have and
   * doesn't fail the import: search then asks Photon, as before.
   */
  private async saveDestinations(
    db: Client,
    region: string,
    mayDownload: boolean,
  ): Promise<void> {
    try {
      let naturalEarth: DestinationRow[] | null = null;
      if (mayDownload && !(await naturalEarthIsFresh(db))) {
        try {
          naturalEarth = await fetchNaturalEarth();
        } catch (error) {
          this.logger.warn(
            `OSM import of ${region}: Natural Earth download failed (${describeError(error)}); kept the copy we have`,
          );
        }
      }
      const saved = await saveDestinations(db, naturalEarth);
      this.logger.log(
        `OSM import of ${region}: ${saved.osm} destinations from our borders, ${saved.naturalEarth} from Natural Earth` +
          (naturalEarth ? ' (reloaded)' : ''),
      );
    } catch (error) {
      this.logger.error(
        `OSM import of ${region}: destinations failed (${describeError(error)}); kept the ones we have`,
      );
    }
  }

  /** Streams the export into staging. Returns the number of distinct places staged. */
  private async stage(db: Client, file: string): Promise<number> {
    const lines = linesOf(createReadStream(file, { encoding: 'utf8' }));
    // A closed way comes out as a line and again (later) as an area; the area wins.
    let batch = new Map<string, StagedPlace>();
    for await (const raw of lines) {
      // geojsonseq records start with an ASCII record separator (0x1e).
      const line = (raw.charCodeAt(0) === 0x1e ? raw.slice(1) : raw).trim();
      if (!line) continue;
      const place = transformFeature(JSON.parse(line));
      if (!place) continue;
      batch.set(`${place.osmType}:${place.osmId}`, place);
      if (batch.size >= STAGING_BATCH) {
        await insertStaging(db, [...batch.values()]);
        batch = new Map();
      }
    }
    if (batch.size) await insertStaging(db, [...batch.values()]);
    const { rows } = await db.query<{ count: string }>(
      'SELECT count(*) FROM osm_staging',
    );
    return Number(rows[0].count);
  }

  /**
   * Stages the QRank of every Wikidata item the extract links to, streamed
   * from the gzipped CSV (`Entity,QRank`, about 100 MB). Returns false when
   * there's none to use, so places keep the ranks they have.
   */
  private async stageQrank(
    db: Client,
    region: string,
    options: OsmImportOptions,
  ): Promise<boolean> {
    if (options.sourceFile && !options.qrankFile) return false;
    const { rows } = await db.query<{ id: string }>(
      'SELECT DISTINCT unnest(wikidata_ids) AS id FROM osm_staging',
    );
    if (rows.length === 0) return true;
    const wanted = new Set(rows.map((row) => row.id));
    try {
      const input = options.qrankFile
        ? createReadStream(options.qrankFile)
        : await this.downloadQrank();
      const csv = createGunzip();
      // pipe() doesn't pass errors on; a broken download must end the read.
      input.on('error', (error: Error) => csv.destroy(error));
      const lines = linesOf(input.pipe(csv));
      let batch: [string, number][] = [];
      for await (const line of lines) {
        const comma = line.indexOf(',');
        const id = line.slice(0, comma);
        if (!wanted.has(id)) continue;
        const qrank = Number(line.slice(comma + 1));
        if (!Number.isFinite(qrank)) continue;
        batch.push([id, Math.min(MAX_INT, Math.round(qrank))]);
        if (batch.length >= QRANK_BATCH) {
          await insertQrank(db, batch);
          batch = [];
        }
      }
      if (batch.length) await insertQrank(db, batch);
      return true;
    } catch (error) {
      await db.query('TRUNCATE qrank_staging');
      this.logger.warn(
        `OSM import of ${region}: QRank unavailable (${describeError(error)}); places keep their ranks`,
      );
      return false;
    }
  }

  private async downloadQrank(): Promise<Readable> {
    const response = await fetch(
      this.config.get('QRANK_URL', { infer: true }),
      {
        headers: { 'User-Agent': QRANK_USER_AGENT },
      },
    );
    if (!response.ok || !response.body) {
      throw new Error(`QRank download failed with HTTP ${response.status}`);
    }
    return Readable.fromWeb(response.body as WebReadableStream<Uint8Array>);
  }

  /** Looks up whether the famous items are places, and which place gets each one's fame (fame.ts). A failure keeps their fame until the next import. */
  private async checkTopics(db: Client, region: string): Promise<void> {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM qrank_staging WHERE qrank >= $1',
      [FAMOUS_QRANK],
    );
    try {
      const checked = await this.fame.checkTopics(rows.map(({ id }) => id));
      await this.fame.choosePlaces();
      this.logger.log(
        `OSM import of ${region}: ${checked} famous Wikidata topics looked up`,
      );
    } catch (error) {
      this.logger.warn(
        `OSM import of ${region}: Wikidata unavailable (${describeError(error)}); unchecked topics keep their fame`,
      );
    }
  }
}

async function createStaging(db: Client): Promise<void> {
  await db.query(`
    CREATE TEMP TABLE IF NOT EXISTS osm_staging (
      seq bigserial,
      osm_type text NOT NULL,
      osm_id bigint NOT NULL,
      name text NOT NULL,
      normalized_name text NOT NULL,
      search_text text NOT NULL,
      names jsonb NOT NULL,
      category text NOT NULL,
      tags jsonb NOT NULL,
      tag_prominence smallint NOT NULL,
      wikidata_ids text[] NOT NULL,
      image_tags_hash text,
      lat double precision NOT NULL,
      lng double precision NOT NULL,
      PRIMARY KEY (osm_type, osm_id)
    )`);
  await db.query(`
    CREATE TEMP TABLE IF NOT EXISTS qrank_staging (
      id text PRIMARY KEY,
      qrank integer NOT NULL
    )`);
  await db.query('TRUNCATE osm_staging, qrank_staging');
}

async function insertQrank(
  db: Client,
  ranks: [string, number][],
): Promise<void> {
  await db.query(
    `INSERT INTO qrank_staging (id, qrank)
     SELECT * FROM unnest($1::text[], $2::int[])
     ON CONFLICT (id) DO NOTHING`,
    [ranks.map(([id]) => id), ranks.map(([, qrank]) => qrank)],
  );
}

async function insertStaging(db: Client, places: StagedPlace[]): Promise<void> {
  await db.query(
    `INSERT INTO osm_staging (osm_type, osm_id, name, normalized_name, search_text, names, category, tags,
                              tag_prominence, wikidata_ids, image_tags_hash, lat, lng)
     SELECT o.osm_type, o.osm_id, o.name, o.normalized_name, o.search_text, o.names, o.category, o.tags,
            o.tag_prominence, ARRAY(SELECT jsonb_array_elements_text(o.wikidata_ids)), o.image_tags_hash,
            o.lat, o.lng
     FROM unnest($1::text[], $2::bigint[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::text[],
                 $8::jsonb[], $9::smallint[], $10::jsonb[], $11::text[], $12::float8[], $13::float8[])
          AS o(osm_type, osm_id, name, normalized_name, search_text, names, category, tags,
               tag_prominence, wikidata_ids, image_tags_hash, lat, lng)
     ON CONFLICT (osm_type, osm_id) DO UPDATE SET
       name = EXCLUDED.name, normalized_name = EXCLUDED.normalized_name,
       search_text = EXCLUDED.search_text, names = EXCLUDED.names,
       category = EXCLUDED.category, tags = EXCLUDED.tags,
       tag_prominence = EXCLUDED.tag_prominence, wikidata_ids = EXCLUDED.wikidata_ids,
       image_tags_hash = EXCLUDED.image_tags_hash,
       lat = EXCLUDED.lat, lng = EXCLUDED.lng`,
    [
      places.map((p) => p.osmType),
      places.map((p) => p.osmId.toString()),
      places.map((p) => p.name),
      places.map((p) => p.normalizedName),
      places.map((p) => p.searchText),
      places.map((p) => JSON.stringify(p.names)),
      places.map((p) => p.category),
      places.map((p) => JSON.stringify(p.tags)),
      places.map((p) => p.tagProminence),
      places.map((p) => JSON.stringify(p.wikidataIds)),
      places.map((p) => p.imageTagsHash),
      places.map((p) => p.lat),
      places.map((p) => p.lng),
    ],
  );
}

/**
 * Inserts new places and updates changed ones, in batches. Unchanged rows are
 * not written (so a rerun changes nothing); user places that carry the same
 * OSM ids are left alone; popularity and IDs are never touched. A place in two
 * extracts stays with the region that had it first while it shows, so only that
 * region's extract can take it off the map.
 */
async function upsert(
  db: Client,
  region: string,
): Promise<{ inserted: number; updated: number }> {
  const { rows } = await db.query<{ max: string | null }>(
    'SELECT max(seq) AS max FROM osm_staging',
  );
  const maxSeq = Number(rows[0].max ?? 0);
  let inserted = 0;
  let updated = 0;
  for (let from = 0; from < maxSeq; from += UPSERT_BATCH) {
    const result = await db.query<{ inserted: string; updated: string }>(
      `WITH changed AS (
         INSERT INTO places (id, name, "normalizedName", "searchText", names, category, lat, lng,
                             source, "osmType", "osmId", "osmRegion", tags, "isActive", "importedAt", "updatedAt")
         SELECT gen_random_uuid(), s.name, s.normalized_name, s.search_text, s.names,
                s.category::"PlaceCategory", s.lat, s.lng, 'osm', s.osm_type::"OsmType", s.osm_id,
                $3, s.tags, true, now(), now()
         FROM osm_staging s
         WHERE s.seq > $1 AND s.seq <= $2
         ON CONFLICT ("osmType", "osmId") DO UPDATE SET
           name = EXCLUDED.name, "normalizedName" = EXCLUDED."normalizedName",
           "searchText" = EXCLUDED."searchText", names = EXCLUDED.names,
           category = EXCLUDED.category, lat = EXCLUDED.lat, lng = EXCLUDED.lng,
           "osmRegion" = CASE WHEN places."isActive" THEN places."osmRegion" ELSE EXCLUDED."osmRegion" END,
           tags = EXCLUDED.tags, "isActive" = true,
           "importedAt" = now(), "updatedAt" = now()
         WHERE places.source = 'osm'
           AND (places.name, places."searchText", places.names, places.category, places.lat,
                places.lng, places.tags, places."isActive")
               IS DISTINCT FROM
               (EXCLUDED.name, EXCLUDED."searchText", EXCLUDED.names, EXCLUDED.category, EXCLUDED.lat,
                EXCLUDED.lng, EXCLUDED.tags, true)
         RETURNING (xmax = 0) AS is_new
       )
       SELECT count(*) FILTER (WHERE is_new) AS inserted,
              count(*) FILTER (WHERE NOT is_new) AS updated
       FROM changed`,
      [from, from + UPSERT_BATCH, region],
    );
    inserted += Number(result.rows[0].inserted);
    updated += Number(result.rows[0].updated);
  }
  return { inserted, updated };
}

/**
 * Sets prominence, QRank and the image tags hash of the extract's places:
 * prominence = 100 × max(QRank part, tag part), where QRank q gives
 * min(1, log10(1 + q) / 6), so a million page views a year is 100. Only page
 * views of an item that is this place count for it (fame.ts). Without
 * [hasQrank] places keep their QRank. User places carrying the same OSM ids
 * get the kept tags too, never a new name, popularity or id. A separate
 * statement from [upsert], so `importedAt` only moves when OSM changed.
 */
async function rank(db: Client, hasQrank: boolean): Promise<void> {
  const { rows } = await db.query<{ max: string | null }>(
    'SELECT max(seq) AS max FROM osm_staging',
  );
  const maxSeq = Number(rows[0].max ?? 0);
  const elsewhere = (id: string) =>
    topicIsElsewhere(id, 's.lat', 's.lng', 's.category', 'pl.id');
  for (let from = 0; from < maxSeq; from += UPSERT_BATCH) {
    await db.query(
      `UPDATE places p SET qrank = n.qrank, prominence = n.prominence,
         "imageTagsHash" = n.image_tags_hash, tags = n.tags, "updatedAt" = now()
       FROM (
         SELECT r.id, r.qrank, r.image_tags_hash, r.tags,
                greatest(r.tag_prominence,
                         CASE WHEN r.own_qrank IS NULL THEN 0
                              ELSE round(100 * least(1, log(1 + r.own_qrank) / 6)) END)::smallint AS prominence
         FROM (
           SELECT pl.id, s.tag_prominence, s.image_tags_hash,
                  CASE WHEN pl.source = 'user' THEN s.tags ELSE pl.tags END AS tags,
                  CASE WHEN $3 THEN (SELECT max(q.qrank) FROM qrank_staging q WHERE q.id = ANY(s.wikidata_ids))
                       ELSE pl.qrank END AS qrank,
                  CASE WHEN $3 THEN (SELECT max(q.qrank) FROM qrank_staging q
                                     WHERE q.id = ANY(s.wikidata_ids) AND NOT ${elsewhere('q.id')})
                       WHEN EXISTS (SELECT 1 FROM unnest(s.wikidata_ids) t(id) WHERE NOT ${elsewhere('t.id')})
                       THEN pl.qrank END AS own_qrank
           FROM osm_staging s
           JOIN places pl ON pl."osmType" = s.osm_type::"OsmType" AND pl."osmId" = s.osm_id
           WHERE s.seq > $1 AND s.seq <= $2
         ) r
       ) n
       WHERE p.id = n.id
         AND (p.qrank, p.prominence, p."imageTagsHash", p.tags)
             IS DISTINCT FROM (n.qrank, n.prominence, n.image_tags_hash, n.tags)`,
      [from, from + UPSERT_BATCH, hasQrank],
    );
  }
}

/**
 * Brands from the extract's `brand:wikidata` tags (the first id when OSM lists
 * several): a brand row is added for each new Wikidata id, named by the `brand`
 * tag or else the place's name, and never renamed later (ours is the source of
 * truth once it exists). The extract's OSM places are then tied to their brand,
 * and let go when the tag is gone. User places keep the brand their creator
 * picked.
 */
async function linkBrands(db: Client): Promise<void> {
  await db.query(
    `INSERT INTO brands (id, name, "wikidataId", "updatedAt")
     SELECT DISTINCT ON (b.qid) gen_random_uuid(), b.name, b.qid, now()
     FROM (
       SELECT split_part(s.tags->>'brand:wikidata', ';', 1) AS qid,
              coalesce(nullif(trim(s.tags->>'brand'), ''), s.name) AS name
       FROM osm_staging s
       WHERE s.tags ? 'brand:wikidata'
     ) b
     WHERE b.qid ~ '^Q[0-9]+$'
     ORDER BY b.qid, b.name
     ON CONFLICT ("wikidataId") DO NOTHING`,
  );
  const { rows } = await db.query<{ max: string | null }>(
    'SELECT max(seq) AS max FROM osm_staging',
  );
  const maxSeq = Number(rows[0].max ?? 0);
  for (let from = 0; from < maxSeq; from += UPSERT_BATCH) {
    await db.query(
      `UPDATE places p SET "brandId" = n.brand_id, "updatedAt" = now()
       FROM (
         SELECT pl.id, b.id AS brand_id
         FROM osm_staging s
         JOIN places pl ON pl."osmType" = s.osm_type::"OsmType" AND pl."osmId" = s.osm_id
         LEFT JOIN brands b ON b."wikidataId" = split_part(s.tags->>'brand:wikidata', ';', 1)
         WHERE s.seq > $1 AND s.seq <= $2 AND pl.source = 'osm'
       ) n
       WHERE p.id = n.id AND p."brandId" IS DISTINCT FROM n.brand_id`,
      [from, from + UPSERT_BATCH],
    );
  }
}

/** OSM places of this region missing from the extract stop showing; markers keep them. */
async function deactivateMissing(db: Client, region: string): Promise<number> {
  const result = await db.query(
    `UPDATE places p SET "isActive" = false, "updatedAt" = now()
     WHERE p.source = 'osm' AND p."osmRegion" = $1 AND p."isActive"
       AND NOT EXISTS (
         SELECT 1 FROM osm_staging s
         WHERE s.osm_type = p."osmType"::text AND s.osm_id = p."osmId"
       )`,
    [region],
  );
  return result.rowCount ?? 0;
}
