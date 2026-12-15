import {
  kindOfLevel,
  largestPartBox,
  naturalEarthCity,
  naturalEarthCountry,
  naturalEarthRegion,
  naturalEarthRows,
  searchTextOf,
} from './destinations';

const square = (west: number, south: number, size: number) => [
  [
    [west, south],
    [west + size, south],
    [west + size, south + size],
    [west, south + size],
    [west, south],
  ],
];

describe('destinations', () => {
  it('writes every name once, normalized, between pipes', () => {
    expect(searchTextOf('Wien', { en: 'Vienna', de: 'Wien', hu: 'Bécs' })).toBe(
      '|wien|vienna|becs|',
    );
  });

  it('names OSM admin levels as Photon does', () => {
    expect([2, 4, 6, 8, 9].map(kindOfLevel)).toEqual([
      'country',
      'state',
      'county',
      'city',
      'district',
    ]);
  });

  it("boxes a country by its largest part (France, not French Guiana's ocean between)", () => {
    expect(
      largestPartBox({
        type: 'MultiPolygon',
        coordinates: [square(-54, 2, 2), square(-5, 42, 10)],
      }),
    ).toEqual({ minLat: 42, minLng: -5, maxLat: 52, maxLng: 5 });
    expect(largestPartBox(null)).toBeNull();
  });

  it('reads a Natural Earth country by its own code, also where ISO_A2 is -99 (France)', () => {
    expect(
      naturalEarthCountry({
        geometry: { type: 'Polygon', coordinates: square(-5, 42, 10) },
        properties: {
          NAME: 'France',
          NAME_EN: 'France',
          NAME_DE: 'Frankreich',
          NAME_HU: 'Franciaország',
          ISO_A2: '-99',
          ISO_A2_EH: 'FR',
          LABEL_X: 2.5,
          LABEL_Y: 46.7,
          POP_EST: 67059887,
        },
      }),
    ).toEqual({
      kind: 'country',
      name: 'France',
      names: { en: 'France', de: 'Frankreich', hu: 'Franciaország' },
      lat: 46.7,
      lng: 2.5,
      box: { minLat: 42, minLng: -5, maxLat: 52, maxLng: 5 },
      countryCode: 'FR',
      population: 67059887,
      osmType: null,
      osmId: null,
    });
    expect(
      naturalEarthCountry({
        properties: { NAME: 'Somaliland', ISO_A2_EH: '-99' },
      }),
    ).toBeNull();
  });

  it('reads a Natural Earth region with its names', () => {
    expect(
      naturalEarthRegion({
        geometry: { type: 'Polygon', coordinates: square(9, 47, 4) },
        properties: {
          name: 'Bayern',
          name_en: 'Bavaria',
          name_de: 'Bayern',
          name_hu: 'Bajorország',
          iso_a2: 'DE',
          latitude: 48.9,
          longitude: 11.4,
        },
      }),
    ).toMatchObject({
      kind: 'state',
      name: 'Bayern',
      names: { en: 'Bavaria', de: 'Bayern', hu: 'Bajorország' },
      countryCode: 'DE',
      box: { minLat: 47, minLng: 9, maxLat: 51, maxLng: 13 },
    });
  });

  it("boxes a Natural Earth city by its smaller built-up area box, or not at all when the point isn't inside", () => {
    const paris = {
      NAME: 'Paris',
      NAME_EN: 'Paris',
      NAME_HU: 'Párizs',
      ISO_A2: 'FR',
      LATITUDE: 48.8667,
      LONGITUDE: 2.3333,
      POP_MAX: 9904000,
      MIN_BBXMIN: 1.658333,
      MAX_BBXMIN: 2.152754,
      MIN_BBXMAX: 2.658336,
      MAX_BBXMAX: 2.925,
      MIN_BBYMIN: 48.491667,
      MAX_BBYMIN: 48.591667,
      MIN_BBYMAX: 49.183333,
      MAX_BBYMAX: 49.183333,
    };
    expect(naturalEarthCity({ properties: paris })).toMatchObject({
      kind: 'city',
      names: { en: 'Paris', hu: 'Párizs' },
      population: 9904000,
      box: {
        minLng: 2.152754,
        maxLng: 2.658336,
        minLat: 48.591667,
        maxLat: 49.183333,
      },
    });
    expect(
      naturalEarthCity({
        properties: { ...paris, MAX_BBXMIN: 0, MIN_BBXMAX: 0 },
      })?.box,
    ).toBeNull();
  });

  it('reads a whole file and skips what it cannot read', () => {
    expect(
      naturalEarthRows('cities', {
        features: [
          { properties: { NAME: 'Graz', LATITUDE: 47.07, LONGITUDE: 15.43 } },
          { properties: { NAME: 'Nowhere' } },
        ],
      }).map((row) => row.name),
    ).toEqual(['Graz']);
    expect(naturalEarthRows('countries', {})).toEqual([]);
  });
});
