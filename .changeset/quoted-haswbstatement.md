---
"@thomasfosterau/effect-wikimedia": patch
---

`Reconciliation.WikidataLookup.searchByIdentifier` now quotes its `haswbstatement` clause (`haswbstatement:"P214=<value>"`), so a space or `:` in an identifier value can no longer add another CirrusSearch keyword to the search. `normaliseExternalIdValue` also refuses `"`, `\`, `*`, tabs and runs of whitespace; single spaces, as in ISNIs, are still accepted.
