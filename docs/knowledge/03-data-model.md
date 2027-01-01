# Pindover — Data Model

PostgreSQL 16 with PostGIS. Prisma schema is the implementation; this file is the intent. Points are stored as plain `lat`/`lng` columns that Prisma reads and writes, plus a `location geography(Point, 4326)` column **generated** from them (`GENERATED ALWAYS AS … STORED`, written by hand in the migration). `location` is declared in Prisma as `Unsupported("geography(Point,4326)")?` with a matching `dbgenerated` default, never written by the app, and queried with `$queryRaw`.

All tables have `id uuid` (primary key) and `createdAt`; mutable tables also have `updatedAt`. Foreign keys noted as → table.

## Identity

**users**

- `username` (unique, lowercase, null until onboarding), `usernameChangedAt` (last change after onboarding; one change per 30 days), `displayName`, `birthDate` (date), `locale` (BCP 47, e.g. `hu-HU`)
- `defaultTripVisibility` (`public` | `private`, default `private` since 2026-11-24): **no longer read** since 2026-12-25 (new trips always start private); kept for older app builds
- `role` (`user` | `admin`), `status` (`active` | `suspended` | `deleting`)
- `onboardedAt` (null until profile + consents complete)
- `avatarPhotoId` → photos (nullable, unique, `SET NULL`): the profile photo, a ready photo with no stop and no place; null shows the letter avatar
- `trustedAt` (nullable; Two worlds phase 4, 2026-12-13, migration `20261213140000_trust_star`): the trust star as shown, set while it is earned and the account is active with no counting strike, by `TrustService` (daily in the worker, and for one person after a spot approval, a photo like or a strike). `UserSummaryDto.trusted` = not null
- `trustEarnedAt` (nullable; migration `20261213150000_trust_star_kept`, Shahin 2026-12-13): when the star was first earned; never cleared, so the star comes back after a strike stops counting without being earned again

**auth_identities** — user → users, `provider` (`google` | `apple` | `dev`; `dev` only exists where `DEV_AUTH_ENABLED`), `providerSubject`, `email` (as given by provider), `appleRefreshToken` (encrypted, needed to revoke on deletion). Unique (`provider`, `providerSubject`).

**refresh_tokens** — user → users, `tokenHash`, `familyId`, `expiresAt`, `revokedAt`, `replacedById`, `deviceLabel`, `authenticatedAt` (the Google/Apple sign-in that started the family, copied on every rotation; account deletion needs one in the last 10 minutes).

**consents** — user → users, `documentType` (`terms` | `privacy` | `marketing`), `version`, `locale`, `grantedAt`, `withdrawnAt`.

**legal_documents** — `documentType`, `version`, `locale`, `url`, `publishedAt`, `requiresReconsent`.

