import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OsmType, PlaceCategory } from '../../generated/prisma/client';
import { I18N_PATH, SUPPORTED_LANGUAGES } from '../../common/i18n/i18n.config';
import { normalizePlaceName } from '../places/normalize-name';
import { representativePoint, type Geometry } from './geometry';

/**
 * Tag filter handed to `osmium tags-filter`. Keep in sync with CATEGORY_RULES
 * and docs/knowledge/10-maps-places-routing.md.
 */
export const OSMIUM_TAG_FILTERS = [
  'nwr/amenity=cafe,ice_cream,restaurant,food_court,fast_food,bar,pub,biergarten,nightclub,theatre,cinema,arts_centre,marketplace,ferry_terminal,bus_station,place_of_worship,doctors,clinic,dentist,hospital,pharmacy,public_bath,library,school,college,university,townhall,post_office,embassy,parking,fuel,charging_station,atm,bank,bureau_de_change,toilets,bicycle_rental,car_rental,boat_rental',
  'nwr/shop=coffee,bakery,pastry,confectionery,mall,department_store,supermarket,convenience,greengrocer,clothes,shoes,boutique,jewelry,bag,watches,fashion_accessories,cosmetics,perfumery',
  'nwr/tourism=viewpoint,attraction,zoo,theme_park,aquarium,museum,gallery,artwork,hotel,hostel,guest_house,camp_site,caravan_site',
  'nwr/historic',
  'nwr/leisure=park,garden,nature_reserve,sports_centre,stadium,fitness_centre,swimming_pool,golf_course,sauna,playground,water_park',
  'nwr/natural=beach,peak,waterfall',
  'nwr/railway=station',
  'nwr/aeroway=aerodrome',
  'nwr/craft=winery',
  'nwr/office=government,diplomatic',
];

type Tags = Record<string, string>;

/** Fashion and beauty shops: searched for by brand when planning a trip. */
const FASHION_SHOPS = [
  'clothes',
  'shoes',
  'boutique',
  'jewelry',
  'bag',
  'watches',
  'fashion_accessories',
  'cosmetics',
  'perfumery',
] as const;

interface CategoryRule {
  key: string;
  /** `null` matches any value. */
  values: readonly string[] | null;
  category: PlaceCategory;
  when?: (tags: Tags) => boolean;
}

