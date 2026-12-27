-- Fame only for real places, and page views between equally known ones (Shahin, 2026-12-27).

-- CreateTable
CREATE TABLE "wikidata_topics" (
    "id" TEXT NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "checkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wikidata_topics_pkey" PRIMARY KEY ("id")
);

-- Unflamed places in Explore's order, now with the page views (FAME_VIEWS in places.service.ts) before the id.
DROP INDEX "places_explore_rest_idx";
CREATE INDEX "places_explore_rest_idx" ON "places"("prominence" DESC, (CASE WHEN "prominence" > 50 THEN COALESCE("qrank", 0) ELSE 0 END) DESC, "id" DESC) WHERE ("isActive" AND (popularity = 0));
