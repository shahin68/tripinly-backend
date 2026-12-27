-- Each Wikidata item gives its fame to one place, and a hotel or shop never gets its town's (Shahin, 2026-12-27).
ALTER TABLE "wikidata_topics" ADD COLUMN "populated" BOOLEAN,
ADD COLUMN "placeId" UUID;

CREATE INDEX "wikidata_topics_placeId_idx" ON "wikidata_topics"("placeId");

ALTER TABLE "wikidata_topics" ADD CONSTRAINT "wikidata_topics_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE SET NULL ON UPDATE CASCADE;
