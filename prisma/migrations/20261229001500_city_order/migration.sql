-- City search lists capitals first, then big cities, countries and towns (Shahin, 2026-12-29). The next OSM import
-- marks the capitals and the cities whose border is a state or a county (Vienna, Munich).
ALTER TABLE "area_borders" ADD COLUMN "isCapital" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "destinations" ADD COLUMN "isCity" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "isCapital" BOOLEAN NOT NULL DEFAULT false;
UPDATE "destinations" SET "isCity" = true WHERE kind = 'city';
