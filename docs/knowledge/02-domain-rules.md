# Tripinly — Domain Rules

These rules are product decisions. Implement them exactly; ask the user before changing any of them.

## Users and onboarding

- Sign-in only via **Google** or **Apple**. One user can link both.
- Required profile: **display name**, **username**, **birth date**.
- **Minimum age: 16.** Compute age from birth date at signup; reject under-16 with error code `AGE_REQUIREMENT_NOT_MET` and do not create the user (discard the birth date).
- Until profile and required consents are complete, the user can only call onboarding endpoints (`/auth/*`, `/me` profile completion, `/me/consents`, `/legal/*`). Everything else returns `ONBOARDING_INCOMPLETE`.

## Usernames

- 3–30 chars, lowercase `a-z`, `0-9`, `.` and `_`; cannot start/end with `.`; no consecutive `..`.
- Unique, case-insensitive. Stored lowercase.
- Reserved list (e.g. `admin`, `tripinly`, `support`, `api`, `help`) cannot be taken.
- Searchable by prefix; search results exclude users who blocked you or whom you blocked.
- A freed username (account deleted) is held for 30 days before reuse. Exception: test accounts deleted through the developer endpoint (`DELETE /auth/dev/accounts`, local and staging only) free their username at once.
- Users may change their username once every 30 days after onboarding; the old handle is held for 30 days so nobody can impersonate them right away.

## Consent

- Required before use: **Terms of Service** and **Privacy Policy** (processing necessary for the service).
- Optional, separately recorded: marketing email (not used in v1, but model it).
- Every consent row stores document type, **version**, granted/withdrawn timestamps and locale shown.
- When a required document's version changes, affected users get `CONSENT_REQUIRED` until they accept the new version.

## Trips and visibility

- A trip has one **owner**, optional **editors** (collaborators), title, start/end dates, ordered **days**, and **visibility**: `public` or `private`. There is no viewer role.
- Days: with a start date, a trip has one day per date and each day shows its date; without dates, days show "Day n". A trip always has at least one day.
- Limits: `APP_TRIP_MAX_DAYS` days per trip (default 20, 1 to 365, set on Railway; Shahin 2026-12-01), 50 markers per day, 200 owned trips per user, `APP_TRIP_MAX_MEMBERS` members per trip (default 50, set on Railway), 20 active invite links per trip (`LIMIT_REACHED`).
- New trips default to the user's `defaultTripVisibility` setting, which is `private` for a new account (Shahin, 2026-11-24); the user can switch it to `public` in Settings.
- **Public:** visible to anyone (not blocked), listed in Explore, its markers count toward place popularity; others can save it, ask to join it and copy its markers; that includes its dates and stops before and while it happens (Shahin, 2026-12-03). The apps say so wherever a trip is made public (New trip sheet, "Make public" confirm, the Settings default), and the Terms and Privacy Policy must too (stage 11). Following or friendship never shows a private trip. Its members are told when it goes public (`trip_made_public`, push and center; Shahin, 2026-12-03), someone added straight to a public trip reads what public means in their notice, the app shows the note beside Ask to join, and the photos sheet of a public trip asks people to share photos of where they are after they've left.
- **Private:** visible only to owner and editors. Never in Explore, search, Nearby, Popular spots or popularity counts. Can't be saved, joined from outside or copied from. Share links to private trips only work for members.
- Only the owner can change visibility, rename, delete the trip, and manage members. Editors can add, edit and reorder markers and days, upload photos (each deletes only their own; the owner can Remove someone's photo from the trip, which doesn't delete it); deleting a stop follows "Deleting a stop" below.
- Switching public → private removes the trip's markers from popularity aggregates (recompute).

## Collaboration and invites

- Owners add editors by **username** or by an **invite link**. Only the owner can invite.
- Invite links: random token, tied to one trip, expire after 7 days, revocable by the owner, can be used multiple times until expiry. Accepting requires being signed in and onboarded.
- Blocked users cannot be added and cannot accept invites to the blocker's trips.
- An editor can leave a trip. Removing an editor keeps the markers they added, but **their photos leave the trip** with them (they belong to their uploader, 2026-12-13): they wait in their profile Photos, shown nowhere. The same when a block removes them. See account deletion below.

