import { createReadStream } from 'node:fs';
import type { Client } from 'pg';
import type { OsmType } from '../../generated/prisma/client';
import { SUPPORTED_LANGUAGES } from '../../common/i18n/i18n.config';
import { linesOf } from '../../common/text/lines';
import { type OsmFeature, parseFeatureId } from './osm-transform';

/**
 * Explore's picked country, region, county, city or district (Shahin, 2026-12-06: no country mixups): every
 * administrative border in the extract, ways and relations, exported as areas only.
 */
export const BORDER_TAG_FILTER = 'wr/boundary=administrative';

/** OSM admin levels kept: 2 country … 10 a city's district or quarter. */
export const BORDER_ADMIN_LEVELS = { min: 2, max: 10 } as const;

/** Simplification, in degrees (about 10 m): borders stay exact enough for a place, at a fraction of the size. */
export const BORDER_SIMPLIFY_DEGREES = 0.0001;

/** Most vertices a stored piece may have (ST_Subdivide), so "is this point inside" reads small polygons. */
export const BORDER_PART_VERTICES = 255;

/** The app's languages, kept as a border's other names (all 24 since 2026-12-26). */
export const DESTINATION_LANGUAGES = SUPPORTED_LANGUAGES;

/** Borders staged per insert: a country's outline alone can be megabytes. */
const BORDER_BATCH = 100;

export interface StagedBorder {
  osmType: OsmType;
  osmId: bigint;
  name: string;
  adminLevel: number;
  /** A country's ISO 3166-1 alpha-2 code (`ISO3166-1` tag), upper case; null for every other border. */
  countryCode: string | null;
  /** Names in the app's other languages (`name:en`, `name:de`, `name:hu`), for destination search. */
  names: Record<string, string>;
  /** The `population` tag when it is a plain number. */
  population: number | null;
  /** The area's GeoJSON geometry, as exported. */
  geometry: string;
}

