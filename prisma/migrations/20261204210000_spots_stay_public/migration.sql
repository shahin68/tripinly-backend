-- Spots stay public after their days (Shahin, 2026-12-04): a spot on the map is promoted for its first days, then it
-- stays listed and simply competes by flames and rank for the map's pins. "Off the map" is gone: it is "public" now.
ALTER TYPE "PlaceMapState" RENAME VALUE 'off_map' TO 'public';

-- Which way a spot left the map no longer matters: nothing leaves the map by itself.
ALTER TABLE "places" DROP COLUMN "leftMapFrom";

-- Listed spots now include public ones.
DROP INDEX "places_location_listed_spots_idx";
CREATE INDEX "places_location_listed_spots_idx" ON "places" USING GIST ("location")
  WHERE ("mapState" = ANY (ARRAY['spark'::"PlaceMapState", 'hot'::"PlaceMapState", 'public'::"PlaceMapState"]));

-- "Your spot left the map" is gone: a hot spot below its bar stays public, and a new spot's days ending is its own
-- notice. Rows about a hot spot losing its flames describe something that no longer happens.
DELETE FROM "notifications" WHERE "type" = 'spot_left_map' AND "payload"->>'leftFrom' = 'hot';
ALTER TYPE "NotificationType" RENAME VALUE 'spot_left_map' TO 'spot_days_over';
UPDATE "notifications" SET "payload" = "payload" - 'leftFrom' WHERE "type" = 'spot_days_over';
