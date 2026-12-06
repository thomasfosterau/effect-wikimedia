---
"@thomasfosterau/effect-wikimedia": minor
---

Add `Action.SiteTextConfigCache`, built with `Action.siteTextConfigCacheLayer(options?)`: a per-wiki cache of `getSiteTextConfig`, with `getSiteTextConfig`, `getHiddenLinkPrefixes` and `getRedirectAliases` methods that share one siteinfo request per host. Concurrent lookups for a host share one request, a failure is not kept, and entries last `DEFAULT_SITE_TEXT_CONFIG_TTL` (6 hours) for up to `DEFAULT_SITE_TEXT_CONFIG_CAPACITY` (1000) wikis unless `timeToLive` / `capacity` say otherwise. The uncached functions are unchanged.

Fix a `ReferenceError` in `Action.getWikibaseItem` and `Action.getLeadExtract`.
