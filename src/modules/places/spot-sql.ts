import { Prisma } from '../../generated/prisma/client';

/**
 * SQL over `places p` for what the public sees (02-domain-rules.md, "Custom
 * spots on the map"): OSM places, and custom spots while they are new, hot or public
 * on the map and their maker's account is active, or its maker left it (a community spot, Two worlds 2026-12-13).
 * A private spot (only in trips), a hidden one or one out of Spotlight is never listed, whatever its flames.
 */
export const LISTED = Prisma.sql`(p.source = 'osm' OR (p."mapState" IN ('spark', 'hot', 'public')
  AND (p."communityAt" IS NOT NULL
    OR EXISTS (SELECT 1 FROM users maker WHERE maker.id = p."createdById" AND maker.status = 'active'))))`;

/**
 * Which map a read is for (Two worlds, Shahin 2026-12-13): a trip map shows only places people can rely on (OSM places
 * and hot spots), Spotlight every listed spot.
 */
export const MAP_SCOPES = ['trip', 'spotlight'] as const;
export type MapScope = (typeof MAP_SCOPES)[number];

/** [LISTED] places on one map: on a trip map only OSM places and hot spots, on Spotlight every listed place. */
export function listedOn(map: MapScope): Prisma.Sql {
  return map === 'spotlight'
    ? LISTED
    : Prisma.sql`(${LISTED} AND (p.source = 'osm' OR p."mapState" = 'hot'))`;
}

/**
 * A custom spot over `places p`: a place a user made on the map. A place picked from address search keeps its
 * OpenStreetMap link (osmType) and is no spot: it has no maker's states, isn't in its picker's Spots and goes with its
 * last stop (02-domain-rules.md, "A user-made place").
 */
export const CUSTOM_SPOT = Prisma.sql`(p.source = 'user' AND p."osmType" IS NULL)`;

/** [CUSTOM_SPOT] for a place read with Prisma. */
export function isCustomSpot(place: {
  source: string;
  osmType: string | null;
}): boolean {
  return place.source === 'user' && place.osmType === null;
}

/**
 * A place made by a quick tap with no address there (PlacesService.placeAt): no OSM link and no maker, so it looks like
 * a custom spot to [isCustomSpot] but is none. Unlike a deleted spot's copy (spotDeletedAt) or a community spot
 * (communityAt), nothing about it was ever a spot.
 */
export function isTapPlace(place: {
  source: string;
  osmType: string | null;
  createdById: string | null;
  communityAt: Date | null;
  spotDeletedAt: Date | null;
}): boolean {
  return (
    isCustomSpot(place) &&
    place.createdById === null &&
    place.communityAt === null &&
    place.spotDeletedAt === null
  );
}

/**
 * A stop's place that Put on Spotlight can turn into a spot (Shahin, 2026-12-17): an address from a quick tap or search
 * (an OSM link, no spot) or a quick tap with no address ([isTapPlace]). Never an OSM place or a spot.
 */
export function canTurnIntoSpot(place: {
  source: string;
  osmType: string | null;
  createdById: string | null;
  communityAt: Date | null;
  spotDeletedAt: Date | null;
}): boolean {
  return (
    (place.source === 'user' && place.osmType !== null) || isTapPlace(place)
  );
}

/** A hot spot: an OSM place at the bar, or a custom spot whose state is hot (its own bar decided it). */
export function hotSpot(bar: number): Prisma.Sql {
  return Prisma.sql`((p.source = 'osm' AND p.popularity >= ${bar}) OR p."mapState" = 'hot')`;
}

/**
 * A custom spot's flames from others, whatever its state: what its maker sees on their own spot (a private spot's
 * popularity stays 0 while only private trips have it) and what decides whether it comes back hot.
 */
export const OTHERS_FLAMES = Prisma.sql`(SELECT count(*)::int FROM likes l
  WHERE l."targetType" = 'place' AND l."targetId" = p.id AND l."userId" IS DISTINCT FROM p."createdById")`;

/** A custom spot new on the map. */
export const NEW_SPOT = Prisma.sql`(p."mapState" = 'spark')`;

/**
 * Map order of a listed place: hot spots, then new spots, then flamed OSM places, then the rest, then community spots
 * that aren't hot, after every other pin (Two worlds, 2026-12-13) (0 first).
 */
export function mapTier(bar: number): Prisma.Sql {
  return Prisma.sql`CASE WHEN ${hotSpot(bar)} THEN 0 WHEN p."communityAt" IS NOT NULL THEN 4 WHEN ${NEW_SPOT} THEN 1
    WHEN p.popularity > 0 THEN 2 ELSE 3 END`;
}

