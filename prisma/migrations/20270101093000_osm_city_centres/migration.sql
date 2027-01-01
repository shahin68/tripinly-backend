-- The centre OpenStreetMap marks for a city or town (its border's admin_centre or label, else its place point), and the
-- people it counts there: closer than Natural Earth's point, and every small town has one.
ALTER TABLE "area_borders" ADD COLUMN "osmCentreLat" DOUBLE PRECISION,
ADD COLUMN "osmCentreLng" DOUBLE PRECISION,
ADD COLUMN "osmCentrePopulation" INTEGER;
