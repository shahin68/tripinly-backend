-- Cities, regions and countries searched from our own data, Photon only when ours has nothing that starts with
-- what was typed (Shahin, 2026-12-15): Austria and Hungary from the OSM import's borders, the world from
-- Natural Earth (public domain).
-- A border's names in other languages (OSM name:en, name:de, name:hu) and its population tag, for search.
ALTER TABLE "area_borders" ADD COLUMN "names" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "area_borders" ADD COLUMN "population" INTEGER;

CREATE TYPE "DestinationSource" AS ENUM ('osm', 'naturalearth');

CREATE TABLE "destinations" (
    "id" UUID NOT NULL,
    "source" "DestinationSource" NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "names" JSONB NOT NULL DEFAULT '{}',
    "searchText" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "minLat" DOUBLE PRECISION,
    "minLng" DOUBLE PRECISION,
    "maxLat" DOUBLE PRECISION,
    "maxLng" DOUBLE PRECISION,
    "countryCode" TEXT,
    "population" INTEGER NOT NULL DEFAULT 0,
    "osmType" "OsmType",
    "osmId" BIGINT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "destinations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "destinations_source_idx" ON "destinations"("source");
CREATE INDEX "destinations_osmType_osmId_idx" ON "destinations"("osmType", "osmId");
CREATE INDEX "destinations_searchText_trgm_idx" ON "destinations" USING GIN ("searchText" gin_trgm_ops);
