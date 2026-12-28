---
name: photo-pipeline
description: Use for Pindover photo work — pre-signed uploads, upload confirmation, thumbnail/display generation, EXIF stripping, gallery order, cover photo rules and storage cleanup.
---

# Photo pipeline

## Flow

1. **Request upload** — `POST /markers/{id}/photos/upload-url` with `{ mimeType, bytes }`.
   - Check `edit_content` on the marker's trip.
   - Enforce limits: allowed types (JPEG, PNG, HEIC, WebP), max size (15 MB), max photos per marker (30) → `UNSUPPORTED_MEDIA_TYPE`, `UPLOAD_TOO_LARGE`, `PHOTO_LIMIT_REACHED`.
   - Create `photos` row with `status = pending_upload`, `position = last + 1`, server-generated key `photos/{photoId}/original` (never derived from user input).
   - Return a pre-signed PUT URL (10 min) with `Content-Type` and `Content-Length` bound.
2. **Client uploads** directly to R2.
3. **Confirm** — `POST /photos/{id}/complete`. Verify the object exists (HEAD) and size matches; set `status = processing`; emit `photo.processing`; enqueue `photo.process`.
4. **Worker `photo.process`** (idempotent, retries with backoff):
   - Download original; detect real type by magic bytes; reject mismatches → `failed`.
   - Auto-rotate by EXIF orientation, then **strip all metadata** (GPS included).
   - Produce `thumb` (256 px square crop, for the map pin and lists), `card` (at most 640 px square, the thumb's cut, for Explore's cards; `cardCopy`) and `display` (max 1600 px long edge). Store as `photos/{id}/thumb.webp`, `photos/{id}/card.webp`, `photos/{id}/display.webp`. Replace the original with the stripped version.
   - Save width/height; `status = ready`. A trip photo refreshes its stop's cover (`refreshStopCovers`, `marker.cover_changed` when it changed); `kind = avatar` is adopted as the avatar.
   - Emit `photo.ready`.
5. Photos stuck in `pending_upload` for 24 h are cleaned up by a scheduled job (row + any object).

## Photos belong to people (2026-12-13)

- Every photo is its uploader's (`photos.kind`: `trip`, `place`, `avatar`). The `markerId`, `tripId` and `placeId` links are `SET NULL`: deleting a stop, day, trip or place, leaving a trip, being removed or blocked out of it (`takeOffTrip`) only takes the photo off there; it waits in the uploader's `GET /me/photos` with `shownIn: null`. Only the uploader (`DELETE /photos/{id}`), moderation and account deletion delete photos and their files.
- Every photo code path must handle all three kinds and photos linked to nothing: decide by `kind`, never by which ids are set.

## Trip album and public album

- `POST /markers/{id}/photos/upload-url`: always a trip album photo (`kind: trip`).
- `POST /places/{id}/photos/upload-url`: a public album photo (`kind: place`). The place must be visible (`PlaceMatchingService.assertVisible`) and have a public album (`hasPublicAlbum`, `PUBLIC_ALBUM_PLACE` = listed: OSM or a spot on Spotlight), else 403. Then who adds (`canAddPublicPhoto`, Two worlds 2026-12-13): anyone to an OSM place that isn't a brand, trusted people to a brand place, only the maker to a new or approved spot, anyone once `photosOpenAt` or `communityAt` is set; else 403. Lock the place row, then count the uploader's place photos of the last 24 h against `APP_PHOTOS_PER_LOCATION` per person at the place and `APP_PHOTOS_PER_ACCOUNT` in all (`photoRoom`) → `PHOTO_LIMIT_REACHED`.
- `GET /markers/{id}/photos` → `{ trip, public }` (`PhotosService.gallery`): trip = members' uploads in progress first, then the owner's ready photos, then others', each by likes desc, created asc; public = `placeItems` (place photos by likes, then created asc) then Commons. `GET /places/{id}/photos` = the public album alone.
- Trip photos never feed a place's gallery, image or pin (`PlaceCoversService.representativePhotos` takes only place photos).

## Profile photos

- `POST /me/avatar/upload-url` (allowed during onboarding, like `POST /photos/{id}/complete`): a photo with no `markerId`, `tripId` or `placeId`, `position` 0, same file rules and throttle.
- When processing makes it ready, `PhotoProcessingService.adoptAvatar` locks the user row and points `users.avatarPhotoId` at it, deleting the previous profile photo (row and files). If a newer profile photo is already the avatar, this one is deleted instead.
- `DELETE /me/avatar` clears it (row deleted, files queued). Deleting the photo another way clears the pointer by FK `SET NULL`; hiding it in moderation clears it too.
- Profile photos have no likes (404) and never show in a gallery; they can be reported while they are someone's avatar. Every `UserSummaryDto` carries `avatarPhotoId` and `avatarThumbUrl` through `toUserSummary(user, signer)` with `USER_SUMMARY_SELECT`.

## Cover rules

- No picked covers (`PUT /markers/{id}/cover` is gone). `markers.coverPhotoId` is the trip album's best ready, unhidden photo, kept by `refreshStopCovers(tx, markerIds)` (stop-covers.ts) inside the transaction of every change that can move it: processing done, like/unlike, delete, hide/unhide, Remove, leave/remove/block, `/mine`. Announce the returned changes after commit with `announceCovers` (`marker.cover_changed`).
- The pin shows `stopCover` (not hidden, uploader active, no block with the viewer), else the place's image (`PlaceCoversService.coversOf`, per viewer).
- Trip and marker responses include the cover's signed thumb URL so the map can render pins without extra calls.

## Deletion

- `DELETE /photos/{id}`: only the uploader (others 403 when they can see it, else 404). Delete the row in a transaction (and likes on it), refresh the stop's cover, then enqueue `storage.delete` for all its keys. Storage deletion must be idempotent and retried.
- `DELETE /markers/{id}/photos/{photoId}`: the trip owner takes someone else's photo off the stop (`takeOffTrip`), no file deletion.
- Only account deletion and the uploader's own deletes enqueue storage deletion, **after** the DB transaction commits.

## URLs

- Bucket is private. Return signed GET URLs (1 h) for `thumb` and `display`; the original is only exposed in GDPR exports.
- Never log signed URLs.

## Tests

Limits and type checks, confirm without upload, worker idempotency (running twice), EXIF GPS removed, trip album order (owner first), the auto cover following likes and deletes, trip photos never in a public album or place pin, only the uploader deletes, Remove and leaving keep the photo (`/me/photos` with `shownIn: null`), stop/day/trip/spot deletes keep photos and queue no file deletion, editor vs stranger permissions.
