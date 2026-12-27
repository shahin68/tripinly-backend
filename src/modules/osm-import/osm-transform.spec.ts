import {
  categoryFor,
  imageTagsHash,
  parseFeatureId,
  tagProminence,
  transformFeature,
  wikidataIds,
} from './osm-transform';

describe('categoryFor', () => {
  it.each([
    [{ amenity: 'cafe' }, 'cafe'],
    [{ amenity: 'ice_cream' }, 'cafe'],
    [{ shop: 'coffee' }, 'cafe'],
    [{ shop: 'bakery' }, 'bakery'],
    [{ amenity: 'food_court' }, 'restaurant'],
    [{ amenity: 'fast_food' }, 'fast_food'],
    [{ amenity: 'biergarten' }, 'bar'],
    [{ amenity: 'nightclub' }, 'nightlife'],
    [{ craft: 'winery' }, 'winery'],
    [{ tourism: 'viewpoint' }, 'viewpoint'],
    [{ tourism: 'zoo' }, 'zoo'],
    [{ tourism: 'aquarium' }, 'zoo'],
    [{ tourism: 'theme_park' }, 'attraction'],
    [{ tourism: 'gallery' }, 'museum'],
    [{ historic: 'castle' }, 'historic'],
    [{ leisure: 'garden' }, 'park'],
    [{ leisure: 'nature_reserve' }, 'nature'],
    [{ natural: 'waterfall' }, 'nature'],
    [{ natural: 'beach' }, 'beach'],
    [{ amenity: 'cinema' }, 'cinema'],
    [{ amenity: 'theatre' }, 'entertainment'],
    [{ tourism: 'artwork' }, 'entertainment'],
    [{ shop: 'mall' }, 'shopping'],
    [{ shop: 'clothes', brand: 'Zara' }, 'shopping'],
    [{ shop: 'boutique', 'brand:wikidata': 'Q178516' }, 'shopping'],
    [{ shop: 'jewelry', wikidata: 'Q1' }, 'shopping'],
    [{ amenity: 'marketplace' }, 'market'],
    [{ shop: 'supermarket' }, 'groceries'],
    [{ shop: 'convenience' }, 'groceries'],
    [{ tourism: 'camp_site' }, 'camping'],
    [{ amenity: 'doctors' }, 'health'],
    [{ amenity: 'hospital' }, 'health'],
    [{ amenity: 'pharmacy' }, 'pharmacy'],
    [{ leisure: 'stadium' }, 'sports'],
    [{ leisure: 'swimming_pool' }, 'sports'],
    [{ amenity: 'public_bath' }, 'spa'],
    [{ leisure: 'playground' }, 'kids'],
    [{ amenity: 'library' }, 'library'],
    [{ tourism: 'hostel' }, 'stay'],
    [{ railway: 'station' }, 'transport'],
    [{ aeroway: 'aerodrome', iata: 'VIE' }, 'transport'],
    [{ amenity: 'bus_station' }, 'transport'],
    // A viewpoint on a castle is a viewpoint; a hotel in a historic building is historic.
    [{ tourism: 'viewpoint', historic: 'castle' }, 'viewpoint'],
    [{ tourism: 'hotel', historic: 'building' }, 'historic'],
    [{ amenity: 'place_of_worship', wikidata: 'Q1' }, 'landmark'],
    [{ amenity: 'place_of_worship', historic: 'church' }, 'historic'],
    [{ amenity: 'school' }, 'education'],
    [{ amenity: 'university' }, 'education'],
    [{ amenity: 'townhall' }, 'public_office'],
    [{ amenity: 'post_office' }, 'public_office'],
    [{ office: 'government' }, 'public_office'],
    [{ office: 'diplomatic' }, 'public_office'],
    // A school in a historic building is historic, like the hotel.
    [{ amenity: 'school', historic: 'building' }, 'historic'],
    // First match wins: a historic restaurant is a restaurant.
    [{ amenity: 'restaurant', historic: 'building' }, 'restaurant'],
  ])('maps %j to %s', (tags, category) => {
    expect(categoryFor(tags)).toBe(category);
  });

  it.each([
    [{ amenity: 'place_of_worship' }],
    [{ shop: 'chemist' }],
    // A small shop without a brand would crowd the map.
    [{ shop: 'clothes' }],
    [{ leisure: 'swimming_pool', access: 'private' }],
    [{ leisure: 'playground', access: 'private' }],
    [{ amenity: 'parking' }],
    [{ amenity: 'parking', capacity: '20' }],
    [{ amenity: 'parking', name: 'Garage', access: 'private' }],
    [{ amenity: 'toilets', access: 'private' }],
    [{ aeroway: 'aerodrome' }],
    [{ historic: 'no' }],
    [{ amenity: 'kindergarten' }],
    [{ office: 'company' }],
  ])('skips %j', (tags) => {
    expect(categoryFor(tags)).toBeNull();
  });
});

describe('parseFeatureId', () => {
  it('decodes osmium type_id ids, including area ids', () => {
    expect(parseFeatureId('n12')).toEqual({ osmType: 'node', osmId: 12n });
    expect(parseFeatureId('w7')).toEqual({ osmType: 'way', osmId: 7n });
    expect(parseFeatureId('a20')).toEqual({ osmType: 'way', osmId: 10n });
    expect(parseFeatureId('a61')).toEqual({ osmType: 'relation', osmId: 30n });
    expect(parseFeatureId('x1')).toBeNull();
    expect(parseFeatureId(5)).toBeNull();
  });
});

