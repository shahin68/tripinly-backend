-- Country, region, city and district borders from the OSM import: Explore keeps exactly the places inside a picked one (Shahin, 2026-12-06).
-- CreateTable
CREATE TABLE "area_borders" (
    "id" UUID NOT NULL,
    "osmType" "OsmType" NOT NULL,
    "osmId" BIGINT NOT NULL,
    "name" TEXT NOT NULL,
    "adminLevel" INTEGER NOT NULL,
    "region" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "area_borders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "area_border_parts" (
    "id" BIGSERIAL NOT NULL,
    "borderId" UUID NOT NULL,
    "geom" geometry(Polygon,4326) NOT NULL,

    CONSTRAINT "area_border_parts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "area_borders_region_idx" ON "area_borders"("region");

-- CreateIndex
CREATE UNIQUE INDEX "area_borders_osmType_osmId_key" ON "area_borders"("osmType", "osmId");

-- CreateIndex
CREATE INDEX "area_border_parts_borderId_idx" ON "area_border_parts"("borderId");

-- CreateIndex
CREATE INDEX "area_border_parts_geom_idx" ON "area_border_parts" USING GIST ("geom");

-- AddForeignKey
ALTER TABLE "area_border_parts" ADD CONSTRAINT "area_border_parts_borderId_fkey" FOREIGN KEY ("borderId") REFERENCES "area_borders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

