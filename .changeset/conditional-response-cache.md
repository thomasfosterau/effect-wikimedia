---
"@thomasfosterau/effect-wikimedia": minor
---

Add optional conditional response caching to `Core`. The new `Core.WikimediaCache` service has bounded in-memory and Effect `KeyValueStore` layers. Anonymous GET responses carrying `ETag` or `Last-Modified` can be revalidated with `If-None-Match` and `If-Modified-Since`, with `304` answers replayed through the normal decoders. `WikimediaRequest` gains `cache` and `cacheMaxAgeSeconds` for freshness, forced revalidation and `no-store` bypasses. Authenticated requests, POSTs, streams and responses without validators are never cached; behavior without a cache layer is unchanged.
