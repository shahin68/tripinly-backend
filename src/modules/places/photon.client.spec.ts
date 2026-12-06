import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { areaOf, extentOf, PhotonClient, toResult } from './photon.client';

describe('Photon result mapping', () => {
  it('maps a city with OSM ids', () => {
    expect(
      toResult({
        geometry: { type: 'Point', coordinates: [16.3725, 48.2083] },
        properties: {
          osm_type: 'R',
          osm_id: 109166,
          name: 'Wien',
          type: 'city',
          country: 'Österreich',
          countrycode: 'at',
          extent: [16.18, 48.32, 16.58, 48.12],
        },
      }),
    ).toEqual({
      source: 'photon',
      id: null,
      name: 'Wien',
      category: null,
      location: { lat: 48.2083, lng: 16.3725 },
      isTripinly: false,
      hotCount: 0,
      prominence: 0,
      type: 'city',
      address: 'Österreich',
      osmType: 'relation',
      osmId: '109166',
      brand: null,
      // An area's box, for Explore's picked place.
      bounds: { west: 16.18, south: 48.12, east: 16.58, north: 48.32 },
      // Its country, for Explore's picked place (Shahin 2026-12-06).
      countryCode: 'AT',
    });
  });

  it('names the area a point is in, the same way for every lookup', () => {
    // An address: its city and region.
    expect(
      areaOf({
        properties: {
          type: 'house',
          city: 'Wien',
          state: 'Wien',
          countrycode: 'AT',
        },
      }),
    ).toEqual({ countryCode: 'AT', region: 'Wien', city: 'Wien' });
    // A city or region names itself.
    expect(
      areaOf({
        properties: {
          type: 'city',
          name: 'Graz',
          state: 'Steiermark',
          countrycode: 'at',
        },
      }),
    ).toEqual({ countryCode: 'AT', region: 'Steiermark', city: 'Graz' });
    expect(
      areaOf({
        properties: { type: 'state', name: 'Tirol', countrycode: 'AT' },
      }),
    ).toEqual({ countryCode: 'AT', region: 'Tirol', city: null });
    // Out at sea, or a code that isn't one: '' and nothing else.
    expect(areaOf(undefined)).toEqual({
      countryCode: '',
      region: null,
      city: null,
    });
    expect(areaOf({ properties: { countrycode: 'xyz' } }).countryCode).toBe('');
  });

  it('names an address by street and number', () => {
    const result = toResult({
      geometry: { type: 'Point', coordinates: [16.37, 48.2] },
      properties: {
        osm_type: 'N',
        osm_id: 5,
        street: 'Stephansplatz',
        housenumber: '1',
        city: 'Wien',
        country: 'Österreich',
        type: 'house',
      },
    });
    expect(result?.name).toBe('Stephansplatz 1');
    expect(result?.address).toBe('Wien, Österreich');
    expect(result?.bounds).toBeNull();
  });

  it('drops unusable features', () => {
    expect(
      toResult({
        geometry: { type: 'Point', coordinates: [1, 2] },
        properties: {},
      }),
    ).toBeNull();
    expect(
      toResult({
        geometry: { type: 'LineString', coordinates: [] },
        properties: { name: 'x' },
      }),
    ).toBeNull();
  });
});

describe('Photon requests', () => {
  const client = new PhotonClient({
    get: () => 'https://photon.test',
  } as unknown as ConfigService<Env, true>);
  const vienna = {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [16.3725, 48.2083] },
    properties: { name: 'Wien', type: 'city' },
  };
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('tries once more after a quick failure', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(Response.json({ features: [vienna] }));

    const results = await client.search({ q: 'Wien', lang: 'en' });

    expect(results.map((result) => result.name)).toEqual(['Wien']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after a second failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(client.search({ q: 'Wien', lang: 'en' })).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("doesn't retry a rate limit or a timeout", async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429 }));
    await expect(client.search({ q: 'Wien', lang: 'en' })).resolves.toEqual([]);

    fetchMock.mockRejectedValueOnce(
      new DOMException('The operation timed out.', 'TimeoutError'),
    );
    await expect(
      client.reverse({ lat: 48.2, lng: 16.37, lang: 'en' }),
    ).resolves.toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Photon city extent', () => {
  it("reads Photon's [west, north, east, south] extent as a box", () => {
    expect(
      extentOf({ properties: { extent: [16.18, 48.32, 16.58, 48.12] } }),
    ).toEqual({ minLng: 16.18, minLat: 48.12, maxLng: 16.58, maxLat: 48.32 });
  });

  it('gives nothing for a missing or broken extent', () => {
    expect(extentOf(undefined)).toBeNull();
    expect(extentOf({ properties: {} })).toBeNull();
    expect(
      extentOf({ properties: { extent: [16.58, 48.32, 16.18, 48.12] } }),
    ).toBeNull();
    expect(extentOf({ properties: { extent: ['a', 1, 2, 3] } })).toBeNull();
  });
});
