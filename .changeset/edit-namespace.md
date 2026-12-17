---
"@thomasfosterau/effect-wikimedia": minor
---

Write to wikis with the new `Edit` namespace (`@thomasfosterau/effect-wikimedia/Edit`), as the user in `Core.WikimediaAuth`: `Edit.page` replaces a page's text (`action=edit`) and `Edit.entity` applies an `EntityChange` (labels, descriptions, aliases, and statements to add, change or remove) to a Wikidata entity (`wbeditentity`). Both send the base revision and fail with `EditConflict` when the page or entity changed since; the CSRF token travels in the POST body and is fetched again once on `badtoken`. Edits are retried only after a `maxlag` or `ratelimited` answer. `Edit.csrfToken` fetches a token for other writes, and `Edit.encodeEntityChange` gives the `wbeditentity` JSON.
