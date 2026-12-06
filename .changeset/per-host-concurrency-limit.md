---
"@thomasfosterau/effect-wikimedia": minor
---

`Core.WikimediaClient` now sends at most `Core.MaxConcurrentRequests` attempts (default `Core.DEFAULT_MAX_CONCURRENT_REQUESTS`, 2) to any one host at a time, as Wikimedia's API etiquette asks; further calls wait for a free slot. Each host has its own limit, a request waiting out a `Retry-After` gives up its slot, and waiting for a slot doesn't count towards `Core.RequestTimeout`.

**Migrating:** a program that fans many calls out to one host now runs at most two of them at once, so it may take longer. Nothing else changes. The client reads the limit when its layer is built: set it with `Core.wikimediaLayer.pipe(Layer.provide(Layer.succeed(Core.MaxConcurrentRequests, n)))`, and build the layer once so every call shares one set of slots.
