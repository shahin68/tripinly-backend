import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { Bbox } from './bbox';
import { normalizePlaceName } from './normalize-name';
import type { SearchResultDto } from './places.dto';

/** As many as Photon gives. */
const DESTINATION_LIMIT = 12;
/** A city's box for the map search comes from a border from state (4) down to town (8), the most local one. */
const CITY_LEVELS = { min: 4, max: 8 } as const;
/** A trip's saved point this far from a destination of its name is still that one: old trips have shifted points. */
const SAME_DESTINATION_METERS = 30_000;
/** Closer than this it is the very one that was picked (the city, not the county of the same name). */
const PICKED_METERS = 50;
const KM_PER_DEGREE = 111.2;
/** The town APP_CITY_VIEW_TOWN_KM speaks of. */
const TOWN_PEOPLE = 10_000;

interface DestinationHit {
  kind: string;
  name: string;
  names: Record<string, string> | null;
  lat: number;
  lng: number;
  minLat: number | null;
  minLng: number | null;
  maxLat: number | null;
  maxLng: number | null;
  countryCode: string | null;
  osmType: 'node' | 'way' | 'relation' | null;
  osmId: bigint | null;
  prefix: boolean;
  countryName: string | null;
  countryNames: Record<string, string> | null;
}

/**
 * Cities, regions and countries from our own `destinations` table (filled by the OSM import from our borders and
 * Natural Earth; osm-import/destinations.ts), so they are found in milliseconds, without Photon (Shahin, 2026-12-15).
 */
