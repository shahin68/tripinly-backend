import type { Client } from 'pg';
import { normalizePlaceName } from '../places/normalize-name';
import { DESTINATION_LANGUAGES } from './borders';

/**
 * Cities, regions and countries that destination search finds without Photon (Shahin, 2026-12-15). Austria and
 * Hungary come from the OSM import's borders, the world from Natural Earth (public domain, names in en/de/hu).
 * Photon stays the fallback for whatever isn't here (small towns abroad).
 */

/** Natural Earth 5.1.2 from its GitHub repository: countries, states and provinces, cities. */
export const NATURAL_EARTH_BASE_URL =
  'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/';
export const NATURAL_EARTH_FILES = {
  countries: 'ne_50m_admin_0_countries.geojson',
  regions: 'ne_10m_admin_1_states_provinces.geojson',
  cities: 'ne_10m_populated_places.geojson',
} as const;
/** Natural Earth changes about once a year: a monthly import reloads it only when older than this. */
export const NATURAL_EARTH_MAX_AGE_DAYS = 25;
const NATURAL_EARTH_TIMEOUT_MS = 120_000;
/** A Natural Earth region or city this close to one of our OSM borders by the same name is that border. */
const SAME_DESTINATION_METERS = 30_000;
/** OSM admin levels kept: states (3–4), counties (5–7), cities and towns (8), city districts (9). */
const OSM_LEVELS = { min: 3, max: 9 } as const;
const INSERT_BATCH = 1000;
const MAX_SEARCH_TEXT_LENGTH = 2000;

export type DestinationKind =
  'country' | 'state' | 'county' | 'city' | 'district';

export interface DestinationRow {
  kind: DestinationKind;
  /** The local name. */
  name: string;
  /** en/de/hu names where they differ or exist. */
  names: Record<string, string>;
  lat: number;
  lng: number;
  box: {
    minLat: number;
    minLng: number;
    maxLat: number;
    maxLng: number;
  } | null;
  countryCode: string | null;
  population: number;
  /** A country's capital, from Natural Earth. */
  isCapital?: boolean;
  osmType: 'node' | 'way' | 'relation' | null;
  osmId: string | null;
}

interface Feature {
  geometry?: { type?: string; coordinates?: unknown } | null;
  properties?: Record<string, unknown> | null;
}

/** "|wien|vienna|becs|": every name normalized, so `LIKE '%|wie%'` finds a name that starts with "wie". */
export function searchTextOf(
  name: string,
  names: Record<string, string>,
): string {
  const variants = new Set(
    [name, ...Object.values(names)]
      .map(normalizePlaceName)
      .filter((value) => value && !value.includes('|')),
  );
  return `|${[...variants].join('|')}|`.slice(0, MAX_SEARCH_TEXT_LENGTH);
}

/** A Natural Earth country: label point and the box of its largest part (France without French Guiana). */
export function naturalEarthCountry(feature: Feature): DestinationRow | null {
  const props = feature.properties ?? {};
  const code = isoCode(props.ISO_A2_EH) ?? isoCode(props.ISO_A2);
  const name = text(props.NAME);
  const lat = num(props.LABEL_Y);
  const lng = num(props.LABEL_X);
  if (!code || !name || lat === null || lng === null) return null;
  return {
    kind: 'country',
    name,
    names: namesOf(props, 'NAME_'),
    lat,
    lng,
    box: largestPartBox(feature.geometry),
    countryCode: code,
    population: Math.max(0, Math.round(num(props.POP_EST) ?? 0)),
    osmType: null,
    osmId: null,
  };
}

/** A Natural Earth state or province (Bavaria, Lombardy). */
export function naturalEarthRegion(feature: Feature): DestinationRow | null {
  const props = feature.properties ?? {};
  const name = text(props.name);
  const lat = num(props.latitude);
  const lng = num(props.longitude);
  if (!name || lat === null || lng === null) return null;
  return {
    kind: 'state',
    name,
    names: namesOf(props, 'name_'),
    lat,
    lng,
    box: largestPartBox(feature.geometry),
    countryCode: isoCode(props.iso_a2),
    population: 0,
    osmType: null,
    osmId: null,
  };
}

/**
 * A Natural Earth city, with the smaller of its two built-up area boxes (null when it has none: the app then
 * frames the point, as for a Photon city without an extent).
 */
