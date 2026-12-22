# @thomasfosterau/effect-wikimedia

Typed [Effect](https://effect.website) clients for Wikimedia: Wikipedia, Wikidata, Commons, the Wikidata Query Service, wikitext and dumps.

> [!CAUTION]
> Experimental and pre-1.0, largely written with Claude Code and not extensively tested. The API may change between minor versions.

## Install

```sh
pnpm add @thomasfosterau/effect-wikimedia effect
```

`effect` (`^4.0.0`) is a peer dependency. ESM only; Node 22+, browsers and Workers (only `Dumps`' file sources need Node).

## Example

```ts
import * as Effect from "effect/Effect";
import { Action, Core } from "@thomasfosterau/effect-wikimedia";

const page = Action.getWikitext("en.wikipedia.org", "Douglas Adams").pipe(
  Effect.provide(Core.wikimediaLayer),
);
```

## Entry points

Every namespace is exported from the package root and from its own subpath (`@thomasfosterau/effect-wikimedia/Action`), and tree-shakes independently.

| Namespace        | For                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `Core`           | The shared client (`WikimediaClient`), host validation, errors, the User-Agent and the `maxlag` retry policy.  |
| `Action`         | The Action API (`/w/api.php`): wikitext, page metadata, search, parse, listings, revisions, recent changes.    |
| `Analytics`      | The Analytics API (AQS): page views, unique devices, edits, editors and new accounts over time; top lists.     |
| `Enterprise`     | Wikimedia Enterprise (with an account): articles on demand, project and snapshot metadata, streamed snapshots. |
| `Rest`           | The REST API and Parsoid (`/w/rest.php/v1`): page and revision metadata, rendered HTML.                        |
| `Edit`           | Page edits and Wikidata entity edits as an authenticated user, with CSRF tokens and conflict detection.        |
| `Commons`        | Commons file URLs and file info.                                                                               |
| `Wikidata`       | The typed Wikidata item and lexeme models, `wbgetentities` and `wbsearchentities`, or the Wikibase REST API.   |
| `EventStreams`   | Wikimedia's change feeds (`recentchange`, `page-create`, …) as a typed `Stream` that resumes after a drop.     |
| `Sparql`         | Wikidata Query Service (SPARQL) queries with typed result terms.                                               |
| `Wikitext`       | A pure wikitext parser with a lossless serializer, queries, and views (sections, infoboxes, tables, …).        |
| `Dumps`          | Wikidata JSON and MediaWiki XML dumps as constant-memory `Stream`s, multistream random access and workers.     |
| `Reconciliation` | Match a label, identifier or article to Wikidata items, classify them, and pull their facts.                   |

## More

- [Requests: User-Agent, etiquette and CORS](https://unpkg.com/@thomasfosterau/effect-wikimedia/docs/requests.md)
- [Dumps: bzip2, multistream and workers](https://unpkg.com/@thomasfosterau/effect-wikimedia/docs/dumps.md)
- [Type-checking against the package](https://unpkg.com/@thomasfosterau/effect-wikimedia/docs/typescript.md)
- [Changelog](https://unpkg.com/@thomasfosterau/effect-wikimedia/CHANGELOG.md)
- The API reference is in each export's doc comments, shown in your editor and in the shipped `.d.ts` files.

Questions, bug reports, and reports from Wikimedia operators about this client's traffic: [me@thomasfoster.au](mailto:me@thomasfoster.au).

## License

[MIT](https://unpkg.com/@thomasfosterau/effect-wikimedia/LICENSE.md). The `Wikitext` HTML entity table comes from the HTML Standard and the `character-entities` package; their licenses are in [THIRD_PARTY_NOTICES.md](https://unpkg.com/@thomasfosterau/effect-wikimedia/THIRD_PARTY_NOTICES.md).
