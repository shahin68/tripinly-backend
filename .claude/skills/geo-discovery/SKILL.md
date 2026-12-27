---
name: geo-discovery
description: Use for Pindover place features — place matching when markers are created, place popularity, in-view map places, search (our places + Photon), Nearby, Popular spots, Explore ranking and PostGIS queries.
---

# Geo and discovery

Read `docs/knowledge/10-maps-places-routing.md` first. Places come only from our DB (OSM imports + user-created). **No Google data, ever.**

## Place matching (marker create/update, copy, add-to-trip)

Inside the marker transaction:

1. `placeId` given → load it (must be active); use it.
2. `osmType` + `osmId` given (from a Photon result) → find by those; else create a `user`-source place carrying the OSM ids, name and location.
3. Else (custom pin) → find an active place within **30 m** with equal `normalizedName` (lowercase, trimmed, diacritics removed, whitespace collapsed):
   ```sql
   SELECT id FROM places
   WHERE "normalizedName" = $1 AND "isActive"
     AND ST_DWithin(location, ST_MakePoint($lng, $lat)::geography, 30)
   ORDER BY location <-> ST_MakePoint($lng, $lat)::geography
   LIMIT 1;
   ```
4. Else create a `user` place (category `other` unless the client sends one).

Reject any field that looks like a Google place ID (`ChIJ…` / `googlePlaceId`) with `VALIDATION_FAILED`.

## Popularity

- `places.popularity` = the place's hot count (`hotCount`; stops have none of their own, their flame marks the place; stored as likes of type `place`). A `user` place counts them only while a visible stop of a public, visible trip is on it, else 0 (`popularity.ts`).
- Recompute on every hot mark/unmark, and for user places when: trip visibility changes, a stop is created, copied, moved, deleted or hidden, a trip or day is deleted or hidden, an account is deleted (`userPlaceIds`).
- Nightly full recompute to fix drift.

## In-view — `GET /places/in-view`

