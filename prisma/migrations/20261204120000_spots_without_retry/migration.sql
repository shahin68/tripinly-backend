-- No Retry any more (Shahin, 2026-12-04): a spot is on the map for its first days whatever its flames, then while it
-- has them. Spots that left the map within their days come back as new for what is left.
UPDATE "places"
SET "mapState" = 'spark', "leftMapFrom" = NULL
WHERE "source" = 'user' AND "mapState" = 'off_map' AND "sparkUntil" > now();

ALTER TABLE "places" DROP COLUMN "retrialsUsed";
