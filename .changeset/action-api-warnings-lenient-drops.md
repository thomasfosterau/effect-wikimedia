---
"@thomasfosterau/effect-wikimedia": patch
---

API drift is now visible. The `warnings` block of an Action API response (MediaWiki's deprecation notices among them) is logged at `Warning` level, once per host, module and text for each client, and annotates the attempt's span as `wikimedia.warnings`. A response leaf `Core.lenient` drops is logged at `Debug` level and counted in the new `Core.lenientDrops` metric (`wikimedia_lenient_drops`).
