/**
 * Whose fame a place has (Shahin, 2026-12-27). QRank counts the page views of
 * the Wikidata item a place is tagged with, and that item isn't always the
 * place: a MiG-29 on display links to the model, a statue to Cristiano Ronaldo,
 * a shop to Lidl. Page views count only when the item is a place itself (it has
 * coordinates) and is here: a piece of the Berlin Wall in another town isn't
 * the Wall. Each item gives its fame to one place only (`placeId`, chosen by
 * FameService: five pieces of the Berlin Wall filled Explore's first page), and
 * a hotel, restaurant or shop never gets the fame of the town it links to.
 * An item nobody looked up yet counts, so a place never loses its
 * fame because Wikidata was down.
 */

/** Items below this can't make a place well known (prominence 60), so they aren't looked up. */
export const FAMOUS_QRANK = 4_000;
/** An item without coordinates is looked up again after this long. */
export const TOPIC_RECHECK_DAYS = 90;
/** How far an item may be from its place. Parks and nature are too big for a limit. */
const TOPIC_MAX_METERS = 25_000;

/** Places to eat, sleep and shop: a town's item isn't theirs. */
const BUSINESSES = [
  'cafe',
  'restaurant',
  'bar',
  'bakery',
  'fast_food',
  'nightlife',
  'winery',
  'stay',
  'camping',
  'shopping',
  'groceries',
  'pharmacy',
];

/** SQL: a business, by its category (a SQL expression). */
export function isBusiness(category: string): string {
  return `${category} IN (${BUSINESSES.map((name) => `'${name}'`).join(', ')})`;
}

/**
 * SQL: the item is known to be no place, or another one. With [placeId], also when another place gets its fame.
 * The arguments are SQL expressions, never values.
 */
export function topicIsElsewhere(
  id: string,
  lat: string,
  lng: string,
  category: string,
  placeId?: string,
): string {
  return `EXISTS (
    SELECT 1 FROM wikidata_topics w WHERE w.id = ${id} AND (w.lat IS NULL
      OR (${category} NOT IN ('park', 'nature')
          AND ST_Distance(ST_MakePoint(w.lng, w.lat)::geography, ST_MakePoint(${lng}, ${lat})::geography) > ${TOPIC_MAX_METERS})
      OR (w.populated AND ${isBusiness(category)})
      ${placeId ? `OR w."placeId" <> ${placeId}` : ''}))`;
}
