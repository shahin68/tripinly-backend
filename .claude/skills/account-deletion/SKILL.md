---
name: account-deletion
description: Use for Tripinly account deletion (DELETE /me) and GDPR data export (POST /me/export), and whenever a new table or storage path holds user data that must be deleted or exported.
---

# Account deletion and data export

The rules are product decisions in `docs/knowledge/02-domain-rules.md` → "Account deletion". Follow them exactly.

## Deletion flow

1. **Request** `DELETE /me` (recent sign-in required: Google/Apple sign-in within the last 10 minutes, otherwise `REAUTH_REQUIRED`), or `POST /me/deletion` with a fresh Google/Apple token that must belong to the same account (`REAUTH_FAILED` otherwise; no session is created from it).
2. Capture the provider email for the confirmation email, set `users.status = 'deleting'`, revoke all refresh tokens, disconnect sockets, remove devices. Respond `202 Accepted`. From now on the user can't sign in.
3. Enqueue `account.delete` (worker, idempotent, resumable — each step checks what's already done).
4. **A suspended account deleting itself** (`POST /auth/appeal/delete-account`): before step 2, each of its sign-ins is kept as a keyed hash in `sign_in_holds` for `SUSPENDED_SIGN_IN_HOLD_DAYS` (no email, no user id), and a new sign-up with it answers 403 `SUSPENDED_ACCOUNT_DELETED` until then (Shahin, 2026-11-29). This is the one row deliberately left after a deletion; the daily consent-proof purge drops it when it ends.

## Worker steps (in order)

| # | Step | Detail |
|---|---|---|
| 1 | Collect storage keys | All photos uploaded by the user anywhere + all photos in trips they own (uploaded by anyone). Save the list to the job state. |
| 2 | Owned trips | Delete every trip owned by the user, **even with other editors**. Cascade days, markers, photos, comments, likes on them, invites, members. Emit `trip.deleted` for each. Set `copiedFromTripId = null` on others' copies (FK does it). |
| 3 | Content in others' trips | Delete the user's photos (stops that picked one as their cover go back to their place's image) and comments. Markers they created stay with `createdById = null`. Remove their `trip_members` rows. Emit realtime events so open trips update. |
| 3b | Own spots | Every custom spot the user made (`source = user`, `createdById`, no OSM id) goes, hot ones too, with its photos, flames and files. Other people's stops on it move to a private copy (name, kind, point; no description) made by whoever added the stop, or the trip owner when the stop was the user's; their photos lose `placeId`. Announce the spot as deleted and emit `marker.updated` per moved stop (`AccountDeletionService.deleteOwnSpots`). Photon places with an OSM id only lose their maker. |
| 4 | Likes | Delete all likes by the user; collect affected targets and places. Flames removed from spots go through `SpotStateService.afterFlames` so a hot spot can leave the map. |
| 5 | Recompute | Counters on affected trips/markers/photos/comments and `places.popularity` for affected places. |
| 6 | Account rows | Blocks (both directions), follows (both directions, by cascade with the user row), notifications (to and from; grouped ones shared with others drop the user instead), entitlements, invites created, devices, refresh tokens, auth identities, data exports. Reports filed keep `reporterId = null`; reports **about** the user or their deleted content are closed (`target_deleted`). |
| 7 | Apple revocation | If an Apple identity exists, call Apple's token revocation endpoint with the stored refresh token. Log success/failure without the token. |
| 8 | Consent proof | Replace consent rows with the minimal retained record defined in `07-security-and-gdpr.md` (keyed user-ID hash, document, version, locale, timestamps), purged after `CONSENT_PROOF_RETENTION_YEARS`. Also delete the RevenueCat customer (`DELETE /v1/subscribers/{app_user_id}` with `REVENUECAT_API_KEY`). |
| 9 | User row | Hold the username in `username_holds` for 30 days, then delete the user row. |
| 9b | Idempotency records | Delete the user's stored POST responses in Redis (`idempotency:{userId}:*`, normally gone after 24 h). |
| 10 | Storage | Enqueue photo file deletion for every collected photo (batched, retried) and delete `exports/{userId}/`. |
| 11 | Email | Send `account_deletion_confirmed` to the captured address, then discard it from job state. |

Steps 2–6 run in transactions per batch (e.g. 100 trips) so a huge account doesn't hold one giant transaction. Storage deletion happens only after the rows are gone.

## What must survive

- Markers **other users copied** (independent rows owned by the copier with no photos/comments from the author). Trips are never copied.
- Their saves and join requests are deleted by cascade, as are other people's saves of and requests to join the user's trips.
- Markers the user added to other people's trips (without attribution).

## Data export (`POST /me/export`)

- One export at a time per user; rate limit 1 per 24 h.
- Worker builds a ZIP: `profile.json`, `consents.json`, `trips.json` (owned and member trips with days and markers), `saved-trips.json` (`saved` trips and `joinRequests` with status), `comments.json`, `likes.json`, `notifications.json`, `blocks.json` (people the user blocked), `follows.json` (`following` and `followers`: user id, username, since), `reports.json` (reports the user filed), `photos/` (originals the user uploaded, EXIF already stripped), `README.txt` (localized explanation, `i18n/*/export.json`).
- Upload to `exports/{userId}/{exportId}.zip`, email a signed link valid 7 days, delete the object after 7 days.

## When you add a table or storage path

Update the step table above, `03-data-model.md` (deletion behaviour), and the export contents. Add a test.

## Tests

End-to-end: user A owns a shared trip with editor B; B saved another of A's public trips; A commented and uploaded in C's trip; A liked things. Delete A → A's trips gone with B's save of them, A's comments/photos in C's trip gone and cover fixed, A's markers in C's trip kept with no author, counts and popularity recomputed, storage delete jobs enqueued, no rows reference A.
