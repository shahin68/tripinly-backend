import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import type { Bbox } from './bbox';
import type { SearchResultDto } from './places.dto';

/** The public Photon can be slow at busy times; past this, search shows our places only. */
const PHOTON_TIMEOUT_MS = 4_000;
const PHOTON_LIMIT = 12;
/** How far from the map's centre the address naming its city may be. */
const CITY_REVERSE_RADIUS_KM = 2;
/** How far from a tapped point an address may be to name it. */
const REVERSE_RADIUS_KM = 0.1;
/** Languages the public Photon index has names for; others get local names. */
const PHOTON_LANGUAGES = new Set(['en', 'de', 'fr']);
const OSM_TYPE: Record<string, SearchResultDto['osmType']> = {
  N: 'node',
  W: 'way',
  R: 'relation',
};

export interface PhotonFeature {
  geometry?: { type?: string; coordinates?: unknown };
  properties?: Record<string, unknown>;
}

export interface PhotonQuery {
  q: string;
  lang: string;
  near?: { lat: number; lng: number };
  /** Only these Photon layers (e.g. `city`, `country`); all when absent. */
  layers?: readonly string[];
}

/**
 * Photon (OSM geocoder) for addresses, streets and cities. Results carry no
 * id: the client sends name + location (+ OSM ids) when adding a marker. A
 * quick failure (network error or a 5xx) is retried once; any other failure
 * or a timeout returns no results, and search then shows our places only.
 */
@Injectable()
export class PhotonClient {
  private readonly logger = new Logger(PhotonClient.name);

  constructor(private readonly config: ConfigService<Env, true>) {}

  async search({
    q,
    lang,
    near,
    layers,
  }: PhotonQuery): Promise<SearchResultDto[]> {
    const url = new URL(
      '/api',
      this.config.get('PHOTON_BASE_URL', { infer: true }),
    );
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(PHOTON_LIMIT));
    if (PHOTON_LANGUAGES.has(lang)) url.searchParams.set('lang', lang);
    for (const layer of layers ?? []) url.searchParams.append('layer', layer);
    if (near) {
      url.searchParams.set('lat', String(near.lat));
      url.searchParams.set('lon', String(near.lng));
    }
    try {
      const body = await fetchPhoton(url);
      return Array.isArray(body.features)
        ? body.features.flatMap(
            (feature: PhotonFeature) => toResult(feature) ?? [],
          )
        : [];
    } catch (error) {
      // No query text or coordinates in logs.
      this.logger.warn(`Photon search failed: ${describe(error)}`);
      return [];
    }
  }

  /**
   * The bounds of the city or town a point is in (Photon's `extent` of it), or
   * null when there's none or Photon fails: the address nearest the point names
   * its city, and the city by that name nearest the point gives the bounds.
   */
  async cityAt({
    lat,
    lng,
    lang,
  }: {
    lat: number;
    lng: number;
    lang: string;
  }): Promise<Bbox | null> {
    const base = this.config.get('PHOTON_BASE_URL', { infer: true });
    try {
      const reverse = new URL('/reverse', base);
      reverse.searchParams.set('lat', String(lat));
      reverse.searchParams.set('lon', String(lng));
      reverse.searchParams.set('limit', '1');
      reverse.searchParams.set('radius', String(CITY_REVERSE_RADIUS_KM));
      if (PHOTON_LANGUAGES.has(lang)) reverse.searchParams.set('lang', lang);
      const [here] = featuresOf(await fetchPhoton(reverse));
      const props = here?.properties ?? {};
      const name =
        text(props.city) ??
        (props.type === 'city' ? text(props.name) : undefined);
      if (!name) return null;
      const search = new URL('/api', base);
      search.searchParams.set('q', name);
      search.searchParams.set('limit', '1');
      search.searchParams.set('layer', 'city');
      search.searchParams.set('lat', String(lat));
      search.searchParams.set('lon', String(lng));
      if (PHOTON_LANGUAGES.has(lang)) search.searchParams.set('lang', lang);
      const [city] = featuresOf(await fetchPhoton(search));
      return extentOf(city);
    } catch (error) {
      // No coordinates in logs.
      this.logger.warn(`Photon city lookup failed: ${describe(error)}`);
      return null;
    }
  }

  /**
   * The country (ISO 3166-1 alpha-2), region and city a point is in, from the nearest feature Photon has there, in
   * local spelling (no `lang`, so every lookup names an area the same way). Country '' when Photon names none (out
   * at sea). Throws when Photon fails, so the background fill tries again later.
   */
  async areaAt({ lat, lng }: { lat: number; lng: number }): Promise<PlaceArea> {
    const url = new URL(
      '/reverse',
      this.config.get('PHOTON_BASE_URL', { infer: true }),
    );
    url.searchParams.set('lat', String(lat));
    url.searchParams.set('lon', String(lng));
    url.searchParams.set('limit', '1');
    const [feature] = featuresOf(await fetchPhoton(url));
    return areaOf(feature);
  }

  /** The nearest address or named feature at a point, or null (also on any failure). */
  async reverse({
    lat,
    lng,
    lang,
  }: {
    lat: number;
    lng: number;
    lang: string;
  }): Promise<SearchResultDto | null> {
    const url = new URL(
      '/reverse',
      this.config.get('PHOTON_BASE_URL', { infer: true }),
    );
    url.searchParams.set('lat', String(lat));
    url.searchParams.set('lon', String(lng));
    url.searchParams.set('limit', '1');
    url.searchParams.set('radius', String(REVERSE_RADIUS_KM));
    if (PHOTON_LANGUAGES.has(lang)) url.searchParams.set('lang', lang);
    try {
      const body = await fetchPhoton(url);
      const [feature] = Array.isArray(body.features) ? body.features : [];
      return feature ? toResult(feature as PhotonFeature) : null;
    } catch (error) {
      // No coordinates in logs.
      this.logger.warn(`Photon reverse failed: ${describe(error)}`);
      return null;
    }
  }
}