export function naturalEarthCity(feature: Feature): DestinationRow | null {
  const props = feature.properties ?? {};
  const name = text(props.NAME);
  const lat = num(props.LATITUDE);
  const lng = num(props.LONGITUDE);
  if (!name || lat === null || lng === null) return null;
  const minLng = num(props.MAX_BBXMIN);
  const maxLng = num(props.MIN_BBXMAX);
  const minLat = num(props.MAX_BBYMIN);
  const maxLat = num(props.MIN_BBYMAX);
  const box =
    minLng !== null &&
    maxLng !== null &&
    minLat !== null &&
    maxLat !== null &&
    minLng < lng &&
    lng < maxLng &&
    minLat < lat &&
    lat < maxLat
      ? { minLat, minLng, maxLat, maxLng }
      : null;
  return {
    kind: 'city',
    name,
    names: namesOf(props, 'NAME_'),
    lat,
    lng,
    box,
    countryCode: isoCode(props.ISO_A2),
    population: Math.max(0, Math.round(num(props.POP_MAX) ?? 0)),
    isCapital: props.FEATURECLA === 'Admin-0 capital',
    osmType: null,
    osmId: null,
  };
}

/** Rows from one Natural Earth GeoJSON file. */
export function naturalEarthRows(
  file: keyof typeof NATURAL_EARTH_FILES,
  body: unknown,
): DestinationRow[] {
  const features = (body as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) return [];
  const read = {
    countries: naturalEarthCountry,
    regions: naturalEarthRegion,
    cities: naturalEarthCity,
  }[file];
  return (features as Feature[]).flatMap((feature) => read(feature) ?? []);
}

/** Downloads the three Natural Earth files (about 45 MB) and reads them; throws when one fails or is empty. */
export async function fetchNaturalEarth(): Promise<DestinationRow[]> {
  const rows: DestinationRow[] = [];
  for (const file of Object.keys(
    NATURAL_EARTH_FILES,
  ) as (keyof typeof NATURAL_EARTH_FILES)[]) {
    const response = await fetch(
      NATURAL_EARTH_BASE_URL + NATURAL_EARTH_FILES[file],
      { signal: AbortSignal.timeout(NATURAL_EARTH_TIMEOUT_MS) },
    );
    if (!response.ok) {
      throw new Error(`Natural Earth ${file}: HTTP ${response.status}`);
    }
    const read = naturalEarthRows(file, await response.json());
    if (!read.length) throw new Error(`Natural Earth ${file}: no rows`);
    rows.push(...read);
  }
  return rows;
}

/**
 * True while the Natural Earth rows we have are younger than NATURAL_EARTH_MAX_AGE_DAYS and know the capitals.
 */
export async function naturalEarthIsFresh(db: Client): Promise<boolean> {
  const { rows } = await db.query<{ fresh: boolean }>(
    `SELECT coalesce(max("updatedAt") > now() - make_interval(days => $1), false)
       AND EXISTS (SELECT 1 FROM destinations WHERE "isCapital") AS fresh
     FROM destinations WHERE source = 'naturalearth'`,
    [NATURAL_EARTH_MAX_AGE_DAYS],
  );
  return rows[0].fresh;
}

/**
 * Rebuilds the destinations from our borders (and from Natural Earth when rows are given), in one transaction:
 * search never sees half of them. Natural Earth regions and cities that one of our borders already is (same
 * name, close by) go, so Vienna is found once, as the OSM border Explore can use. A new trip's map opens on a
 * destination's point: the city's centre from OpenStreetMap, else from Natural Earth, else the middle of the border. Its
 * population counts too: Vienna's border has none in OSM, so "Vienn" found only small French towns. A city belongs to
 * one border, the most local one up to a town's (8): Salzburg the city, not Salzburg the state.
 * Returns the rows kept per source.
 */
