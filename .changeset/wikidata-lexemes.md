---
"@thomasfosterau/effect-wikimedia": minor
---

Read Wikidata lexemes with their lemmas, forms and senses: `Wikidata.getLexemes`, `decodeLexeme`, `normaliseLexemes` and the `WikidataLexeme`, `LexemeForm` and `LexemeSense` models, and `Dumps.lexemeRecords`, `decodeLexemeLine` and `onlyLexemes` for the lexeme dump. Lexeme form and sense ids parse as `FormId` and `SenseId` (`parseFormId`, `parseSenseId`, `parseEntityValueId`).

Breaking: an entity-valued statement that points at a lexeme form or sense (`L7-F4`, `L7-S1`) now decodes to a `wikibase-entityid` value instead of an `unknown` one, so `WikibaseEntityIdValue.id` widens from `EntityId` to `EntityValueId`. Code that assigns it to an `EntityId` should narrow it with `parseEntityId` first.
