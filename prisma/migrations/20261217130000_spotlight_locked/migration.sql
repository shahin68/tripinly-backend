-- Delete from Spotlight (Shahin, 2026-12-17): the maker's stops keep a private trip spot of theirs. A copy of a
-- spot that was out of Spotlight or hidden can never go on Spotlight again.
ALTER TABLE "places" ADD COLUMN "spotlightLocked" BOOLEAN NOT NULL DEFAULT false;