/** One exported area → a border, or null when it isn't one we keep. */
export function transformBorder(feature: OsmFeature): StagedBorder | null {
  const ids = parseFeatureId(feature.id);
  const geometry = feature.geometry;
  if (
    !ids ||
    !geometry ||
    (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon')
  ) {
    return null;
  }
  const props = feature.properties ?? {};
  if (props.boundary !== 'administrative') return null;
  const level = typeof props.admin_level === 'string' ? props.admin_level : '';
  const adminLevel = /^\d{1,2}$/.test(level) ? Number(level) : NaN;
  if (!(
    adminLevel >= BORDER_ADMIN_LEVELS.min &&
    adminLevel <= BORDER_ADMIN_LEVELS.max
  )) {
    return null;
  }
  const name = typeof props.name === 'string' ? props.name.trim() : '';
  if (!name) return null;
  const iso = props['ISO3166-1'] ?? props['ISO3166-1:alpha2'];
  const countryCode =
    adminLevel === 2 && typeof iso === 'string' && /^[A-Za-z]{2}$/.test(iso)
      ? iso.toUpperCase()
      : null;
  const names: Record<string, string> = {};
  for (const lang of DESTINATION_LANGUAGES) {
    const value = props[`name:${lang}`];
    if (typeof value === 'string' && value.trim()) {
      names[lang] = value.trim().slice(0, 200);
    }
  }
  const population =
    typeof props.population === 'string' &&
    /^\d{1,9}$/.test(props.population.trim())
      ? Number(props.population.trim())
      : null;
  return {
    ...ids,
    name: name.slice(0, 200),
    adminLevel,
    countryCode,
    names,
    population,
    geometry: JSON.stringify(geometry),
  };
}

/**
 * Replaces the region's borders with the exported ones: each one simplified, made valid and cut into small
 * pieces. A border another region saw too belongs to the last import that saw it; one the region no longer has
 * goes. Returns how many borders were saved. Runs in one transaction: Explore never sees half a region.
 */
export async function saveBorders(
  db: Client,
  region: string,
  file: string,
): Promise<number> {
  await db.query(`
    CREATE TEMP TABLE IF NOT EXISTS border_staging (
      osm_type text NOT NULL,
      osm_id bigint NOT NULL,
      name text NOT NULL,
      admin_level int NOT NULL,
      country_code text,
      names jsonb NOT NULL,
      population int,
      geometry text NOT NULL,
      PRIMARY KEY (osm_type, osm_id)
    )`);
  await db.query('TRUNCATE border_staging');
  let batch = new Map<string, StagedBorder>();
  for await (const raw of linesOf(
    createReadStream(file, { encoding: 'utf8' }),
  )) {
    // geojsonseq records start with an ASCII record separator (0x1e).
    const line = (raw.charCodeAt(0) === 0x1e ? raw.slice(1) : raw).trim();
    if (!line) continue;
    const border = transformBorder(JSON.parse(line) as OsmFeature);
    if (!border) continue;
    batch.set(`${border.osmType}:${border.osmId}`, border);
    if (batch.size >= BORDER_BATCH) {
      await stageBorders(db, [...batch.values()]);
      batch = new Map();
    }
  }
  if (batch.size) await stageBorders(db, [...batch.values()]);
  const { rows } = await db.query<{ count: string }>(
    'SELECT count(*) FROM border_staging',
  );
  const staged = Number(rows[0].count);
  // An extract without borders is broken: keep the ones we have.
  if (staged === 0) return 0;

  await db.query('BEGIN');
  try {
    await db.query(
      `DELETE FROM area_borders b WHERE b.region = $1 AND NOT EXISTS (
         SELECT 1 FROM border_staging s WHERE s.osm_type::"OsmType" = b."osmType" AND s.osm_id = b."osmId")`,
      [region],
    );
    await db.query(
      `INSERT INTO area_borders (id, "osmType", "osmId", name, "adminLevel", "countryCode", names, population, region, "updatedAt")
       SELECT gen_random_uuid(), s.osm_type::"OsmType", s.osm_id, s.name, s.admin_level, s.country_code, s.names,
         s.population, $1, now()
       FROM border_staging s
       ON CONFLICT ("osmType", "osmId") DO UPDATE SET
         name = EXCLUDED.name, "adminLevel" = EXCLUDED."adminLevel", "countryCode" = EXCLUDED."countryCode",
         names = EXCLUDED.names, population = EXCLUDED.population,
         region = EXCLUDED.region, "updatedAt" = EXCLUDED."updatedAt"`,
      [region],
    );
    await db.query(
      `DELETE FROM area_border_parts p USING area_borders b, border_staging s
       WHERE p."borderId" = b.id AND b."osmType" = s.osm_type::"OsmType" AND b."osmId" = s.osm_id`,
    );
    await db.query(
      `INSERT INTO area_border_parts ("borderId", geom)
       SELECT b.id, piece.geom
       FROM border_staging s
       JOIN area_borders b ON b."osmType" = s.osm_type::"OsmType" AND b."osmId" = s.osm_id
       CROSS JOIN LATERAL ST_Dump(ST_CollectionExtract(ST_MakeValid(ST_SimplifyPreserveTopology(
         ST_SetSRID(ST_GeomFromGeoJSON(s.geometry), 4326), $1)), 3)) AS polygon
       CROSS JOIN LATERAL ST_Subdivide(polygon.geom, $2) AS piece(geom)
       WHERE ST_GeometryType(piece.geom) = 'ST_Polygon'`,
      [BORDER_SIMPLIFY_DEGREES, BORDER_PART_VERTICES],
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  await db.query('ANALYZE area_border_parts');
  return staged;
}

async function stageBorders(db: Client, borders: StagedBorder[]) {
  await db.query(
    `INSERT INTO border_staging (osm_type, osm_id, name, admin_level, country_code, names, population, geometry)
     SELECT * FROM unnest($1::text[], $2::bigint[], $3::text[], $4::int[], $5::text[], $6::jsonb[], $7::int[],
       $8::text[])
     ON CONFLICT (osm_type, osm_id) DO UPDATE SET
       name = EXCLUDED.name, admin_level = EXCLUDED.admin_level, country_code = EXCLUDED.country_code,
       names = EXCLUDED.names, population = EXCLUDED.population, geometry = EXCLUDED.geometry`,
    [
      borders.map((b) => b.osmType),
      borders.map((b) => b.osmId.toString()),
      borders.map((b) => b.name),
      borders.map((b) => b.adminLevel),
      borders.map((b) => b.countryCode),
      borders.map((b) => JSON.stringify(b.names)),
      borders.map((b) => b.population),
      borders.map((b) => b.geometry),
    ],
  );
}
