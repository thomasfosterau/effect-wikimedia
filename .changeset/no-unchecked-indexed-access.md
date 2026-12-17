---
"@thomasfosterau/effect-wikimedia": patch
---

Type-check the package with `noUncheckedIndexedAccess`: every positional read in the wikitext parser and the test client now handles a missing element, and `tests/dist-consumer` checks the declarations under the flag too.
