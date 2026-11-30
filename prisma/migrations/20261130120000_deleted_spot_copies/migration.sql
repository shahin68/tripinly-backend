-- The copy that keeps other people's stops after a spot's maker deleted it (Shahin, 2026-11-30).
ALTER TABLE "places" ADD COLUMN "spotDeletedAt" TIMESTAMP(3);
