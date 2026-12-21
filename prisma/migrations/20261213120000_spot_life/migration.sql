-- Two worlds phase 3, spot life (2026-12-13): out of Spotlight, "Is this spot real?" votes, community spots, spot comments.

-- CreateEnum
CREATE TYPE "SpotOutReason" AS ENUM ('faded', 'votes');

-- AlterEnum
ALTER TYPE "PlaceMapState" ADD VALUE 'out';

-- AlterTable
ALTER TABLE "places" ADD COLUMN     "approvedAt" TIMESTAMP(3),
ADD COLUMN     "communityAt" TIMESTAMP(3),
ADD COLUMN     "noScore" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "outReason" "SpotOutReason",
ADD COLUMN     "photosOpenAt" TIMESTAMP(3),
ADD COLUMN     "yesScore" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "comments" ADD COLUMN     "placeId" UUID,
ALTER COLUMN "markerId" DROP NOT NULL,
ALTER COLUMN "tripId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "place_votes" (
    "id" UUID NOT NULL,
    "placeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "real" BOOLEAN NOT NULL,
    "weight" SMALLINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "place_votes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "place_votes_userId_idx" ON "place_votes"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "place_votes_placeId_userId_key" ON "place_votes"("placeId", "userId");

-- CreateIndex
CREATE INDEX "comments_placeId_likeCount_createdAt_id_idx" ON "comments"("placeId", "likeCount", "createdAt", "id");

-- AddForeignKey
ALTER TABLE "place_votes" ADD CONSTRAINT "place_votes_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "place_votes" ADD CONSTRAINT "place_votes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "comments" ADD CONSTRAINT "comments_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A comment is on a stop or on a spot, never both.
ALTER TABLE "comments" ADD CONSTRAINT "comments_target_check" CHECK (
  ("markerId" IS NOT NULL AND "tripId" IS NOT NULL AND "placeId" IS NULL)
  OR ("markerId" IS NULL AND "tripId" IS NULL AND "placeId" IS NOT NULL)
);

-- Staging only (production starts empty): spots on the map become new spots with fresh days and keep their flames,
-- so "Is this spot real?" runs again (APP_SPOT_TRIAL_DAYS, 14 by default). Private and taken-off spots stay trip spots.
UPDATE "places" SET "mapState" = 'spark', "sparkUntil" = now() + interval '14 days'
WHERE "source" = 'user' AND "mapState" IN ('spark', 'hot', 'public');

-- A spot that was hot already let anyone add photos.
UPDATE "places" SET "photosOpenAt" = now()
WHERE "source" = 'user' AND "osmType" IS NULL AND "popularity" >= coalesce("hotBar", 1) AND "popularity" > 0;
