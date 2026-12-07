-- Where each square thumb was cut (0 left/top, 0.5 centre, 1 right/bottom), so the app can line a photo up with its tile.
ALTER TABLE "photos" ADD COLUMN "thumbCrop" DOUBLE PRECISION;
ALTER TABLE "place_images" ADD COLUMN "thumbCrop" DOUBLE PRECISION;