**devices** — user → users, `fcmToken` (unique; the Firebase installation ID, or an older app build's push token), `isInstallationId` (which of the two, default false), `platform` (`ios` | `android`), `locale`, `lastSeenAt`.

**username_holds** — `username`, `releasedAt` (freed handles reserved for 30 days).

## Trips

**trips**

- owner → users, `title`, `startDate`, `endDate` (both nullable; with a start date, `endDate = startDate + days − 1`, kept in sync on every day or date change), `destinationName`, `destinationLat`, `destinationLng` (optional destination: all three or none, enforced by a CHECK), `visibility`
- `likeCount` (denormalized, maintained in the same transaction or by job). Trips are never copied (`copiedFromTripId` and `copyCount` dropped 2026-10-16).
- `hiddenAt` (moderation)

**trip_members** — trip → trips, user → users, `role` (`owner` | `editor`), `addedById` (→ users, `SET NULL`). Unique (`tripId`, `userId`). The owner also has a row.

**trip_saves** — trip → trips (`CASCADE`), user → users (`CASCADE`), `createdAt`. Primary key (`tripId`, `userId`); index on `userId`. Someone else's trip in my trips, read-only (not a member). `saveCount` is counted from these rows (no counter column). Blocking deletes each side's saves of the other's trips.

**trip_join_requests** — trip → trips (`CASCADE`), user → users (`CASCADE`), `status` (`pending` | `declined`), `createdAt`, `decidedAt`. Unique (`tripId`, `userId`); index on (`tripId`, `status`, `createdAt`) and `userId`. Accepting adds a `trip_members` row and deletes the request; a declined row stays so the request can't be repeated. Blocking deletes each side's requests to the other's trips.

**trip_days** — trip → trips, `position` (0-based, contiguous). Unique (`tripId`, `position`). No stored date: a day's date is `trip.startDate + position`, or none for undated trips ("Day n").

**trip_invites** — trip → trips, `tokenHash` (SHA-256; unique), `createdById`, `expiresAt`, `revokedAt`.

## Places and markers

**places**

- `name`, `normalizedName`, `searchText` (normalized name plus every `name:<lang>` variant, for search), `names` (json, `name:<lang>` from OSM), `category` (`cafe` | `bakery` | `restaurant` | `fast_food` | `bar` | `attraction` | `museum` | `historic` | `landmark` | `viewpoint` | `park` | `nature` | `beach` | `entertainment` | `shopping` | `stay` | `transport` | `cinema` | `nightlife` | `health` | `pharmacy` | `groceries` | `market` | `sports` | `spa` | `zoo` | `kids` | `library` | `camping` | `winery` | `parking` | `fuel` | `money` | `toilets` | `rental` | `photo_spot` | `romantic` | `education` | `public_office` | `other`, shown as "Spot"; mapping in `10-maps-places-routing.md`), `lat`, `lng`, `location geography(Point)` (generated)
- `source` (`osm` | `user`), `osmType` (`node` | `way` | `relation`), `osmId` (bigint). Unique (`osmType`, `osmId`) (nulls don't collide). A `user` place created from a Photon result carries the OSM ids, so the import later recognises it (and leaves it alone). Such a place is never a custom spot (2026-12-07): it is in nobody's Spots, never `mySpot`, never published, and it goes with its last stop. In SQL a custom spot is `CUSTOM_SPOT` (`source = 'user' AND "osmType" IS NULL`, `places/spot-sql.ts`), in code `isCustomSpot(place)`.
- `osmRegion` (Geofabrik region of the last import that saw it; used to deactivate what a region no longer has)
- `tags` (json subset: website, opening_hours, cuisine, wikidata, wikipedia, wikimedia_commons, image), `isActive`, `importedAt` (last time an import inserted or changed the row's OSM data; rank changes don't move it)
- `prominence` (smallint 0–100, how well known the place is, from QRank and OSM tags; see `10-maps-places-routing.md`), `qrank` (int, QRank of its Wikidata item, nullable; it only gives fame when the item is this place, see `wikidata_topics`), `imageTagsHash` (hash of the wikidata, wikimedia_commons and image tags, nullable). Set by the OSM import, also on `user` places that carry OSM ids
- `countryCode` (2 letters, `''` = looked up, no country, e.g. at sea), `region`, `city` (nullable; Photon's local spelling, no language; Shahin 2026-12-06): Explore's picked country, region or city matches these, never a box. Filled by the worker (`place-areas` queue) for places Explore can show: user places, flamed places and places with a stop; a new stop or flame queues its place, and once per deploy a backfill takes the rest. Index on `countryCode` and a partial one on user places still without it. A deleted spot's copy keeps them.
- `createdById` → users (`SET NULL`), set on `user` places only: who made it (whoever added its first stop); credited as `addedBy` while they have it in a public trip
- `popularity` (int, denormalized: the place's flames for the checks and ranking, only from accounts older than `APP_MIN_ACCOUNT_DAYS`; a custom spot counts them while `spark`, `hot` or `public`, never its maker's own, else 0, so `out` is 0)
- `flameCount` (int, denormalized, 2026-12-13: the same count from every account, young ones too: what `hotCount` shows; kept with `popularity` by `recomputePopularity` and the nightly recount)
- Custom spots (2026-11-29, `02-domain-rules.md` "Custom spots on the map"): `mapState` (`private` | `spark` | `hot` | `public` | `out` | `hidden`, default `private`; `public` was `off_map` until 2026-12-04, now listed; since Two worlds 2026-12-13 `public` means approved and `out` means out of Spotlight for good), `outReason` (`SpotOutReason`: `faded` | `votes`, set when it goes out), `approvedAt` (reached the Yes score; cleared by a name or kind change), `yesScore` / `noScore` (weighed votes so far, reset with the approval), `photosOpenAt` (first time hot, or when it became a community spot: anyone adds public photos from then on), `communityAt` (the maker left it, `createdById` null; listed without a maker), `sparkUntil` (end of its days as a new spot, from the first share; kept while private and after they end, so the days never restart), `hotBar` (the bar when it first went on the map), `description`, `wentPublicAt`, `hiddenAt`, `hiddenReason`, `hiddenFromState` (what a restore brings back). Index on (`mapState`, `sparkUntil`) for the 15-minute check; partial GiST index on `location` for listed spots
- `spotlightLocked` (2026-12-17): set on the maker's trip spot left from Delete from Spotlight of a spot that was out of Spotlight or hidden; publish answers `SPOT_CANT_RETURN` and `mySpot.canPublish` is false, forever.
- `spotDeletedAt` (2026-11-30): set on the copy that keeps other people's stops after the maker deleted the spot (or their account); `createdById` is null, so no one can edit, share or delete it, and `releaseUserPlaces` removes it with its last stop.
- GiST index on `location`; index on `popularity desc`; partial GiST index on `location WHERE popularity > 0`; GIN trigram indexes on `normalizedName` and `searchText` (extension `pg_trgm`); indexes on `category` and `osmRegion`.
- **Listing rule:** only `osm` places and custom spots `spark`, `hot` or `public` whose maker is active or that are community spots (`LISTED` in `spot-sql.ts`) appear in in-view, search, nearby, popular, profiles and the similar-spot check. Any other `user` place shows only through a stop in a trip the viewer can see.
- **No Google data** in this table (see `10-maps-places-routing.md`).

- `brandId` → brands (nullable, `SET NULL`): the brand store it is. Set only by the OSM import from `brand:wikidata` on OSM places (people cannot tie their spots to brands; decision 2026-11-23), untied by admins.

**brands** — our list of brands (`10-maps-places-routing.md`, Brands): `name`, `wikidataId` (unique, nullable), `logo` (bytea, a 96 px WebP of a few KB, nullable), `logoHash` (16 hex chars of its SHA-256, in the logo URL), `logoSource` (`wikimedia` \| `upload`, null without a logo; an upload is never replaced by Wikimedia), `commonsTitle` (the Commons file of a Wikimedia logo), `logoCheckedAt` (last Wikimedia check; again after 30 days). No personal data.

**wikidata_topics** — where the Wikidata item of a famous place is: `id` (Q-id), `lat`, `lng` (null when it is no place, like a person or a brand), `checkedAt`, `populated` (people live there; null until a business links to it), `placeId` (the one place that gets its fame, set null when that place is deleted). Filled by the OSM import and the worker's `fame` job (`10-maps-places-routing.md`). No user data.

**place_images** — Wikimedia Commons images of a place, copied to our storage with their credits (`10-maps-places-routing.md`). place → places (`CASCADE`), `origin` (`wikidata_p18` | `osm_wikimedia_commons` | `osm_image`, where the place links the file from, in priority order), `commonsTitle` ("File:…"), `objectName`, `wikidataId`, `rank` (display order, 0 first), `width`, `height`, `thumbCrop` (where the square thumb was cut, see photos), `hasCard` (its card copy is stored, see photos), `mime`, `commonsSha1` (a new one means download again), `authorText` (Artist as text), `attributionText` (the uploader's `attribution=` wording, credited instead of the author when set), `licenseCode` (normalized, e.g. `cc-by-sa-4.0`, `cc0`, `pd`), `licenseShortName`, `licenseUrl`, `attributionRequired`, `filePageUrl`, `likeCount` (likes, `place_image` target), `status` (`pending` | `ready` | `rejected` = failed the licence or size filter, see `rejectReason` | `removed` = gone from Commons or no longer linked, files deleted | `hidden` = by an admin), `fetchedAt`, `checkedAt`. Unique (`placeId`, `commonsTitle`); indexes on (`placeId`, `status`, `rank`) and `commonsTitle`. Files: `place-images/{id}/thumb.webp` (256 px), `place-images/{id}/card.webp` (≤ 640 px square) and `place-images/{id}/display.webp` (≤ 1280 px). Not stored: hotlink URLs, Commons GPS, Commons descriptions. No user data.

**area_borders** — administrative borders from the OSM import (`boundary=administrative`, `admin_level` 2–10, named): `osmType` (way or relation), `osmId` (unique together), `name`, `adminLevel`, `region` (the import region that last saw it), `updatedAt`. Every import replaces its region's borders in one transaction (one the extract no longer has goes). **area_border_parts** — each border simplified to about 10 m, made valid and cut by `ST_Subdivide` into polygons of at most 255 vertices (`borderId`, `geom geometry(Polygon,4326)`, GiST index), so Explore's "inside the picked border" reads a few small pieces (Shahin 2026-12-06). Since 2026-12-15 a border also keeps `names` (`name:en/de/hu`) and `population` for destination search. Since 2026-12-28 also `centreLat`, `centreLng` `cityPopulation` and `isCapital`: the Natural Earth city by the same name inside it, kept across imports. A city belongs to one border, the most local one up to level 8 (Salzburg the city, not the state). Since 2027-01-01 also `osmCentreLat`, `osmCentreLng` and `osmCentrePopulation`: the centre OSM itself marks, which wins over Natural Earth's.

**destinations** — cities, regions and countries that destination search and the map's city lookup find without Photon (Shahin 2026-12-15): `source` (`osm` from our borders, levels 3–9, or `naturalearth`), `kind` (country, state, county, city, district), `name` (local), `names` (en/de/hu), `searchText` (normalized names between pipes, trigram GIN index), `lat`/`lng`, the box `minLat`…`maxLng` (null for a Natural Earth city without one), `countryCode`, `population`, `osmType`/`osmId` (our borders only), `updatedAt`. Every OSM import rebuilds the `osm` rows, and the `naturalearth` ones when older than 25 days, in one transaction. An `osm` row's point, on which a new trip's map opens, is the city's centre from OSM (Shahin 2027-01-01), else from Natural Earth, else the middle of the border, and its `population` the biggest of them (Shahin 2026-12-28). `isCity` (kind `city`, or a state or county that is a city, like Vienna) and `isCapital` rank the search (Shahin 2026-12-29).

**osm_import_runs** — `region`, `status` (`running` | `succeeded` | `degraded` = deactivation skipped because the extract shrank > 20% | `failed`), `extractAt` (the extract's Last-Modified), `seen`, `inserted`, `updated`, `deactivated`, `error` (short operator message), `startedAt`, `finishedAt`.

**markers**

- day → trip_days, `tripId` (denormalized for access checks), place → places (`RESTRICT`: places with markers are never deleted)
- `name`, `lat`, `lng`, `location geography(Point)` (generated), `time` (nullable `HH:mm`), `position` (0-based, contiguous per day)
- `coverPhotoId` → photos (nullable, `SET NULL`): kept by the server, never picked (2026-12-13): the trip album's best ready, unhidden photo (owner's first, most liked, first uploaded; `refreshStopCovers`), refreshed on every upload, like, delete, hide, Remove and leave. Null: the pin shows the place's image. `coverImageId` was dropped (migration `20261213100000_photos_belong_to_people`)
- `createdById` → users (nullable, `ON DELETE SET NULL`)
- `copiedFromMarkerId` → markers (nullable, `SET NULL`)
- `commentCount`, `hiddenAt` (no `likeCount`: a stop's likes are its place's, dropped 2026-10-17)

**photos**

- **Photos belong to their uploader** (2026-12-13). `kind` (`PhotoKind`: `trip` | `place` | `avatar`). A trip photo (trip album) has `markerId` → markers and `tripId` (denormalized), a **place photo** (public album) `placeId` → places and `position` 0, a **profile photo** none of them (`users.avatarPhotoId` points to it once ready). All three links are `SET NULL`: deleting a stop, day, trip or place leaves the photo with its uploader, shown nowhere (their `GET /me/photos`). Check `photos_kind_check`: trip → no `placeId`; place → no `markerId`/`tripId`; avatar → none. Leaving or being removed from a trip sets the leaver's `markerId`/`tripId` to null (`takeOffTrip`). `uploaderId` → users (`RESTRICT`: account deletion removes the user's photos and their files first), `position` (unused, 0)
- Storage keys derive from the id: `photos/{id}/original` (re-encoded without metadata once processed), `photos/{id}/thumb.webp` (256 px square), `photos/{id}/card.webp` (≤ 640 px square, for Explore's cards), `photos/{id}/display.webp` (≤ 1600 px). Deleting the prefix `photos/{id}/` deletes every file.
- `width`, `height` (upright, after EXIF rotation), `mimeType`, `bytes` (declared at upload)
- `thumbCrop` (float, null until known): where sharp's attention crop cut the 256 px square thumb along the long side, 0 left or top, 0.5 middle, 1 right or bottom. Saved when the thumb is made; older photos and Commons images get it from a backfill job once per deploy (cut from the display copy again, thumbs untouched)
- `hasCard` (boolean, 2026-12-28): the card copy is stored. True for new pictures; older photos and Commons images get theirs from a backfill job once per deploy, cut from the display copy at `thumbCrop`. While false the API sends `coverCardUrl: null`
- `status` (`pending_upload` | `processing` | `ready` | `failed`), `likeCount`, `hiddenAt`
- Pending and failed photos are removed with their files after 24 h (hourly job).

## Social

**comments** — on a stop or on a spot (check `comments_target_check`: `markerId` with `tripId`, or `placeId`; Two worlds 2026-12-13). marker → markers (`CASCADE`, nullable), `tripId` (denormalized, `CASCADE`, nullable), place → places (`CASCADE`, nullable: a spot's own comments), author → users (`CASCADE`; null on a grey line whose writer deleted their account), `body` (1–1000 chars; empty once deleted), `likeCount`, `hiddenAt`, `deletion` (`CommentDeletion`: `deleted` | `removed`, null while up; added 2026-12-01). Deleting a comment keeps the row as a grey line (text, likes and mentions go); only account deletion, the stop or the trip removes rows. Index (`markerId`, `createdAt`, `id`) for the oldest-first list, (`placeId`, `likeCount`, `createdAt`, `id`) for a spot's.

**place_votes** — "Is this spot real?" (Two worlds 2026-12-13). place → places (`CASCADE`), user → users (`CASCADE`), `real` (true Yes, false No), `weight` (smallint, the voter's weight when given: trusted, Pro or 1), `createdAt`. Unique (`placeId`, `userId`); index on `userId`. Deleted when a rename asks again.

**likes** — user → users (`CASCADE`), `targetType` (`trip` | `photo` | `comment` | `place` | `place_image`; `marker` stays in the enum but has no rows since 2026-10-17, when stop likes moved to their places), `targetId` (no foreign key). Unique (`userId`, `targetType`, `targetId`). Index (`targetType`, `targetId`). `AFTER DELETE` triggers on trips, markers, photos, comments, places and place_images delete the target's likes, so cascades never leave likes behind.

Counters (`likeCount` on trips, photos, comments; `markers.commentCount`; `places.popularity`) are updated in the request transaction with the target row locked, and rebuilt nightly from source rows by the worker (`social` queue, `recount` job).

**blocks** — `blockerId`, `blockedId`. Unique pair. Queries check both directions.

**follows** — `followerId` → users (`CASCADE`), `followeeId` → users (`CASCADE`), `createdAt`. Primary key (`followerId`, `followeeId`); index on `followeeId`; a CHECK keeps people from following themselves. One-way, no approval; two rows in opposite directions make two users friends. Blocking deletes the rows in both directions in the block transaction.

**reports** — `reporterId` (nullable after reporter deletion), `targetType` (`user` | `trip` | `marker` | `photo` | `comment` | `place_image`), `targetId`, `reason` (`spam` | `harassment` | `nudity` | `violence` | `hate` | `copyright` | `other`), `details`, `status` (`open` | `actioned` | `dismissed`), `reviewedById` (`SET NULL`), `reviewedAt`, `action` (`dismiss` | `hide_content` | `suspend_user` | `delete_content` | `target_deleted`, the last when the target or its author was deleted). A partial unique index allows one open report per (`reporterId`, `targetType`, `targetId`).

**admin_audit_logs** — `adminId` (`SET NULL`), `action`, `targetType`, `targetId` (for `suspend_user` the user, even when the report was about their content), `reportId`, `note`, `createdAt`. Written for every admin action.

**user_strikes** — user → users (`CASCADE`), `targetType` (`place` | `photo`), `targetId`, `reason`, `createdAt`, `removedAt` (an appeal restored the item). Counted while `removedAt` is null and younger than `APP_MAP_STRIKE_EXPIRY_DAYS`.

**appeals** — user → users (`CASCADE`), `targetType` (`place` | `photo` | `user` for a suspension), `targetId`, `message`, `status` (`open` | `upheld` | `restored`), `decidedById` → users (`SET NULL`), `decidedAt`, `createdAt`. One per spot or photo (partial unique index), one open per suspension.

**spot_map_uses** — user → users (`CASCADE`), place → places (`SET NULL`), `createdAt`: one row per share, counting the hidden cap (`APP_SPOT_MAP_CAP` per `APP_SPOT_MAP_COOLDOWN_HOURS`); rows older than the window are deleted by the 15-minute check. `users.firstSpotOnMapAt` marks the one spot a new account shares in its first `APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS` (counted from `users.createdAt`); `users.restoredAt` makes `GET /me` say `welcomeBack` once.

## Account

**data_exports** — user → users (`CASCADE`), `status` (`pending` | `ready` | `failed` | `expired`), `bytes`, `readyAt`, `expiresAt` (7 days after ready; the hourly sweep deletes the file and marks it `expired`). The file is `exports/{userId}/{id}.zip`. A partial unique index allows one `pending` export per user.

**sign_in_holds** — the sign-in of an account deleted while suspended (`02-domain-rules.md`, Suspended): `hash` (HMAC-SHA256 of `provider:subject` with `ENCRYPTION_KEY`, the key), `until` (deletion + `SUSPENDED_SIGN_IN_HOLD_DAYS`; a new sign-up with it is refused until then, and the daily consent-proof purge drops rows past it), `createdAt`. No email, no link to any user row.

**consent_proofs** — the minimal record kept after account deletion (`07-security-and-gdpr.md`): `subjectHash` (HMAC-SHA256 of the deleted user id with `ENCRYPTION_KEY`), `documentType`, `version`, `locale`, `grantedAt`, `withdrawnAt`, `retainUntil` (deletion + `CONSENT_PROOF_RETENTION_YEARS`; a daily job purges rows past it). No link to any user row.

## Notifications and billing

**notifications** — recipient → users (`CASCADE`), `type` (`comment_on_marker` | `added_to_trip` | `trip_changed_by_collaborator` | `likes_grouped`), `actorId` (latest actor; `SET NULL` on account deletion), `tripId` (`CASCADE`; null for likes across several trips), `markerId` (`CASCADE`), `payload` (json: comment id, marker name and excerpt; or actor ids and change counts; or liker and trip ids), `groupKey` (`changes:{tripId}:{recipientId}`, `likes:{recipientId}`), `count`, `readAt`, `pushedAt` (push sent; for groups it closes the group), `createdAt`, `updatedAt`. A partial unique index keeps one open group per key (`groupKey` set, `pushedAt` null).

**notification_settings** — `userId` (PK, `CASCADE`), `commentOnMarker`, `addedToTrip`, `tripChangedByCollaborator`, `likesGrouped`, `joinRequested` (booleans, default true). No row = all on.

**entitlements** — user → users (`CASCADE`), `feature` (`routes`), `source` (`revenuecat`, or `manual` from `npm run pro:grant`), `expiresAt` (null = never), `externalRef`. Unique (`userId`, `feature`, `source`). Active = no `expiresAt` or one in the future.

## Deletion behaviour (FK summary)

| Relation                                                                                                                                                     | On user deletion                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| trips owned                                                                                                                                                  | delete (cascades days, markers, photos, comments, likes on them, invites)                                                                                                                                                                                                                                  |
| trip_members rows                                                                                                                                            | delete                                                                                                                                                                                                                                                                                                     |
| markers created in others' trips                                                                                                                             | keep, `createdById = null`                                                                                                                                                                                                                                                                                 |
| custom spots they made (`user` places without OSM ids)                                                                                                       | the leave rule (Two worlds 2026-12-13): on Spotlight or out with others' contributions → community spot (`createdById = null`, `communityAt`); the rest deleted with their flames, others' stops on them move to a private copy (`deleteOwnSpots`). Photon places with OSM ids: keep, `createdById = null` |
| strikes, appeals, spot_map_uses                                                                                                                              | `CASCADE` (a pending appeal goes with the account)                                                                                                                                                                                                                                                         |
| photos uploaded anywhere                                                                                                                                     | delete rows and storage objects                                                                                                                                                                                                                                                                            |
| comments written anywhere (a main comment others replied to stays as a grey line without text or writer)                                                     | delete                                                                                                                                                                                                                                                                                                     |
| likes given                                                                                                                                                  | delete, recompute counts                                                                                                                                                                                                                                                                                   |
| markers others copied (`copiedFromMarkerId`)                                                                                                                 | keep, link set null                                                                                                                                                                                                                                                                                        |
| trip_saves, trip_join_requests (own, and others' on the user's trips)                                                                                        | delete                                                                                                                                                                                                                                                                                                     |
| reports filed                                                                                                                                                | keep report, `reporterId = null`                                                                                                                                                                                                                                                                           |
| reports about the user or their deleted content                                                                                                              | closed (`dismissed`, action `target_deleted`)                                                                                                                                                                                                                                                              |
| notifications (received), notification settings, devices, tokens, identities, blocks, follows (both directions), entitlements, invites created, data exports | delete                                                                                                                                                                                                                                                                                                     |
| notifications others received that this user caused                                                                                                          | delete; a grouped one (likes, collaborator changes) shared with other people drops the user from its list and passes to the next person                                                                                                                                                                    |
| consents                                                                                                                                                     | replaced by `consent_proofs` rows                                                                                                                                                                                                                                                                          |
| username                                                                                                                                                     | held in `username_holds` for 30 days                                                                                                                                                                                                                                                                       |

Storage-object deletion runs as a job after the database transaction commits. Account deletion runs as the resumable `account` / `delete` job (`account-deletion` skill); `actorId` on notifications is still `SET NULL` as a backstop.

## Indexes worth remembering

- `trips (visibility, likeCount desc)` for Explore; partial index `WHERE visibility = 'public' AND hiddenAt IS NULL`.
- `markers (dayId, position)`, `markers (placeId)`, `markers (tripId)`.
- GiST on `places.location` and `markers.location`.
- `users (username)` with `text_pattern_ops` for prefix search.
