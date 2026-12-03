-- Explore, one list (Shahin 2026-12-03): likes given since a scroll's first page
-- are counted per kind, and the search phrase matches trip titles.
CREATE INDEX "likes_targetType_createdAt_idx" ON "likes"("targetType", "createdAt");

CREATE INDEX "trips_title_trgm_idx" ON "trips" USING GIN ("title" gin_trgm_ops);
