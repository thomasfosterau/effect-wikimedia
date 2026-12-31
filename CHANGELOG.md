# @thomasfosterau/effect-wikimedia

## 0.16.1

### Patch Changes

- 1274e3d: The dump tokenizer's regular expression is linear on any input.
- f8a6647: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- dac9de4: Bundlers now drop the parts of the library an app doesn't use: the calls each module makes while loading are marked pure.

## 0.16.0

### Minor Changes

- b477a17: Add the `Analytics` namespace (`@thomasfosterau/effect-wikimedia/Analytics`) for Wikimedia's Analytics API (AQS): page views per article and per project, top pages by project and by country, the countries a project's views come from, unique devices, edits, bytes changed, new and edited pages, active editors, new accounts, and the most-edited pages and most active editors. A range or day AQS has no data for gives an empty array rather than an error. The host allowlist now accepts the bare `wikimedia.org`, which serves the API, and `InvalidRequest` gains the kinds `project`, `country` and `range`.
- 9519ef6: Add `Commons.getStructuredData` and `Commons.getStructuredDataMany`, which read a Commons file's structured data (its MediaInfo entity): captions by language and statements such as depicts (P180). Up to 50 files share one title lookup and one `wbgetentities` request. A file that exists without structured data gives an empty `MediaInfo`, and a missing file gives `None` (or no key).
- 927c4f1: Add `Enterprise`, a client for Wikimedia Enterprise. With an Enterprise account (`EnterpriseAuth.layer`, which logs in, refreshes and revokes tokens itself), `article` looks an article up on demand across projects, `projects`, `snapshots` and `chunks` read their metadata, and `downloadSnapshot` / `downloadChunk` stream a snapshot's articles as they download, gunzipped and unpacked without holding the archive in memory. Requests keep to the account's rate (`RequestsPerSecond`, 10 by default).

## 0.15.0

### Minor Changes

- ee893b6: `Commons.getFileInfo` now returns the file's licence and attribution as `licence: Option<FileLicence>`: the licence's short name and URL, usage terms, artist, credit line and whether attribution is required, read from the file page's `extmetadata` and reduced to plain text. Code that builds a `FileInfo` value itself now has to set `licence`.

## 0.14.0

### Minor Changes

- 4769ef3: List pages with continuation: `Action.query` streams every page of an `action=query` request, following MediaWiki's `continue` protocol lazily and up to `maxRequests` requests (50 by default), and `Action.queryOnce` reads one page. Only continuation keys (`…continue`, `…offset`) pass from an answer into the next request, and reserved parameters (`action`, `format`, `origin`, `maxlag`, …) fail with `InvalidRequest`. Typed listings on top: `categoryMembers`, `backlinks`, `allPages`, `revisions` and `recentChanges`.
- 1fd91b9: Add authenticated and POST requests. `Core.WikimediaClient` gains `postForm`, which sends a form body. A `WikimediaRequest` with `auth: "user"` is sent with a bearer token from the new `Core.WikimediaAuth` service: `layerStatic(token)` for a fixed token, or `layerOAuth2({ host, clientId, clientSecret, refreshToken })` for tokens from a MediaWiki OAuth 2 provider, refreshed when they expire or are refused. On the Action API it carries `assert=user` instead of `origin=*`. `Core.WikimediaError` gains `Core.AuthFailed`, so an exhaustive match on it needs a new case. Anonymous requests are unchanged.
- f0b14c8: Add optional conditional response caching to `Core`. The new `Core.WikimediaCache` service has bounded in-memory and Effect `KeyValueStore` layers. Anonymous GET responses carrying `ETag` or `Last-Modified` can be revalidated with `If-None-Match` and `If-Modified-Since`, with `304` answers replayed through the normal decoders. `WikimediaRequest` gains `cache` and `cacheMaxAgeSeconds` for freshness, forced revalidation and `no-store` bypasses. Authenticated requests, POSTs, streams and responses without validators are never cached; behavior without a cache layer is unchanged.
- 25c392c: Write to wikis with the new `Edit` namespace (`@thomasfosterau/effect-wikimedia/Edit`), as the user in `Core.WikimediaAuth`: `Edit.page` replaces a page's text (`action=edit`) and `Edit.entity` applies an `EntityChange` (labels, descriptions, aliases, and statements to add, change or remove) to a Wikidata entity (`wbeditentity`). Both send the base revision and fail with `EditConflict` when the page or entity changed since; the CSRF token travels in the POST body and is fetched again once on `badtoken`. Edits are retried only after a `maxlag` or `ratelimited` answer. `Edit.csrfToken` fetches a token for other writes, and `Edit.encodeEntityChange` gives the `wbeditentity` JSON.
- f412a57: Add the `EventStreams` namespace: Wikimedia's change feeds (`recentchange`, `revision-create`, `page-create`, `page-move`) as a `Stream` of typed events that reconnects and resumes with `Last-Event-ID`. `Core.WikimediaClient` gains `getStream`, a streaming GET; a hand-written `WikimediaClient` stub needs the new member.
- e42a7af: `Sparql.query` sends a query whose percent-encoded form is longer than `Sparql.MAX_GET_QUERY_LENGTH` (2,000 characters) as a URL-encoded POST, as the SPARQL 1.1 Protocol allows, and a shorter one as a GET as before. `QueryOptions.method` (`"auto"`, `"get"` or `"post"`) chooses for you.

  `Sparql.queryAs(sparql, row)` runs a query and decodes each row through a schema built from the new term schemas: `Sparql.Iri`, `Sparql.EntityIri(id, prefix?)` (for example `Sparql.EntityIri(Wikidata.ItemId)`), `Sparql.Literal(schema)` and `Sparql.LangString`. The first row that doesn't decode fails with `Sparql.RowDecodeError`, which names the row's index and the variable.

- 7567fd2: Read Wikidata lexemes with their lemmas, forms and senses: `Wikidata.getLexemes`, `decodeLexeme`, `normaliseLexemes` and the `WikidataLexeme`, `LexemeForm` and `LexemeSense` models, and `Dumps.lexemeRecords`, `decodeLexemeLine` and `onlyLexemes` for the lexeme dump. Lexeme form and sense ids parse as `FormId` and `SenseId` (`parseFormId`, `parseSenseId`, `parseEntityValueId`).

  Breaking: an entity-valued statement that points at a lexeme form or sense (`L7-F4`, `L7-S1`) now decodes to a `wikibase-entityid` value instead of an `unknown` one, so `WikibaseEntityIdValue.id` widens from `EntityId` to `EntityValueId`. Code that assigns it to an `EntityId` should narrow it with `parseEntityId` first.

