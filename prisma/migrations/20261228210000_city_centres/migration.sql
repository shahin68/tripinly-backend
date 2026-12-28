-- A city's centre and population from Natural Earth: a new trip's map opens on the city, not on any point inside its
-- border, and a big city without an OSM population still ranks above small places.
ALTER TABLE "area_borders" ADD COLUMN "centreLat" DOUBLE PRECISION,
ADD COLUMN "centreLng" DOUBLE PRECISION,
ADD COLUMN "cityPopulation" INTEGER;
