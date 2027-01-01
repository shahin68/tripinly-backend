import { createReadStream } from 'node:fs';
import type { Client } from 'pg';
import { linesOf } from '../../common/text/lines';

/**
 * The centre of every city and town as OpenStreetMap marks it (Shahin, 2027-01-01: cities opened shifted). Natural
 * Earth's points are up to 2 km off and the middle of a border up to 5 km, so a border takes its `admin_centre` or
 * `label` point, else the place point of the same name inside it.
 */

/** The places that can be a city's centre. */
const PLACES = ['city', 'town', 'village', 'suburb', 'borough', 'hamlet'];
/** Kept beside the borders: these places, and the borders' own members. */
export const CENTRE_PLACE_FILTER = `n/place=${PLACES.join(',')}`;
const CENTRE_ROLES = ['admin_centre', 'label'];
const CENTRE_BATCH = 5000;

export interface PlacePoint {
  id: string;
  name: string;
  /** Lower is better: a city before a hamlet of the same name. */
  rank: number;
  population: number | null;
  lat: number;
  lng: number;
}

export interface CentreMember {
  relationId: string;
  nodeId: string;
  /** 0 admin_centre, 1 label. */
  role: number;
}

/** One line of osmium's OPL text: a place point, a border's centre members, or nothing we use. */
export function parseCentreLine(line: string): {
  place?: PlacePoint;
  members?: CentreMember[];
} {
  const [id, ...rest] = line.split(' ');
  const fields = new Map(rest.map((field) => [field[0], field.slice(1)]));
  if (id[0] === 'r') {
    const members = (fields.get('M') ?? '').split(',').flatMap((member) => {
      const [, nodeId, role] = /^n(\d+)@(.*)$/.exec(member) ?? [];
      const index = CENTRE_ROLES.indexOf(role);
      return index < 0
        ? []
        : [{ relationId: id.slice(1), nodeId, role: index }];
    });
    return { members };
  }
  if (id[0] !== 'n') return {};
  const tags = new Map(
    (fields.get('T') ?? '')
      .split(',')
      .map((tag) => tag.split('=').map(decodeOpl) as [string, string]),
  );
  const name = tags.get('name')?.trim();
  const rank = PLACES.indexOf(tags.get('place') ?? '');
  const lat = Number(fields.get('y') || NaN);
  const lng = Number(fields.get('x') || NaN);
  if (!name || rank < 0 || Number.isNaN(lat) || Number.isNaN(lng)) return {};
  const population = tags.get('population')?.trim() ?? '';
  return {
    place: {
      id: id.slice(1),
      name: name.slice(0, 200),
      rank,
      population: /^\d{1,9}$/.test(population) ? Number(population) : null,
      lat,
      lng,
    },
  };
}

/** OPL writes special characters as %hex%. */
const decodeOpl = (value: string) =>
  value.replace(/%([0-9a-f]+)%/gi, (_, hex: string) =>
    String.fromCodePoint(parseInt(hex, 16)),
  );

/**
 * Gives the borders saveBorders just saved (still in border_staging) their centres, also those a neighbouring region
 * saw first. A border without a centre in this extract keeps the one it had. Only a border that is the city itself
 * gets one: a town's border (8) always, another one when it carries the place's name (Wien, Graz, "Klagenfurt am
 * Wörthersee", but not "Bezirk Liezen", which shows whole). A point belongs to one border, the most local one up to a
 * town's. Returns how many got one.
 */
export async function saveCentres(db: Client, file: string): Promise<number> {
  await db.query(`
    CREATE TEMP TABLE IF NOT EXISTS centre_places (
      id bigint NOT NULL, name text NOT NULL, rank int NOT NULL, population int, lat float8 NOT NULL, lng float8 NOT NULL
    )`);
  await db.query(`
    CREATE TEMP TABLE IF NOT EXISTS centre_members (relation_id bigint NOT NULL, node_id bigint NOT NULL, role int NOT NULL)`);
  await db.query('TRUNCATE centre_places, centre_members');
  let places: PlacePoint[] = [];
  let members: CentreMember[] = [];
  for await (const line of linesOf(createReadStream(file))) {
    const parsed = parseCentreLine(line);
    if (parsed.place) places.push(parsed.place);
    if (parsed.members) members.push(...parsed.members);
    if (places.length + members.length >= CENTRE_BATCH) {
      await stage(db, places, members);
      places = [];
      members = [];
    }
  }
  await stage(db, places, members);
  await db.query('ANALYZE centre_places, centre_members');

  // One statement, so search never sees a border between its old and its new centre.
  const { rows } = await db.query<{ count: string }>(
    `WITH imported AS (
       SELECT b.id, b.name, b."adminLevel", b."osmType", b."osmId" FROM area_borders b
       JOIN border_staging s ON s.osm_type::"OsmType" = b."osmType" AND s.osm_id = b."osmId"
       WHERE b."adminLevel" BETWEEN 3 AND 9
     ), candidates AS (
       SELECT b.id AS border_id, b."adminLevel" AS level, c.id AS place_id, m.role AS source, c.rank
       FROM imported b
       JOIN centre_members m ON b."osmType" = 'relation' AND m.relation_id = b."osmId"
       JOIN centre_places c ON c.id = m.node_id
       WHERE (b."adminLevel" = 8 OR (c.rank <= 2 AND (b.name = c.name OR starts_with(b.name, c.name || ' '))))
       UNION ALL
       SELECT b.id, b."adminLevel", c.id, 2, c.rank
       FROM imported b
       JOIN centre_places c ON c.name = b.name AND (b."adminLevel" = 8 OR c.rank <= 2)
       WHERE EXISTS (
         SELECT 1 FROM area_border_parts p
         WHERE p."borderId" = b.id AND ST_Intersects(p.geom, ST_SetSRID(ST_MakePoint(c.lng, c.lat), 4326)))
     ), one_border AS (
       SELECT DISTINCT ON (place_id) * FROM candidates ORDER BY place_id, level > 8, level DESC, source
     ), one_place AS (
       SELECT DISTINCT ON (border_id) * FROM one_border ORDER BY border_id, source, rank, place_id
     ), saved AS (
       UPDATE area_borders b SET "osmCentreLat" = c.lat, "osmCentreLng" = c.lng, "osmCentrePopulation" = c.population
       FROM one_place
       JOIN (SELECT DISTINCT ON (id) * FROM centre_places) c ON c.id = one_place.place_id
       WHERE b.id = one_place.border_id
       RETURNING 1
     )
     SELECT count(*) AS count FROM saved`,
  );
  return Number(rows[0].count);
}

async function stage(
  db: Client,
  places: PlacePoint[],
  members: CentreMember[],
): Promise<void> {
  await db.query(
    `INSERT INTO centre_places (id, name, rank, population, lat, lng)
     SELECT * FROM unnest($1::bigint[], $2::text[], $3::int[], $4::int[], $5::float8[], $6::float8[])`,
    [
      places.map((place) => place.id),
      places.map((place) => place.name),
      places.map((place) => place.rank),
      places.map((place) => place.population),
      places.map((place) => place.lat),
      places.map((place) => place.lng),
    ],
  );
  await db.query(
    `INSERT INTO centre_members (relation_id, node_id, role)
     SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::int[])`,
    [
      members.map((member) => member.relationId),
      members.map((member) => member.nodeId),
      members.map((member) => member.role),
    ],
  );
}
