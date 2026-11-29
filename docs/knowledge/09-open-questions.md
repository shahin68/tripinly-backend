# Tripinly — Open Questions

Ask the product owner before building anything that depends on these. When one is answered, move the answer into the relevant knowledge file, add it to `08-decision-log.md`, and delete it here.

## Blocking a feature

None right now.

## Needs a decision, has a working default

1. **Launch region for the OSM import.** Default: Austria + Hungary.
2. **Comments on trips and photos,** or markers only? Default: markers only.
3. **Comment replies (threads)?** Default: flat list.
4. **What does the "Activity" screen show?** Default: the in-app notification list.
5. ~~**Explore ranking filters**~~ Decided 2026-10-16: week, month, year, season and nearby (season removed 2026-11-23) (more may follow); see `04-api-spec.md`.
6. ~~**Moderation auto-hide threshold?**~~ Decided 2026-11-29 for custom spots and photos: `APP_MAP_REPORTS_TO_HIDE` counted reports (or `APP_MAP_SEVERE_REPORTS_TO_HIDE` severe ones) hide them; other targets are never hidden automatically (`02-domain-rules.md`, "Reports, strikes and appeals").
7. **Share links:** deep links only, or a public web preview page? Default: deep links with minimal preview JSON.
8. **Supported languages at launch.** Default: English, German, Hungarian.
9. ~~**Transit routing.**~~ Decided 2026-11-15: public transport routes from our own MOTIS service, Vienna first, more cities by Railway config (`10-maps-places-routing.md`, "Public transport").
10. **Place categories shown on the map** and their default filter. Default: all categories in `10-maps-places-routing.md`; attractions/museums/historic prioritized.