/** First match wins, in the order of the mapping table in 10-maps-places-routing.md. */
export const CATEGORY_RULES: readonly CategoryRule[] = [
  { key: 'amenity', values: ['cafe', 'ice_cream'], category: 'cafe' },
  { key: 'shop', values: ['coffee'], category: 'cafe' },
  {
    key: 'shop',
    values: ['bakery', 'pastry', 'confectionery'],
    category: 'bakery',
  },
  {
    key: 'amenity',
    values: ['restaurant', 'food_court'],
    category: 'restaurant',
  },
  { key: 'amenity', values: ['fast_food'], category: 'fast_food' },
  { key: 'amenity', values: ['nightclub'], category: 'nightlife' },
  { key: 'amenity', values: ['bar', 'pub', 'biergarten'], category: 'bar' },
  { key: 'craft', values: ['winery'], category: 'winery' },
  { key: 'tourism', values: ['viewpoint'], category: 'viewpoint' },
  { key: 'tourism', values: ['zoo', 'aquarium'], category: 'zoo' },
  {
    key: 'tourism',
    values: ['attraction', 'theme_park'],
    category: 'attraction',
  },
  { key: 'tourism', values: ['museum', 'gallery'], category: 'museum' },
  { key: 'historic', values: null, category: 'historic' },
  { key: 'leisure', values: ['park', 'garden'], category: 'park' },
  { key: 'natural', values: ['beach'], category: 'beach' },
  { key: 'natural', values: ['peak', 'waterfall'], category: 'nature' },
  { key: 'leisure', values: ['nature_reserve'], category: 'nature' },
  { key: 'amenity', values: ['cinema'], category: 'cinema' },
  {
    key: 'amenity',
    values: ['theatre', 'arts_centre'],
    category: 'entertainment',
  },
  { key: 'tourism', values: ['artwork'], category: 'entertainment' },
  {
    key: 'shop',
    values: ['mall', 'department_store'],
    category: 'shopping',
  },
  {
    key: 'shop',
    values: FASHION_SHOPS,
    category: 'shopping',
    // Brand stores and well-known shops (Zara, Gucci), not every small boutique:
    // there are thousands, and they would crowd the map (Shahin, 2026-11-20).
    when: (tags) =>
      Boolean(tags.brand || tags['brand:wikidata'] || tags.wikidata),
  },
  { key: 'amenity', values: ['marketplace'], category: 'market' },
  {
    key: 'shop',
    values: ['supermarket', 'convenience', 'greengrocer'],
    category: 'groceries',
  },
  {
    key: 'tourism',
    values: ['hotel', 'hostel', 'guest_house'],
    category: 'stay',
  },
  {
    key: 'tourism',
    values: ['camp_site', 'caravan_site'],
    category: 'camping',
  },
  {
    key: 'amenity',
    values: ['doctors', 'clinic', 'dentist', 'hospital'],
    category: 'health',
  },
  { key: 'amenity', values: ['pharmacy'], category: 'pharmacy' },
  {
    key: 'leisure',
    values: [
      'sports_centre',
      'stadium',
      'fitness_centre',
      'swimming_pool',
      'golf_course',
    ],
    category: 'sports',
    // Not the pool in someone's garden or a members-only club.
    when: (tags) => tags.access !== 'private' && tags.access !== 'members',
  },
  { key: 'amenity', values: ['public_bath'], category: 'spa' },
  { key: 'leisure', values: ['sauna'], category: 'spa' },
  {
    key: 'leisure',
    values: ['playground', 'water_park'],
    category: 'kids',
    when: (tags) => tags.access !== 'private',
  },
  { key: 'amenity', values: ['library'], category: 'library' },
  { key: 'railway', values: ['station'], category: 'transport' },
  {
    key: 'aeroway',
    values: ['aerodrome'],
    category: 'transport',
    // Airports people fly from, not every airfield.
    when: (tags) => Boolean(tags.iata),
  },
  {
    key: 'amenity',
    values: ['ferry_terminal', 'bus_station'],
    category: 'transport',
  },
  {
    key: 'amenity',
    values: ['place_of_worship'],
    category: 'landmark',
    // Only notable places of worship; every village chapel would flood the map.
    when: (tags) => Boolean(tags.tourism || tags.historic || tags.wikidata),
  },
  // Every school and public office, so search pins them (Shahin, 2026-11-30); they rank last when the map fills.
  {
    key: 'amenity',
    values: ['school', 'college', 'university'],
    category: 'education',
  },
  {
    key: 'amenity',
    values: ['townhall', 'post_office', 'embassy'],
    category: 'public_office',
  },
  {
    key: 'office',
    values: ['government', 'diplomatic'],
    category: 'public_office',
  },
  // Practical kinds, shown only while their filter is on (FILTER_ONLY_CATEGORIES; Shahin, 2026-12-17). Most have no
  // name: they take their brand or operator, or none, and the apps show the kind.
  {
    key: 'amenity',
    values: ['fuel', 'charging_station'],
    category: 'fuel',
    when: notPrivate,
  },
  {
    key: 'amenity',
    values: ['atm', 'bank', 'bureau_de_change'],
    category: 'money',
  },
  {
    key: 'amenity',
    values: ['toilets'],
    category: 'toilets',
    when: notPrivate,
  },
  {
    key: 'amenity',
    values: ['bicycle_rental', 'car_rental', 'boat_rental'],
    category: 'rental',
    when: notPrivate,
  },
  {
    key: 'amenity',
    values: ['parking'],
    category: 'parking',
    // Car parks people look for: named ones, garages and big lots, not every few spaces by a house (Shahin, 2026-12-17).
    when: (tags) =>
      notPrivate(tags) &&
      (Boolean(tags.name) ||
        tags.parking === 'multi-storey' ||
        tags.parking === 'underground' ||
        Number(tags.capacity) >= MIN_PARKING_SPACES),
  },
];

/** A car park without a name or a building is imported from this many spaces. */
const MIN_PARKING_SPACES = 50;

/** What a place of a practical kind is, in every language ("Toilets", "Toiletten", "Mosdó"), from its amenity. */
function kindNames(tags: Tags): Record<string, string> | undefined {
  const value = tags.amenity;
  if (!value || !PLACE_NAMES.en[value]) return undefined;
  return Object.fromEntries(
    SUPPORTED_LANGUAGES.map((lang) => [
      lang,
      PLACE_NAMES[lang][value] ?? PLACE_NAMES.en[value],
    ]),
  );
}