/**
 * Over `places p`: someone other than its maker added to the spot (Two worlds, 2026-12-13): a comment, a vote or a
 * public photo. Then its maker can only leave it, not delete it. Flames alone never count, even once it was hot
 * (Shahin, 2026-12-13: "the owner can delete it if the spot has only flames"), nor adding it to a trip.
 */
export const OTHERS_CONTRIBUTED = Prisma.sql`(
  EXISTS (SELECT 1 FROM comments c WHERE c."placeId" = p.id AND c.deletion IS NULL
    AND c."authorId" IS DISTINCT FROM p."createdById")
  OR EXISTS (SELECT 1 FROM place_votes v WHERE v."placeId" = p.id AND v."userId" IS DISTINCT FROM p."createdById")
  OR EXISTS (SELECT 1 FROM photos ph WHERE ph."placeId" = p.id AND ph."uploaderId" IS DISTINCT FROM p."createdById"))`;

/** Places among these made by someone with a block with the viewer, either way: never shown to them. */
export async function blockedMakerPlaceIds(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  userId: string,
  placeIds: string[],
): Promise<Set<string>> {
  if (placeIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM places p
    WHERE p.id = ANY(${placeIds}::uuid[]) AND p."createdById" IS NOT NULL
      AND p."createdById" <> ${userId}::uuid
      AND EXISTS (
        SELECT 1 FROM blocks b
        WHERE (b."blockerId" = ${userId}::uuid AND b."blockedId" = p."createdById")
           OR (b."blockedId" = ${userId}::uuid AND b."blockerId" = p."createdById"))`;
  return new Set(rows.map((row) => row.id));
}

/** Not made by someone with a block with the viewer (for queries that aren't shared by everyone). */
export function notBlockedMaker(userId: string): Prisma.Sql {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM blocks b
    WHERE p."createdById" IS NOT NULL
      AND ((b."blockerId" = ${userId}::uuid AND b."blockedId" = p."createdById")
        OR (b."blockedId" = ${userId}::uuid AND b."blockerId" = p."createdById")))`;
}

/**
 * The maker's own trips holding each spot, per place id: the first one it was added to ("Bench · in Bb") and whether
 * there are more ("in Bb and more"; Shahin, 2026-12-01). [publicOnly] (someone else's profile): only public trips not
 * hidden by moderation, so a private trip never shows; none left → no entry.
 */
export async function ownersTrips(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  makerId: string,
  placeIds: string[],
  publicOnly: boolean,
): Promise<Map<string, { title: string; more: boolean }>> {
  if (placeIds.length === 0) return new Map();
  const visible = publicOnly
    ? Prisma.sql`AND t.visibility = 'public' AND t."hiddenAt" IS NULL`
    : Prisma.empty;
  const rows = await db.$queryRaw<
    { placeId: string; title: string; trips: number }[]
  >`
    SELECT x."placeId", (array_agg(x.title ORDER BY x."firstAt", x."tripId"))[1] AS title, count(*)::int AS trips
    FROM (
      SELECT m."placeId", t.id AS "tripId", t.title, min(m."createdAt") AS "firstAt"
      FROM markers m JOIN trips t ON t.id = m."tripId"
      WHERE m."placeId" = ANY(${placeIds}::uuid[]) AND t."ownerId" = ${makerId}::uuid ${visible}
      GROUP BY m."placeId", t.id, t.title
    ) x
    GROUP BY x."placeId"`;
  return new Map(
    rows.map((row) => [row.placeId, { title: row.title, more: row.trips > 1 }]),
  );
}

/**
 * The maker's trips with a stop they made on each spot, per place id: the
 * first one's title ("Bench · in Me3") and how many there are (Shahin,
 * 2026-12-04): they keep it as a trip spot after Delete from Spotlight, and
 * its dialog says so (2026-12-17).
 */
export async function makersTripTitles(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  makerId: string,
  placeIds: string[],
): Promise<Map<string, { title: string; trips: number }>> {
  if (placeIds.length === 0) return new Map();
  const rows = await db.$queryRaw<
    { placeId: string; title: string; trips: number }[]
  >`
    SELECT x."placeId", (array_agg(x.title ORDER BY x."firstAt", x."firstId"))[1] AS title, count(*)::int AS trips
    FROM (
      SELECT m."placeId", t.title, min(m."createdAt") AS "firstAt", min(m.id::text) AS "firstId"
      FROM markers m JOIN trips t ON t.id = m."tripId"
      WHERE m."placeId" = ANY(${placeIds}::uuid[]) AND m."createdById" = ${makerId}::uuid
      GROUP BY m."placeId", t.id, t.title
    ) x
    GROUP BY x."placeId"`;
  return new Map(
    rows.map((row) => [row.placeId, { title: row.title, trips: row.trips }]),
  );
}
