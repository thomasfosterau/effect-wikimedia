---
"@thomasfosterau/effect-wikimedia": minor
---

Action API error bodies other than `maxlag` no longer decode as empty results. An `{ "error": { "code": … } }` body with code `ratelimited` now fails as `Core.RateLimited` and is retried like `maxlag`; any other code fails as `Core.RequestFailed` with the new `Core.ApiErrorFailure` reason, carrying the `code` and the trimmed `info` (an `Option`). Before, an upstream error such as `readapidenied`, `badvalue` or `internal_api_error_DBQueryError` read as "not found": `None`, an empty list or an empty record.

Functions keep `None` where their endpoint uses an error code to mean "absent": `Action.parsePage` and `Action.getPageMetadata` on `missingtitle` / `invalidtitle`, and `Wikidata.getEntity` / `Wikidata.getEntities` on `no-such-entity` (a batch rejected that way is sent again one id at a time, so the other ids still resolve). `Core.absentOnApiError(codes)` applies the same rule to your own `WikimediaClient.getJson` calls.

Migrating: code that relied on these functions succeeding on an upstream error now sees a failure. Handle it with `Effect.catchReason("RequestFailed", "ApiErrorFailure", (reason) => …)` and branch on `reason.code`. A `Match.tagsExhaustive` over `Core.RequestFailedReason` needs an `ApiErrorFailure` case.