## Markers, places and photos

- Markers belong to a trip day, have a name, a location (lat/lng), optional time, and a position for ordering.
- Each marker is linked to a **place**. The client sends either a `placeId` (a place from our in-view/search/along-the-way results) or a name + location (custom pin, or a Photon address/city result with optional OSM ids). Matching for the latter: OSM ids → existing place; else, within ~30 m with a normalized-equal name, an OSM place, one of my own places, or a custom spot on the map of the same kind (never a stranger's private, off-map or hidden spot, nor one of someone with a block with me); else create a `user` place (a custom spot, see "Custom spots on the map"). **Google place IDs are never accepted.**
- **Photos belong to people** (Two worlds, Shahin 2026-12-12/13): every photo is its uploader's; trips and places only show it (`photos.kind`: `trip`, `place` or `avatar`). Nothing someone else does deletes a photo: deleting a stop, day, trip or spot, leaving a trip, being removed or blocked, or a spot leaving the map only takes it off there, and it waits in the uploader's profile **Photos** (`GET /me/photos`, `shownIn: null`). Only its uploader, moderation and account deletion delete it.
- A marker has a **trip album**: its trip photos (`kind: trip`). Members add; for a private trip only members see it, for a public trip anyone does, only members change it. Order: members' uploads still processing or failed first (members only), then the trip owner's ready photos, then everyone else's, each most liked first, then first uploaded. Trip photos **never** go to a place's public album, map pin or gallery, also from public trips and on the maker's own spot. A place's **public album** (`kind: place`) is separate: `GET /markers/{id}/photos` returns both, `{ trip, public }`.
- The trip owner can **Remove** someone else's photo from their trip (`DELETE /markers/{id}/photos/{photoId}`): it leaves the trip, isn't deleted, no notice. Each person deletes only their own photos.
- The stop's **pin image** (2026-12-13, no picked covers): the trip album's best ready photo (owner's first, most liked, first uploaded), kept by the server in `markers.coverPhotoId` and announced with `marker.cover_changed`; with none, the place's image (its public album or Commons). `PUT /markers/{id}/cover` and Make cover are gone. A cover by someone with a block with the viewer isn't shown and the pin goes back to the place's image.
- A trip's card image (Shahin, 2026-11-30: "Trip cover should always be assigned to all trips") is the pin image of the trip's **hottest stop that has one**, across the whole trip: hottest = the most flames on its place (`popularity`), then the highest map rank (QRank `prominence`, for OSM places without flames), then the earlier stop (by day and position). Its pin image is its trip album's best photo, else its place's image (per viewer, so blocks apply). With no stop image anywhere, the trip's first ready photo; with none either, the card shows the map icon. Worked out when the card is read, so it follows the flames. Only public trips ever show in "In N trips" and its count, as everywhere others see trips.
- Limits (defaults, configurable): 30 photos per marker, 15 MB per original, JPEG/PNG/WebP. The app converts HEIC (iPhone) photos to JPEG before uploading; the server cannot decode HEIC.
- Viewers see ready photos only; trip members also see photos still processing or failed. Photos uploaded by someone with a block with the viewer are left out, and a cover they uploaded is not shown.
- Only the uploader deletes a photo, also after leaving the trip (others get 403, or 404 when they can't see it).

### Place photos (decided 2026-10-16, B1–B3, C7)

- Anyone who can see a place **with a public album** (an OSM place, or a spot on the map with an active maker) can add a photo **to its public album**, without a trip. A spot not on the map has none (403). The photo stays its uploader's until they delete it (nobody else can, apart from moderation) or their account goes; when the spot goes or leaves the map it waits in their profile Photos.
- Limit: `APP_PLACE_PHOTO_DAILY_LIMIT` place photos per person in 24 hours (default 20, Railway) → `DAILY_PHOTO_LIMIT_REACHED`. Failed uploads don't count.
- **Credits:** every photo shows who uploaded it (`uploader`), and a user-made place shows who made it (`addedBy`: whoever added its first stop), the latter only while that person has it on a stop in one of their own public trips, so a private trip never shows. Neither name shows across a block, and a deleted account's credit goes.
- The place's public album lists them most liked first, then first uploaded, then its Commons images. A block either way hides each other's public album photos, in the album and as the place's image (2026-12-10 rule 18); the next photo that passes takes the pin.
- Same pipeline as trip photos (metadata stripped, thumb and display), same likes, reports, moderation, export and account deletion.

### Deleting a stop (decided 2026-10-16, B4–B6)

- A stop's **owner** is whoever added it; the **trip owner** also counts. Only they delete the stop, and with it its comments and their likes (likes on the stop's place stay with the place), other people's included. Its photos aren't deleted: they leave the trip and stay with their uploaders (2026-12-13). When other people's photos, comments or likes on comments are on it (their photos still count, Shahin 2026-12-13), the server answers `STOP_HAS_OTHERS_CONTENT` (409) until the app has shown a warning and repeats with `confirm=true`.
- Anyone else (another editor, a commenter on a public trip) can only **remove their own** photos, comments and likes on its photos and comments from it (`DELETE /markers/{id}/mine`); the stop stays, and their comments stay as grey lines (below).
- Clearing or deleting a day deletes its stops, so it needs the same right for every stop on it (all or nothing) and the same confirmation.
- A **user-made place** used by stops in several trips stays while any stop uses it; with the last stop (deleted, moved to another place, or its trip or day deleted) a Photon place, a quick tap's place or a deleted spot's copy goes with its flames; its place photos stay with their uploaders. A stop added by a quick tap on the map (no name) is never a custom spot: it takes our public place within 25 m, else the Photon address there, else a new place with **no maker** (no address found, or one without an OpenStreetMap link), so it isn't in anyone's Spots and goes with its last stop like an address (Shahin, 2026-12-07). Only a named new spot (long press) is a custom spot. A **custom spot with its maker never goes on its own**, in any state (private, new, hot, public, hidden), with or without stops: only Delete spot or deleting the account removes it (Shahin, 2026-12-04: "Only a delete action should delete a spot"). OSM places always stay.

## Likes and popularity

- One like per user per target (trip, photo, comment, place). Liking and unliking twice are idempotent.
- **Places are marked hot, not liked** (E1, Shahin 2026-10-16; named "hot" 2026-10-24 so it never mixes with likes and hearts): anyone can mark any place they can see hot, an OSM pin or a public user spot, with or without a trip. A stop has no likes or hot marks of its own: its flame marks its place, so every stop at a place shows the place's `hotCount` and `hotByMe`. One hot mark per person per place; a place with at least one is a hot spot. A custom spot that is only in private trips, or hidden, can't be marked and shows no flame (`showsHot: false`). Every other place on any map shows its flame with its count, 0 too, and anyone but its maker can tap it; the maker sees the count only (`canMarkHot: false`, the app greys the button or shows a plain count on the photo; Shahin, 2026-11-30). Hot marks notify no one; trip likes notify the trip's owner but don't count toward the rank of its places (E2). Anyone who can see the target can like it (members, or anyone for a public trip); photos only once ready. Content hidden by moderation or posted by someone with a block with me can't be liked (404).
- **Liking your own things** (Shahin, 2026-11-30: "we are good here, no change needed"): my own photos and comments can take my heart; my own trip and my own spot can't, so the app shows them as a count only (no heart on my trip's map, a count on my trip cards in Explore and profiles, a grey flame or plain count on my spot). An editor may heart a trip they joined on its map; on cards a trip I'm in shows the count only. The server doesn't refuse a heart on my own trip or a flame on my own spot (only `canMarkHot: false` says so), left as it is by Shahin's choice; a maker's own flame never counts toward a spot's popularity. Commons images have no owner.
- A like doesn't count as a change to the trip (`updatedAt` stays), so it doesn't reorder My Trips.
- Deleting a trip, marker, photo or comment deletes its likes (database triggers, including rows removed by cascade).
- **Place popularity** = the place's flames (hot marks). For an OSM place it counts every flame; a custom spot counts them while it is new, hot or public (not its maker's own flame), and 0 while private or hidden, so a restore is exact. "Tripinly places" (`isTripinly`) are custom spots on the map (new, hot or public) and OSM places with flames; OSM places with none are background suggestions. Blocked relationships don't change global counts but blocked users' content is hidden from the viewer.
- **A place's image** (`coverThumbUrl` / `coverPhotoId`, drawn on its map pin and card, and the up to 10 photos on the place detail; 2026-12-13): only its public album photos (`kind: place`, while it has a public album), ready, not hidden, uploader active, place not hidden, then its Commons images. Trip photos never represent a place. The cover is the most liked candidate, a tie going to the first uploaded. **Wikimedia until a like** (Shahin, 2026-11-29): a place with a ready Commons image keeps it as its cover until one of people's photos has at least one like; a place without one shows its first photo at once. A photo by someone with a block with the viewer isn't shown. Place `popularity` and like counts don't change with this rule.
- Counters (`likeCount`, `commentCount`, `popularity` = a place's hot count) move in the same transaction as the like or comment; a nightly job rebuilds them from source rows.
- Explore ranks public trips by likes and saves (the viewer's own included, with `role: owner`, so the app shows no Save on them; Shahin 2026-10-16), by likes only: saves never count (Shahin 2026-10-16). Filters: trips created in the last week, month or year (Shahin 2026-10-18; the season filter was removed 2026-11-23), and trips with a stop near the user (location used for the query only). Only trips with at least one marker are listed; owners with a block either way are left out.

## Comments

- On markers only in v1. Plain text, 1–1000 chars. Flat list (no threads).
- Members comment on any trip they're in; anyone can comment on a public trip they can see. Nobody can comment on a marker created by someone they have a block with (403), and comments from people with a block with me are left out of the list.
- The comment author (even after leaving the trip) and the trip owner can delete a comment. **Every deleted comment stays as a grey line** (Shahin, 2026-12-01, like Instagram: keep as much of people's contribution as possible): its text, likes and mentions are deleted for good, it shows no writer, and it says "Comment deleted" (by its writer) or "Comment removed" (by the trip owner or moderation). Its replies stay under it, the notifications about it stay and still open it (their text says it was deleted), and it takes no likes or reports; its thread stays open for replies. Grey lines don't count in a stop's `commentCount`.
- **Account deletion** deletes the user's comments for good, except a main comment someone else replied to: that stays as a grey line with no writer, so the replies keep their place.
- 30 new comments per minute per user.

## Saving and joining other people's trips (decided 2026-10-16)

A trip has **one owner forever** and is **never duplicated**. "Add to my trips" has two forms:

- **Save:** the trip appears in my trips marked "by @owner", **read-only**, always the live original (`PUT/DELETE /trips/{id}/save`, idempotent). It is listed only while it is public, not hidden and the owner has no block with me; the save itself is kept, so the trip comes back if it turns public again. When the owner deletes the trip, it is gone for savers too. Saves rank Explore and show as "Saved by N people" (`saveCount`).
- **Join:** I ask the owner to let me edit (`POST /trips/{id}/join-request`). The owner gets a `join_requested` notification and **accepts** (I become an **editor**, a member of the same trip, like an invite; `APP_TRIP_MAX_MEMBERS` applies) or **declines**. A declined request stays declined and can't be sent again; a pending one can be withdrawn. As a member I keep access if the trip later turns private; I can leave, and the owner can remove me. Accepting removes my save of that trip.
- Only for other people's **public** trips: own trips and trips I'm already a member of answer 403 `FORBIDDEN`; private trips I'm not in answer 404. A declined request answers 409 `JOIN_REQUEST_DECLINED`.
- Blocking deletes each side's saves of and join requests to the other's trips; a request from someone who is gone or blocked can't be accepted (404).
- Deleting a trip with joined members shows the owner a warning first (client).

## Copying a marker

- Copying a popular spot or marker into a trip creates a new marker on the chosen day (of a trip I own or edit), linked to the same place, with the source's name, location and time. Hidden markers are not copied. The new marker stores `copiedFromMarkerId` (null once the source is deleted).
- Only markers of **public** trips, and not from my own trip: 403 `TRIP_NOT_COPYABLE`; a private trip I'm not in answers 404.
- Whole trips are never copied (replaced by Save and Join, 2026-10-16).

## Profiles

- `GET /users/{username}` shows a user's public, visible trips, their follower and following counts, and whether the viewer follows them, they follow the viewer, and whether they are friends. Unknown, not onboarded or suspended users, and users with a block either way, answer 404.
- The follower and following counts leave out suspended or deleting users and anyone with a block with the viewer.

## Follows and friends

- Anyone can follow anyone, without approval (one-way). Following yourself is not allowed. Unknown, suspended or deleting users and users with a block either way can't be followed (404, the block is not revealed).
- Two users who follow each other are **friends**. The trip member picker lists friends (`GET /me/friends`); adding a member still works by username for anyone.
- **Following never grants access.** Private trips stay members-only; a follower sees exactly what any other signed-in user sees.
- Blocking removes follows in both directions; unblocking doesn't restore them.
- Lists of friends, following and followers leave out suspended users and anyone with a block with me.
- Account deletion removes the user's follows in both directions; the data export lists who they follow and who follows them.

## Custom spots on the map (decided 2026-11-29)

Users build the map. Full wording, screens and edge cases: the spots flow canvas (https://claude.ai/artifact/T1VJ9BBrCukkPR8EpN8Fih); the variables are in `docs/cookbook.md`.

- **States** (`places.mapState`): `private` (only in its trips), `spark` (new on the map for its first `APP_SPOT_TRIAL_DAYS`), `hot`, `public` (after its days, below the bar: still on the map, ranked by flames among all places; Shahin, 2026-12-04, was `off_map`) and `hidden` (after reports). The app says "new", "hot spot", "public"; "trial" and "spark" never show. Spots new, hot or public with an active maker are **listed**: on the map, in search, on profiles, in the similar-spot check. Everything else is never listed, whatever its flames. A pin never moves.
- **Putting a spot on the map**: Public is a switch on the new spot card (off by default) and in Edit spot. From a public trip it goes on the map after the similar-spot check; from a private trip after the "What goes public" sheet: the spot goes public (name, place, kind, description, "Spot by @maker") with an empty public album; trip album photos stay in the trip (2026-12-13), only the trip stays private. Trip visibility never moves a spot by itself: a trip made public later keeps its spots private, a trip made private or deleted leaves new and hot spots on the map.
- **"In N trips"** (Shahin, 2026-11-30, simplified 2026-12-08): a place's row counts and lists the trips with it that I can open: my own and joined trips, private too, and others' public trips (never others' private trips, never people with a block either way). The trip on screen is always left out (`?tripId=`), so a trip map always says "In N other trips" and the spot map "In N trips". A custom spot has it only while on the map (new, hot or public), never while private, even in a public trip. OSM and Photon places keep it.
- **A spot's photos** (2026-12-13, replaces the 2026-11-30 rule that the maker's stop photos belong to the spot): the maker's photos on their own stop stay in that trip album like everyone's. A spot on the map has its public album, which anyone fills from the spot (`POST /places/{id}/photos/upload-url`). Nothing moves between the two.
- **Delete spot** (Shahin, 2026-11-30): the maker can delete their spot for everyone in any state (`DELETE /places/{id}`). The app offers it on the spot map of my own spots, under "Take off the public map", asking first (Shahin, 2026-12-04: "A delete button that actually deletes the spot from everywhere… Only a delete action should delete a spot"); the trip map's details sheet keeps only Take off (Shahin, 2026-11-30: two deletes there confused people). It leaves the map with its flames and description; its public album photos stay with their uploaders, shown nowhere (2026-12-13); the maker's own stops on it go; other people's stops stay in their trips with their photos and comments, on one private copy of the spot (name, kind, point; not the description) with no maker: nobody can edit it, put it on the map or delete it, its details say the maker deleted the spot (`spotDeleted`), and it goes for good once its last stop is removed (Shahin, 2026-11-30: before, each person got a copy of their own to edit and share, so anyone who had added a public spot could put it back on the map). A strike it caused stays.
- **Share limits**: anyone can share their first spot at once; a new account shares only that one until it is `APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS` old, counted from signing up, not from the first spot (403 `SPOT_MAP_LIMIT`; `GET /me` `spotShareWaitDays` greys the switch); an older account never waits (Shahin, 2026-11-30). A spot that was on the map before (`mySpot.sharedBefore`) can go back on any time: switching Public off and on again is not a new share (Shahin, 2026-11-30). Then a hidden cap of `APP_SPOT_MAP_CAP` spots per `APP_SPOT_MAP_COOLDOWN_HOURS` (429 `SPOT_MAP_COOLDOWN`), never shown. Over a limit the stop is still saved, private (`details.markerId`).
- **The similar-spot check** (`POST /places/similar`): within `APP_SPOT_NEARBY_CHECK_METERS` and at most `APP_SPOT_NEARBY_CHECK_MAX` (15), first the caller's **own spots in any state and with any name** (`isMine`, "You already have this spot"; Shahin, 2026-11-29: the same spot under a new name would otherwise get fresh days, and a name or photo can't prove it's the same, so the place decides and the sheet only asks, never blocks), then OSM places and listed spots with a similar name (pg_trgm word similarity either way, or one name inside the other), nearest first, never someone else's private, off-map or hidden spot nor one of someone with a block. The app runs it before every new custom spot (Public on or off) and every rename. The server runs it again, unless confirmed (`newSpotConfirmed` / `confirmed`), whenever a spot goes on the map (a new stop with `putOnMap`, `POST /places/{id}/publish`) and on a rename, and answers 409 `SIMILAR_SPOTS_FOUND` with the matches. A private create is never refused, so old apps (which never send `putOnMap`) keep working and their spots stay private (engineering, 2026-11-29). Safety net: the 30 m name match above joins a listed spot of the same kind.
- **The flame bar** is `APP_PLACE_RANK_MIN_HOT_COUNT` (5). Each spot keeps the bar of the day it first went on the map (`hotBar`) and uses the lower of it and today's. The maker's own flame doesn't count; new accounts' flames count at once. Nobody is told the number.
- **Moves** (Shahin, 2026-12-04: Retry removed): for its first `APP_SPOT_TRIAL_DAYS` a public spot is always on the map, whatever its flames: at the bar it is hot, below it new (a hot spot that loses flames falls back to new, it never leaves). After its days it **stays public and on the map** (Shahin, 2026-12-04, "free and ranked"): hot at the bar, else `public`, ranked by flames among all places into the pin cap (see 10-maps-places-routing.md, "Pin ranking"); nothing ever leaves the map by itself. There is no Retry and no total cap; the first-week wait and the 20/24 h cap stay. A worker job checks every 15 minutes (days ended, today's bar). **Public off** (Take off the public map) works while new, hot or public: the spot goes back to private, flames kept; people who added it keep their stop. **A spot's days never restart** (Shahin, 2026-11-29): its `APP_SPOT_TRIAL_DAYS` run from its first share whatever Public does; off on day 4 and on again on day 7 leaves 7 days. Once they are over, Public on makes it public again: hot at once at the bar, else public. `sparkUntil` is kept for this, while private and after the days end; a change of `APP_SPOT_TRIAL_DAYS` applies to spots shared after it.
- **Spots without stops stay** (Shahin, 2026-12-04, replacing "dead spots are deleted"): a spot whose last stop goes stays in my Spots list in its state; a public one stays on the map, ranked by its flames.
- **My spots on the map** (Shahin, 2026-12-04): a "My spots" switch on the trip map and the spot map draws every spot of mine in the view, private ones too, on top of the pin cap (`GET /me/spots/in-view`). Only ever to me; others see only listed spots, ranked.
- **Editing** (`PATCH /places/{id}`, the maker only): name, kind and description while private, new or public; only the description once hot; nothing while hidden (409 `SPOT_NOT_EDITABLE`). The description is optional, at most `APP_SPOT_DESCRIPTION_MAX_CHARS`. A rename renames the maker's own stops that had the old name. All or nothing.
- **Credits and lists**: "Spot by @maker" while listed or on the maker's public trip (an active maker, no block). Every listed spot lists the public trips that have it (`GET /places/{id}/trips`, most liked first). Profiles list someone's spots new or hot (`GET /users/{username}/spots`); my own Spots list shows every spot I ever shared with its state word and Appeal (`GET /me/spots`, `mySpot`).
- **Two maps** (Two worlds, Shahin 2026-12-13): a **trip map** shows only places people can rely on, OSM places and hot spots (pins, its search, places along a route, Around, Popular, and the listed place a tapped stop picks). **Spotlight** lists every listed spot, new and approved ones too. Explore lists OSM places, approved and hot spots, never new ones. My own spots still show on my trip maps, only to me (`/me/spots/in-view`).
- **Order**: on the map hot spots, then new spots, then OSM places with flames, then the rest by prominence. In search the best name match, then (with a point) the nearest, then hot, new and OSM.
- **The maker's notices** (one center row per spot, updated and put back on top, unread): on the map, getting noticed (first flame from someone else), getting hot (one below the bar, push), hot (push; the flame that makes it hot pushes only this, never a milestone too), no longer new (push, when its days end below the bar: "it stays public; spots with more flames show first"; a hot spot settling back to public tells nothing), hidden (center only). Each spot pushes each kind at most once per `APP_SPOT_PUSH_COOLDOWN_DAYS`; a repeat only updates the row. They follow the Likes push switch.
- **The maker deletes their account**: every spot they made goes, hot ones too, with its flames; their own photos go with the account, other people's public album photos stay with their uploaders. Other people's stops on it stay, as when the maker deletes the spot: on one private copy nobody can edit or share. Places from Photon (with an OSM id) are shared and only lose their maker. A Photon place is never a custom spot anywhere (`CUSTOM_SPOT`): not in its picker's Spots or spot count, no `spotMadeById`, `mySpot` or `hasMySpots`, and it can't be published or edited as a spot.
- **Production starts empty** (Shahin, 2026-11-29): no user data moves from staging. On staging the migration made every existing custom place private, and `npm run spots:reset-flames -- --yes` can clear test flames on custom spots whenever wanted.

## Reports, strikes and appeals (decided 2026-11-29)

- Anyone can report a listed spot or a photo (and everything listed under Blocking and reporting). `fake_place` is offered only for spots. A note is optional, at most `APP_REPORT_NOTE_MAX_CHARS`. Every report reaches the admin queue.
- **Counted reports** come from accounts older than `APP_REPORT_MIN_ACCOUNT_DAYS`, active, not the maker. At `APP_MAP_REPORTS_TO_HIDE` counted reports a spot or photo is hidden by itself; at `APP_MAP_SEVERE_REPORTS_TO_HIDE` counted reports with a severe reason (harassment, hate, nudity, child safety) it is hidden and its maker suspended at once. The reports stay open for an admin, marked `auto_hide`; dismissing them puts the item back.
- **Hidden**: a hidden spot stays in its trips; only its maker sees that it is hidden (a mark on their stop, the reason and Appeal in its details and their Spots list). Others see a normal stop without its photos. Its flames are kept but don't count, so a restore is exact. A hidden photo disappears for everyone but its uploader and admins, and stops being an avatar.
- **Strikes**: each hidden spot or photo is a strike against its maker (`user_strikes`), also when an admin hides it. An admin can also strike or suspend anyone at any time, with or without a report (`POST /admin/users/{id}/strike`, `/suspend`; Shahin, 2026-11-29: for example people who ganged up with false reports; an appeal still brings a wrongly suspended account back). Strikes expire after `APP_MAP_STRIKE_EXPIRY_DAYS`; `APP_MAP_STRIKES_TO_SUSPEND` of them suspend the account. Nobody is shown a count.
- **Suspended** means signed out everywhere and kept out. Sign-in answers 403 `ACCOUNT_SUSPENDED` with a one-hour appeal token (`details.appealToken`, `details.appealStatus` none, open or upheld). With it the person can appeal (`POST /auth/appeal`) or delete their account (`POST /auth/appeal/delete-account`, the full deletion, no second sign-in), nothing else. **Deleting a suspended account doesn't wipe the slate** (Shahin, 2026-11-29): its Google and Apple sign-ins are kept as keyed hashes (`sign_in_holds`, no email, no link to anyone) for `SUSPENDED_SIGN_IN_HOLD_DAYS` (1 year), and a new sign-up with one of them answers 403 `SUSPENDED_ACCOUNT_DELETED` until then. The Privacy Policy says so (stage 11).
- **Appeals**: one per hidden spot or photo, from any device (`POST /appeals`; a second is 409 `ALREADY_APPEALED`), and one per suspension. The message is optional, at most `APP_APPEAL_MAX_CHARS`. Admins answer on `GET/PATCH /admin/appeals`: restore puts the item back exactly as before (a new spot gets fresh days) and removes its strike, or makes the account active again with all its strikes cleared (Shahin, 2026-11-29: a fresh start; the app says "Welcome back" once, `GET /me` `welcomeBack`); uphold keeps it. Spots and photos get the answer as a center row, accounts by email, never a push. A pending appeal goes with a deleted account.
- **Still open**: the admin web page (the endpoints exist), and photo safety scanning (needs our own domain).

## Blocking and reporting

- Blocking is mutual in effect: neither side sees the other's profile, trips, markers, photos, comments or likes in lists; they can't comment on each other's content, add each other to trips or accept each other's invites. Blocking removes the blocked user from the blocker's trips as editor and vice versa, and removes follows in both directions.
- Users can report a user, trip, marker, photo, comment, custom spot or a place's Wikimedia Commons image with a reason; `copyright` is the reason for someone else's photo. Admins review reports and can hide content, dismiss, or suspend a user. A Commons image can only be hidden (it has no Tripinly author).
- **Photo licence:** the Terms of Service grant Tripinly a licence to show a user's public trip photos in that trip and their public album photos on the place, its pin and the public map; the privacy policy says so. Draft wording for legal review: `docs/legal/photo-licence-clauses.md` (Shahin, 2026-10-15).

## Account deletion

When a user deletes their account, **everything about them is deleted**:

- Profile, auth identities (revoke Apple tokens), refresh tokens, devices, consents record kept only as required by law (see `07-security-and-gdpr.md`), notifications, blocks, follows (both directions), invite links.
- **All trips they own** — including every day, marker, photo and comment in them, **even if other people are editors**.
- **All their photos and comments everywhere**, including in other people's trips, and the stored image files.
- **All their likes** (popularity counts are recomputed).
- Their membership in other people's trips. Markers they added to someone else's trip stay (they belong to that trip) but have `createdBy` set to `null`.
- Their saves and join requests. Other people's saves of and requests to join the user's trips go with those trips.
- **Markers other people copied** from their trips are **not** deleted — those belong to the copier and contain none of the author's photos or comments. Their `copiedFromMarkerId` link is cleared.
- **Every custom spot they made** (see "Custom spots on the map"); others' stops on them stay on a copy nobody can edit or share.
- The username is held for 30 days, then released.

## Premium

- **Routes** (route lines along streets for a day or A→B, with places along the way) are a paid feature (entitlement `routes`, Tripinly Pro). Free users see the app's curved direction lines between stops.
- **Best order** (reordering a day's stops by real travel times) is free for everyone; straight-line distance only when travel times are unavailable.
- Entitlements are checked server-side through `EntitlementService`. Purchases go through **RevenueCat** (entitlement `tripinly_pro`; products monthly, yearly, lifetime); its webhook keeps the `entitlements` table current. See the `premium-feature` skill.
