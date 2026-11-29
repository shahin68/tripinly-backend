---
name: moderation
description: Use for Tripinly reporting, blocking and admin review — report intake, block effects across features, hiding content, suspending users and admin audit logging.
---

# Moderation

App Store and Google Play require apps with user-generated content to let users report content, block users, and act on reports. This is in scope for v1.

## Reporting — `POST /reports`

- Targets: `user`, `trip`, `marker`, `photo`, `comment`, `place_image` (a Wikimedia Commons image of a place), `place` (a listed custom spot, not your own). Caller must be able to `view` the target (or it must be a user they can see; a place image must be `ready` on an active place).
- Reasons: `spam`, `harassment`, `nudity`, `violence`, `hate`, `copyright` (someone else's photo; the notice channel the Terms of Service name), `fake_place` (spots only), `other`; optional details ≤ `APP_REPORT_NOTE_MAX_CHARS`. A reason that doesn't fit the target is `VALIDATION_FAILED` (`reason: notApplicable`).
- One open report per reporter per target (repeat → 200, no duplicate).
- Rate limit: 20 reports per user per day.
- **Automatic hiding** (2026-11-29, `AutoModerationService`): counted reports on a spot or photo (reporter older than `APP_REPORT_MIN_ACCOUNT_DAYS`, active, not the maker) hide it at `APP_MAP_REPORTS_TO_HIDE`, or at `APP_MAP_SEVERE_REPORTS_TO_HIDE` severe ones and suspend the maker. Each hide is a strike (`user_strikes`, expire after `APP_MAP_STRIKE_EXPIRY_DAYS`, `APP_MAP_STRIKES_TO_SUSPEND` suspend). The reports stay open, marked `auto_hide`; an admin dismiss restores the item and removes its strike. Other targets are never hidden automatically.
- **Appeals** (`AppealsService`): `POST /appeals` for my hidden spot or photo, `POST /auth/appeal` with the appeal token for a suspension (one each, `ALREADY_APPEALED`); admins decide on `PATCH /admin/appeals/{id}` (restore or uphold), which answers the reports and writes the audit log. A suspension's answer is an email.

## Blocking — `POST/DELETE /users/{id}/block`

Blocking takes effect immediately and in both directions:

- Profiles, trips, markers, photos, comments of the other user disappear from lists, search, Explore, Nearby and Popular spots for the viewer.
- Neither can comment on, like, or copy the other's content, save or ask to join the other's trips, add the other to a trip, or accept the other's invite. Blocking deletes each side's saves of and join requests to the other's trips.
- If they share trips, the non-owner is removed from the owner's trip (both directions), with realtime eviction.
- Follows between them are deleted in both directions (same transaction); neither can follow the other while the block lasts (404).
- Pending notifications between them are dropped; future ones aren't created.
- Unblocking restores visibility but not removed memberships or follows.

Implement block filtering through shared helpers (`blockFilter(userId)` for Prisma where-clauses and SQL fragments) so every query applies the same rule. Add a test whenever you add a list endpoint.

## Admin review

- `GET /admin/reports?status=open` — sorted oldest first, includes target snapshot (content + owner username), report count per target.
- `PATCH /admin/reports/{id}` actions:
  - `dismiss`
  - `hide_content` → set `hiddenAt` on the target (trip/marker/photo/comment); hidden content disappears for everyone except admins and a "hidden" state for the author. Recompute popularity if a public marker/trip is hidden.
  - `suspend_user` → `users.status = suspended`, revoke tokens, disconnect sockets; their public content is hidden from discovery while suspended. Sign-in then answers `ACCOUNT_SUSPENDED` with a one-hour appeal token (appeal or delete account only); restoring (an admin's appeal decision) clears all its strikes and the Redis revocation mark (`SessionRevocationService.clear`).
  - `delete_content` → hard delete via the normal service (with storage cleanup).
  - Place images have no owner in Tripinly: only `dismiss` and `hide_content` (status `hidden`, kept hidden by every later sync) apply; `delete_content` and `suspend_user` answer 400, since a deleted Commons link would come back with the next sync.
- Resolving one report can resolve all open reports on the same target.
- Every admin action writes an **audit log** entry (admin ID, action, target, time, note).
- Admin role is set manually in the database for now; there's no admin UI in scope — admins use the API (or a simple internal tool later).

## Tests

Report dedupe and rate limit, can't report invisible content, block hides content in each list endpoint, block removes shared membership, admin-only guard, hide_content affects discovery and popularity, audit entry written.
