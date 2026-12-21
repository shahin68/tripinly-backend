-- Explore lists every place (Shahin, 2026-12-06): unflamed places after the flamed ones, the best known first,
-- and a pick without its own border uses the imported one around it.

-- A country border's ISO code, so a country code alone finds the border. Filled by the next OSM import.
-- AlterTable
ALTER TABLE "area_borders" ADD COLUMN "countryCode" TEXT;

-- CreateIndex
CREATE INDEX "area_borders_countryCode_idx" ON "area_borders"("countryCode");

-- Unflamed places in Explore's order, so a long scroll reads only its next page.
-- CreateIndex
CREATE INDEX "places_explore_rest_idx" ON "places"("prominence" DESC, "id" DESC) WHERE ("isActive" AND (popularity = 0));

-- No JIT compiling for this database. Postgres compiles a plan whose cost estimate is high, and with many places
-- the list's estimate gets there: compiling took about a second, the query itself under 0.1 s. An app of many short
-- queries never gains from it. New connections pick it up.
DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET jit = off', current_database()); END $$;
