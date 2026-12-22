---
"@thomasfosterau/effect-wikimedia": minor
---

Add the `Analytics` namespace (`@thomasfosterau/effect-wikimedia/Analytics`) for Wikimedia's Analytics API (AQS): page views per article and per project, top pages by project and by country, the countries a project's views come from, unique devices, edits, bytes changed, new and edited pages, active editors, new accounts, and the most-edited pages and most active editors. A range or day AQS has no data for gives an empty array rather than an error. The host allowlist now accepts the bare `wikimedia.org`, which serves the API, and `InvalidRequest` gains the kinds `project`, `country` and `range`.
