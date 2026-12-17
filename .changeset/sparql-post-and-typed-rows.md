---
"@thomasfosterau/effect-wikimedia": minor
---

`Sparql.query` sends a query whose percent-encoded form is longer than `Sparql.MAX_GET_QUERY_LENGTH` (2,000 characters) as a URL-encoded POST, as the SPARQL 1.1 Protocol allows, and a shorter one as a GET as before. `QueryOptions.method` (`"auto"`, `"get"` or `"post"`) chooses for you.

`Sparql.queryAs(sparql, row)` runs a query and decodes each row through a schema built from the new term schemas: `Sparql.Iri`, `Sparql.EntityIri(id, prefix?)` (for example `Sparql.EntityIri(Wikidata.ItemId)`), `Sparql.Literal(schema)` and `Sparql.LangString`. The first row that doesn't decode fails with `Sparql.RowDecodeError`, which names the row's index and the variable.
