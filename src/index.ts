/**
 * `@thomasfosterau/effect-wikimedia` — a strongly typed, Effect-idiomatic
 * client family for Wikimedia properties (Wikipedia, Wikidata, Commons, and
 * siblings). One package, **module-per-surface**: each namespace below is a
 * tree-shakeable slice built on {@link Core} — importing `Action` never pulls
 * `Rest` or `Commons` into a bundle. The only cross-surface imports are
 * `Dumps` → `Wikidata` (its model) and `Reconciliation` → `Action` /
 * `Wikidata` (the clients it drives).
 *
 * - **`Core`** — the shared `HttpClient`-based service (`WikimediaClient`),
 *   per-wiki host validation, the typed error family, and the polite-UA /
 *   `maxlag` / retry-after etiquette every surface module builds on.
 * - **`Action`** — the Action API (`/w/api.php`): page wikitext, page
 *   metadata, search, the `parse` endpoint's typed sections / links /
 *   categories / templates, and a page's Wikidata item and plain-text lead.
 * - **`Analytics`** — Wikimedia's Analytics API (AQS): page views, unique
 *   devices, edits, editors and new accounts, as time series and ranked
 *   lists.
 * - **`Enterprise`** — Wikimedia Enterprise, with an Enterprise account:
 *   current articles on demand, project and snapshot metadata, and whole
 *   snapshots streamed article by article.
 * - **`Rest`** — the Core REST API / Parsoid surface (`/w/rest.php/v1/...`):
 *   parsed HTML for a title or revision, typed page/revision metadata.
 * - **`Commons`** — Commons file info and `Special:FilePath` URL
 *   construction.
 * - **`Wikidata`** — the typed Wikidata item / claim model (branded
 *   `Q`/`P`/`L` ids, the full snak datavalue union) plus `wbgetentities`
 *   (batched, 50-id chunking) and `wbsearchentities`.
 * - **`Edit`** — writes as an authenticated user: page edits and Wikidata
 *   entity edits, with CSRF tokens and edit-conflict detection.
 * - **`EventStreams`** — Wikimedia's change feeds (`recentchange`,
 *   `page-create`, …) as a `Stream` of typed events that resumes after a
 *   dropped connection.
 * - **`Sparql`** — the Wikidata Query Service (WDQS) SPARQL client: typed
 *   result terms and a LIMIT-enforcing query helper.
 * - **`Wikitext`** — a pure wikitext → typed AST parser, written with the
 *   `@thomasfosterau/effect-parse` combinators: round-trip serializer plus a
 *   query/manipulation surface. The one module here that imports no other
 *   (not even {@link Core}).
 * - **`Dumps`** — Wikimedia dump processing as `Stream` pipelines: the
 *   Wikidata JSON entity dump decoded through {@link Wikidata}'s model,
 *   MediaWiki XML pages / incrementals via a scoped SAX-style scanner, and
 *   Node-only byte sources (file / resumable HTTP range) with pluggable
 *   gzip / bz2 decompression stages. Those byte sources are the package's
 *   only Node-only exports; the pipelines themselves stay runtime-agnostic
 *   over any `Stream<Uint8Array>`.
 * - **`Reconciliation`** — the opinionated layer above the raw clients: resolve
 *   a label, an external identifier or a wiki article to Wikidata items
 *   (Match), find an item's nearest classes among a caller's set, then pull
 *   the selected facts, terms or any properties' statements for a confirmed
 *   QID (Enrich). Unlike the surface
 *   modules it carries *policy* — input validators, curated property
 *   allowlists, and the candidate/fact shapes — so it is the one namespace here
 *   with an opinion about how you should reconcile. Everything below it stays
 *   neutral.
 *
 * @copyright Thomas Foster
 * @module index
 */

export * as Action from "./action/index.ts";
export * as Analytics from "./analytics/index.ts";
export * as Commons from "./commons.ts";
export * as Core from "./core/index.ts";
export * as Dumps from "./dumps/index.ts";
export * as Edit from "./edit/index.ts";
export * as Enterprise from "./enterprise/index.ts";
export * as EventStreams from "./event-streams.ts";
export * as Reconciliation from "./reconciliation/index.ts";
export * as Rest from "./rest.ts";
export * as Sparql from "./sparql.ts";
export * as Wikidata from "./wikidata/index.ts";
export * as Wikitext from "./wikitext/index.ts";
