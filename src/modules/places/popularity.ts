import { Prisma } from '../../generated/prisma/client';

type Tx = Pick<Prisma.TransactionClient, '$executeRaw'>;

/** A stop that makes its user-made place public: visible, on a public, visible trip. */
export const PUBLIC_STOP_WHERE = {
  hiddenAt: null,
  trip: { visibility: 'public', hiddenAt: null },
} satisfies Prisma.MarkerWhereInput;

/**
 * A place's popularity is its flames (E1), only those from accounts older than
 * [minAccountDays] (APP_MIN_ACCOUNT_DAYS, Two worlds 2026-12-13: as with reports;
 * the nightly fix counts them once the account is old enough). An OSM place counts
 * all of those. A custom spot never counts its maker's own flame, counts nothing while hidden
 * (the flames stay stored, so a restore is exact), and otherwise counts while it
 * is new, hot or public, or while a visible stop of a public, visible
 * trip has it; a spot only in private trips stays out of every public list.
 * With [minAccountDays] null it is `flameCount`, what the apps show (hotCount): every
 * flame, a young account's too, which only the checks leave out (Shahin, 2026-12-13).
 */
const POPULARITY_OF = (placeId: Prisma.Sql, minAccountDays: number | null) => {
  const counted =
    minAccountDays === null
      ? Prisma.sql`TRUE`
      : Prisma.sql`l."userId" IN (
    SELECT u.id FROM users u WHERE u."createdAt" <= now() - make_interval(days => ${minAccountDays}::int))`;
  return Prisma.sql`
  (SELECT CASE
    WHEN p.source = 'osm' THEN
      (SELECT count(*) FROM likes l WHERE l."targetType" = 'place' AND l."targetId" = p.id AND ${counted})
    WHEN p."mapState" = 'hidden' THEN 0
    WHEN p."mapState" IN ('spark', 'hot', 'public') OR EXISTS (
      SELECT 1 FROM markers m JOIN trips t ON t.id = m."tripId"
      WHERE m."placeId" = p.id AND m."hiddenAt" IS NULL
        AND t.visibility = 'public' AND t."hiddenAt" IS NULL)
    THEN (SELECT count(*) FROM likes l
          WHERE l."targetType" = 'place' AND l."targetId" = p.id
            AND l."userId" IS DISTINCT FROM p."createdById" AND ${counted})
    ELSE 0 END
  FROM places p WHERE p.id = ${placeId})`;
};

/**
 * Recomputes `places.popularity` for the given places. Call it in the same
 * transaction as any change that can move it: a like on a place, and, for
 * user-made places, a change of their map state, a trip's visibility change,
 * hiding a trip or stop, and creating, copying, moving or deleting stops (with
 * their days and trips). A flame change on a spot also moves its map state:
 * likes call SpotStateService.afterFlames after it.
 */
export async function recomputePopularity(
  tx: Tx,
  placeIds: Iterable<string>,
  minAccountDays: number,
): Promise<void> {
  const ids = [...new Set(placeIds)];
  if (ids.length === 0) return;
  await tx.$executeRaw`
    UPDATE places p SET popularity = c.popularity, "flameCount" = c.flames
    FROM (
      SELECT id, (${POPULARITY_OF(Prisma.sql`target.id`, minAccountDays)})::int AS popularity,
        (${POPULARITY_OF(Prisma.sql`target.id`, null)})::int AS flames
      FROM unnest(${ids}::uuid[]) AS target(id)
    ) c
    WHERE p.id = c.id AND (p.popularity <> c.popularity OR p."flameCount" <> c.flames)`;
}

/** Nightly: fixes any drift in every place that has or had popularity or flames. */
export async function recomputeAllPopularity(
  tx: Tx,
  minAccountDays: number,
): Promise<number> {
  return tx.$executeRaw`
    UPDATE places p SET popularity = c.popularity, "flameCount" = c.flames
    FROM (
      SELECT id, (${POPULARITY_OF(Prisma.sql`candidate.id`, minAccountDays)})::int AS popularity,
        (${POPULARITY_OF(Prisma.sql`candidate.id`, null)})::int AS flames
      FROM (
        SELECT id FROM places WHERE popularity > 0 OR "flameCount" > 0 OR "mapState" <> 'private'
        UNION SELECT DISTINCT "targetId" FROM likes WHERE "targetType" = 'place'
      ) candidate
    ) c
    WHERE p.id = c.id AND (p.popularity <> c.popularity OR p."flameCount" <> c.flames)`;
}
