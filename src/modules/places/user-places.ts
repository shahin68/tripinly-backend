import type { Prisma } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';

/**
 * A user-made place without a custom spot behind it lives while any stop uses
 * it: when the last one goes, the place goes with its likes. Its photos stay
 * with their uploaders, shown nowhere (Two worlds, 2026-12-13). That is a Photon place (with an OSM id, shared by everyone) or the
 * copy that keeps other people's stops after its maker deleted the spot. A
 * private custom spot (a trip spot never put on Spotlight) goes with its last
 * stop too (Shahin, 2026-12-13): it lives only in its trips, so nothing is left
 * to keep it for. Any other custom spot with its maker is never deleted here: only
 * Delete spot (or deleting the account) removes it (Shahin, 2026-12-04: "Only a
 * delete action should delete a spot"). OSM places stay. Call after the
 * transaction that removed or moved stops at these places has committed;
 * places still in use are left alone.
 */
export async function releaseUserPlaces(
  prisma: PrismaService,
  placeIds: Iterable<string>,
): Promise<void> {
  for (const placeId of new Set(placeIds)) {
    await prisma.$transaction(async (tx) => {
      // Serializes with new stops (their foreign key) and place photo uploads.
      const [place] = await tx.$queryRaw<
        { source: string; isSpot: boolean; mapState: string }[]
      >`
        SELECT source, "mapState",
          ("osmType" IS NULL AND "createdById" IS NOT NULL AND "spotDeletedAt" IS NULL) AS "isSpot"
        FROM places WHERE id = ${placeId}::uuid FOR UPDATE`;
      if (place?.source !== 'user') return;
      if (place.isSpot && place.mapState !== 'private') return;
      const inUse = await tx.marker.findFirst({
        where: { placeId },
        select: { id: true },
      });
      if (inUse) return;
      // Its photos lose the place (SET NULL); the likes trigger removes the place's flames.
      await tx.place.delete({ where: { id: placeId } });
    });
  }
}

/**
 * Before the stops [markerIds] go (a stop, a day or a trip deleted): when one is
 * the last stop of a private custom spot, so the spot goes with it
 * (releaseUserPlaces), the photos of whoever deletes it go too, on those stops
 * and in the spot's own album (Shahin, 2026-12-13: "Less server storage").
 * Everyone else's photos stay with them, shown nowhere, as with any stop. Run in
 * the transaction that deletes the stops; returns the deleted photos' ids, whose
 * files the caller deletes once it has committed.
 */
export async function deletePhotosGoingWithSpots(
  tx: Prisma.TransactionClient,
  actorId: string,
  markerIds: string[],
): Promise<string[]> {
  if (markerIds.length === 0) return [];
  const photos = await tx.$queryRaw<{ id: string }[]>`
    WITH going AS (
      SELECT DISTINCT p.id
      FROM markers m JOIN places p ON p.id = m."placeId"
      WHERE m.id = ANY(${markerIds}::uuid[])
        AND p.source = 'user' AND p."osmType" IS NULL AND p."createdById" IS NOT NULL
        AND p."spotDeletedAt" IS NULL AND p."mapState" = 'private'
        AND NOT EXISTS (
          SELECT 1 FROM markers o WHERE o."placeId" = p.id AND o.id <> ALL(${markerIds}::uuid[])
        )
    )
    SELECT ph.id FROM photos ph
    WHERE ph."uploaderId" = ${actorId}::uuid AND ph.kind <> 'avatar'
      AND (
        ph."placeId" IN (SELECT id FROM going)
        OR ph."markerId" IN (
          SELECT m.id FROM markers m
          WHERE m.id = ANY(${markerIds}::uuid[]) AND m."placeId" IN (SELECT id FROM going)
        )
      )`;
  const ids = photos.map((photo) => photo.id);
  // Their likes go with them (likes trigger); a cover among them falls back (SET NULL).
  await tx.photo.deleteMany({ where: { id: { in: ids } } });
  return ids;
}
