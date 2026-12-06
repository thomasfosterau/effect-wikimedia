---
"@thomasfosterau/effect-wikimedia": minor
---

Add `Wikidata.getEntity`, which fetches one entity and batches it with the lookups running at the same time: concurrent calls with the same host, options and retry policy share one `wbgetentities` request of up to 50 ids. `Wikidata.getEntities` keeps its own chunking for a list of ids you already hold.

`WikidataLookup.enrich`, `facts` and `classify` now look up their item through `getEntity`, so running many of them concurrently sends one request per 50 items instead of one per item. No migration is needed.
