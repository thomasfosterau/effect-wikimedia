---
"@thomasfosterau/effect-wikimedia": patch
---

Split the `Action`, `Core` and `Wikidata` modules into directories, one file per concern. The public API and the `./Action`, `./Core` and `./Wikidata` subpaths are unchanged; `Dumps` now imports only the Wikidata entity model and reader.