/** Open to anyone, not only to residents, customers or members. */
function notPrivate(tags: Tags): boolean {
  return !['private', 'customers', 'members', 'no'].includes(tags.access);
}

/**
 * The words a place of a practical kind without a name or brand goes by, per OSM value and language
 * (i18n/<lang>/lists.json, placeNames): "Toilets", "Toiletten", "Mosdó".
 */
const PLACE_NAMES: Record<string, Record<string, string>> = Object.fromEntries(
  SUPPORTED_LANGUAGES.map((lang) => [
    lang,
    (
      JSON.parse(readFileSync(join(I18N_PATH, lang, 'lists.json'), 'utf8')) as {
        placeNames: Record<string, string>;
      }
    ).placeNames,
  ]),
);

/** Kinds imported without a name: most fuel stations, ATMs and toilets have none. */
const NAMELESS_CATEGORIES: ReadonlySet<PlaceCategory> = new Set<PlaceCategory>([
  'parking',
  'fuel',
  'money',
  'toilets',
  'rental',
]);

export function categoryFor(tags: Tags): PlaceCategory | null {
  for (const rule of CATEGORY_RULES) {
    const value = tags[rule.key];
    if (value === undefined || value === 'no') continue;
    if (rule.values && !rule.values.includes(value)) continue;
    if (rule.when && !rule.when(tags)) continue;
    return rule.category;
  }
  return null;
}

/**
 * Tags kept on the place; everything else (phone, notes) is dropped. The address
 * parts tell search results with the same name apart ("KFC, Mariahilfer Straße 85").
 */
const KEPT_TAGS = [
  'website',
  'opening_hours',
  'cuisine',
  'brand',
  'brand:wikidata',
  'wikidata',
  'wikipedia',
  'wikimedia_commons',
  'image',
  'addr:street',
  'addr:housenumber',
  'addr:city',
] as const;
/** The tags that link a place to its images (Wikidata P18, a Commons file or an image URL). */
const IMAGE_TAGS = ['wikidata', 'wikimedia_commons', 'image'] as const;
/** `name:de`, `name:en`, `name:zh-Hant`, but not `name:etymology` or `name:left`. */
const LOCALIZED_NAME = /^name:[a-z]{2,3}(-[A-Za-z]{2,8})?$/;
const MAX_NAME_LENGTH = 200;
const MAX_SEARCH_TEXT_LENGTH = 1000;

export interface StagedPlace {
  osmType: OsmType;
  osmId: bigint;
  name: string;
  normalizedName: string;
  searchText: string;
  names: Record<string, string>;
  category: PlaceCategory;
  tags: Record<string, string>;
  /** The tag part of the place's prominence, 0–50 ([tagProminence] × 100). */
  tagProminence: number;
  /** Q-ids of the `wikidata` tag, for the QRank join. */
  wikidataIds: string[];
  imageTagsHash: string | null;
  lat: number;
  lng: number;
}

export interface OsmFeature {
  id?: unknown;
  geometry?: Geometry | null;
  properties?: Record<string, unknown> | null;
}

/**
 * Feature ids from `osmium export --add-unique-id=type_id`: `n<id>` nodes,
 * `w<id>` ways as lines, and `a<id>` areas, where an area id is `2 × way id`
 * or `2 × relation id + 1`.
 */
export function parseFeatureId(
  id: unknown,
): { osmType: OsmType; osmId: bigint } | null {
  if (typeof id !== 'string') return null;
  const match = /^([nwa])(\d+)$/.exec(id);
  if (!match) return null;
  const numeric = BigInt(match[2]);
  switch (match[1]) {
    case 'n':
      return { osmType: 'node', osmId: numeric };
    case 'w':
      return { osmType: 'way', osmId: numeric };
    default:
      return numeric % 2n === 0n
        ? { osmType: 'way', osmId: numeric / 2n }
        : { osmType: 'relation', osmId: (numeric - 1n) / 2n };
  }
}

