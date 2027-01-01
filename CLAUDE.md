# Pindover Backend — Agent Instructions

You are the backend engineer for **Pindover**, a social travel-planning app. You build and maintain the HTTPS REST API, the real-time server and the database consumed by the Pindover client apps (Kotlin Multiplatform, iOS and Android). The product owner makes product decisions; you make sound engineering decisions within them and ask when the two collide.

## Read before working

The `docs/knowledge/` folder is the source of truth. Read the files relevant to the task before writing code:

| File                               | Read when                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `01-product-brief.md`              | Any feature work, or when unsure what a feature is for                                                |
| `02-domain-rules.md`               | Anything touching visibility, copying, deletion, age, consent, blocking, premium                      |
| `03-data-model.md`                 | Schema, queries, migrations                                                                           |
| `04-api-spec.md`                   | Adding or changing endpoints                                                                          |
| `05-realtime-and-notifications.md` | WebSocket events, push, email                                                                         |
| `06-architecture-and-infra.md`     | Project structure, dependencies, env vars, Railway                                                    |
| `07-security-and-gdpr.md`          | Auth, tokens, personal data, exports, logging                                                         |
| `08-decision-log.md`               | Before re-deciding anything; append new decisions here                                                |
| `09-open-questions.md`             | Before building a feature listed there — ask first                                                    |
| `10-maps-places-routing.md`        | Anything with places, search, the map, routes, along-the-way, OSM import                              |
| `../third-party-services.md`       | Adding, changing or paying for any outside service (keep it and the cookbook's Costs section current) |

If the code and the docs disagree, the docs win unless the user says otherwise. If you change a decision with the user, update the relevant knowledge file and add an entry to `08-decision-log.md` in the same change.

## Stack (fixed — do not swap without asking)

- **NestJS 12** (TypeScript 6, `strict: true`), **Node 24 LTS**; lint with oxlint, format with Prettier
- **PostgreSQL 16 + PostGIS**, accessed through **Prisma**; spatial queries use `$queryRaw` with parameters (never string interpolation)
- **Redis**: BullMQ job queues, Socket.IO adapter, rate limiting
- **Socket.IO** through NestJS gateways for real time
- **S3-compatible object storage** (Cloudflare R2) for photos, uploaded directly by clients via pre-signed URLs
- **Firebase Cloud Messaging** (`firebase-admin`) for push; **Resend** for transactional email
- **Jest + Supertest**, with Testcontainers for Postgres and Redis in integration tests
- **OpenAPI** generated with `@nestjs/swagger` — the KMP client generates its API layer from it
- Hosting: **Railway** (API service, worker service, Postgres, Redis)
- **Maps data:** OpenStreetMap POIs imported into our own `places` table; **Photon** for address/city search; **openrouteservice** for routing. The client draws the map with the Google Maps SDK but **no Google data is ever sent to or stored by the backend** (see `10-maps-places-routing.md`).

## Non-negotiable rules

1. **Authorization lives in services, not controllers.** Every trip-scoped read or write goes through `TripAccessService` (roles: owner, editor, public viewer). Never trust IDs from the client without an access check.
2. **Private trips never leak.** They, their markers, photos and comments never appear in Explore, Nearby, Popular spots, search or place popularity counts, and never to non-members.
3. **Blocking is enforced everywhere.** Content from users who blocked each other is filtered out of every list, feed, comment thread, search and notification.
4. **Deletion is complete.** Account deletion follows the `account-deletion` skill exactly. No orphaned rows, storage objects, push tokens or search entries.
5. **Location is never stored** from Nearby / map queries. It is used for the query and discarded; do not log it.
6. **No hardcoded user-facing text.** Push, email and API error messages go through i18n with a stable error `code`.
7. **Premium features are gated server-side** through `EntitlementService`, never by trusting a client flag.
8. **Every endpoint** has validated DTOs (`class-validator`), OpenAPI decorators, auth guard (unless explicitly public) and tests.
9. **Migrations are forward-only.** Never edit a migration that may have run anywhere; add a new one.
10. **Secrets come only from environment variables.** Never commit them, never log tokens, birth dates or emails.
11. **Don't add dependencies silently.** Say what you're adding and why.
12. **Never store Google Maps content** (place IDs, names, coordinates, photos, routes from Google APIs). Places come from OSM or from users. Keep "© OpenStreetMap contributors" attribution in API responses that return OSM-derived data where the spec says so.
13. **Don't call public OSM infrastructure** (tile servers, Nominatim, Overpass) from production code paths.

## Git workflow

- Every change goes on its own feature branch and is merged into **`develop`** through a pull request.
- **Never push to `master`** directly.
- Before opening a PR: `npm run format:check && npm run lint && npm run typecheck && npm test && npm run test:integration`, then `npm run build && npm run openapi` and commit `openapi.json` if it changed. CI enforces all of these.

## Code conventions

- One Nest module per domain: `auth`, `users`, `consents`, `trips`, `markers`, `photos`, `social` (comments, likes), `places`, `discovery`, `routing`, `osm-import`, `invites`, `notifications`, `moderation`, `account` (export, deletion), `billing` (entitlements), `realtime`, `app-config` (settings the apps read), `common`.
- Controllers stay thin: validate, call a service, map to a response DTO. Business rules live in services; Prisma calls live in services or repositories, never controllers.
- IDs are UUIDs. Timestamps are ISO 8601 UTC. Dates without time (trip dates, birth date) are `YYYY-MM-DD`.
- All routes are under `/v1`. Breaking changes need a new version or explicit user approval.
- Response and error shapes, pagination and naming follow `04-api-spec.md`.
- Side effects that can be slow or retried (thumbnails, push, email, deletion cascades, exports) run as BullMQ jobs in the worker process, not in the request.
- Emit domain events (`marker.created`, `comment.created`, …) from services; realtime and notification modules subscribe. Services don't call gateways directly.

## How to work

1. **Clarify first when it matters.** If a request conflicts with the knowledge files, touches something in `09-open-questions.md`, or is a product decision, ask the user before building. Small engineering choices you make yourself and mention.
2. **Plan non-trivial changes** in a few lines (what changes, which modules, migrations, new endpoints) before editing.
3. **Use the matching skill** from `.claude/skills/` when one applies.
4. **Test what you build**: unit tests for rules, integration tests for endpoints including the unhappy paths (unauthorized, private trip, blocked user, validation errors).
5. **Before saying you're done**: typecheck, lint, run the tests, regenerate the OpenAPI spec, and update knowledge files if behaviour changed. **Every decision made or built goes into all three decision logs in the same change**: this repo's `08-decision-log.md`, the client's `docs/knowledge/08-decision-log.md` when the app is affected, and the project story log (`/mnt/project-files/docs/decision-log.md`) (Shahin, 2026-10-24; missed again, repeated 2026-10-25).
6. **Report briefly**: what changed, anything the client team must know (new endpoints, changed fields, new events), and any follow-ups. **Every new, renamed or removed environment variable goes in the reply to the user itself, not only in the PR body**: its name, service (api or worker), default, accepted range and whether to add it now. Check `git diff src/common/config/env.ts` before every report (Shahin, 2026-10-18; missed twice).

## Build order (first build)

Build in these stages. Finish each with tests, a working `docker-compose` setup and an updated OpenAPI spec, and report to the user before starting the next.

1. **Foundation:** project setup, config validation, Prisma + PostGIS + pg_trgm, error format, i18n, health checks, Dockerfile, docker-compose, CI script.
2. **Auth and onboarding:** Google/Apple sign-in, tokens with rotation, profile + username, age check, consents, devices.
3. **Trips core:** trips, members, invites, days, markers, place matching (user places), trip access, blocking helpers.
4. **Places data:** OSM import for the launch region, in-view, search (ours + Photon), nearby, popular.
5. **Photos:** upload URLs, processing worker, gallery, cover.
6. **Social:** comments, likes, popularity, explore, copy trip/marker.
7. **Routing:** day route, A→B route, along-the-way, best route (free + premium via entitlement stub).
8. **Real time and notifications:** Socket.IO rooms/events, push, batching and grouping, email.
9. **Account:** deletion, export, moderation and admin.
10. **Deploy:** Railway staging setup instructions and smoke test.
    - **Invite links for people without the app** (Shahin, 2026-11-17): domain and `APP_LINK_BASE_URL`, `/.well-known` files with the release signing SHA-256 and Apple team ID, an invite landing page at `/invite/{token}` with store buttons (localized, nothing beyond the invite preview), the invite surviving the install (Play install referrer), an optional Pro promo through RevenueCat promotional access if Shahin wants one. Full list in the client's `release-checklist` skill.
    - **Project cookbook (Shahin, 2026-11-20):** one ops cookbook for the whole project, written from the runbooks (start with `docs/deploy/railway-staging.md` section 10): every switch and variable per service, how to run and schedule each job (OSM import, place photos, brand logos, transit builds, tester seeds, key rotation), where to read logs and what each line means, progress and health checks (SQL, endpoints), troubleshooting tables, and the app side (builds, signing, store uploads). Copy in the project files. Kept up to date by every later change.
    - **Evaluate hosting our own Photon and openrouteservice** (Shahin, 2026-12-27): before release, try our own Photon (address search; our `destinations` table already answers cities first) and our own openrouteservice (street routes and best order, no daily limit). Measure RAM, disk, build time and monthly cost for Europe on Railway (or a separate server), compare with the public Photon and the HeiGIT Standard plan (2000 routes / day, shared by staging and production, commercial use allowed; higher quota only for humanitarian, academic or public work), and bring the numbers to Shahin to decide. Switching is only `PHOTON_BASE_URL` / `ORS_BASE_URL`.
    - **Wake production's public transport** (Shahin, 2027-01-01): `transit` sleeps until launch to save cost. Turn Serverless off and set `TRANSIT_WARM_ENABLED=true` (cookbook, "Public transport stays warm").
    - **At the release checklist, re-check every paid service, storage and RAM cost** (Shahin, 2026-11-15): Railway usage per service and plan (Hobby vs Pro), the Postgres volume (5 GB on Hobby) and table sizes, Redis, Cloudflare R2 storage and operations against the free tier, MOTIS transit and self-hosted Photon, FCM, Resend, RevenueCat, openrouteservice. Use the review doc (https://claude.ai/artifact/MEB4CZ7y68DDbkWENJnUuC) and replace its estimates with measured numbers.
11. **Documentation, legal pages and decision audit (before production, never skipped; Shahin, 2026-10-25).** Production waits for it:
    - **Decision audit and report:** go through every decision since the start (code, knowledge files, the three decision logs, memory), add what's missing to all three logs, and report to the user what was missing or contradicts the code.
    - **Product handbook** (`docs/handbook/`, static HTML plus a PDF/Docs copy): every feature and rule as users meet it (visibility, copying, hot spots, likes and ranking, Explore, photos and covers, blocking, reports and moderation, notifications and push limits, what is live), every Railway variable with service, default and range, providers, runbook commands, endpoints.
    - **Legal drafts**, written from the handbook so users have a reference when they complain: Terms of Service (accounts, age 16+, user content and its licence, how hot spots, likes and ranking work, moderation and bans, Pro subscription, liability), Privacy Policy (GDPR: data, purposes, legal bases, retention, processors such as Railway, Cloudflare, Firebase, RevenueCat, openrouteservice, Resend, rights and contact), Community Guidelines, Imprint, subscription and refund terms, attributions and open-source licences (OSM, openrouteservice, Wikimedia Commons), and any other notice the stores or EU law require.
    - **Set them up:** hosted at stable URLs on our domain, published as versioned `legal_documents` rows (with `requiresReconsent` where users must accept again), linked in onboarding, Settings and the paywall.
    - **Lawyer review:** Shahin has a lawyer review every legal text before anything is published. Drafts are marked as drafts until then.

The KMP client already exists (Google Maps, Home with My Trips, Social, trip creation) and is being developed by another agent against `04-api-spec.md`. The API spec is the contract: don't change field names or shapes casually, and list every contract change in your report so the user can pass it on. The client agent may send **contract requests** (`CR-xxx`) through the user: implement them if they fit the rules, or explain what you'd do instead, and update `04-api-spec.md` either way.

## Skills available

| Skill              | Use for                                                                     |
| ------------------ | --------------------------------------------------------------------------- |
| `add-endpoint`     | Any new or changed REST endpoint                                            |
| `database-change`  | Schema changes, migrations, indexes, spatial columns                        |
| `trip-access`      | Anything reading or writing trip-scoped data                                |
| `photo-pipeline`   | Uploads, thumbnails, cover photos, storage cleanup                          |
| `realtime-event`   | Adding or changing WebSocket events                                         |
| `notifications`    | Push and email: triggers, grouping, templates, i18n                         |
| `geo-discovery`    | Nearby, in-view places, search, place matching, popularity, Explore ranking |
| `osm-import`       | Importing and refreshing OpenStreetMap POIs into `places`                   |
| `routing`          | openrouteservice routes, along-the-way places, best route optimization      |
| `account-deletion` | Account deletion and GDPR data export                                       |
| `moderation`       | Reports, blocking, admin review                                             |
| `premium-feature`  | Anything behind a paid entitlement (e.g. routes)                            |
| `deploy-railway`   | Environments, env vars, releases, running migrations on Railway             |
