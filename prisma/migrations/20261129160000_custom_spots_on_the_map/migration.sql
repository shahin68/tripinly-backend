-- Custom spots on the public map: their states, the hidden cap, strikes and appeals (02-domain-rules.md).
-- Existing user places start private: today's flamed spots are reset before release, and old apps keep theirs private.
-- CreateEnum
CREATE TYPE "PlaceMapState" AS ENUM ('private', 'spark', 'hot', 'off_map', 'hidden');

-- CreateEnum
CREATE TYPE "AppealStatus" AS ENUM ('open', 'upheld', 'restored');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'spot_on_map';
ALTER TYPE "NotificationType" ADD VALUE 'spot_noticed';
ALTER TYPE "NotificationType" ADD VALUE 'spot_almost_hot';
ALTER TYPE "NotificationType" ADD VALUE 'spot_hot';
ALTER TYPE "NotificationType" ADD VALUE 'spot_left_map';
ALTER TYPE "NotificationType" ADD VALUE 'spot_hidden';
ALTER TYPE "NotificationType" ADD VALUE 'appeal_decided';

-- AlterEnum
ALTER TYPE "ReportTargetType" ADD VALUE 'place';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ReportReason" ADD VALUE 'fake_place';
ALTER TYPE "ReportReason" ADD VALUE 'child_safety';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ModerationAction" ADD VALUE 'auto_hide';
ALTER TYPE "ModerationAction" ADD VALUE 'appeal_restored';
ALTER TYPE "ModerationAction" ADD VALUE 'appeal_upheld';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "firstSpotOnMapAt" TIMESTAMP(3),
ADD COLUMN     "restoredAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "places" ADD COLUMN     "description" TEXT,
ADD COLUMN     "hiddenAt" TIMESTAMP(3),
ADD COLUMN     "hiddenFromState" "PlaceMapState",
ADD COLUMN     "hiddenReason" "ReportReason",
ADD COLUMN     "hotBar" INTEGER,
ADD COLUMN     "leftMapFrom" "PlaceMapState",
ADD COLUMN     "mapState" "PlaceMapState" NOT NULL DEFAULT 'private',
ADD COLUMN     "retrialsUsed" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "sparkUntil" TIMESTAMP(3),
ADD COLUMN     "wentPublicAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "placeId" UUID;

-- CreateTable
CREATE TABLE "spot_map_uses" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "placeId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spot_map_uses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_strikes" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "targetType" "ReportTargetType" NOT NULL,
    "targetId" UUID NOT NULL,
    "reason" "ReportReason" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "user_strikes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "appeals" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "targetType" "ReportTargetType" NOT NULL,
    "targetId" UUID NOT NULL,
    "message" TEXT,
    "status" "AppealStatus" NOT NULL DEFAULT 'open',
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "appeals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "spot_map_uses_userId_createdAt_idx" ON "spot_map_uses"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "spot_map_uses_createdAt_idx" ON "spot_map_uses"("createdAt");

-- CreateIndex
CREATE INDEX "user_strikes_userId_createdAt_idx" ON "user_strikes"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "user_strikes_targetType_targetId_idx" ON "user_strikes"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "appeals_status_createdAt_id_idx" ON "appeals"("status", "createdAt", "id");

-- CreateIndex
CREATE INDEX "appeals_userId_idx" ON "appeals"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "appeals_one_per_item" ON "appeals"("targetType", "targetId") WHERE ((status = 'open'::"AppealStatus") OR ("targetType" <> 'user'::"ReportTargetType"));

-- CreateIndex
CREATE INDEX "places_mapState_sparkUntil_idx" ON "places"("mapState", "sparkUntil");

-- CreateIndex
CREATE INDEX "places_location_listed_spots_idx" ON "places" USING GIST ("location") WHERE ("mapState" = ANY (ARRAY['spark'::"PlaceMapState", 'hot'::"PlaceMapState"]));

-- CreateIndex
CREATE INDEX "notifications_placeId_idx" ON "notifications"("placeId");

-- AddForeignKey
ALTER TABLE "spot_map_uses" ADD CONSTRAINT "spot_map_uses_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spot_map_uses" ADD CONSTRAINT "spot_map_uses_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_strikes" ADD CONSTRAINT "user_strikes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appeals" ADD CONSTRAINT "appeals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appeals" ADD CONSTRAINT "appeals_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