/** One exported feature → a place row, or null when we don't import it. */
export function transformFeature(feature: OsmFeature): StagedPlace | null {
  const ids = parseFeatureId(feature.id);
  if (!ids || !feature.geometry || !feature.properties) return null;

  const tags: Tags = {};
  for (const [key, value] of Object.entries(feature.properties)) {
    if (typeof value === 'string') tags[key] = value.trim();
  }
  const category = categoryFor(tags);
  if (!category) return null;
  // A practical kind without a name goes by its brand or operator ("OMV"), else by what it is, in every language
  // ("Toilets", name:de "Toiletten"); that word isn't searched, or every toilet would answer "toilets".
  const brandName = NAMELESS_CATEGORIES.has(category)
    ? tags.brand || tags.operator
    : undefined;
  const kindWords = NAMELESS_CATEGORIES.has(category)
    ? kindNames(tags)
    : undefined;
  const name = (tags.name || brandName || kindWords?.en)?.slice(
    0,
    MAX_NAME_LENGTH,
  );
  if (!name) return null;
  const named = Boolean(tags.name || brandName);
  const point = representativePoint(feature.geometry);
  if (!point) return null;

  const names: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (LOCALIZED_NAME.test(key) && value) {
      names[key] = value.slice(0, MAX_NAME_LENGTH);
    }
  }
  const kept: Record<string, string> = {};
  for (const key of KEPT_TAGS) {
    if (tags[key]) kept[key] = tags[key];
  }

  const normalizedName = normalizePlaceName(name);
  const variants = new Set([normalizedName]);
  for (const value of Object.values(names)) {
    variants.add(normalizePlaceName(value));
  }
  // Named only by its kind: shown in each language, never searched by that word.
  const shownNames =
    !named && kindWords
      ? Object.fromEntries(
          Object.entries(kindWords)
            .filter(([lang]) => lang !== 'en')
            .map(([lang, word]) => [`name:${lang}`, word]),
        )
      : names;

  return {
    ...ids,
    name,
    normalizedName,
    searchText: named
      ? [...variants].join(' ').slice(0, MAX_SEARCH_TEXT_LENGTH)
      : '',
    names: shownNames,
    category,
    tags: kept,
    tagProminence: Math.round(100 * tagProminence(tags, names)),
    // A crash site links to the crash, whose fame isn't the crater's (Shahin, 2026-12-27).
    wikidataIds:
      tags.historic === 'bomb_crater' ? [] : wikidataIds(tags.wikidata),
    imageTagsHash: imageTagsHash(tags),
    lat: point.lat,
    lng: point.lng,
  };
}

/** Small markers on the ground: never famous, whatever else their tags say. */
const MINOR_HISTORIC = [
  'wayside_shrine',
  'wayside_cross',
  'boundary_stone',
  'milestone',
  'stolperstein',
];
const MINOR_MEMORIAL = ['stolperstein', 'plaque'];
const MAJOR_HISTORIC = ['castle', 'palace', 'monastery', 'cathedral'];
const MAX_TAG_PROMINENCE = 0.5;

/**
 * How well known OSM's tags say a place is, 0–0.5: UNESCO heritage, a
 * Wikipedia article, a tourist attraction, a castle, palace or cathedral and
 * names in other languages count; stolpersteine, plaques, wayside shrines and
 * boundary stones are 0. A `wikidata` tag alone counts for nothing, since
 * every listed monument has one. QRank (page views) is the main signal; this
 * only lifts well-tagged places that have none.
 */
export function tagProminence(
  tags: Tags,
  names: Record<string, string>,
): number {
  if (
    MINOR_HISTORIC.includes(tags.historic) ||
    MINOR_MEMORIAL.includes(tags.memorial)
  ) {
    return 0;
  }
  let score = 0;
  if (tags.heritage === '1') score += 0.4;
  if (tags.wikipedia) score += 0.2;
  if (tags.tourism === 'attraction') score += 0.1;
  if (MAJOR_HISTORIC.includes(tags.historic) || tags.building === 'cathedral') {
    score += 0.2;
  }
  score += Math.min(0.1, 0.02 * Object.keys(names).length);
  return Math.min(MAX_TAG_PROMINENCE, score);
}

/** `Q1` or `Q1;Q2` → the valid Q-ids. */
export function wikidataIds(tag: string | undefined): string[] {
  if (!tag) return [];
  return tag
    .split(';')
    .map((id) => id.trim())
    .filter((id) => /^Q[1-9]\d*$/.test(id));
}

/** Changes whenever one of the image tags does; null when the place has none. */
export function imageTagsHash(tags: Tags): string | null {
  const values = IMAGE_TAGS.map((key) => tags[key] ?? '');
  if (values.every((value) => !value)) return null;
  return createHash('sha1').update(values.join('\n')).digest('hex');
}
