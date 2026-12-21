-- Explore's picked country, region or city matches the place's own, not a box (Shahin, 2026-12-06).
ALTER TABLE "places" ADD COLUMN "countryCode" VARCHAR(2),
ADD COLUMN "region" TEXT,
ADD COLUMN "city" TEXT;

CREATE INDEX "places_countryCode_idx" ON "places"("countryCode");

-- The background fill finds user places still without a country quickly.
CREATE INDEX "places_user_no_country_idx" ON "places"("id") WHERE (("countryCode" IS NULL) AND (source = 'user'::"PlaceSource"));
