# Third-party services and costs

As of 2026-12-08. Shared copy: Claude Doc "Pindover third-party services and costs"
(https://claude.ai/artifact/85u4bq67YXS5gA2yHXy8Xb). Copies: backend `docs/third-party-services.md`, app
`docs/knowledge/10-third-party-services.md`, project files `guides/third-party-services.md`. Every change to a
provider or a plan updates all of them and the cookbook's section 11 (Costs).

Only one service must change before production: **Photon**, the free public search server, which has no speed or
uptime promise (Shahin, 2026-12-08). Everything else stays as it is for launch and is reviewed at the release
checklist and as usage grows. Prices are list prices from the providers' pages on the date above; our own usage is
not measured yet.

## Every service

| Service                                                                             | What it does for us                                                                    | Used by                               | Plan today                      | Price                                                                                                                                                                       | Limit we would hit first                       | Must change before production                       |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| [Photon (komoot)](https://photon.komoot.io/)                                        | Address, city and destination search, city bounds, tapped-point names, place areas     | api, worker                           | Free public demo server         | $0                                                                                                                                                                          | Shared, no speed promise, fair use only        | **Yes: host our own**                               |
| [openrouteservice (HeiGIT)](https://account.heigit.org/info/plans)                  | Street routes, Best order (travel time matrix), along the way                          | api                                   | Standard key                    | $0                                                                                                                                                                          | Directions 2,000 a day, 40 a minute            | Later                                               |
| [Railway](https://docs.railway.com/pricing/plans)                                   | Hosts api, worker, Postgres, Redis, transit (MOTIS), transit-builder, ors, ors-builder | all                                   | Pro (since 2026-12-16)          | $20 a month incl. $20 usage; RAM $10/GB, CPU $20/vCPU, volume $0.15/GB per month                                                                                            | Volumes far above our needs                    | Pro is enough (24 GB RAM per replica, 1 TB storage) |
| MOTIS                                                                               | Public transport routes (Vienna, then Austria)                                         | transit service                       | Self-hosted on Railway          | Part of Railway                                                                                                                                                             | RAM per city added                             | No                                                  |
| [Cloudflare R2](https://developers.cloudflare.com/r2/pricing/)                      | User photos, place images, transit packages and timetable copies, ors maps and heights | api, worker, transit, transit-builder | Free tier                       | $0.0185/GB a month past 10 GB; writes $4.50, reads $0.36 per million; no egress fee                                                                                         | 10 GB, 1 M writes, 10 M reads a month          | No                                                  |
| [RevenueCat](https://www.revenuecat.com/pricing)                                    | Checks store receipts, tells us who is Pro                                             | app, api, worker                      | Free                            | 1% of tracked revenue past $2,500 a month                                                                                                                                   | $2,500 monthly revenue                         | No                                                  |
| [Resend](https://resend.com/pricing)                                                | Transactional email                                                                    | worker                                | Not set up (needs our domain)   | Free; Pro $20 a month                                                                                                                                                       | 3,000 emails a month, 100 a day                | Set up at release                                   |
| Firebase Cloud Messaging                                                            | Push on Android and iOS                                                                | worker, app                           | Free                            | $0                                                                                                                                                                          | None for us                                    | No                                                  |
| Google Maps SDK + Cloud map styles                                                  | Draws the map (Map IDs)                                                                | app                                   | Google Cloud project            | With a Map ID every map opened counts: 10,000 a month free, then $7 per 1,000 (checked 2027-01-01). Without one, free (`GOOGLE_MAP_IDS_ENABLED=false`, the app's own style) | None known                                     | No                                                  |
| Google and Apple sign-in                                                            | Sign-in                                                                                | app, api                              | Free                            | $0                                                                                                                                                                          | None                                           | No                                                  |
| Apple Developer Program                                                             | iOS release, push keys, Sign in with Apple                                             | release                               | Not yet                         | $99 a year                                                                                                                                                                  |                                                | At release                                          |
| Google Play Console                                                                 | Android release                                                                        | release                               | Not yet                         | $25 once                                                                                                                                                                    |                                                | At release                                          |
| Geofabrik (+ openstreetmap.fr mirror)                                               | Monthly OSM place imports                                                              | worker                                | Free downloads                  | $0                                                                                                                                                                          | Sometimes refuses Railway's IPs                | No                                                  |
| [Mobilitätsverbünde Österreich data platform](https://data.mobilitaetsverbuende.at) | Austria's timetables (GTFS) for public transport                                       | transit-builder                       | Free licence, registered login  | $0                                                                                                                                                                          | Login (MVO_USERNAME/PASSWORD); credit required | No                                                  |
| Natural Earth (GitHub)                                                              | World countries, regions and cities for destination search                             | worker                                | Free download, public domain    | $0                                                                                                                                                                          |                                                | No                                                  |
| QRank (Wikimedia Toolforge)                                                         | Place prominence for ranking                                                           | worker                                | Free download                   | $0                                                                                                                                                                          |                                                | No                                                  |
| Wikimedia Commons                                                                   | Place images, copied to R2                                                             | worker                                | Free                            | $0                                                                                                                                                                          | Their rate limits                              | No                                                  |
| Wikidata                                                                            | Brand logos, and which famous topics are real places (coordinates only)                | worker                                | Free (CC0)                      | $0                                                                                                                                                                          | Their rate limits                              | No                                                  |
| GitHub Actions                                                                      | CI                                                                                     | repos                                 | Free while the repos are public | $0                                                                                                                                                                          | Minutes if the repos go private                | No                                                  |
| Domain                                                                              | App links, invite page, email sender                                                   | release                               | Not bought yet                  | about €10–20 a year                                                                                                                                                         |                                                | At release                                          |

## Notes per service

### Photon

Every search that isn't our own places goes to the public Photon server (`PHOTON_BASE_URL`, default
`https://photon.komoot.io`). Answers take from a fraction of a second up to our 4 s limit; after it, search shows
only our own places. Cities, regions and countries come from our own list first (Austria and Hungary from our OSM
borders, the world from Natural Earth; Shahin, 2026-12-15), and the map's city from our borders in Austria and
Hungary, so Photon is asked only for what we don't have (small towns abroad, addresses, streets).

Our own Photon, from [Photon's download page](https://download1.graphhopper.com/public/europe/index.html)
(version 1.x, packed sizes):

| Index       | Download | RAM                        | Estimated monthly cost                                                            |
| ----------- | -------- | -------------------------- | --------------------------------------------------------------------------------- |
| Europe      | 32.2 GB  | about 8–16 GB (to measure) | about $110–200 on Railway Pro                                                     |
| Whole world | 63.5 GB  | 64 GB recommended          | about $650+ on Railway; about €85–100 + VAT on a rented 64 GB server (2026-12-29) |

Railway can host it only on Pro: Hobby volumes stop at 5 GB.

### openrouteservice

HeiGIT's hosted API with a free key: 2,000 route requests a day and 40 a minute. Past that, routes are straight lines
until the daily count resets. It gives no paid plan.

Since 2027-01-02 we run our own copy of the program (LGPL-3.0, unchanged) on Railway, country by country, Austria first
(`docs/deploy/own-ors.md`, switched on with `OWN_ORS_ENABLED`). The free service stays behind it for the rest of the
world. Estimate for Austria, to be measured: about $2 a month asleep, up to about $20 always awake, under $1 for a
build every 3 months, and about 3 GB in R2. Its maps are made from OpenStreetMap (mirror download.openstreetmap.fr) and heights from
the open [Terrain Tiles on AWS](https://registry.opendata.aws/terrain-tiles/): free, with a credit to their sources
([list](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)), to be added to the app's licences page with
the legal pages. Neither sees any user data.

### RevenueCat

Not in the money path: Apple and Google charge the user and pay us directly. RevenueCat checks receipts and tells
our backend who is Pro; our backend keeps its own copy (`entitlements`), so existing Pro users stay Pro if
RevenueCat is down. It sees purchase data, so it is a processor in the Privacy Policy. Replacing it means checking
receipts ourselves with Apple's App Store Server API and Google Play's API, about one stage of work.

### Railway

We are on Railway Pro since 2026-12-16 (Shahin, for Austria-wide public transport): $20 a month, counted toward
usage; up to 24 GB RAM per replica and 1 TB storage, so our own Photon for Europe fits too.

### Resend

Not live yet: it needs our domain for the sender address. The code sits behind one class (`EmailProvider`), so
another provider (SES, Brevo, plain SMTP) is a small change.

## Revisit list

- [ ] Host our own Photon before production (Europe or whole world, Railway Pro or a rented server)
- [ ] At the release checklist, replace the estimates with measured usage: Railway per service, Postgres volume,
      R2 storage and operations, ORS requests a day
- [x] Railway Pro (2026-12-16); check the Postgres volume size setting
- [ ] Our own openrouteservice: measure Austria on staging for a week (time, memory, disk, cost), then production and the next country
- [ ] Credit the sources of the height tiles on the licences page (build order 11)
- [ ] Revisit RevenueCat when monthly revenue passes $2,500

## Sources

- [Railway pricing plans](https://docs.railway.com/pricing/plans)
- [Photon downloads, Europe](https://download1.graphhopper.com/public/europe/index.html) and
  [whole world](https://download1.graphhopper.com/public/)
- [HeiGIT openrouteservice plans](https://account.heigit.org/info/plans)
- [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- [RevenueCat pricing](https://www.revenuecat.com/pricing)
- [Resend pricing](https://resend.com/pricing)