@Injectable()
export class DestinationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Destinations whose name contains what was typed, or nearly (a typo), best first: a name that is exactly it,
   * then names that start with it; of those capitals, then big cities, then the rest by population, where countries
   * lead and towns follow (Shahin, 2026-12-29). `startsWith` says whether any name starts with what was typed.
   */
  async search(
    query: string,
    lang: string,
  ): Promise<{ items: SearchResultDto[]; startsWith: boolean }> {
    const typed = normalizePlaceName(query).replace(/\|/g, ' ').trim();
    if (!typed) return { items: [], startsWith: false };
    const like = typed.replace(/[\\%_]/g, (char) => `\\${char}`);
    const bigCity = this.config.get('APP_SEARCH_BIG_CITY_POPULATION', {
      infer: true,
    });
    const rows = await this.prisma.$queryRaw<DestinationHit[]>`
      SELECT d.kind, d.name, d.names, d.lat, d.lng, d."minLat", d."minLng", d."maxLat", d."maxLng",
        d."countryCode", d."osmType"::text AS "osmType", d."osmId",
        d."searchText" LIKE ${`%|${like}%`} AS prefix,
        c.name AS "countryName", c.names AS "countryNames"
      FROM destinations d
      LEFT JOIN LATERAL (
        SELECT name, names FROM destinations c
        WHERE c.kind = 'country' AND c."countryCode" = d."countryCode" AND d.kind <> 'country'
        LIMIT 1
      ) c ON true
      WHERE d."searchText" LIKE ${`%${like}%`} OR ${typed} <% d."searchText"
      ORDER BY d."searchText" LIKE ${`%|${like}|%`} DESC,
        d."searchText" LIKE ${`%|${like}%`} DESC,
        d."isCapital" DESC,
        (d."isCity" AND d.population >= ${bigCity}) DESC,
        d.population DESC,
        CASE d.kind WHEN 'country' THEN 0 WHEN 'state' THEN 1 WHEN 'city' THEN 2 WHEN 'county' THEN 3 ELSE 4 END,
        word_similarity(${typed}, d."searchText") DESC,
        d.name
      LIMIT ${DESTINATION_LIMIT}`;
    return {
      items: rows.map((row) => toResult(row, lang)),
      startsWith: rows.some((row) => row.prefix),
    };
  }

  /**
   * What an empty trip's map shows for its destination (Shahin, 2027-01-01): a city around its centre, wider the more
   * people live there; a country, region or district whole. Found by name near the trip's point, so trips made before
   * the centres were exact open right too. Null when it isn't ours (a small town abroad).
   */
  async viewOf(destination: {
    name: string;
    location: { lat: number; lng: number };
  }): Promise<Bbox | null> {
    const name = normalizePlaceName(destination.name)
      .replace(/\|/g, ' ')
      .trim();
    if (!name) return null;
    const like = `%|${name.replace(/[\\%_]/g, (char) => `\\${char}`)}|%`;
    const { lat, lng } = destination.location;
    const [row] = await this.prisma.$queryRaw<
      (Pick<
        DestinationHit,
        'lat' | 'lng' | 'minLat' | 'minLng' | 'maxLat' | 'maxLng'
      > & { isCity: boolean; population: number })[]
    >`
      SELECT d.lat, d.lng, d."minLat", d."minLng", d."maxLat", d."maxLng", d."isCity", d.population
      FROM destinations d
      CROSS JOIN LATERAL (
        SELECT ST_Distance(ST_MakePoint(d.lng, d.lat)::geography, ST_MakePoint(${lng}, ${lat})::geography) AS meters
      ) away
      WHERE d."searchText" LIKE ${like} AND away.meters <= ${SAME_DESTINATION_METERS}
      ORDER BY away.meters <= ${PICKED_METERS} DESC, d."isCity" DESC, away.meters
      LIMIT 1`;
    if (!row) return null;
    if (row.isCity) return this.cityView(row);
    const { minLat, minLng, maxLat, maxLng } = row;
    return minLat !== null &&
      minLng !== null &&
      maxLat !== null &&
      maxLng !== null
      ? { minLat, minLng, maxLat, maxLng }
      : null;
  }

  /** Twice the width for 16 times the people: 3 km for a town of 10,000, 11 km for Vienna. */
  private cityView(city: {
    lat: number;
    lng: number;
    population: number;
  }): Bbox {
    const town = this.config.get('APP_CITY_VIEW_TOWN_KM', { infer: true });
    const max = this.config.get('APP_CITY_VIEW_MAX_KM', { infer: true });
    // Nobody counted: shown like a small town.
    const people = city.population || TOWN_PEOPLE;
    const km = Math.min(
      max,
      Math.max(town / 2, town * (people / TOWN_PEOPLE) ** 0.25),
    );
    const latHalf = km / 2 / KM_PER_DEGREE;
    const lngHalf = latHalf / Math.cos((city.lat * Math.PI) / 180);
    return {
      minLat: city.lat - latHalf,
      minLng: city.lng - lngHalf,
      maxLat: city.lat + latHalf,
      maxLng: city.lng + lngHalf,
    };
  }

  /**
   * The box of the most local city, town or region one of our borders puts the point in (Austria and Hungary),
   * or null where we have none: the caller then asks Photon. The point is used for this query only.
   */
  async cityAt(point: { lat: number; lng: number }): Promise<Bbox | null> {
    const [row] = await this.prisma.$queryRaw<
      {
        minLat: number | null;
        minLng: number | null;
        maxLat: number | null;
        maxLng: number | null;
      }[]
    >`
      SELECT d."minLat", d."minLng", d."maxLat", d."maxLng"
      FROM area_border_parts p
      JOIN area_borders b ON b.id = p."borderId"
      JOIN destinations d ON d."osmType" = b."osmType" AND d."osmId" = b."osmId"
      WHERE b."adminLevel" BETWEEN ${CITY_LEVELS.min} AND ${CITY_LEVELS.max}
        AND ST_Intersects(p.geom, ST_SetSRID(ST_MakePoint(${point.lng}, ${point.lat}), 4326))
      ORDER BY b."adminLevel" DESC
      LIMIT 1`;
    if (!row) return null;
    const { minLat, minLng, maxLat, maxLng } = row;
    return minLat !== null &&
      minLng !== null &&
      maxLat !== null &&
      maxLng !== null
      ? { minLat, minLng, maxLat, maxLng }
      : null;
  }
}

/** Shaped like a Photon area, so the apps and Explore treat it the same. */
function toResult(row: DestinationHit, lang: string): SearchResultDto {
  const name = row.names?.[lang] ?? row.name;
  const country = row.countryNames?.[lang] ?? row.countryName;
  const { minLat, minLng, maxLat, maxLng } = row;
  return {
    source: 'photon',
    id: null,
    name,
    category: null,
    location: { lat: row.lat, lng: row.lng },
    isPindover: false,
    hotCount: 0,
    prominence: 0,
    type: row.kind,
    address: country && country !== name ? country : null,
    osmType: row.osmType && row.osmId !== null ? row.osmType : null,
    osmId: row.osmType && row.osmId !== null ? row.osmId.toString() : null,
    brand: null,
    bounds:
      minLat !== null && minLng !== null && maxLat !== null && maxLng !== null
        ? { west: minLng, south: minLat, east: maxLng, north: maxLat }
        : null,
    countryCode: row.countryCode,
  };
}
