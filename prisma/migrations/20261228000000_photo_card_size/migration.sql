-- The 640 px copy of a photo for Explore's cards (Shahin, 2026-12-28): false until the worker has made it.
ALTER TABLE "photos" ADD COLUMN "hasCard" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "place_images" ADD COLUMN "hasCard" BOOLEAN NOT NULL DEFAULT false;
