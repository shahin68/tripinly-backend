-- My stops at my spot without a cover get my first ready spot photo, as new
-- uploads now do (Shahin, 2026-11-30): before, spot photos never covered the
-- stop, so its trip's card had no image.
UPDATE markers m
SET "coverPhotoId" = (
  SELECT ph.id FROM photos ph
  WHERE ph."placeId" = m."placeId"
    AND ph."uploaderId" = m."createdById"
    AND ph.status = 'ready'
    AND ph."hiddenAt" IS NULL
  ORDER BY ph."createdAt", ph.id
  LIMIT 1
)
FROM places p
WHERE p.id = m."placeId"
  AND p.source = 'user'
  AND p."createdById" = m."createdById"
  AND m."coverPhotoId" IS NULL
  AND m."coverImageId" IS NULL
  AND EXISTS (
    SELECT 1 FROM photos ph
    WHERE ph."placeId" = m."placeId"
      AND ph."uploaderId" = m."createdById"
      AND ph.status = 'ready'
      AND ph."hiddenAt" IS NULL
  );
