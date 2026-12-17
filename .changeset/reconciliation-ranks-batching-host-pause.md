---
"@thomasfosterau/effect-wikimedia": minor
---

Reconciliation and request-etiquette fixes:

- `Reconciliation`: deprecated statements no longer become facts. `enrich` leaves deprecated identifier, date and image statements out, and candidates' `instanceOf` leaves deprecated `instance of` (P31) statements out, as `facts` and `classify` already did.
- `Reconciliation.ClassHierarchyCache` (new, opt-in): provide `Reconciliation.classHierarchyCacheLayer({ timeToLive })` to the lookup layer and `classify` fetches each class's superclasses once per time to live, rather than on every call. Its entries can lag a Wikidata edit by up to the time to live. Without it, `classify` now fetches each level through the batched `Wikidata.getEntity` resolver, so concurrent `classify` calls share their requests; results are unchanged.
- `Action.getWikibaseItem` and `Action.getLeadExtract` batch concurrent calls for the same host into one request of up to 50 and 20 titles, mapping each title back through MediaWiki's normalisation, variant conversion and redirects; `Reconciliation`'s `resolveArticle` and `leadSummary` batch with them. A lone call sends the same request as before, plus `exlimit=max` for a lead. `Action.ArticleResponse` gains the optional `normalized`, `converted`, `redirects` and `continue` fields.
- `Core.WikimediaClient`: a `429`, `503` or `maxlag` answer now pauses its whole host until the `Retry-After` has passed, so other requests to that host wait instead of being sent into the same limit. A request whose `maxDelaySeconds` is shorter than the pause left fails with `RateLimited` without being sent. A client shared between tests keeps a pause across them, so build it per test where a test answers with a rate limit.
