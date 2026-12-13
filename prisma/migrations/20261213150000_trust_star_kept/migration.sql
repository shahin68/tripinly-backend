-- The trust star is earned once and kept (Shahin, 2026-12-13): when it was first earned, and its notice.
ALTER TYPE "NotificationType" ADD VALUE 'trust_star';
ALTER TABLE "users" ADD COLUMN "trustEarnedAt" TIMESTAMP(3);
UPDATE "users" SET "trustEarnedAt" = "trustedAt" WHERE "trustedAt" IS NOT NULL;
