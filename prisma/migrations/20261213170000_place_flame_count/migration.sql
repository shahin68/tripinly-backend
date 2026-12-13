-- Every flame shown on a place (hotCount), counted like popularity but whatever the account's age (Shahin, 2026-12-13:
-- young accounts don't count towards the checks, the app still shows their flames). Filled by the nightly fix too.
ALTER TABLE "places" ADD COLUMN "flameCount" INTEGER NOT NULL DEFAULT 0;

UPDATE "places" p SET "flameCount" = c.n
FROM (
  SELECT p.id,
    CASE
      WHEN p.source = 'osm' THEN
        (SELECT count(*) FROM likes l WHERE l."targetType" = 'place' AND l."targetId" = p.id)
      WHEN p."mapState" = 'hidden' THEN 0
      WHEN p."mapState" IN ('spark', 'hot', 'public') OR EXISTS (
        SELECT 1 FROM markers m JOIN trips t ON t.id = m."tripId"
        WHERE m."placeId" = p.id AND m."hiddenAt" IS NULL
          AND t.visibility = 'public' AND t."hiddenAt" IS NULL)
      THEN (SELECT count(*) FROM likes l
            WHERE l."targetType" = 'place' AND l."targetId" = p.id
              AND l."userId" IS DISTINCT FROM p."createdById")
      ELSE 0 END AS n
  FROM places p
  WHERE p.id IN (SELECT DISTINCT "targetId" FROM likes WHERE "targetType" = 'place')
) c
WHERE p.id = c.id AND c.n > 0;