Follow the algorithm in `10-maps-places-routing.md` (hot spots (`APP_PLACE_RANK_MIN_HOT_COUNT` flames, or a spot's own lower bar), then new custom spots, then flamed OSM places, by popularity (`mapTier` in `spot-sql.ts`); only listed places; then a fill of the places below it at zoom ≥ 14, well-known only (prominence ≥ 60) at zoom 10–13 while hot spots are few; well-known places always by prominence alone so a place shown at one zoom stays at closer zooms, the rest spread over map-fixed cells by category priority, most prominent first; every Place carries `prominence`; server clusters per map tile at low zoom; bbox size limit → `BBOX_TOO_LARGE`; 60 s Redis cache per rounded tile).

Response item:
```json
{ "id": "…", "name": "…", "category": "cafe", "location": {"lat":…, "lng":…},
  "isPindover": true, "hotCount": 1200, "coverPhotoId": "uuid|null", "coverThumbUrl": "…|null", "hotByMe": false }
```
or `{ "cluster": true, "count": 37, "location": {…} }`. Include `"attribution": "© OpenStreetMap contributors"` at the top level.

Place covers (and so pin photos) and detail photos come from place photos and public trip photos, no likes needed, the most liked first and the first uploaded on a tie (`PlaceCoversService.representativePhotos`, rule in `02-domain-rules.md`); never pick a place image by marker likes or `popularity`. A place with a Commons image keeps it as its cover until one of those photos has a like ("Wikimedia until a like"); without photos the cover is the place's first `ready` Commons image (`place_images`, rank order; `coverSource: commons`). Commons images come only from the worker's sync (`PlaceImagesService`, rules in `10-maps-places-routing.md` "Place images"); never hotlink Commons or show a file whose licence the filter in `commons-metadata.ts` refused.

## Map squares — `GET /places/tiles`

`?tiles=z/x/y,…` (1–16 squares, deduplicated) plus in-view's `zoom`, `categories`, `limit`. Parse each square with `parseTile` (degree grid, side `360/2^z`), check `maxSpanForZoom`, answer each square through the same `placesIn` path as in-view (shared cache), and personalize all places in one go. Never a second ranking path.

Localized `name`: pick `names["name:<Accept-Language>"]` if present, else `name`.

## Search — `GET /places/search`

Parallel: pg_trgm similarity on our places (active only, boosted by popularity and proximity to `lat/lng`) + Photon (`${PHOTON_BASE_URL}/api?q=&lat=&lon=&lang=&limit=8`, 2 s timeout). Merge ours first, drop Photon items whose OSM id already exists in our results. Photon failure → return ours only (never fail the request). Don't log `q` with coordinates.

## Nearby and Search spots

`GET /places/nearby` and `GET /places/spots` are gone (410 `APP_UPDATE_REQUIRED`, 2026-12-03): Near me and the spots list are `GET /explore` (below).

## Popular spots — `GET /places/popular`

Pindover places only (popularity > 0) in the bbox, ordered by popularity, limit 20, excluding places used in `excludeTripId` (caller must be able to view that trip).

## Explore — `GET /explore` (one list, 2026-12-03)

`ExploreService.feed` runs each kind on its own and mixes them with the pure functions in `discovery/explore-feed.ts`:

- **Trips** (`rankTrips`): public, not hidden, dated, owner active, at least one visible marker, no block either way, the caller's own included. Never running (`startDate - 1 <= today <= endDate + 1`, today = the cursor's `asOf` day in UTC). `period` (only with `kind=trips`): all = finished or upcoming; year/month/week = finished and ended within 365/30/7 days; upcoming = soonest start first. Place: any marker `ST_DWithin` the point or inside the bbox; the share of stops inside adds up to half a like.
- **Spots** (`PlacesService.exploreSpots`): without a phrase, active listed places with flames or a new custom spot first (`sort` = 1 + flames + createdAt/1e11, always ≥ 1), then every other listed place by prominence then page views where the fame comes from them (`sort` = (prominence + views/2^31)/1024, < 0.11; Shahin 2026-12-06, 2026-12-27). Everywhere it reads the partial index `places_explore_rest_idx` with a `(prominence, views, id)` cursor, so each page reads only its next rows. Inside a picked place it tries the next `EXPLORE_REST_SCAN` (1000) index rows first (fills a page in a big or busy place), and only when they don't fill it reads the place's own rows through the location index (`placeReach`: a circle around a border's or box's extent) and sorts them. Measured with 250k places: about 20 ms a page, at most about 0.15 s for a small district. JIT is off for the database (its compile took ~1 s on this query). A place flamed while someone scrolls may be skipped until reload. With a phrase, any listed place matching by name (`nameMatch`).
- **Where:** `border` the app sends wins when we have it. Otherwise a pick still uses an imported border when one fits (`ExploreService.placeOf`): `country` alone the level-2 border with that `countryCode` (filled from `ISO3166-1` by the import), `area` the border with the same name covering `areaLat/areaLng` (region: lowest admin level, city: highest), `country`+`bbox` the highest-level border covering the box's middle. Found borders are cached in Redis a day (`explore:border:*`); not found → the saved country/region/city as before.
- **Rank:** each row returns `{ id, sort, tier, value }`; `tier` is the name match of a search (2 starts with the phrase, 1 a word in it does, spots in any language; 0 without a phrase; fame orders only spots with equal flames, inside `sort`), `value` likes or flames frozen at `asOf` (count minus likes rows since `asOf`, via `likes_targetType_createdAt_idx`), and rows made after `asOf` stay out. Keyset on `(sort, id)` descending, limit + 1 rows per kind.
- **Mix** (`mixPage`): under All each kind gets `APP_EXPLORE_MIN_PER_KIND` (at most half a page, with a phrase too since 2026-12-27), the rest by `(tier, value)` with each kind's own top from its first page; each kind keeps its own order. A failed kind (null) keeps its position; all live kinds failing is a 503.
- **Cursor:** `asOf`, a hash of the filters (Near me hashes as just "near", so a moving point keeps its cursor), each kind's position (`{sort,id}`, `start` or `done`) and top. Another filter's cursor is 400 `invalidCursor`.
- Never store or log the point.

## Performance

- GiST on `places.location` (plus partial index where popularity > 0), `markers.location`; GIN trigram on `normalizedName`.
- Use `geography` and `ST_DWithin` (index-friendly); never `ST_Distance` in `WHERE`.
- `ST_MakePoint(lng, lat)` — longitude first.
- Bbox: `location && ST_MakeEnvelope(minLng, minLat, maxLng, maxLat, 4326)::geography`.

## Tests

Matching (placeId, OSM ids, proximity+name, new), Google-ID rejection, in-view ordering and zoom rules, clustering, bbox limit, search merge and Photon outage, Explore mixing and frozen cursor, private/hidden/blocked exclusion from popularity and previews.