export async function saveDestinations(
  db: Client,
  naturalEarth: DestinationRow[] | null,
): Promise<{ osm: number; naturalEarth: number }> {
  const { rows: borders } = await db.query<{
    name: string;
    names: Record<string, string>;
    level: number;
    population: number | null;
    osmType: 'node' | 'way' | 'relation';
    osmId: string;
    lat: number;
    lng: number;
    minLat: number;
    minLng: number;
    maxLat: number;
    maxLng: number;
    countryCode: string | null;
  }>(
    `SELECT b.name, b.names, b."adminLevel" AS level, b.population, b."osmType"::text AS "osmType",
       b."osmId"::text AS "osmId", ST_Y(shape.point) AS lat, ST_X(shape.point) AS lng,
       ST_YMin(shape.geom) AS "minLat", ST_XMin(shape.geom) AS "minLng",
       ST_YMax(shape.geom) AS "maxLat", ST_XMax(shape.geom) AS "maxLng",
       (SELECT c."countryCode" FROM area_border_parts cp JOIN area_borders c ON c.id = cp."borderId"
        WHERE c."adminLevel" = 2 AND c."countryCode" IS NOT NULL AND ST_Intersects(cp.geom, shape.point)
        LIMIT 1) AS "countryCode"
     FROM area_borders b
     CROSS JOIN LATERAL (
       -- The middle, or the point of the border closest to it when the middle is outside (a bent or split area).
       SELECT parts.geom, ST_ClosestPoint(parts.geom, ST_Centroid(parts.geom)) AS point
       FROM (SELECT ST_Collect(p.geom) AS geom FROM area_border_parts p WHERE p."borderId" = b.id) parts
     ) shape
     WHERE b."adminLevel" BETWEEN $1 AND $2 AND shape.geom IS NOT NULL`,
    [OSM_LEVELS.min, OSM_LEVELS.max],
  );
  const osm: DestinationRow[] = borders.map((border) => ({
    kind: kindOfLevel(border.level),
    name: border.name,
    names: border.names ?? {},
    lat: border.lat,
    lng: border.lng,
    box: {
      minLat: border.minLat,
      minLng: border.minLng,
      maxLat: border.maxLat,
      maxLng: border.maxLng,
    },
    countryCode: border.countryCode,
    population: border.population ?? 0,
    osmType: border.osmType,
    osmId: border.osmId,
  }));

  await db.query('BEGIN');
  try {
    await db.query(`DELETE FROM destinations WHERE source = 'osm'`);
    await insertDestinations(db, 'osm', osm);
    if (naturalEarth) {
      await db.query(`DELETE FROM destinations WHERE source = 'naturalearth'`);
      await insertDestinations(db, 'naturalearth', naturalEarth);
      await db.query(
        `UPDATE area_borders SET "centreLat" = NULL, "centreLng" = NULL, "cityPopulation" = NULL, "isCapital" = false
         WHERE "centreLat" IS NOT NULL`,
      );
    }
    // Kept on the border: the city's own row goes below, and the next import may bring no new Natural Earth copy.
    await db.query(
      `UPDATE area_borders b SET "centreLat" = city.lat, "centreLng" = city.lng, "cityPopulation" = city.population,
         "isCapital" = city."isCapital"
       FROM (
         SELECT DISTINCT ON (home."borderId") home.*
         FROM (
         SELECT DISTINCT ON (ne.id) p."borderId", ne.lat, ne.lng, ne.population, ne."isCapital"
         FROM destinations ne
         JOIN area_border_parts p ON ST_Intersects(p.geom, ST_SetSRID(ST_MakePoint(ne.lng, ne.lat), 4326))
         JOIN area_borders ab ON ab.id = p."borderId"
         JOIN destinations o ON o."osmType" = ab."osmType" AND o."osmId" = ab."osmId" AND o.source = 'osm'
         WHERE ne.source = 'naturalearth' AND ne.kind = 'city'
           AND o."searchText" LIKE '%|' || split_part(substr(ne."searchText", 2), '|', 1) || '|%'
         ORDER BY ne.id, ab."adminLevel" > 8, ab."adminLevel" DESC
         ) home
         ORDER BY home."borderId", home."isCapital" DESC, home.population DESC
       ) city
       WHERE b.id = city."borderId"`,
    );
    await db.query(
      `UPDATE destinations o SET lat = b."centreLat", lng = b."centreLng",
         population = greatest(o.population, b."cityPopulation"), "isCity" = true, "isCapital" = b."isCapital"
       FROM area_borders b
       WHERE o.source = 'osm' AND o."osmType" = b."osmType" AND o."osmId" = b."osmId" AND b."centreLat" IS NOT NULL`,
    );
    // OpenStreetMap's own centre is the exact one, and small towns have only that (Shahin, 2027-01-01).
    await db.query(
      `UPDATE destinations o SET lat = b."osmCentreLat", lng = b."osmCentreLng",
         population = greatest(o.population, b."osmCentrePopulation"), "isCity" = true
       FROM area_borders b
       WHERE o.source = 'osm' AND o."osmType" = b."osmType" AND o."osmId" = b."osmId" AND b."osmCentreLat" IS NOT NULL`,
    );
    await db.query(
      `DELETE FROM destinations ne WHERE ne.source = 'naturalearth' AND ne.kind <> 'country' AND EXISTS (
         SELECT 1 FROM destinations o
         WHERE o.source = 'osm'
           AND o."searchText" LIKE '%|' || split_part(substr(ne."searchText", 2), '|', 1) || '|%'
           AND ST_DWithin(ST_MakePoint(o.lng, o.lat)::geography, ST_MakePoint(ne.lng, ne.lat)::geography, $1))`,
      [SAME_DESTINATION_METERS],
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  await db.query('ANALYZE destinations');
  const { rows } = await db.query<{ source: string; count: string }>(
    'SELECT source::text, count(*) FROM destinations GROUP BY source',
  );
  const count = (source: string) =>
    Number(rows.find((row) => row.source === source)?.count ?? 0);
  return { osm: count('osm'), naturalEarth: count('naturalearth') };
}

/** Photon's word for an OSM admin level. */
export function kindOfLevel(level: number): DestinationKind {
  if (level <= 2) return 'country';
  if (level <= 4) return 'state';
  if (level <= 7) return 'county';
  if (level === 8) return 'city';
  return 'district';
}

async function insertDestinations(
  db: Client,
  source: 'osm' | 'naturalearth',
  rows: DestinationRow[],
): Promise<void> {
  for (let start = 0; start < rows.length; start += INSERT_BATCH) {
    const batch = rows.slice(start, start + INSERT_BATCH);
    await db.query(
      `INSERT INTO destinations (id, source, kind, name, names, "searchText", lat, lng, "minLat", "minLng", "maxLat",
         "maxLng", "countryCode", population, "isCity", "isCapital", "osmType", "osmId", "updatedAt")
       SELECT gen_random_uuid(), $1::"DestinationSource", r.* , now()
       FROM unnest($2::text[], $3::text[], $4::jsonb[], $5::text[], $6::float8[], $7::float8[], $8::float8[],
         $9::float8[], $10::float8[], $11::float8[], $12::text[], $13::int[], $14::bool[], $15::bool[], $16::"OsmType"[], $17::bigint[]) AS r`,
      [
        source,
        batch.map((row) => row.kind),
        batch.map((row) => row.name.slice(0, 200)),
        batch.map((row) => JSON.stringify(row.names)),
        batch.map((row) => searchTextOf(row.name, row.names)),
        batch.map((row) => row.lat),
        batch.map((row) => row.lng),
        batch.map((row) => row.box?.minLat ?? null),
        batch.map((row) => row.box?.minLng ?? null),
        batch.map((row) => row.box?.maxLat ?? null),
        batch.map((row) => row.box?.maxLng ?? null),
        batch.map((row) => row.countryCode),
        batch.map((row) => Math.min(row.population, 2_147_483_647)),
        batch.map((row) => row.kind === 'city'),
        batch.map((row) => row.isCapital ?? false),
        batch.map((row) => row.osmType),
        batch.map((row) => row.osmId),
      ],
    );
  }
}

/** Names in the app's languages from Natural Earth's NAME_EN / name_en columns (it has 11 of the 24). */
function namesOf(
  props: Record<string, unknown>,
  prefix: 'NAME_' | 'name_',
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const lang of DESTINATION_LANGUAGES) {
    const key =
      prefix === 'NAME_' ? `NAME_${lang.toUpperCase()}` : `name_${lang}`;
    const value = text(props[key]);
    if (value) names[lang] = value.slice(0, 200);
  }
  return names;
}

/** The box of a (Multi)Polygon's largest part. */
export function largestPartBox(
  geometry: Feature['geometry'],
): DestinationRow['box'] {
  const polygons =
    geometry?.type === 'Polygon'
      ? [geometry.coordinates]
      : geometry?.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)
        ? geometry.coordinates
        : [];
  let best: { area: number; box: NonNullable<DestinationRow['box']> } | null =
    null;
  for (const polygon of polygons as unknown[]) {
    const ring = Array.isArray(polygon) ? (polygon[0] as unknown) : null;
    if (!Array.isArray(ring) || ring.length < 4) continue;
    const points = ring.filter(
      (point): point is [number, number] =>
        Array.isArray(point) &&
        typeof point[0] === 'number' &&
        typeof point[1] === 'number',
    );
    if (points.length < 4) continue;
    let area = 0;
    for (let i = 0; i < points.length - 1; i++) {
      area += points[i][0] * points[i + 1][1] - points[i + 1][0] * points[i][1];
    }
    area = Math.abs(area) / 2;
    if (best && area <= best.area) continue;
    const lngs = points.map((point) => point[0]);
    const lats = points.map((point) => point[1]);
    best = {
      area,
      box: {
        minLat: Math.min(...lats),
        minLng: Math.min(...lngs),
        maxLat: Math.max(...lats),
        maxLng: Math.max(...lngs),
      },
    };
  }
  return best?.box ?? null;
}

function isoCode(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value) ? value : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
