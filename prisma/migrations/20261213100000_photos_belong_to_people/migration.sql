-- Two worlds, phase 1 (Shahin, 2026-12-13): every photo belongs to its uploader. A deleted stop, day, trip or place,
-- leaving a trip or the owner's Remove only takes a photo off; it waits in its uploader's profile, shown nowhere.

-- What each photo is, now that a photo off its stop or place has neither link, like a profile photo.
CREATE TYPE "PhotoKind" AS ENUM ('trip', 'place', 'avatar');
ALTER TABLE "photos" ADD COLUMN "kind" "PhotoKind";
UPDATE "photos" SET "kind" = CASE
  WHEN "markerId" IS NOT NULL THEN 'trip'::"PhotoKind"
  WHEN "placeId" IS NOT NULL THEN 'place'::"PhotoKind"
  ELSE 'avatar'::"PhotoKind"
END;
ALTER TABLE "photos" ALTER COLUMN "kind" SET NOT NULL;

ALTER TABLE "photos" DROP CONSTRAINT "photos_marker_or_place_check";
ALTER TABLE "photos" ADD CONSTRAINT "photos_kind_check" CHECK (
  ("kind" = 'trip' AND "placeId" IS NULL)
  OR ("kind" = 'place' AND "markerId" IS NULL AND "tripId" IS NULL)
  OR ("kind" = 'avatar' AND "markerId" IS NULL AND "tripId" IS NULL AND "placeId" IS NULL)
);

-- Deleting a stop, trip or place no longer deletes its photos.
ALTER TABLE "photos" DROP CONSTRAINT "photos_markerId_fkey";
ALTER TABLE "photos" ADD CONSTRAINT "photos_markerId_fkey" FOREIGN KEY ("markerId") REFERENCES "markers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "photos" DROP CONSTRAINT "photos_tripId_fkey";
ALTER TABLE "photos" ADD CONSTRAINT "photos_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "photos" DROP CONSTRAINT "photos_placeId_fkey";
ALTER TABLE "photos" ADD CONSTRAINT "photos_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Make cover goes: the stop's cover is its own best photo, kept by the server. Picked Commons covers go.
ALTER TABLE "markers" DROP CONSTRAINT "markers_coverImageId_fkey";
DROP INDEX "markers_coverImageId_idx";
ALTER TABLE "markers" DROP COLUMN "coverImageId";
UPDATE "markers" m SET "coverPhotoId" = (
  SELECT ph.id FROM "photos" ph JOIN "trips" t ON t.id = m."tripId"
  WHERE ph."markerId" = m.id AND ph.status = 'ready' AND ph."hiddenAt" IS NULL
  ORDER BY (ph."uploaderId" = t."ownerId") DESC, ph."likeCount" DESC, ph."createdAt" ASC, ph.id
  LIMIT 1
);