- f39ec82: `Wikidata` can read through the Wikibase REST API: provide `Wikidata.layerRest` (or set `Wikidata.Backend`) and `Wikidata.getEntity` fetches items and properties from `/w/rest.php/wikibase/v1`, decoding into the same `WikidataItem` model as the Action API. `Wikidata.layerAction` is the default. Reads the REST API can't serve yet (lexemes, `getEntities`, `getLexemes`, `searchEntities`) fail on the REST layer with `Core.RequestFailed` and the new `Core.UnsupportedFailure` reason, rather than falling back.
- 5b754c2: Read Wiktionary as Wiktextract JSONL (kaikki.org): `Dumps.wiktextractRecords`, `decodeWiktextractLine`, `decodeWiktextractEntry` and `onlyWiktextractEntries` decode each line into a typed `WiktextractEntry` with its etymology templates, senses and quotations (with the term's bold offsets), pronunciations, forms, related terms and translations.

### Patch Changes

- 105650c: Type-check the package with `noUncheckedIndexedAccess`: every positional read in the wikitext parser and the test client now handles a missing element, and `tests/dist-consumer` checks the declarations under the flag too.
- 169829c: Validate `Core.WikimediaRequest.path` before constructing request URLs, rejecting authority-override payloads, backslashes and control characters. `Core.WikimediaClient` now refuses HTTP redirects instead of following them, so requests and credentials cannot leave the validated Wikimedia host through a redirect.
- aee9b29: Split the `Action`, `Core` and `Wikidata` modules into directories, one file per concern. The public API and the `./Action`, `./Core` and `./Wikidata` subpaths are unchanged; `Dumps` now imports only the Wikidata entity model and reader.

## 0.13.0

### Minor Changes

- a09f1f2: Action API error bodies other than `maxlag` no longer decode as empty results. An `{ "error": { "code": … } }` body with code `ratelimited` now fails as `Core.RateLimited` and is retried like `maxlag`; any other code fails as `Core.RequestFailed` with the new `Core.ApiErrorFailure` reason, carrying the `code` and the trimmed `info` (an `Option`). Before, an upstream error such as `readapidenied`, `badvalue` or `internal_api_error_DBQueryError` read as "not found": `None`, an empty list or an empty record.

  Functions keep `None` where their endpoint uses an error code to mean "absent": `Action.parsePage` and `Action.getPageMetadata` on `missingtitle` / `invalidtitle`, and `Wikidata.getEntity` / `Wikidata.getEntities` on `no-such-entity` (a batch rejected that way is sent again one id at a time, so the other ids still resolve). `Core.absentOnApiError(codes)` applies the same rule to your own `WikimediaClient.getJson` calls.

  Migrating: code that relied on these functions succeeding on an upstream error now sees a failure. Handle it with `Effect.catchReason("RequestFailed", "ApiErrorFailure", (reason) => …)` and branch on `reason.code`. A `Match.tagsExhaustive` over `Core.RequestFailedReason` needs an `ApiErrorFailure` case.

- 5c0dcbf: Reconciliation and request-etiquette fixes:

  - `Reconciliation`: deprecated statements no longer become facts. `enrich` leaves deprecated identifier, date and image statements out, and candidates' `instanceOf` leaves deprecated `instance of` (P31) statements out, as `facts` and `classify` already did.
  - `Reconciliation.ClassHierarchyCache` (new, opt-in): provide `Reconciliation.classHierarchyCacheLayer({ timeToLive })` to the lookup layer and `classify` fetches each class's superclasses once per time to live, rather than on every call. Its entries can lag a Wikidata edit by up to the time to live. Without it, `classify` now fetches each level through the batched `Wikidata.getEntity` resolver, so concurrent `classify` calls share their requests; results are unchanged.
  - `Action.getWikibaseItem` and `Action.getLeadExtract` batch concurrent calls for the same host into one request of up to 50 and 20 titles, mapping each title back through MediaWiki's normalisation, variant conversion and redirects; `Reconciliation`'s `resolveArticle` and `leadSummary` batch with them. A lone call sends the same request as before, plus `exlimit=max` for a lead. `Action.ArticleResponse` gains the optional `normalized`, `converted`, `redirects` and `continue` fields.
  - `Core.WikimediaClient`: a `429`, `503` or `maxlag` answer now pauses its whole host until the `Retry-After` has passed, so other requests to that host wait instead of being sent into the same limit. A request whose `maxDelaySeconds` is shorter than the pause left fails with `RateLimited` without being sent. A client shared between tests keeps a pause across them, so build it per test where a test answers with a rate limit.

### Patch Changes

- a09f1f2: API drift is now visible. The `warnings` block of an Action API response (MediaWiki's deprecation notices among them) is logged at `Warning` level, once per host, module and text for each client, and annotates the attempt's span as `wikimedia.warnings`. A response leaf `Core.lenient` drops is logged at `Debug` level and counted in the new `Core.lenientDrops` metric (`wikimedia_lenient_drops`).

## 0.12.1

### Patch Changes

- 15932c3: `Reconciliation.WikidataLookup.searchByIdentifier` now quotes its `haswbstatement` clause (`haswbstatement:"P214=<value>"`), so a space or `:` in an identifier value can no longer add another CirrusSearch keyword to the search. `normaliseExternalIdValue` also refuses `"`, `\`, `*`, tabs and runs of whitespace; single spaces, as in ISNIs, are still accepted.

## 0.12.0

### Minor Changes

- 324c65f: Add `Wikidata.getEntity`, which fetches one entity and batches it with the lookups running at the same time: concurrent calls with the same host, options and retry policy share one `wbgetentities` request of up to 50 ids. `Wikidata.getEntities` keeps its own chunking for a list of ids you already hold.

  `WikidataLookup.enrich`, `facts` and `classify` now look up their item through `getEntity`, so running many of them concurrently sends one request per 50 items instead of one per item. No migration is needed.

- 9f8219a: `Core.WikimediaClient` gains a per-attempt time limit, `Core.RequestTimeout` (2 minutes by default); an attempt that runs over fails as `Core.RequestFailed` with a `TimeoutFailure` reason and isn't retried. The `maxlag` retry is now an `Effect.retry` over `Core.maxlagSchedule(options)`, a `Schedule` you can combine with your own, and its default comes from `Core.RetryPolicy`, a reference you can set for a whole program with `Effect.provideService(Core.RetryPolicy, options)` instead of passing `retry` to each call; a `retry` argument still wins. Each wait is logged at `Debug` level, and each attempt runs in a `WikimediaClient.attempt` span annotated with the host, path and status. `Core.userAgentFromConfig` sets `Core.UserAgent` from `WIKIMEDIA_USER_AGENT`.
- 956ef92: Add generic building blocks for importing an entity from a Wikidata item or a Wikipedia article.

  - `Action.getWikibaseItem` resolves a page title to its Wikidata item, following redirects, and `Action.getLeadExtract` returns a page's lead section as plain text with its URL, revision id and item.
  - `WikidataLookup` gains `resolveArticle` (a Wikipedia URL or title to its QID), `classify` (which of a caller's classes an item is an instance of, and at what `subclass of` depth, walked through batched `wbgetentities` calls), `facts` (typed `StatementFact`s for any list of properties) and `leadSummary`.
  - `searchByLabel` candidates now carry `instanceOf`, from one extra batched claims fetch.
  - `enrich` takes a `language` option and its result gains `terms`: the label, description and aliases in that language, and the item's sitelinks.

  Breaking: `WikidataLookup` has new methods, so a hand-written implementation of the service must add them; `WikidataFacts` has a new `terms` field; and `InvalidQuery.kind` has two new values, `"language"` and `"article"`.

- 80fec2d: `Core.WikimediaClient` now sends at most `Core.MaxConcurrentRequests` attempts (default `Core.DEFAULT_MAX_CONCURRENT_REQUESTS`, 2) to any one host at a time, as Wikimedia's API etiquette asks; further calls wait for a free slot. Each host has its own limit, a request waiting out a `Retry-After` gives up its slot, and waiting for a slot doesn't count towards `Core.RequestTimeout`.

  **Migrating:** a program that fans many calls out to one host now runs at most two of them at once, so it may take longer. Nothing else changes. The client reads the limit when its layer is built: set it with `Core.wikimediaLayer.pipe(Layer.provide(Layer.succeed(Core.MaxConcurrentRequests, n)))`, and build the layer once so every call shares one set of slots.

- 9f8219a: **Breaking:** `Core.RequestFailed` now carries a tagged `reason` (`HttpStatusFailure` with the `status`, `TransportFailure`, `DecodeFailure` or the new `TimeoutFailure`) in place of its `description` field, so a caller can tell a 404 from a changed response shape without matching strings. Recover from one reason with `Effect.catchReason("RequestFailed", "HttpStatusFailure", …)`.

  Migration: `error.description` still reads the same text, now derived from the reason. Code that constructs the error, such as a stubbed `WikimediaClient` in tests, passes a reason instead: replace `new Core.RequestFailed({ description: "wikimedia returned HTTP 404" })` with `new Core.RequestFailed({ reason: new Core.HttpStatusFailure({ status: 404 }) })`, and a decode or transport failure with `new Core.DecodeFailure({ cause })` or `new Core.TransportFailure({ cause })`.

- 5cc4d8d: Add `Action.SiteTextConfigCache`, built with `Action.siteTextConfigCacheLayer(options?)`: a per-wiki cache of `getSiteTextConfig`, with `getSiteTextConfig`, `getHiddenLinkPrefixes` and `getRedirectAliases` methods that share one siteinfo request per host. Concurrent lookups for a host share one request, a failure is not kept, and entries last `DEFAULT_SITE_TEXT_CONFIG_TTL` (6 hours) for up to `DEFAULT_SITE_TEXT_CONFIG_CAPACITY` (1000) wikis unless `timeToLive` / `capacity` say otherwise. The uncached functions are unchanged.

  Fix a `ReferenceError` in `Action.getWikibaseItem` and `Action.getLeadExtract`.

- be5dd5e: `Core.WikimediaClient` gains layer statics in Effect's service style: `WikimediaClient.layer` (over any `HttpClient`), `WikimediaClient.layerFetch` (over the platform `fetch`) and `WikimediaClient.layerTest(routes, options)`, the real client answering from fixture responses instead of the network, for testing code that uses this package. `routes` maps URL substrings to `Core.WikimediaTestResponse`s (status, a JSON `body` or a `text` body, headers; an array answers in turn), or is a function from the outgoing `Request` to one; `options.onRequest` sees each request as sent. `Core.wikimediaClientLayer` and `Core.wikimediaLayer` stay, as aliases of `WikimediaClient.layer` and `WikimediaClient.layerFetch`, so no migration is needed.

### Patch Changes

- f145c1c: Depend on `@thomasfosterau/effect-parse` `^0.7.0`, so an app on effect-parse 0.7 keeps one copy of it. The wikitext parser uses none of the APIs 0.7 changed.
- 160b134: `Dumps.MultistreamPageRecordsOptions.concurrency` documents its memory cost, and why `"unbounded"` is a poor choice.

## 0.11.0

### Minor Changes

- 3860db7: Each namespace is now also importable from its own subpath, e.g. `@thomasfosterau/effect-wikimedia/Action`.

### Patch Changes

- 3860db7: Doc comments no longer reference issue numbers or project history.

## 0.10.1

### Patch Changes

- 84fc11e: Accept `@thomasfosterau/effect-parse` 0.6 as well as 0.5 (`^0.5.0 || ^0.6.0`), so an app already on either version dedupes to one copy. The parser uses none of 0.6's breaking changes, and the suite passes against both versions.

## 0.10.0

### Minor Changes

- 68a34a4: **Breaking:** Action now uses `Option` for absent values (#224).

  - `getWikitext`, `getPageMetadata` and `parsePage` succeed with an `Option`, `None` where they succeeded with `null` (a page that doesn't exist upstream). So do their `normaliseWikitext`, `normalisePageMetadata` and `normaliseParse` steps.
  - The optional fields of the results are `Option`s, `None` where they were `null`:
    - `WikitextResult`'s `pageId`, `revisionId` and `timestamp`.
    - Every `PageMetadata` field except `title`.
    - `SearchResult`'s `pageId`, `snippet` and `wordCount`.
    - `ParsedSection`'s `level` and `anchor`.
    - `ParsedPage.pageId`.
  - The `*Response` wire schemas are unchanged.

- c3954c4: Typed leaves for the Action API's siteinfo response schemas (#224).

  - `Core.lenient`, `Core.lenientField` and `Core.lenientArray` make a response-schema leaf lenient: a value of the wrong kind is dropped, or left `undefined` in place for an array element, instead of failing the decode.
  - `Action.SiteinfoResponse` and `Action.MagicWordsResponse` now use them: namespace ids are `number`, and names, prefixes, magic-word names and aliases are `string`.
  - The page metadata `fullurl` is `string`.

  The `Type`s of those schemas narrow from `unknown`, so code that builds them by hand must now pass the typed values. That's breaking, hence `minor` on 0.x. Decoding a real response behaves as before.

- d330d9a: **Breaking:** Commons now uses `Option` for absent values (#224).

  - `Commons.filePathUrl` returns `Option<string>`, `None` for unusable input.
  - `Commons.getFileInfo` succeeds with `Option<FileInfo>`, `None` when the file doesn't exist.
  - `FileInfo`'s `url`, `descriptionUrl`, `width`, `height`, `mime` and `size` are `Option`s.

- fd841db: Typed leaves for the Sparql and Commons response schemas (#224).

  - `Sparql.SparqlResultsResponse`'s term fields (`type`, `value`, `datatype`, `xml:lang`) are now `string`, through `Core.lenientField`. A value of the wrong kind is dropped at decode, so `normaliseTerm` reads typed values.
  - Commons' internal `imageinfo` schema reads `url`, `descriptionurl` and `mime` the same way.

  The `Type` of `SparqlResultsResponse` narrows from `unknown`, so code that builds one by hand, or passes `normaliseTerm` a raw term, must now pass strings. That's breaking, hence `minor` on 0.x. Decoding a real response behaves as before.

- fc962b5: **Breaking:** Core's validators and parsers (`normaliseWikimediaHost`, `normaliseTitle`, `sanitiseText`, `toNonNegativeInt`, `parseRetryAfterHeader`, `detectMaxlagSignal`) return `Option` instead of `T | null`, and `WikimediaRequest.maxlagSeconds` takes `Option.none()` rather than `null` to omit `maxlag`. `Reconciliation.itemToCandidate` takes a `WikidataItem` and returns one candidate (#224). MIGRATION.md has the details.
- 232edec: Dumps: random access, iteration and resume over multistream dumps (#211, slice 3).

  - `findMultistreamRange(match, options?)` scans an index entry stream for the whole `MultistreamRange` holding a page. Use it with `byTitle(title)` or `byPageId(id)`.
  - `multistreamPageRecords(open, { concurrency? })` decodes each range's pages through a caller-supplied byte opener, so it stays platform-neutral.
  - `fromCheckpoint(offset)` resumes a range stream at a recorded offset.

- 502c6f8: Dumps: decode a multistream dump on a pool of workers (#211, slice 4).

  - `Dumps.multistreamPageRecordsInWorkers({ concurrency })` sends each range to a worker as one `effect/rpc` request, and the records stream back.
  - `Dumps.MultistreamRpcs` is the RPC contract, and `Dumps.multistreamWorkerHandlers(open)` is the worker side's handler layer.
  - The caller supplies the platform: the worker entry file and the main side's `RpcClient.layerProtocolWorker` over their platform's `Worker` spawner. The README has a Node `worker_threads` recipe.
  - `Dumps.MultistreamRangeFailed` is the error when a worker cannot read a range.
  - `PageRef`, `Contributor`, `Revision`, `PageRevisionHit`, `PageRevisionError`, `PageRevisionRecord` and `MultistreamRange` are now `Schema`s, and their types derive from them, so the types are unchanged. An absent field is encoded as `null`.

  **Breaking:** `Revision.minor` is renamed `isMinor`. It is the one field the schema form renames, to follow the package's lint rule that a boolean schema field takes an `is…`/`has…` prefix.

- 65ea8b8: **Breaking:** the optional members of the Dumps options objects no longer accept an explicit `undefined` (#224).

  `MultistreamRangesOptions.fileSize`, `MultistreamPageRecordsOptions.concurrency`, `FromFileOptions.start` / `end` and `FromHttpRangeOptions.endByte` / `userAgent` are now `?: T`, not `?: T | undefined`. Omit the key instead of passing `undefined`. For a value that may be absent, pass `x === undefined ? {} : { start: x }` rather than `{ start: x }`. Behaviour is otherwise unchanged.

- 04fa1f4: **Breaking:** Dumps uses `Option` for absent values (#224).

  - **`PageRef`:** `title`, `ns`, `id` and `redirect` are `Option`s.
  - **`Contributor`:** `username`, `id` and `ip` are `Option`s.
  - **`Revision`:** `parentId`, `timestamp`, `contributor`, `comment`, `model`, `format`, `text` and `sha1` are `Option`s. `Revision.id` is now a plain `number`: a hit always has one.
  - **`PageRevisionError.page`:** always set, so now `PageRef` rather than `PageRef | null`.
  - **`MultistreamRange.end`:** `Option<number>`, `None` for an open-ended last range.
  - **Functions:** `decodeIndexLine` succeeds with `Option` (`None` for a blank line), and `stripFraming` / `decodeEntityLine` return `Option`.

- 68c3f24: **Breaking:** Reconciliation uses `Option` for absent values (#224).

  - `WikidataCandidate.label` and `description` are `Option`s.
  - `normaliseLabelQuery`, `normaliseQid`, `normalisePropertyId`, `normaliseExternalIdValue`, `sanitiseCandidateText`, `normaliseTimeValue` and `normaliseCommonsImage` return `Option`.
  - Each `ExternalIdAuthority.iri` returns an `Option`.
  - `WikidataLookup.enrich` succeeds with `Option<WikidataFacts>`, `None` when the item doesn't exist.

- 731c27a: **Breaking:** every absent value in `Rest.PageMetadata` and `Rest.RevisionMetadata` is now an `Option` instead of `null` (#224). In `PageMetadata` that's `pageId`, `key`, `contentModel`, `latestRevisionId`, `latestTimestamp` and `licenseUrl`. In `RevisionMetadata` it's `pageId`, `pageTitle`, `size`, `minor`, `timestamp`, `contentModel` and `licenseUrl`. Read them with `Option.getOrNull`, or `Option.match` for the `None` case. This is the first surface of the package-wide move to `Option`.
- 1b56dbe: **Breaking:** Sparql uses `Option` for absent values (#224).

  - `LiteralTerm.datatype` and `language`, `UnknownTerm.type` and `value`, and `SparqlResults.boolean`, the `ASK` answer, are `Option`s.
  - `Sparql.literalKind(datatype, language)` takes `Option`s. A `Some` language, `Some("")` included, makes a literal `"monolingualtext"`.

- 722fde2: **Breaking:** typed parameters for the response helpers, and typed leaves in the remaining response schemas (#224).

  Response-schema leaves that a normaliser reads as a string, number or boolean are now `Core.lenientField(Schema.String | Schema.Number | Schema.Boolean)` instead of `Schema.optional(Schema.Unknown)`. A value of the wrong kind is dropped at decode, as it is for the schemas already converted. Decoding a real response behaves as before.

  - `Action.WikitextResponse`, `Action.PageMetadataResponse`, `Action.SearchResponse` and `Action.ParseResponse`: page ids, revision ids, lengths and word counts are `number`; titles, timestamps, content models, languages, snippets, section lines and anchors and the `"*"` text are `string`. A section's `hLevel` is `number`, and a numeric string still decodes to one.
  - `Rest.PageMetadataResponse` and `Rest.RevisionMetadataResponse`: ids and `size` are `number`, `minor` is `boolean`, and keys, titles, timestamps, content models and license URLs are `string`.

  The `Type`s of those schemas narrow from `unknown`, so code that builds them by hand must now pass the typed values.

  Helper signatures that took `unknown` now take the type their callers hold:

  | Helper                                 | Before                   | After                    |
  | -------------------------------------- | ------------------------ | ------------------------ |
  | `Core.sanitiseText`                    | `(value: unknown)`       | `(value?: string)`       |
  | `Core.toNonNegativeInt`                | `(value: unknown, max?)` | `(value?: number, max?)` |
  | `Core.detectMaxlagSignal`              | `(body: unknown)`        | `(body: Schema.Json)`    |
  | `Reconciliation.sanitiseCandidateText` | `(value: unknown)`       | `(value?: string)`       |
  | `Reconciliation.normaliseTimeValue`    | `(raw: unknown)`         | `(raw: string)`          |
  | `Reconciliation.normaliseCommonsImage` | `(raw: unknown)`         | `(raw: string)`          |

  Their returns are unchanged. A value you hold as `unknown` must be decoded with a schema before it reaches them.

  **Wikidata:** the entity reader takes parsed JSON instead of `unknown` (option (B) on #224).

  - `decodeEntity` takes `Schema.Json`.
  - `normaliseItem`, `normaliseStatement`, `normaliseSnak` and `normaliseDataValue` take `Schema.JsonObject`.
  - `parseItemId`, `parsePropertyId`, `parseLexemeId` and `parseEntityId` take `string`.
  - `WbGetEntitiesResponse` keeps each entity as `Schema.Json`, read by the same defensive reader as a dump line. A wrongly shaped container inside one entity now degrades that entity instead of failing the response.
  - `Dumps` parses each entity line with `Schema.fromJsonString(Schema.Json)`. That costs about 11 µs per 4.5 KB line, and the hand reader itself is unchanged.

- fc008e3: **Breaking:** `Wikidata.ItemId`, `PropertyId` and `LexemeId` now check their pattern (`Q`, `P` or `L` followed by digits, no leading zero) when decoding, and `.make` throws on anything else, instead of branding any string (#265). The `parse*Id` functions behave as before and are now built on these schemas.
- afb849a: **Breaking:** Wikidata now uses `Option` for absent values (#224).

  - `parseItemId`, `parsePropertyId`, `parseLexemeId` and `parseEntityId` return `Option` of the branded id: `None` for anything that is not one.
  - `decodeEntity`, `normaliseItem`, `normaliseStatement` and `normaliseSnak` return `Option`: `None` where they returned `null`.
  - `normaliseDataValue`'s `datatype` argument is an `Option<string>`.
  - Every optional field of the typed model is an `Option`, `None` where it was `null`:
    - `WikidataItem.type`, `Statement.id` and `Reference.hash`.
    - Each snak's `datatype`.
    - `WikibaseEntityIdValue.entityType`.
    - `TimeValue`'s `precision`, `calendarModel`, `timezone`, `before` and `after`.
    - `GlobeCoordinateValue`'s `latitude`, `longitude`, `altitude`, `precision` and `globe`.
    - `QuantityValue`'s `unit`, `upperBound` and `lowerBound`.
    - `MonolingualTextValue.language` and `UnknownValue.type`.
    - `SearchHit`'s `label`, `description`, `matchType` and `matchText`.
  - The `Wb*Response` wire schemas are unchanged.
  - `Reconciliation`'s stored `DateFact` keeps `null` for an absent `precision` or `calendar`.

- ccf40ef: Add `Wikitext.citations(doc, options?)`, the citation view over the AST (#209, slice 4). It returns every `<ref>`, at any depth.

  - Each `Citation` has its `name` and `group` (as `Option`s) and the document's own `Tag`.
  - `body` is the ref's content parsed with `parse`'s `offset`, so its spans index the page.
  - `templates` lists the citation templates in the body: `Citation`, `Cite …`, and any `options.names`.
  - `reuse` marks a bodiless `<ref name=… />`, and `definition` points to the first citation that defines that name in its group.

  New types: `Citation`, `CitationsOptions`.

- 05bb363: **Breaking:** the Wikitext AST uses `Option` for its optional fields (#224).

  These fields are now `Option`s, `None` where they were `undefined`:

  - `Param.name`: `None` for a positional parameter.
  - `Argument.default`.
  - `ExternalLink.label`.
  - `Tag.rawContent` and `Tag.closeRaw`.
  - `TableCaption.attrs` and `TableCell.attrs`.
  - `TableRow.open`: `None` for an implicit row.

  Code that builds nodes by hand must pass `Option`s. `serialize(parse(s)) === s` still holds, and `parse(source, { offset })` keeps the `Option`s while it shifts spans.

- 041e426: **Breaking:** the Wikitext options objects drop `| undefined` from their optional members (#224).

  `ParseOptions.offset`, `CitationsOptions.names`, `InfoboxesOptions.names`, `RedirectTargetOptions.aliases` and `StripToTextOptions.templates`, `.templateFallback` and `.hiddenLinkPrefixes` are now `?: T`, not `?: T | undefined`: omit a member rather than pass `undefined` for it.

- 7fdca5e: **Breaking:** Wikitext's queries use `Option` for absent values (#224).

  - `paramName` returns `Option<string>`: `None` for a positional parameter, where it returned `null`.
  - `getParam` returns `Option<string>`: `None` for a missing parameter, where it returned `undefined`.
  - `redirectTarget` returns `Option<string>`: `None` when the input is not a redirect, where it returned `null`.
  - A `TemplateRenderer`'s `param` callback returns `Option<string>`, so a renderer reads it with `Option.getOrElse(param(1), () => "")` rather than `param(1) ?? ""`.

  The AST's own optional fields (`Param.name`, `Tag.rawContent`, …) are unchanged here.

- b854aaa: Add `Wikitext.paragraphs(input, options?)`, the paragraph view over the AST (#209, slice 6). It finds the runs of prose lines. A blank line ends one, and so does a block-level line: a list item, a `----` rule, a preformatted line, or a line holding a table or a heading. Each `Paragraph` has its nodes (fresh per-line `Text`, line breaks included; other nodes are the document's own), its span and its trimmed text. New type: `Paragraph`.
- 0b3d5b9: `Wikitext.parse(source, { offset })` parses a fragment of a larger text, such as a `<ref>` body taken out of its page (#209, slice 4, step one). Every span, `Document.span` included, is shifted by `offset`, so the spans index the larger text. `Document.source` stays the parsed text. Without the option, nothing changes. An offset that isn't a non-negative safe integer throws a `RangeError`. New type: `ParseOptions`.
- 74ff2e9: Wikitext: `sentences(paragraph, { locale })`, the sentence view over a paragraph (#209, slice 7).

  It cuts a `Paragraph`'s plain text with the runtime's `Intl.Segmenter` for the given locale, and gives each sentence trimmed with its offsets in the paragraph's `text`. The view adds no splitting rules of its own, so an abbreviation such as `Mr.` ends a sentence.

- 070b3de: Add the table views over the AST (#209, slice 5).

  - `Wikitext.tableGrid(table)` lays a table's cells out on a grid, expanding `rowspan` and `colspan` as a browser does. Spans are clamped to 1–1000 / 1–65534, and `rowspan=0` runs to the last row. Each slot points back at its own `TableCell`, with `origin` marking where the span starts.
  - `Wikitext.tableRecords(table, options?)` reads the rows as records. The keys come from the first all-header row, or are column numbers when there is none. A row's leading `!` cell becomes its `rowHeader`.

  New types: `GridCell`, `TableRecord`.

### Patch Changes

- ad27256: Action: `getSiteTextConfig(host)` fetches a wiki's `hiddenLinkPrefixes` and `redirectAliases` in one siteinfo request (#220). `getHiddenLinkPrefixes` and `getRedirectAliases` each make one request of their own. The new call is backed by `SiteTextConfigResponse` and `normaliseSiteTextConfig`, and the two existing calls are unchanged.
- d60d2c2: Brand the package's tagged error classes (`InvalidRequest`, `RequestFailed`, `RateLimited`, `InvalidQuery`, `LookupFailed`, `MultistreamIndexError`, `MultistreamRangeFailed`, `SourceError`) with a `{ readonly brand: unique symbol }` second type argument, so TypeScript no longer treats structurally identical errors as interchangeable. Patch, not minor: the runtime shape and constructors are unchanged, and only code that relied on assigning a structurally compatible plain object to one of these error types stops compiling.
- 37a779e: Wire schemas decode ids, sizes and counts with `Schema.Int` (and heading levels with `Schema.Finite`), so a fractional, NaN or infinite value now degrades to absent instead of decoding (#224).

## 0.9.0

### Minor Changes

- 2ccafb0: Dumps: ranged sources for multistream dumps (#211, slice 2).

  - `fromFile` takes `start` / `end` to read one byte range of a file.
  - `fromHttpRange` takes `endByte`, so it downloads one range and its resumes stay inside it.
  - The new `fromMultistreamRange(path, range, decompressor)` reads one `MultistreamRange` straight from a `pages-articles-multistream.xml.bz2`.

  `end` and `endByte` are exclusive, matching `MultistreamRange.end`. An invalid range, and now an invalid `startByte` too, fails the stream with a `SourceError` (`dumps/invalid-byte-range`) before the file is opened or a request is sent.

- 167aee7: Add `Wikitext.infoboxes(input, options?)`, the infobox view over the AST (#209, slice 2). It finds each template named `Infobox` or `Infobox …`, plus any names given in `options.names` (`Taxobox`, `Chembox`, …). Each field is returned as a fragment trimmed at its edges, so links and templates survive, along with its text. Every record holds the document's own `Template` and `Param` nodes. `options` also takes `stripToText`'s options, which are applied to each field's `text`. New types: `Infobox`, `InfoboxField`, `InfoboxesOptions`.
- d67d327: Add `Wikitext.lists(input)`, the list view over the AST (#209, slice 3). It groups consecutive `*` / `#` / `:` / `;` lines into lists. Each item carries its full marker (`#*`), depth and kind (bullet, number, indent, term, definition), its content nodes, and its span. A one-line `;term:definition` gives two items. A multi-line text node is split into fresh per-line `Text` nodes with exact spans; every other node is the document's own. New types: `List`, `ListItem`, `ListItemKind`.

### Patch Changes

- 652ef7b: Dumps: stream teardown now behaves the same on every `effect` 4.x, including 4.1 (#235). Interrupting a `fromNodeReadable`, `fromFile` or `decompressWith` stream again waits, for at most one second, for the Readable to close before the interruption returns. Under `effect` 4.1 it had stopped waiting, because `Stream.fromAsyncIterable` no longer awaits the iterator's `return()` while a read is pending. `decompressWith` now rejects a bad stage before it starts the upstream source, as `fromFile` already did before opening its file, so a rejected stage never opens the source.
- c8121f1: Add `Action.getRedirectAliases(host, retry?)` (#220). It fetches a wiki's spellings of the redirect magic word (such as `#WEITERLEITUNG` on the German Wikipedia) from `meta=siteinfo&siprop=magicwords`, ready to pass to `Wikitext.redirectTarget`'s `aliases`. Also adds `MagicWordsResponse`, `normaliseRedirectAliases` and `MAX_REDIRECT_ALIASES`.
- 987097e: The package now ships `CHANGELOG.md`, so the release notes can be read from `node_modules` (#241).

## 0.8.1

### Patch Changes

- 3597fe6: The `effect` peer range is now `^4.0.0` (was `>=4.0.0`), per the peer-range policy. The floor is unchanged and tested at effect 4.0.0; only the range's form changes, so it no longer admits a future Effect 5. No code changes.

## 0.8.0

### Minor Changes

- 58fd9ea: Redirects are now visible in `Dumps` and `Wikitext` (#207). `Dumps.PageRef` has a new `redirect: string | null` field: the entity-decoded `title` of the page's `<redirect title="…" />`, or `null` for a page that isn't a redirect. `Dumps.skipRedirects` drops the records of redirect pages from a record stream, before or after `Dumps.onlyRevisions`. An open `Dumps.XmlToken` now carries its raw `attributes` text when the tag has any. `Wikitext.redirectTarget(document, { aliases })` returns the target of a `#REDIRECT [[Target]]` page by MediaWiki's rule (the magic word first, after only whitespace, case-insensitive, an optional `:`, then the link), or `null` for any other page; `aliases` adds a wiki's localised spellings such as `#WEITERLEITUNG`. Code that builds a `Dumps.PageRef` by hand must now set `redirect`.
- 50eb698: Add a reader for the `pages-articles-multistream` index (part of #211). It is runtime-agnostic, and both of its stages are strict: a corrupt index fails the stream with a typed `Dumps.MultistreamIndexError` rather than emitting per-line error elements.

  - `Dumps.multistreamIndexRecords` decodes the index's `offset:pageId:title` lines into typed entries. A malformed line fails the stream with reason `dumps/malformed-index-line`.
  - `Dumps.multistreamRanges({ fileSize? })` groups the entries into the dump's per-stream byte ranges `[start, end)`. Each range can be decompressed on its own and decoded through `Dumps.pageRecords`.
    - With `fileSize`, the last range ends at the file size. Without it, the last range's `end` is `null`.
    - An offset that goes backwards fails the stream with reason `dumps/index-offset-decreased`.
    - An offset at or past `fileSize` fails the stream with reason `dumps/index-offset-past-file-size`.
  - `Dumps.decodeIndexLine` decodes a single line to a `Result`.

- 8235ceb: `Wikitext.sections(doc, options?)` splits a parsed page into its sections. It is the first view in a structured layer over the AST (#209).

  It returns the lead at index 0, then one `Wikitext.Section` per heading MediaWiki numbers, in document order, so `index` is the `section=N` that `action=edit` takes. Each section has:

  - its `level` and a plain-text `title`;
  - `parent` / `children` indices, nested as MediaWiki nests them;
  - the document's own `heading` node and own body `nodes` (the same objects, not copies);
  - a node-aligned `span`, and a `fullSpan`: the text `action=edit&section=N` replaces.

  Absent values are `Option`s: the lead's `heading` and `title`, and the `parent` of a top-level section. `options` is passed to `stripToText` for the titles.

  A heading on its own line inside a table cell is counted and nested too, as an in-table section. Its `table` is the top-level `Table` that holds it, its `nodes` are empty, and the table stays whole in the section it sits in. So the sections with no `table` partition `doc.children` exactly, and the tree and `serialize` round-trip are unaffected.

- e137c24: `Wikitext.stripToText` takes an optional second argument, `Wikitext.StripToTextOptions`, that renders templates to text instead of dropping them (#210). `templates` maps a template name (compared via `normaliseTemplateName`, on both sides) to a `Wikitext.TemplateRenderer`, `(template, context) => string`, and `templateFallback` renders every other template (it defaults to `""`, as before). A renderer's `Wikitext.TemplateRenderContext` gives `param(key)`, a parameter's plain text (named values trimmed, positional ones not, as in MediaWiki), and `strip`, which strips any fragment with the same options so nested templates render too. The new `Wikitext.basicTemplateRenderers` covers four purely textual enwiki templates: `nowrap`, `small` and `abbr` render their first positional parameter and `lang` its second, so `stripToText(parse("a {{nowrap|37 ft}} wall"), { templates: Wikitext.basicTemplateRenderers })` is `"a 37 ft wall"`. Nothing is expanded from template source, and the result stays pure and synchronous. Without options, `stripToText` is unchanged.

### Patch Changes

- 482a7d0: `Core.normaliseWikimediaHost` now accepts the Wikimedia sister projects, so every surface can address them instead of failing with `InvalidRequest`: any language edition of Wiktionary, Wikivoyage, Wikisource, Wikiquote, Wikibooks, Wikinews and Wikiversity (`en.wiktionary.org`, …), plus `mediawiki.org` / `www.mediawiki.org`, `wikifunctions.org` / `www.wikifunctions.org` and multilingual Wikisource (`wikisource.org`). The list stays closed to Wikimedia-owned domains; third-party wikis are still rejected.
- 1c399a5: `Wikitext.stripToText` keeps a colon link (`[[:Category:Foo]]`, `[[:File:Bar.jpg]]`) as the visible text MediaWiki renders, `Category:Foo`, where it used to return `""`. `StripToTextOptions` gains `hiddenLinkPrefixes`, which adds a wiki's localised File and Category namespace names and aliases (`Datei`, `Bild`, `Kategorie`) and its interlanguage prefixes (`fr`, `de`) to the canonical `File` / `Image` / `Category` set, so those links strip to nothing too, including in text a template renderer strips through `TemplateRenderContext.strip`. The new `Action.getHiddenLinkPrefixes(host)` fetches that set from the wiki's siteinfo (`SiteinfoResponse`, `normaliseHiddenLinkPrefixes` and `MAX_HIDDEN_LINK_PREFIXES` come with it).

## 0.7.0

### Minor Changes

- ed5025b: **Breaking (Wikitext):** `Wikitext.EXTENSION_TAGS` is now an Effect `HashSet<string>` (was a native `ReadonlySet<string>`), and `Wikitext.templateParams` returns an Effect `HashMap<string, string>` (was a native `Map<string, string>`). Read them with `HashSet.has(EXTENSION_TAGS, name)` and `HashMap.get(params, key)` (an `Option`) instead of `.has` / `.get`. `Wikitext.getParam` is unchanged. The parser's scans now run on two internal cursor drivers rather than eight hand-written loops; parsing output is unchanged (#174).

## 0.6.0

### Minor Changes

- 16b1b19: `Wikitext.walk` now visits nodes in depth-first pre-order, as its doc comment always said: siblings in source order, and each node's children before its next sibling. It previously visited each fragment's siblings last to first and descended only after the whole fragment (`parse("{{A}} {{C}}")` walked `C` before `A`), and `findTemplates` inherited that order. `findTemplates` now returns templates in document order, the same order as `filter`. A caller that relied on the old reversed order must reverse the result itself.

### Patch Changes

- c986a1a: `Wikitext.parse` now takes linear time on a page of `{|`, `{{`, `{{{` or `[[` openers that close only at the very end of the page (#179). Each such opener used to make every enclosing one, up to the nesting limit, walk the rest of the page again before failing, so a 32 kB edit of that shape took seconds to parse. The parser now remembers a fragment that ran to the end of its region without meeting its closing delimiter, a template or wikilink tail that failed, what a construct at the nesting limit parsed to, and where each nested table a table steps over ends, and it no longer parses the cells of a table that cannot close. The tree it builds is unchanged.

## 0.5.0

### Minor Changes

- 55cc6e6: **Breaking:** the `effect` peer dependency now requires `>=4.0.0`, up from `>=4.0.0-rc.118`. The `Wikitext` parser is now written with `@thomasfosterau/effect-parse`, whose own `effect` peer is `^4.0.0`, so an `effect` 4.0.0 prerelease no longer satisfies this package. Upgrade `effect` to 4.0.0 or later.
- 93e70f3: `engines.node` is now `>=22` (was `^20.19.0 || >=22.12.0`), matching the rest of the `@thomasfosterau` library family. Node 20 reached end of life in April 2026.
- a2bfc51: **Breaking:** `Core.normaliseTitle` and `Core.requireTitle` now reject a title containing `<`, `>`, `[`, `]`, `{` or `}`, which MediaWiki's default `$wgLegalTitleChars` never allows. Every title-taking function (`Action.getWikitext`, `Action.getPageMetadata`, `Action.parsePage`, `Rest.getPageMetadata`, `Rest.getParsedHtml`, `Commons.getFileInfo`) fails with `InvalidRequest` before sending a request, where the Action readers used to return `null` after one and the Rest readers failed with `RequestFailed`; `Commons.filePathUrl` returns `null`.
- 6e95a93: **Breaking:** `Core.withMaxlagRetry` (and so every `WikimediaClient` request) no longer retries sooner than the server asks. When a `429`, `503` or `maxlag` response's `Retry-After` is longer than `RetryOptions.maxDelaySeconds`, the request fails with `RateLimited` straight away, with no wait and no retry; before, it slept `maxDelaySeconds` and retried early. A `Retry-After` within the cap is still waited out in full and retried. Callers who relied on a capped wait now see `RateLimited`: raise `maxDelaySeconds` to wait longer.
- 0dd29a0: **Breaking:** `Sparql.query` now returns an `ASK` query's answer. `SparqlResults` gains `boolean: boolean | null`, the response's top-level `boolean` for an `ASK` and `null` for any other query; before, an `ASK` gave empty `vars` and `bindings` whatever the answer. Code that builds a `SparqlResults` must set the new field. Also, `UnknownTerm.type` is now cut at 200 UTF-16 code units, like every other string `normaliseTerm` copies.
- 7c2669c: **Breaking:** a table caption written after a row or cell now round-trips: `Wikitext.serialize(Wikitext.parse(s)) === s` holds for `{|\n|a\n|+cap\n|b\n|}`, which used to move the caption to the top. `TableCaption` gains `row`, the index in `Table.rows` of the row it precedes, and `serialize` writes each caption there. A caption ends the row it interrupts (as an HTML parser closes the row at the `<caption>` MediaWiki emits), so cells after it open a new implicit row, and row and caption spans no longer overlap. Code that builds `TableCaption` nodes must set `row`.
- 0a75ceb: **Breaking:** a table cell or caption whose opening line has a `-{` (LanguageConverter markup, common on zh, sr and kk wikis) before its first `|` no longer splits at that `|` into attributes and content: as in MediaWiki, `attrs` is `undefined` and the whole text is content, just as for a `[[`. So `| -{ a|b }- || c` now has a first cell with content `-{ a|b }-`, where it used to have `attrs: " -{ a"`.
- 7aaeee8: **Breaking:** `Wikitext.parse` now resolves bold and italic as MediaWiki's `doQuotes` does. A line with an odd number of `'''` runs reinterprets one as a literal apostrophe plus `''` only when its italic count is odd too (`'''''` counts as one of each); `The '''bold` now stays bold. Which `'''` is picked also matches MediaWiki: the line start counts as a longer word rather than a space, and the apostrophe a run of four sheds counts as text before the run. `Formatting.mode` and `Formatting.leadingLiterals` change for such lines; `serialize` output does not.
- f2ec302: **Breaking:** `Wikitext.parse` now splits table header and caption lines as MediaWiki does. A header line (`!`) splits on `||` as well as `!!`, so `! a || b` is two header cells (it used to be one cell whose attributes were `a`); a data line still splits on `||` only. A caption line (`|+`) splits on `||` into one `TableCaption` per piece, as MediaWiki emits a `<caption>` per piece. `TableCell` gains `marker` (the `!`, `|`, `!!` or `||` written, which `serialize` now writes back) and `TableCaption` gains `inline` (whether it opened with `||`); code that builds these nodes must set them.

### Patch Changes

- 88089e1: `Action.parsePage` now requests `prop=tocdata|links|categories|templates` and reads its section outline from `parse.tocdata.sections`. MediaWiki 1.46 deprecated `prop=sections` (T319141), so every call drew a deprecation warning, and `ParsedPage.sections` would have gone empty once `sections` is removed. `ParsedPage` is unchanged. If you stub `action=parse` by URL or body, send `tocdata` (Parsoid's `SectionMetadata` JSON: `hLevel`, `line`, `anchor`, …) instead of `sections`.
- f8b87a3: A decompression stage (`Dumps.fromFile` with a decompressor, `Dumps.decompressWith`, `Dumps.gunzip`) that emits `error` after its output has ended, once the stream has already completed, no longer crashes the process with an uncaught exception. Errors while the stream is read still fail it with `SourceError`.
- 5fdf928: `Dumps.tokenizeXml` names its return type, the new exported `Dumps.XmlTokenization` (same shape). `Dumps.NodeReadableLike.destroy()`, `NodeDuplexLike.write()` and `NodeDuplexLike.end()` are typed as returning `void` rather than `unknown`; every Node stream still fits.
- 891e599: `Dumps.pageRecords` and `Dumps.incrementalRecords` now read a multi-slot revision's `model`, `format` and `text` from its main slot. Export schema 0.11 puts every other slot (such as Commons' `mediainfo`) in a `<content>` element, whose fields used to overwrite the main slot's; they are now skipped, and their text no longer counts towards the field cap. The cap's error `detail` now names its unit, `"revision field exceeds the 16777216-code-unit cap"` (it was `"…-byte cap"`): the cap counts UTF-16 code units of the still-escaped text, not bytes.
- bcda9ce: The `Dumps` namespace docs now say a `Decompressor` may return a classic duplex stream (such as `unbzip2-stream`'s) as well as a Node `Duplex` or `Transform`, and point to the bzip2 recipe in the `Decompressor` docs.
- 3ab3843: The `Dumps` decompressor check now says exactly what it enforces. A `Decompressor` that returns a stream already destroyed or ended fails with `SourceError`, as before, but the message now reads "the decompressor must return a Node stream (a Duplex, a Transform or a classic duplex stream) that is neither destroyed nor ended, not a plain object" (it promised a "fresh" stream). The `Decompressor` and `NodeDuplexLike` docs note that a stage shared by two streams at once isn't detected.
- ddf11f6: `Rest.getPageMetadata` and `Rest.getRevisionMetadata` now call MediaWiki's metadata-only endpoints, `GET /w/rest.php/v1/page/{title}/bare` and `GET /w/rest.php/v1/revision/{id}/bare`, instead of `/page/{title}` and `/revision/{id}`, which also send the full wikitext the functions discarded. Results are unchanged and responses are much smaller. If you stub these calls by URL, add `/bare` to the paths.
- f25028e: `Dumps.SourceError.description` is now documented: a reason code (`dumps/source-read-failed` or `dumps/http-range-failed`), a colon, then the underlying error's message. Every public property now carries a doc comment, and the docs gate requires one on new ones.
- b807929: `Wikidata.decodeEntity` no longer throws on an entity whose nested containers are the wrong kind (a `null` statement, mainsnak, reference, sitelink or alias list, a statement list or badges that are a number, and so on). It keeps a best-effort item, dropping the unusable entries, so one such line in a dump is no longer a defect that ends a `Dumps.entityRecords` stream. A `__proto__` key in labels, descriptions, aliases or sitelinks is now dropped instead of replacing the map's prototype (and no longer counts towards `MAX_SITELINKS`), and `Dumps.hasSitelink` counts only an item's own sitelinks, so `hasSitelink(item, "toString")` is `false`.
- af5512d: `Wikitext.parse` is now written with the [`@thomasfosterau/effect-parse`](https://www.npmjs.com/package/@thomasfosterau/effect-parse) parser combinators, in place of a hand-rolled scanner, and the package gains it as a runtime dependency. `parse` returns the same `Document` as before: it is still a plain synchronous function that never throws, and `serialize(parse(s)) === s` still holds. A differential test of the two parsers over the test fixtures and 600,000 generated inputs found no difference in the trees they return.

  Two costs come with it. Parsing a typical article takes about twice as long as before (about 4.5 ms against 2 ms for a 90,000-character article). Among the adversarial table inputs the tests time, a cell holding a long run of `{` then `}` now parses about 15 times faster, and one holding `[[{{` runs closed only by `}}` about a third slower. And a bundle that imports `Wikitext` but no other namespace grows from about 41 KB to about 153 KB minified (17 KB to 55 KB gzipped): it now includes effect-parse, with its parser compiler, and the parts of `effect` that effect-parse uses.

- 0ef7aae: `Wikitext.parse` no longer takes quadratic time on a page of unclosed openers: an unclosed `<!--` or extension tag (such as `<ref>`) in every table cell, a run of unclosed `<ref>` lines, or a run of `{|`, `{{` or `[[` lines with no `|}`, `}}` or `]]` after them. Each close search is remembered for the rest of the parse, and a table, template, argument or wikilink with no possible close fails at once. A 40,000-character page of `{|` and `{{` lines that took seconds now parses in milliseconds. The parse result is unchanged.

## 0.4.0

### Minor Changes

- 34dee64: Send `origin=*` on every Action API (`/w/api.php`) request, so a browser page on another origin can read the response. Without an `origin` parameter MediaWiki sends no CORS headers on the Action API. This changes the query string of every `Action`, `Commons`, `Wikidata` and `Reconciliation` request, and makes them anonymous: MediaWiki answers as a logged-out user and ignores session cookies (as an on-wiki gadget would send) and any `Authorization` header added through `HttpClient.mapRequest`. `Rest` and `Sparql` requests are unchanged. An `origin` passed in `Core.WikimediaRequest.params` is sent in place of `*`.
- 30281f4: Send an `Api-User-Agent` header, with the same value as `User-Agent`, on every `Core.WikimediaClient` request, so every `Action`, `Rest`, `Commons`, `Wikidata`, `Sparql` and `Reconciliation` request carries it. Chromium-based browsers silently drop a `User-Agent` set on `fetch`, so until now a browser caller's `Core.UserAgent` never reached Wikimedia. Wikimedia's API etiquette asks browser clients to send `Api-User-Agent` instead, and browsers send it as given.

  In a browser this changes CORS behaviour: `Api-User-Agent` isn't a CORS-safelisted header, so cross-origin requests that Chromium sent as simple requests (`Rest` and `Sparql` GETs, and Action API GETs with `origin=*`) now get an `OPTIONS` preflight first. The Action API (with `origin=*`) and the REST API allow the header in their preflight responses, and WDQS's nginx config lists it too, though no live WDQS preflight has been checked. `Dumps.fromHttpRange` is unchanged and sends `User-Agent` only.

- 8ccb107: **Breaking:** `Reconciliation.normaliseCommonsImage` now returns `{ filename, iri }`, the same field names as `Reconciliation.ImageFact`, instead of `{ externalId, externalIri }`. The values are unchanged and no alias is kept for the old names.

  To migrate, rename the fields you read from the result: `externalId` → `filename` and `externalIri` → `iri`.

- 91ec393: Make the `User-Agent` configurable, with a neutral default. The new `Core.UserAgent` reference sets the header every `Core.WikimediaClient` request and every `Dumps.fromHttpRange` request sends, and `Dumps.FromHttpRangeOptions` gains a `userAgent` option that overrides it for one download. `Core.USER_AGENT`, the default, changes from `effect-wikimedia/0.0.0 (+https://github.com/thomasfosterau/website; mailto:me@thomasfoster.au)` to `effect-wikimedia (+https://www.npmjs.com/package/@thomasfosterau/effect-wikimedia)`: it names this package, not the package author, and drops the stale version. Wikimedia's User-Agent policy asks each caller to identify itself, so set your own, with your contact details: `Core.wikimediaLayer.pipe(Layer.provideMerge(Layer.succeed(Core.UserAgent, "my-bot/1.2 (bot@example.org)")))`.
- 0f05412: `Reconciliation.DateFact` has a `calendar` field: `"gregorian"` when the claim's Wikibase calendar model is proleptic Gregorian (`Q1985727`), `"julian"` when it is proleptic Julian (`Q1985786`), and `null` when the claim has no calendar model or names another one. Read `time` with `calendar`: a Julian date, common before 1582, is not the same day as the Gregorian date with the same digits. `WikidataLookup.enrich` sets it from each date claim's `calendarmodel` and accepts the `http` and `https` entity IRIs.

  `DateFact` first ships in this release, so no released version needs migrating. `calendar` is required: code that builds `DateFact` values itself, such as test fixtures, must set it (`null` for an unknown calendar), and a stored `Date` fact without it no longer decodes through `Reconciliation.WikidataFact` or `Reconciliation.DateFact`.

- 635ba6a: `Reconciliation.EXTERNAL_ID_AUTHORITIES` now checks each identifier against its authority's format before building the IRI, and percent-encodes it into a single path segment. Before, a value such as a P214 (VIAF) claim of `../../x` built `https://viaf.org/viaf/../../x`, which resolves to `https://viaf.org/x`. Each entry's `iri` now returns `string | null` (typed by the new `Reconciliation.ExternalIdAuthority`): it returns `null` for a value outside the authority's identifier format (VIAF, ISNI, ORCID, LCCN, GND, BnF; each at least as permissive as the property's Wikidata format constraint, with LCCN in the Library of Congress's normalised form), and `WikidataLookup.enrich` emits no `sameAs` fact for such a value. ISNI values in Wikidata's spaced form (`0000 0001 2103 2683`) now build the compact IRI `https://isni.org/isni/0000000121032683` instead of an IRI containing spaces.
- cb34135: `Action.getPageMetadata` (and `Action.normalisePageMetadata`) now return `null` for a title the Action API reports as `invalid`, such as `Foo<Bar`, and for a `Special:` or `Media:` title. Both used to return a `PageMetadata` with a `null` `pageId` and every other field except `title` `null`, because MediaWiki doesn't flag either entry `missing`. `getWikitext` and `parsePage` already return `null` for these titles. `PageMetadataResponse`'s page entries gain optional `invalid` and `special` fields. The `getPageMetadata` doc comment now states its error channel.
- 9db692e: **Breaking:** `Reconciliation.MAX_TEXT_FIELD_LENGTH` is renamed `Reconciliation.MAX_CANDIDATE_TEXT_LENGTH`, and `Reconciliation.sanitiseText` is renamed `Reconciliation.sanitiseCandidateText`, so they no longer share names with `Core.MAX_TEXT_FIELD_LENGTH` and `Core.sanitiseText`. Their behaviour is unchanged: the candidate bound is still 2000 code units, against Core's 4000, and the candidate sanitiser still collapses internal whitespace, which Core's does not (it only trims). The old names are removed with no deprecated aliases, so update any imports that use them.
- 68e1e61: `Wikitext.stripToText` now decodes every HTML5 named entity, as MediaWiki renders it: `&eacute;` becomes "é", `&copy;` becomes "©", `&AMP;` becomes "&", and `&NotEqualTilde;` becomes its two code points, U+2242 U+0338. Before, it decoded only `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`, `&ndash;`, `&mdash;`, `&hellip;`, `&times;` and `&deg;`, and kept every other named entity as written. MediaWiki's two aliases for `&rlm;`, spelt in Hebrew (`&רלמ;`) and in Arabic (`&رلم;`), now decode to U+200F as well. As in MediaWiki, names are case-sensitive and need their `;`, so `&Amp;` and `&eacute` (with no `;`) still stay as written.

  `Wikitext.parse` now reads a named entity whose name has non-ASCII characters, such as `&רלמ;`, as one `HtmlEntity` node, as MediaWiki does. Before, it read it as text. `Wikitext.serialize` and the template helpers give the same output as before, and so does `stripToText` for any such name other than the two `&rlm;` aliases above, but code that walks the AST (`walk`, `filter`) now sees the split. For example, French typography puts a no-break space (U+00A0) before `;`, so `AT&T ; Verizon` (with U+00A0 between `T` and `;`) now parses as text, an `HtmlEntity` for `&T ;`, then text.

  The entity table adds about 24 KB minified (about 12 KB gzipped) to a bundle that imports `Wikitext`. A bundle that imports only other namespaces does not include it.

  The package now also ships `THIRD_PARTY_NOTICES.md`, with the full license texts for the entity table: the HTML Standard's (BSD 3-Clause, as incorporated into source code) and `character-entities`' (MIT).

- 12a064b: The published declarations no longer import `node:stream`, so a browser or Worker project that type-checks them (`skipLibCheck: false`) no longer needs `@types/node`. The `Dumps` byte-source signatures now use two new structural types in place of Node's stream classes: `Dumps.fromNodeReadable` takes `() => Dumps.NodeReadableLike`, and `Dumps.Decompressor` is `() => Dumps.NodeDuplexLike`. Node streams such as `fs.createReadStream(...)`, `Readable.from(...)`, `zlib.createGunzip()` and any `Transform` still fit both, so code that passes them compiles unchanged. Code that uses what a `Decompressor` returns, such as `Dumps.gunzipTransform()`, now gets a `NodeDuplexLike` rather than a Node `Duplex`; cast it back to `Duplex` to call other stream methods on it.

  Because the structural type also admits plain objects, a `Decompressor` that returns a value `node:stream` doesn't recognise as a stream now fails `Dumps.fromFile` / `Dumps.decompressWith` with a `SourceError` instead of hanging (pass a real Node stream: the check is a heuristic, and a plain object with boolean `readable` / `writable` still hangs), and `Dumps.fromNodeReadable` fails with a `SourceError` when its `evaluate` throws rather than dying with a defect. Streams built from real Node streams behave as before.

- 9975ff7: `Wikitext.parse` no longer splits a table cell or caption inside a template, argument, wikilink, closed comment or extension tag (#132). Until now the cell structure was found by plain text search, so `| {{flag|France}}` parsed with `attrs: " {{flag"` and the plain text `France}}`, with no `Template` node, and `findTemplates`, `getParam`, `walk` and `stripToText` all missed the template. The same search split `| a || {{flagicon|FRA}}` and `| Paris<ref>{{cite web|url=x}}</ref>` at the template's pipe, read `| {{x||y}}` as two cells, and read each `|a=b` line of a multi-line `{{Infobox …}}` in a cell as a new cell. Now a `|` inside one of those constructs never splits attributes from content, a `||` or `!!` inside one never separates cells, and a line break inside one never starts a table line. So the template stays whole in the cell's `content`, and `attrs` holds only the text before a `|` outside them.

  This changes the tree for common tables: `TableCell.attrs` and `TableCaption.attrs` are now `undefined` for cells like the ones above, and a cell or row that held a multi-line template is now one cell or row. `serialize(parse(x)) === x` still holds, except for a caption after a row (#131), which more inputs now reach because more tables are recognised. A construct that spans a `|}` line now carries the table past it, and when no later `|}` follows there is no table. A bracket that never closes, or an unclosed `<!--`, is still ordinary text, so a stray `{{` in a cell doesn't hide the rest of the table. `[[` keeps its guard: a wikilink before the first `|` outside those constructs still means the cell has no attributes, and now a `||` inside a wikilink doesn't split the cell either.

- 29073da: `Reconciliation.WikidataFact` is now a union tagged by fact kind, built from `Schema` tagged structs, and drops the `mappingKind` and `notes` fields, which came from the website's mapping table. `WikidataLookup.enrich` returns, in order, one `Item` fact for the confirmed QID, then `Identifier`, `Date` and `Image` facts. `Reconciliation.WikidataFact` is also a schema with `match`, `guards` and `isAnyOf`, and each variant is exported as a schema and a type: `ItemFact`, `IdentifierFact`, `DateFact` and `ImageFact`.

  To migrate, branch on `_tag` instead of `authority` and `notes`:

  - QID self-link (`authority: "wikidata"`, `mappingKind: "exact"`): now `{ _tag: "Item", qid, iri }`, where `qid` was `externalId` and `iri` was `externalIri`.
  - `sameAs` identifier (`mappingKind: "exact"`): now `{ _tag: "Identifier", property, authority, value, iri }`, where `value` was `externalId`, `iri` was `externalIri`, and `property` (e.g. `"P214"`) is new.
  - Date (`notes` such as `"date of birth"`): now `{ _tag: "Date", property, label, time, precision, calendar }`, where `time` was `externalId`, `label` was `notes`, and `property` replaces `externalIri` (`wikidataEntityIri(property)` rebuilds the old value). `precision` is new: Wikibase's 0–14 precision code (9 = year, 11 = day), or `null`. `calendar` is new: `"gregorian"`, `"julian"` or `null`.
  - Image (`authority: "wikimedia-commons"`, `notes: "image"`): now `{ _tag: "Image", property, filename, iri }`, where `filename` was `externalId` and `iri` was `externalIri`. `filename` is the claim's own spelling: Wikibase `commonsMedia` values carry no `File:` prefix, and none is stripped.

- c4452bb: `Reconciliation.WikidataLookup` is now keyed `"effect-wikimedia/WikidataLookup"`, in the package's namespace like `Core.WikimediaClient` (`"effect-wikimedia/Client"`), instead of the app-style `"@app/WikidataLookup"` it was ported with. Code that uses the `WikidataLookup` class is unaffected; code that provides or reads the service by the raw key string must switch to the new key.

### Patch Changes

- 8ff70a0: `Core` no longer adds `origin=*` to an Action API request whose `params` already carry `crossorigin`, MediaWiki's authenticated-CORS mode. MediaWiki rejects a request that has both parameters with HTTP 403. The Action API path is now matched after URL normalisation, so a spelling like `/w/./api.php` also gets `origin=*`. The `WikimediaRequest` docs cover both, and the README now documents `crossorigin` on hand-built requests.
- be87f93: Document every `Action` property.

  - **Result interfaces.** The properties of `WikitextResult`, `PageMetadata`, `SearchResult`, `ParsedSection` and `ParsedPage` now say where each field comes from in the Action API response and when it is `null`. They also give its units and its form:
    - `PageMetadata.length` is in UTF-8 bytes.
    - `timestamp` and `touched` are ISO 8601 UTC strings, passed through unvalidated.
    - Titles are in prefixed display form, with spaces.
    - `ParsedPage.categories` are in database form, without the `Category:` prefix.
  - **HTML fields.** `SearchResult.snippet` and `ParsedSection.title` are documented as HTML that is not sanitised: escape or sanitise them before rendering. The `Action` module comment says so too.
  - **`PageMetadata.pageId`** notes that a title the API reports as `invalid` or `special` gets a result with a `null` page ID, not `null`.
  - **`WikitextResult`.** Its summary no longer says it can hold a requested (non-current) revision.
  - **Raw response schemas.** `WikitextResponse`, `PageMetadataResponse`, `SearchResponse` and `ParseResponse` stay in the docs, because the exported `normalise*` functions take them. Their fields now have short comments, and each schema's comment points to the typed result its normaliser builds.

  Doc comments only; no runtime or type change, and nothing is hidden from the docs.

- 82adb77: `Dumps.fromFile` and `Dumps.decompressWith` now accept a classic (pre-streams2) Node stream as the decompressor, such as the one `unbzip2-stream` returns, so Wikidata's `.json.bz2` dumps stream through `{ decompressor: () => unbzip2() }`. Such a stream emits `end` and `close` but never `finish`, and `stream.compose` failed it with a `SourceError` "Premature close"; it is now adapted into a `Duplex` first. A `Duplex` or `Transform` passes through unchanged. The `Decompressor` docs and the README show the bzip2 recipe.
- 4f3ce48: Document every `Core` property. The error fields now have doc comments: `InvalidRequest.kind` lists the kinds this package uses (`"host"`, `"title"`, `"filename"`, `"revisionId"`, `"entityId"`, `"query"`, `"language"`, `"type"`, `"queryLength"`, `"missingLimit"`), and `InvalidRequest.value` is the input as passed (a `"filename"` with any `File:` prefix removed; for `"queryLength"` and `"missingLimit"`, the query's length or its first 120 code units). `RequestFailed.description` is a log message whose three forms are listed. `RateLimited.retryAfterSeconds` is in seconds, from `Retry-After` or `DEFAULT_MAXLAG_SECONDS`, and uncapped. `RetryOptions` now gives its units and defaults, with the retry budget applying per request. Two class summaries were corrected: `InvalidRequest` also covers bad ids, queries and options, and `RateLimited` covers a `429` or `503` with or without `Retry-After`. No type is hidden from the docs, since `Core` exposes no raw response schema.
- ba6f7e4: Docs: the `Dumps.decodeEntityLine` doc comment now lists its `dumps/not-an-entity` cases as examples rather than a complete list, and names the one it left out: an object Wikibase flagged `missing`, which `Wikidata.decodeEntity` rejects even when its id is valid. Behaviour is unchanged.
- 644639c: `Dumps.decodeEntityLine` (and so `Dumps.entityRecords`) now reports a dump line whose body is the JSON literal `null` (`null,`) as `dumps/not-an-entity`, like any other valid JSON that is not an entity object (`42`, `"x"`, `[]`). Before, it reported `dumps/invalid-json`, because the internal parse step returned `null` both for a parse failure and for a body that parsed to `null`. A line that is not valid JSON is still `dumps/invalid-json`, and every other line decodes as before.
- 80187ee: Fix a crash in `Dumps.decompressWith`. When the upstream source had already failed and the stage was rejected (it isn't a Node stream), cancelling the errored web stream produced an unhandled promise rejection, which crashes a Node process. The rejection is now swallowed. The stream fails with the `SourceError` for the rejected stage, and the upstream's own error is not reported.
- f0c9bb6: `Dumps.decompressWith` (and so `Dumps.gunzip`) no longer leaks its upstream source when the stream is interrupted just before the decompression stage is opened. Before, the source (an HTTP body from `Dumps.fromHttpRange`, a file) had already been started, nothing stopped it, and it stayed open; an HTTP body kept its connection. It now starts in the same uninterruptible step that opens the stage, so stream teardown stops it.

  `Dumps.fromFile` on a compressed file, `Dumps.gunzip` / `Dumps.decompressWith`, and `Dumps.fromNodeReadable` over a `stream.compose` chain also no longer crash the process when the stream is torn down before it is first read. Destroying their decompression chain at that point emitted an `AbortError` that nothing listened for, which Node throws as an uncaught exception. The teardown now drops that error.

- 50dcf44: `Dumps.decompressWith` no longer leaves its upstream source open when the `Decompressor` returns a value that isn't a Node stream: the stream still fails with a `SourceError`, and the source (an HTTP range download, a file) is now cancelled and closed. `Dumps.fromFile` likewise destroys the decompressor it created when opening the file throws. The `Dumps.NodeDuplexLike` and `Dumps.Decompressor` docs now say what the runtime check covers: a value that `node:stream` doesn't recognise as a stream fails with a `SourceError`; pass a real Node stream.
- 7136ee3: `Dumps.decompressWith` and `Dumps.fromFile` no longer leak when the `Decompressor` returns a stream that is already used. A stage already destroyed, or one whose input had ended, failed the stream with a `SourceError` but left the upstream source (an HTTP range download, a file) open, or, in `fromFile`, the file descriptor. A stage whose output had already ended made `decompressWith` hang and `fromFile` succeed with no bytes. Such a stage now fails the stream with a `SourceError` before anything is opened. If Node's `stream.compose` rejects a stage anyway, the source or file it was given is now closed. The `Dumps.NodeDuplexLike` and `Dumps.Decompressor` docs now say the stage must be a new Node stream each time.
- f301cce: Fix doc-comment links that pointed at nothing: module-path links such as `{@link "./core".WikimediaRequest}` (including those in the `Dumps` overview, `Dumps.onlyEntities`, `Reconciliation.WikidataLookup`, and the module comments of the entity-dump and XML-dump pipelines and of the Node dump sources), links to helpers the package doesn't export (such as the branches named on `Reconciliation.normaliseFacts`), and a stale `labelText` reference on `Wikitext.ExternalLink` (now `stripToText`). Document `Core.WikimediaClient`'s `getJson` and `getText`, including their error channel. The namespace module comments end in a bare `@module`, so generated docs name each namespace as the barrel exports it (`Core`, not `core`). Doc comments only; no runtime or type change.
- e3c77f9: Document the `Dumps` record properties. Each field of `EntityHit`, `DumpLineError`, `PageRef`, `Contributor`, `Revision`, `PageRevisionHit`, `PageRevisionError` and `XmlToken`, and of `tokenizeXml`'s result, now has a doc comment saying what it holds, when it is `null`, and how it is bounded. Line numbers count every line of the decompressed dump, framing and blank lines included. A `DumpLineError`'s `raw` is cut to 500 UTF-16 code units. The XML reader's short fields are trimmed and cut to 4,096 UTF-16 code units, numeric fields are `null` unless they are a non-negative decimal integer of at most 18 digits and no larger than `Number.MAX_SAFE_INTEGER`, and `Revision.text` is neither trimmed nor cut. Three existing comments are corrected. `DumpLineError` no longer says a bad line never fails the stream: a line with a malformed nested container can still end it as a defect (#147). `PageRevisionError` now lists every case that produces it, including a stray `</revision>`. The entities module comment and `EntityHit.item` no longer overclaim: #147 can end the stream, and only `Q`, `P` and `L` ids decode (a MediaInfo or EntitySchema line is `dumps/not-an-entity`). `Revision` no longer says its content is always wikitext. Two current limitations are documented rather than fixed: a multi-slot revision's `model`, `format` and `text` come from its last slot, not the main one (#154), and the 16,777,216 cap that the `detail` message calls bytes counts UTF-16 code units (#155). Nothing else changes.
- 7b5c7da: `Core.WikimediaClient` now honours the `Retry-After` header on the Action API's `maxlag` error body, as it already did on a `429` or `503`. MediaWiki sends `Retry-After` set to the larger of the request's `maxlag` parameter and 5 seconds; the client used to ignore it and retry after `Core.DEFAULT_MAXLAG_SECONDS` (5), sooner than asked whenever the request's `maxlagSeconds` was above 5. Callers with the default `maxlagSeconds` (5) were not affected. `RateLimited.retryAfterSeconds` for a `maxlag` body is now the header's value when it is a number of seconds, and still 5 when the header is absent or an HTTP date. Each wait stays capped by `RetryOptions.maxDelaySeconds` (30 by default). The doc comments on `Core.detectMaxlagSignal` and `Core.RateLimited`, which said the header is not sent, are corrected, and `Core.DEFAULT_MAXLAG_SECONDS` now says it is also the fallback wait.
- 3d0a6bf: The npm page now gives a working contact. `bugs` is the maintainer's email (`me@thomasfoster.au`) instead of the private GitHub repository's issue tracker, `homepage` is the npm package page instead of the private repository's README, and the README has a Contact section with the same email.
- b38151c: `Dumps.fromNodeReadable` (and so `Dumps.fromFile`, `Dumps.gunzip` and `Dumps.decompressWith`) no longer leaks the Readable when the stream is interrupted just after opening it. Opening the Readable and registering its teardown are now one uninterruptible step, so an interruption that arrives right after the `evaluate` callback returns destroys the Readable. Before, the stream completed as interrupted and the Readable (a file descriptor, an HTTP body, a decompressor) stayed open.
- fc6b9c1: The README no longer has links that 404 on the npm page. Its Development section names `AGENTS.md` and `docs/RELEASING.md` as files in the source repository instead of linking them (npm resolves relative links against the private repository, and neither file ships in the package), and its License section points at the `LICENSE` file shipped in the package.
- cb4d94d: Document every `Reconciliation` property. The error fields now have doc comments: `InvalidQuery.kind` says which input each value names (`"identifier"` also covers an `enrich` argument that isn't a QID), `InvalidQuery.value` is the input as the caller passed it, and `LookupFailed.description` is a log message carrying the underlying `Core` error's description or a sentence naming it. So do the `filename` and `iri` of `normaliseCommonsImage`'s result. No type is hidden from the docs, since `Reconciliation` exposes no raw response schema.
- 52b28ad: `Core.normaliseTitle` now rejects a title that contains a lone UTF-16 surrogate, which made `encodeURIComponent` throw `URIError`. `Rest`, `Action` and `Commons.getFileInfo` fail with `InvalidRequest` before any request (the `Rest` path builders previously died with a `URIError` defect, and `Action` sent the title with the surrogate replaced by U+FFFD), and `Commons.filePathUrl` and `Reconciliation.normaliseCommonsImage` return `null` instead of throwing. Valid surrogate pairs, such as emoji, are still accepted.
- 4f30063: Reject MediaWiki's relative-path titles (`.`, `..`, a leading `./` or `../`, a `/./` or `/../` anywhere, a trailing `/.` or `/..`) in `Core.normaliseTitle`. `new URL` removed `.` and `..` path segments, so `Rest.getPageMetadata(host, "..")` requested `/w/rest.php/v1/`, `Rest.getParsedHtml(host, ".")` requested `/w/rest.php/v1/page/html`, and `Commons.filePathUrl("..")` built `https://commons.wikimedia.org/wiki/`. `Rest`, `Action` and `Commons.getFileInfo` now fail with `InvalidRequest` before any request is sent; `Commons.filePathUrl` and `Reconciliation.normaliseCommonsImage` return `null`. MediaWiki already rejects these titles, so a valid title is never affected; titles that merely contain dots (`Mr. Smith`, `A.B`, `...`) are still accepted.
- 10b2ad4: Document every `Rest` property. Each field of `PageMetadata` and `RevisionMetadata`, and of the lenient `PageMetadataResponse` and `RevisionMetadataResponse` schemas, now has a doc comment. Each says what the field holds and when it is `null`: `key` is the title in URL form with underscores and `title` the display form with spaces, timestamps are MediaWiki's ISO 8601 UTC strings passed through unparsed, `size` is in bytes, `pageTitle` is the page's current title (after any move), and `licenseUrl` is the wiki's site-wide content license rather than one specific to the page or revision. No type is hidden from the docs: the two response schemas are the parameter types of the exported `normalisePageMetadata` and `normaliseRevisionMetadata`, so a consumer can type against them. Nothing else changes; the comments on the schema fields also appear in the built JavaScript.
- 51e7428: Document every `Sparql` property. Each field of `UriTerm`, `LiteralTerm`, `BlankNodeTerm` and `UnknownTerm`, and of the lenient `SparqlResultsResponse` schema, now has a doc comment saying what it holds, when it is `null` or `""`, and how it is bounded: a term's `value` is cut at 10,000 UTF-16 code units, a literal's `datatype` at 2,000 and its `language` at 40, and none is trimmed or validated. `LiteralTerm.value` is the lexical form, never parsed into a number or a date. `SparqlResultsResponse` stays in the docs, because the exported `normaliseResults` takes it; its comment now says which malformed responses fail the decode (reported as `RequestFailed`) and points to the typed `SparqlResults`. `SparqlResults.vars` now says that entries that are not strings are dropped and each is cut at 200 UTF-16 code units. Two existing comments are corrected: `LiteralKind` and `literalKind` now say that `xsd:date`, like `xsd:dateTime`, maps to `"time"`. The `LiteralTerm` summary no longer calls `language` a BCP 47 tag, since nothing checks that it is one, and `QueryOptions.allowUnbounded` no longer suggests an `ASK` query. Two current limitations are documented rather than fixed: an `ASK` query's `boolean` answer is not read, so `query` returns empty `vars` and `bindings` for it (#149), and `UnknownTerm.type` is not length-capped (#150). Nothing else changes; the comments on the schema fields also appear in the built JavaScript.
- 2372143: `Dumps.fromNodeReadable` (and so `Dumps.fromFile`, `Dumps.gunzip` and `Dumps.decompressWith`) now tears down a stalled source: interrupting the stream while the Readable is waiting for data destroys the Readable and completes once the Readable's own `destroy()` does, without waiting for that data. Before, the interruption hung and the Readable (a file descriptor, an HTTP body, a decompressor) was never released. The wait for `destroy()` to finish is bounded at one second: a source whose `destroy()` never emits `close` (a `Dumps.fromFile` read of a FIFO whose writer is open but idle, or a Readable built with `emitClose: false`) no longer holds the interruption up for more than a second, though the interruption may then complete before that source has released what it holds (a FIFO read keeps its file descriptor until the writer writes or closes).
- 380fa79: `Wikitext.stripToText` no longer replaces `&constructor;`, `&toString;`, `&valueOf;` or `&hasOwnProperty;` with the source of a built-in function, such as `function Object() { [native code] }`. Like any other unknown named entity, each is now kept as written.

  A numeric character reference that MediaWiki renders as literal text now also stays as written, so the result shows what a reader sees. This covers NUL, the C0 and C1 control characters other than tab and newline, carriage return, a surrogate, U+FFFE and U+FFFF. Before, `stripToText` decoded these references. A lone surrogate made the result malformed UTF-16, so `encodeURIComponent` threw `URIError`, and two surrogate references such as `&#55357;&#56832;` were joined into one character. A reference past U+10FFFF already stayed as written. A hand-built `HtmlEntity` whose `raw` is not a whole decimal or hex reference, such as `&#x41g;`, now stays as written instead of decoding the leading digits (it was "A").

- 780acc5: Document that a lone UTF-16 surrogate in a `WikimediaRequest.params` value is sent as U+FFFD, because `URLSearchParams` replaces it. A title is different: `Core.normaliseTitle` rejects one.
- be238c4: Document how to set `Core.UserAgent` so both request paths see it. `WikimediaClient` reads it when its layer is built, and `Dumps.fromHttpRange` reads it from the program's context. Two forms reach both:

  - `Layer.provideMerge(Layer.succeed(Core.UserAgent, ua))` on the layer, which the README example now uses;
  - `Effect.provideService(Core.UserAgent, ua)` placed outside the `Effect.provide` that builds the layer.

  `Layer.provide` reaches the client only. A `provideService` inside `Effect.provide(layer)`, or applied per run on a `ManagedRuntime`, reaches the dump download only.

- f582bf4: Document every `Wikidata` property. Each field of the item model (`WikidataItem`, `Statement`, `Reference`, `Sitelink`, the `Snak` members and the `DataValue` members), of `SearchHit`, and of the lenient `WbGetEntitiesResponse` and `WbSearchResponse` schemas now has a doc comment. Each says what the field holds, when it is `null` or empty, and what Wikibase means by it: `TimeValue.precision` is Wikibase's 0–14 precision code (`9` year, `11` day), `GlobeCoordinateValue` latitude, longitude and precision are in degrees, a quantity's amount and bounds are decimal strings, and a `somevalue` snak is Wikibase's "unknown value" while a `novalue` snak asserts that there is none. No type is hidden from the docs: the two response schemas are the parameter types of the exported `normaliseEntities` and `normaliseSearch`, so a consumer can type against them. Nothing else changes; the comments on the schema fields also appear in the built JavaScript.
- 727c4e6: `Wikidata` now caps sitelinks, which its `MAX_LIST_ENTRIES` doc comment claimed but the code never did. An item keeps at most `MAX_SITELINKS` (2,000, a new export) sitelinks, and each sitelink keeps at most `MAX_LIST_ENTRIES` (500) badges. As with aliases and statements, the first usable entries in Wikibase's order are kept, and an entry dropped as unusable (a sitelink without a title, a badge that is not an item id) does not count towards the cap. This applies to `getEntities`, `normaliseEntities`, `normaliseItem`, `decodeEntity` and the `Dumps` entity pipeline. Wikibase allows one sitelink per wiki, and Wikimedia has fewer linkable wikis than 2,000, so no real item loses a sitelink; sitelinks get their own cap because a few meta items may link more than 500 wikis. The `MAX_LIST_ENTRIES` doc now lists exactly the lists it caps, and `WikidataItem.sitelinks` and `Sitelink.badges` name their caps.
- d0d481f: Document every `Wikitext` AST property. Each field of the node types (`Span`, `Document`, `Text`, `Comment`, `HtmlEntity`, `Formatting`, `Heading`, `Template`, `Argument`, `Param`, `Wikilink`, `ExternalLink`, `AutoLink`, `Tag`, `Table`, `TableCaption`, `TableRow`, `TableCell`) now has a doc comment. Each says what the field holds, when it is absent or empty, and how it maps to MediaWiki's reading of the wikitext. `Span` offsets are UTF-16 code units from the start of `Document.source`, with an exclusive end. Three interface comments were also corrected: a heading's `trailing` holds only spaces and tabs, an explicit `|-` row's `open` is at least its line break (`"\n"`), not `""`, and an ordinary wikilink's label is all its `segments` rejoined with `|`, not only the first.
- 908404a: `Dumps.decodeXmlEntities` no longer replaces `&constructor;`, `&toString;`, `&valueOf;` or `&hasOwnProperty;` with the source of a built-in function, such as `function Object() { [native code] }`. Like any other name outside XML's five predefined entities, each is now kept as written. `Dumps.pageRecords` and `Dumps.incrementalRecords` decode every captured field through it, so this also applies to their records.

  A character reference to a code point that XML 1.0 forbids now also stays as written, so a decoded reference never makes the result malformed UTF-16. This covers NUL, the C0 control characters other than tab, line feed and carriage return, a surrogate, U+FFFE and U+FFFF. Before, these references were decoded: a lone surrogate such as `&#xD800;` made the result malformed UTF-16, and two surrogate references such as `&#55357;&#56832;` were joined into one character. A reference past U+10FFFF already stayed as written. A reference that is not a whole decimal or hex number, such as `&#65a;`, now stays as written instead of decoding its leading digits (it was "A").

## 0.3.0

### Minor Changes

- 1fc2b7a: Raise the Effect floor to the shared library floor: requires `effect@>=4.0.0-rc.118`; import paths moved from `effect/unstable/*` to `effect/*`.

  `peerDependencies.effect` moves from `>=4.0.0-beta.104` to `>=4.0.0-rc.118`, and the package's own imports of `effect/unstable/http` now read `effect/http`. Consumers on any `beta` or earlier `rc` build must upgrade `effect` to `4.0.0-rc.118` or later before taking this release; the previous release's published output imports `effect/unstable/*`, which no longer exists in `rc.118`. No public API of this package changes.

- 5cb985c: Migrate off the removed `Schema.TaggedErrorClass` API to `Schema.TaggedError`, which was renamed in effect `4.0.0-beta.104`. `TaggedErrorClass` no longer exists at `beta.104` and later, so importing this package under a current `effect` version previously threw at module load.

  This is a breaking change: `peerDependencies.effect` moves from `^4.0.0-beta.102` to `>=4.0.0-beta.104`. Consumers pinned to `effect@<=4.0.0-beta.103` must upgrade `effect` before taking this release.

  This change was first published as 1.0.0 in error. That version is withdrawn, and the change ships here as 0.3.0, the next version after 0.2.0.

### Patch Changes

- 40df6e1: Rewrite the doc comments ported from the website app so they describe this package: module headers lead with their description, `@module` names match the source layout, and links to files that don't exist here are gone.
- d524895: Tested against effect 4.0.0; the peer floor is unchanged (`>=4.0.0-rc.118`). No source or public type changes.

## 0.2.0

### Minor Changes

- 15a9506: `Wikitext`: parse wikitables (`{| … |}`) into structured `Table`/`TableCaption`/`TableRow`/`TableCell` nodes, and recognise bare `http(s)://` URLs in running text as `AutoLink` nodes, closing both vocabulary deferrals from thomasfosterau/website#1287.

  - Tables: rows (`|-`), header (`!`/`!!`) and data (`|`/`||`) cells, captions (`|+`), and table/row/cell attributes, including MediaWiki's single-pipe attribute/content split and its `[[`-guard against misreading a wikilink's own pipe as the separator. Table recognition is block-level only (like headings), and nested tables are supported.
  - Bare URL autolinking matches MediaWiki's documented `makeFreeExternalLink` trailing-punctuation semantics (`,;.:!?`, plus a trailing `)` only when the URL contains no `(`), and never double-links a URL already inside `[url label]` bracketed syntax.

  Both are additive: parses of input without tables or bare URLs remain byte-identical.

## 0.1.0

### Minor Changes

- 447fe5d: Initial release.

  A strongly typed, Effect-idiomatic client family for Wikimedia properties, as one package with a namespace per surface on a single barrel:

  - `Core` — the shared `HttpClient` service, per-wiki host validation, the typed error family, and the polite-`User-Agent` / `maxlag` / retry-after etiquette every other module builds on.
  - `Action`, `Rest`, `Commons` — the Action API, the Core REST/Parsoid surface, and Commons file info / `Special:FilePath` URLs.
  - `Wikidata` — the typed item / claim model (branded `Q`/`P`/`L` ids, the full snak datavalue union) plus batched `wbgetentities` and `wbsearchentities`.
  - `Sparql` — the Wikidata Query Service client, with a LIMIT-enforcing helper.
  - `Wikitext` — a pure, dependency-free wikitext → typed AST parser, round-trip serializer, and query surface.
  - `Dumps` — Wikimedia dump processing as `Stream` pipelines, with Node-only byte sources and pluggable decompression.
  - `Reconciliation` — Match/Enrich against Wikidata: label and external-identifier lookup to candidate items, then fact enrichment for a confirmed QID.

  Importing one namespace never pulls another surface's code into a bundle; `tests/tree-shaking.test.ts` proves it with real `esbuild` builds.

  Extracted from `thomasfosterau/website`, where it had been in production use; its pre-extraction git history is preserved.