/**
 * GETs a Photon URL within `PHOTON_TIMEOUT_MS`. A network error or a 5xx is
 * tried once more; a timeout or a 4xx (e.g. a rate limit) is not.
 */
async function fetchPhoton(url: URL): Promise<{ features?: unknown }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'Tripinly/1.0', Accept: 'application/json' },
        signal: AbortSignal.timeout(PHOTON_TIMEOUT_MS),
      });
      if (!response.ok) throw new PhotonHttpError(response.status);
      return (await response.json()) as { features?: unknown };
    } catch (error) {
      const retryable =
        error instanceof PhotonHttpError
          ? error.status >= 500
          : (error as { name?: unknown } | null)?.name !== 'TimeoutError';
      if (attempt > 1 || !retryable) throw error;
    }
  }
}

function featuresOf(body: { features?: unknown }): PhotonFeature[] {
  return Array.isArray(body.features) ? (body.features as PhotonFeature[]) : [];
}

/** Photon's `extent` ([west, north, east, south]) as a box, or null. */
export function extentOf(feature: PhotonFeature | undefined): Bbox | null {
  const extent = feature?.properties?.extent;
  if (
    !Array.isArray(extent) ||
    extent.length !== 4 ||
    !extent.every(
      (value) => typeof value === 'number' && Number.isFinite(value),
    )
  ) {
    return null;
  }
  const [west, north, east, south] = extent as number[];
  if (west >= east || south >= north) return null;
  return { minLng: west, minLat: south, maxLng: east, maxLat: north };
}

/** Photon types that are areas a person picks as a place to explore. */
const AREA_TYPES = new Set([
  'country',
  'state',
  'county',
  'city',
  'district',
  'locality',
]);

/** An area's box (west, south, east, north) for Explore's picked place, or null. */
function boundsOf(feature: PhotonFeature): SearchResultDto['bounds'] {
  if (!AREA_TYPES.has(String(feature.properties?.type))) return null;
  const box = extentOf(feature);
  return box
    ? {
        west: box.minLng,
        south: box.minLat,
        east: box.maxLng,
        north: box.maxLat,
      }
    : null;
}

/** The failure's kind (and HTTP status), never the query or coordinates. */
function describe(error: unknown): string {
  if (error instanceof PhotonHttpError) return error.message;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : 'unknown error';
}

class PhotonHttpError extends Error {
  override name = 'PhotonHttpError';

  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Where a point is: country code ('' when unknown), region and city (null when Photon names none). */
export interface PlaceArea {
  countryCode: string;
  region: string | null;
  city: string | null;
}

/** The area a feature is in; a city or region feature itself names its own. */
export function areaOf(feature: PhotonFeature | undefined): PlaceArea {
  const props = feature?.properties ?? {};
  const name = text(props.name)?.slice(0, 120);
  return {
    countryCode: countryCodeOf(feature),
    region:
      (text(props.state) ?? (props.type === 'state' ? name : undefined))?.slice(
        0,
        120,
      ) ?? null,
    city:
      (text(props.city) ?? (props.type === 'city' ? name : undefined))?.slice(
        0,
        120,
      ) ?? null,
  };
}

/** A feature's `countrycode` as two upper-case letters, or ''. */
export function countryCodeOf(feature: PhotonFeature | undefined): string {
  const code = text(feature?.properties?.countrycode)?.toUpperCase();
  return code && /^[A-Z]{2}$/.test(code) ? code : '';
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function toResult(feature: PhotonFeature): SearchResultDto | null {
  const props = feature.properties ?? {};
  const coordinates = feature.geometry?.coordinates;
  if (feature.geometry?.type !== 'Point' || !Array.isArray(coordinates))
    return null;
  const [lng, lat] = coordinates as unknown[];
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;

  const street = [text(props.street), text(props.housenumber)]
    .filter(Boolean)
    .join(' ');
  const name = text(props.name) ?? (street || undefined);
  if (!name) return null;

  const city = text(props.city) ?? text(props.district) ?? text(props.county);
  const address = [
    street && street !== name ? street : undefined,
    city && city !== name ? city : undefined,
    text(props.country) !== name ? text(props.country) : undefined,
  ].filter(Boolean);

  const osmType = OSM_TYPE[String(props.osm_type)] ?? null;
  const osmId =
    typeof props.osm_id === 'number' &&
    Number.isSafeInteger(props.osm_id) &&
    props.osm_id > 0
      ? String(props.osm_id)
      : null;

  return {
    source: 'photon',
    id: null,
    name: name.slice(0, 120),
    category: null,
    location: { lat, lng },
    isTripinly: false,
    hotCount: 0,
    prominence: 0,
    type: text(props.type) ?? null,
    address: address.length ? address.join(', ') : null,
    osmType: osmType && osmId ? osmType : null,
    osmId: osmType && osmId ? osmId : null,
    brand: null,
    bounds: boundsOf(feature),
    countryCode: countryCodeOf(feature) || null,
  };
}
