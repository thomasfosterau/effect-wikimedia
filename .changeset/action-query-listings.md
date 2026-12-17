---
"@thomasfosterau/effect-wikimedia": minor
---

List pages with continuation: `Action.query` streams every page of an `action=query` request, following MediaWiki's `continue` protocol lazily and up to `maxRequests` requests (50 by default), and `Action.queryOnce` reads one page. Only continuation keys (`…continue`, `…offset`) pass from an answer into the next request, and reserved parameters (`action`, `format`, `origin`, `maxlag`, …) fail with `InvalidRequest`. Typed listings on top: `categoryMembers`, `backlinks`, `allPages`, `revisions` and `recentChanges`.
