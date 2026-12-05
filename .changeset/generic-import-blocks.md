---
"@thomasfosterau/effect-wikimedia": minor
---

Add generic building blocks for importing an entity from a Wikidata item or a Wikipedia article.

- `Action.getWikibaseItem` resolves a page title to its Wikidata item, following redirects, and `Action.getLeadExtract` returns a page's lead section as plain text with its URL, revision id and item.
- `WikidataLookup` gains `resolveArticle` (a Wikipedia URL or title to its QID), `classify` (which of a caller's classes an item is an instance of, and at what `subclass of` depth, walked through batched `wbgetentities` calls), `facts` (typed `StatementFact`s for any list of properties) and `leadSummary`.
- `searchByLabel` candidates now carry `instanceOf`, from one extra batched claims fetch.
- `enrich` takes a `language` option and its result gains `terms`: the label, description and aliases in that language, and the item's sitelinks.

Breaking: `WikidataLookup` has new methods, so a hand-written implementation of the service must add them; `WikidataFacts` has a new `terms` field; and `InvalidQuery.kind` has two new values, `"language"` and `"article"`.
