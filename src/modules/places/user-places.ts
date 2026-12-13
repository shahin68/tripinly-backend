import type { PrismaService } from '../../common/prisma/prisma.service';

/**
 * A user-made place without a custom spot behind it lives while any stop uses
 * it: when the last one goes, the place goes with its likes. Its photos stay
 * with their uploaders, shown nowhere (Two worlds, 2026-12-13). That is a Photon place (with an OSM id, shared by everyone) or the
 * copy that keeps other people's stops after its maker deleted the spot. A
 * custom spot with its maker is never deleted here, in any state: only Delete
 * spot (or deleting the account) removes it (Shahin, 2026-12-04: "Only a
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
      const [place] = await tx.$queryRaw<{ source: string; isSpot: boolean }[]>`
        SELECT source,
          ("osmType" IS NULL AND "createdById" IS NOT NULL AND "spotDeletedAt" IS NULL) AS "isSpot"
        FROM places WHERE id = ${placeId}::uuid FOR UPDATE`;
      if (place?.source !== 'user' || place.isSpot) return;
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
