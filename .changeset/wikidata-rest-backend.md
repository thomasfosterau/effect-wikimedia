---
"@thomasfosterau/effect-wikimedia": minor
---

`Wikidata` can read through the Wikibase REST API: provide `Wikidata.layerRest` (or set `Wikidata.Backend`) and `Wikidata.getEntity` fetches items and properties from `/w/rest.php/wikibase/v1`, decoding into the same `WikidataItem` model as the Action API. `Wikidata.layerAction` is the default. Reads the REST API can't serve yet (lexemes, `getEntities`, `getLexemes`, `searchEntities`) fail on the REST layer with `Core.RequestFailed` and the new `Core.UnsupportedFailure` reason, rather than falling back.
