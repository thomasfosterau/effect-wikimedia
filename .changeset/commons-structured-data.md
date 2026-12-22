---
"@thomasfosterau/effect-wikimedia": minor
---

Add `Commons.getStructuredData` and `Commons.getStructuredDataMany`, which read a Commons file's structured data (its MediaInfo entity): captions by language and statements such as depicts (P180). Up to 50 files share one title lookup and one `wbgetentities` request. A file that exists without structured data gives an empty `MediaInfo`, and a missing file gives `None` (or no key).