describe('transformFeature', () => {
  it('keeps names, localized names and a small tag subset', () => {
    const place = transformFeature({
      id: 'n1',
      geometry: { type: 'Point', coordinates: [16.3731, 48.2085] },
      properties: {
        amenity: 'cafe',
        name: 'Café Central',
        'name:hu': 'Central kávéház',
        'name:etymology': 'ignored',
        website: 'https://example.com',
        phone: '+43 1 000',
        'addr:street': 'Herrengasse',
        'addr:housenumber': '14',
        'addr:city': 'Wien',
        'addr:postcode': '1010',
      },
    });
    expect(place).toEqual({
      osmType: 'node',
      osmId: 1n,
      name: 'Café Central',
      normalizedName: 'cafe central',
      searchText: 'cafe central central kavehaz',
      names: { 'name:hu': 'Central kávéház' },
      category: 'cafe',
      tags: {
        website: 'https://example.com',
        'addr:street': 'Herrengasse',
        'addr:housenumber': '14',
        'addr:city': 'Wien',
      },
      tagProminence: 2,
      wikidataIds: [],
      imageTagsHash: null,
      lat: 48.2085,
      lng: 16.3731,
    });
  });

  it('skips unnamed and unmapped features', () => {
    const geometry = { type: 'Point', coordinates: [16, 48] };
    expect(
      transformFeature({ id: 'n1', geometry, properties: { amenity: 'cafe' } }),
    ).toBeNull();
    expect(
      transformFeature({
        id: 'n1',
        geometry,
        properties: { amenity: 'place_of_worship', name: 'Chapel' },
      }),
    ).toBeNull();
  });
});

it('takes no Wikidata item from a crash site: it is the crash, not the place', () => {
  const crash = transformFeature({
    id: 'n3420143318',
    geometry: { type: 'Point', coordinates: [6.4384, 44.2799] },
    properties: {
      name: 'Germanwings 9525 crash site',
      historic: 'bomb_crater',
      wikidata: 'Q19671417',
    },
  });
  expect(crash?.wikidataIds).toEqual([]);
});

describe('practical kinds', () => {
  const geometry = { type: 'Point', coordinates: [16, 48] };
  const place = (properties: Record<string, string>) =>
    transformFeature({ id: 'n1', geometry, properties });

  it('imports them without a name, by brand or operator, else by what they are', () => {
    expect(place({ amenity: 'toilets' })).toMatchObject({
      name: 'Toilets',
      names: { 'name:de': 'Toiletten', 'name:hu': 'Mosdó' },
      normalizedName: 'toilets',
      searchText: '',
      category: 'toilets',
      tagProminence: 0,
    });
    expect(place({ amenity: 'fuel', brand: 'OMV' })).toMatchObject({
      name: 'OMV',
      names: {},
      searchText: 'omv',
      category: 'fuel',
    });
    expect(place({ amenity: 'atm', operator: 'Erste Bank' })).toMatchObject({
      name: 'Erste Bank',
      category: 'money',
    });
    expect(place({ amenity: 'bicycle_rental' })?.category).toBe('rental');
    expect(place({ amenity: 'charging_station' })?.category).toBe('fuel');
    expect(place({ amenity: 'parking', parking: 'underground' })).toMatchObject(
      {
        name: 'Parking',
        category: 'parking',
      },
    );
    expect(place({ amenity: 'parking', capacity: '120' })?.category).toBe(
      'parking',
    );
  });

  it('skips the ones not open to anyone, and other kinds still need a name', () => {
    expect(place({ amenity: 'toilets', access: 'customers' })).toBeNull();
    expect(place({ amenity: 'fuel', access: 'private' })).toBeNull();
    expect(place({ amenity: 'cafe', brand: 'Starbucks' })).toBeNull();
  });
});

describe('tagProminence', () => {
  it.each([
    [{ heritage: '1', wikipedia: 'de:Schönbrunn', historic: 'palace' }, 0.5],
    [{ tourism: 'attraction', wikipedia: 'en:Prater' }, 0.3],
    [{ historic: 'castle' }, 0.2],
    // A Wikidata entry alone isn't fame: every listed monument has one.
    [{ historic: 'monument', wikidata: 'Q1' }, 0],
    [{ historic: 'wayside_shrine', wikipedia: 'de:Marterl' }, 0],
    [{ historic: 'memorial', memorial: 'stolperstein' }, 0],
  ])('rates %j as %d', (tags, score) => {
    expect(tagProminence(tags, {})).toBeCloseTo(score);
  });

  it('counts names in other languages a little, up to 0.1', () => {
    const names = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`name:l${i}`, 'x']),
      );
    expect(tagProminence({}, names(2))).toBeCloseTo(0.04);
    expect(tagProminence({}, names(9))).toBeCloseTo(0.1);
  });
});

describe('wikidataIds', () => {
  it('reads one item or several, skipping anything else', () => {
    expect(wikidataIds('Q167679')).toEqual(['Q167679']);
    expect(wikidataIds('Q1; Q2')).toEqual(['Q1', 'Q2']);
    expect(wikidataIds('foo;Q0;Q7')).toEqual(['Q7']);
    expect(wikidataIds(undefined)).toEqual([]);
  });
});

describe('imageTagsHash', () => {
  it('changes with any image tag and is null without them', () => {
    const base = imageTagsHash({ wikidata: 'Q1' });
    expect(base).toEqual(expect.any(String));
    expect(imageTagsHash({ wikidata: 'Q1', website: 'x' })).toBe(base);
    expect(imageTagsHash({ wikidata: 'Q1', image: 'File:A.jpg' })).not.toBe(
      base,
    );
    expect(imageTagsHash({ website: 'x' })).toBeNull();
  });
});
