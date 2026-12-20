# Requests: User-Agent, etiquette and CORS

Every `Action`, `Rest`, `Commons`, `Wikidata` and `Sparql` request goes through `Core.WikimediaClient`, which applies the UA policy, the `maxlag` etiquette and the Action API's `origin=*` (see [Anonymous requests](#anonymous-requests) below), and retries a `429`/`503`/in-body `maxlag` or `ratelimited` signal automatically. `Core.WikimediaClient.layerFetch` (also exported as `Core.wikimediaLayer`) is the production layer, over the platform `fetch`; `Core.WikimediaClient.layer` (`Core.wikimediaClientLayer`) takes any `HttpClient`. In tests, provide `Core.WikimediaClient.layerTest(routes)`, the real client answering from fixture responses keyed by URL substring, so nothing reaches the network.

## User-Agent

Wikimedia's [User-Agent policy](https://meta.wikimedia.org/wiki/User-Agent_policy) asks every caller to identify itself with contact details, so problem traffic can be raised with its owner rather than blocked. By default every request sets both the `User-Agent` and the `Api-User-Agent` header to `Core.USER_AGENT`, which names only this package (`effect-wikimedia (+https://www.npmjs.com/package/@thomasfosterau/effect-wikimedia)`). Set your own through the `Core.UserAgent` reference, which sets both headers; in Node both are sent verbatim:

```ts
import * as Layer from "effect/Layer";

const userAgent = "my-bot/1.2 (https://example.org/my-bot; bot@example.org) effect-wikimedia";

const program = Action.getWikitext("en.wikipedia.org", "Douglas Adams").pipe(
  Effect.provide(
    Core.wikimediaLayer.pipe(Layer.provideMerge(Layer.succeed(Core.UserAgent, userAgent))),
  ),
);
```

In a browser, the browser decides what happens to `User-Agent`. The Fetch standard lets a page set it, but Chromium-based browsers silently drop it and send their own. Wikimedia's [API etiquette](https://www.mediawiki.org/wiki/API:Etiquette#The_User-Agent_header) asks browser clients to send an `Api-User-Agent` header instead, and browsers send that one as given, so your value still reaches Wikimedia.

The cost is a CORS preflight. `Api-User-Agent` isn't a [CORS-safelisted request header](https://fetch.spec.whatwg.org/#cors-safelisted-request-header), so a browser sends an `OPTIONS` request before a cross-origin request, and Wikimedia's APIs set no `Access-Control-Max-Age`, so the browser caches each preflight for only about 5 seconds. The Action API with `origin=*` (see [Anonymous requests](#anonymous-requests) below) and the REST API allow the header in their preflight responses: both allow the headers in MediaWiki's [`$wgAllowedCorsHeaders`](https://github.com/wikimedia/mediawiki/blob/18d8c1070cde87412919f36e46a8197185534272/includes/MainConfigSchema.php#L12992-L13011), which lists `Api-User-Agent`. WDQS's [nginx config](https://github.com/wikimedia/operations-puppet/blob/1a24a2a3354c4a147ac712d1cfb01879b01611e3/modules/query_service/templates/nginx.erb#L253-L259) lists it too, though no live WDQS preflight has been checked. A browser that honours a script-set `User-Agent` preflights already, because that header isn't safelisted either.

`Dumps.fromHttpRange` sends `User-Agent` only: it's a Node download from the dump host, which serves files rather than an API.

`Core.WikimediaClient` reads the reference once, when its layer is built. `Dumps.fromHttpRange` reads it from the program's context when the stream runs, or takes a `userAgent` option that wins over it. Merging the reference into the layer with `Layer.provideMerge`, as above, reaches both (`Dumps.fromHttpRange` also needs an `HttpClient`, such as `FetchHttpClient.layer`, which `Core.wikimediaLayer` doesn't expose). So does `Effect.provideService(Core.UserAgent, userAgent)` placed outside the `Effect.provide` that builds the layer. `Layer.provide` reaches the client only. A `provideService` the layer build doesn't see reaches the dump download only: one applied inside `Effect.provide(Core.wikimediaLayer)`, or per run on a `ManagedRuntime` made from the layer.

An application that configures from its environment can read the value from `WIKIMEDIA_USER_AGENT` with `Core.userAgentFromConfig`, which keeps `Core.USER_AGENT` when the variable is unset: `Core.wikimediaLayer.pipe(Layer.provideMerge(Core.userAgentFromConfig))`.

## Retries and timeouts

A `429` or `503` response, or an Action API `maxlag` or `ratelimited` error body, fails as `Core.RateLimited` carrying the server's `Retry-After` in seconds (`Core.DEFAULT_MAXLAG_SECONDS` when the header is absent or a date). The client waits that long and tries again, at most `maxRetries` times; a wait longer than `maxDelaySeconds` fails at once instead, so no request goes out before the server allows it. The defaults (`Core.DEFAULT_RETRY_OPTIONS`) are 3 retries and 30 seconds. Change them for a program or one call with `Effect.provideService(Core.RetryPolicy, { maxRetries, maxDelaySeconds })`, or pass `retry` to a single surface function. The retry is a `Schedule` (`Core.maxlagSchedule`), so you can combine it with one of your own; each wait is logged at `Debug` level.

Each attempt (the request and reading its body) has a time limit, `Core.RequestTimeout`, 2 minutes by default. An attempt that runs over fails as `Core.RequestFailed` with a `TimeoutFailure` reason and isn't retried. Every other `RequestFailed` names its reason too: `HttpStatusFailure` (with the `status`), `TransportFailure`, `DecodeFailure` or `ApiErrorFailure`. Recover from one with `Effect.catchReason("RequestFailed", "HttpStatusFailure", …)`.

## Conditional requests and response cache

Response caching is opt-in. Without a `Core.WikimediaCache` layer, requests are unchanged. Provide `Core.WikimediaCache.layerMemory({ capacity })` alongside the client to cache anonymous GET responses that carry an `ETag` or `Last-Modified` header:

```ts
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Action, Core } from "@thomasfosterau/effect-wikimedia";

const page = Action.getWikitext("en.wikipedia.org", "Douglas Adams").pipe(
  Effect.provide(
    Layer.merge(Core.wikimediaLayer, Core.WikimediaCache.layerMemory({ capacity: 128 })),
  ),
);
```

A repeated request sends `If-None-Match` and/or `If-Modified-Since` from the cached response. A `304` answer replays the cached status, headers and body through the normal JSON or text decoder; a `200` answer replaces the cached response when it carries validators. Responses without either validator, Action API error bodies and bodies that fail schema decoding are not stored.

By default an entry is immediately stale, so every repeat revalidates. For calls made directly through `Core.WikimediaClient`, `WikimediaRequest` accepts:

- `cacheMaxAgeSeconds`: serve an entry without network while its age is below this limit, then revalidate it. The default is `0`.
- `cache: "revalidate"`: send validators and revalidate even within that limit.
- `cache: "no-store"`: bypass cache reads and writes and send no conditional headers.

Authenticated requests, including requests whose transformed outgoing headers carry `Authorization`, POSTs and streams never use the cache. Cache keys contain the host, path and sorted query parameters, and exclude the User-Agent and cache settings.

`Core.WikimediaCache.layerKeyValueStore` stores the same entries through Effect's `KeyValueStore`, so a file, Redis, browser or other persistent backend can survive restarts. Provide the `KeyValueStore` to that layer with `Layer.provide` or `Layer.provideMerge`. Entries use a package-specific key prefix; storage failures and malformed entries are treated as misses, and failed writes are ignored so the cache cannot prevent a network request.

## Action API errors and warnings

The Action API reports most failures as HTTP `200` with an `{ "error": { "code", "info" } }` body. Apart from `maxlag` and `ratelimited` (above), every such body fails as `Core.RequestFailed` with an `ApiErrorFailure` reason carrying the `code` and the trimmed, length-capped `info` (an `Option`): `readapidenied`, `badvalue`, `internal_api_error_DBQueryError`, Wikibase's `param-illegal` and so on. A surface function succeeds with `None` only where its endpoint uses an error code to say the page or entity doesn't exist: `missingtitle` / `invalidtitle` for `Action.parsePage` and `Action.getPageMetadata`, and `no-such-entity` for `Wikidata.getEntity` and `Wikidata.getEntities` (a batch Wikibase rejects that way is sent again one id at a time, so the other ids still resolve). `Core.absentOnApiError(codes)` does the same for your own `getJson` calls.

The `warnings` block of an Action API response, where MediaWiki announces deprecations, is logged at `Warning` level (`wikimedia: Action API warning`, annotated with the host, module and text), once per host, module and text for each client, and every attempt's span carries the warnings as `wikimedia.warnings`. A response leaf that doesn't decode is still dropped rather than failing the response, but each drop is logged at `Debug` level and counted in the `Core.lenientDrops` metric (`wikimedia_lenient_drops`), so a shape change upstream shows up.

Each attempt runs in a `WikimediaClient.attempt` span annotated with the host, path and response status, for a tracer you provide.

## Concurrent requests

Wikimedia's [API etiquette](https://www.mediawiki.org/wiki/API:Etiquette#Request_limit) asks clients to make requests in series rather than in parallel where they can. `Core.WikimediaClient` lets at most `Core.MaxConcurrentRequests` attempts (2 by default) be in flight to any one host at once, however many fibers your program fans out: a call over the limit waits for a free slot. Each host has its own limit, so calls to `en.wikipedia.org` don't wait on calls to `www.wikidata.org`. A request waiting out a `Retry-After` gives up its slot until it tries again, and time spent waiting for a slot doesn't count towards `Core.RequestTimeout`.

A rate-limit, `maxlag` or `ratelimited` answer pauses the whole host, not just the request that received it: until its `Retry-After` has passed, every request to that host waits before it is sent, whichever fiber it comes from. A request whose `maxDelaySeconds` is shorter than the pause left fails with `Core.RateLimited` at once, unsent. Other hosts carry on.

`Wikidata` reads through the Action API by default. Provide `Wikidata.layerRest` to read items and properties from the Wikibase REST API (`/w/rest.php/wikibase/v1`) instead: `Wikidata.getEntity` decodes the same `WikidataItem`, and a `404` is `None`. The REST layer sends no `maxlag`, and fails the reads it can't serve yet (lexemes, `getEntities`, `getLexemes`, `searchEntities`) with an `UnsupportedFailure` reason rather than falling back to the Action API.

Some lookups batch themselves: concurrent `Wikidata.getEntity` calls share `wbgetentities` requests of up to 50 ids, concurrent `Action.getWikibaseItem` calls share requests of up to 50 titles, and concurrent `Action.getLeadExtract` calls share requests of up to 20. Run them under `Effect.forEach(…, { concurrency })` to get the batching.

The client reads the limit once, when its layer is built, and each build has its own slots: build the layer once and share it. Lower the limit (raising it past the default isn't recommended) by providing the reference to the layer:

```ts
const client = Core.wikimediaLayer.pipe(
  Layer.provide(Layer.succeed(Core.MaxConcurrentRequests, 1)),
);
```

## Anonymous requests

Every Action API (`/w/api.php`) request carries `origin=*`, so a page on another origin can read the response: without an `origin` parameter MediaWiki sends no CORS headers on the Action API. `origin=*` is MediaWiki's anonymous mode, so `Action`, `Commons`, `Wikidata` and `Reconciliation` make anonymous requests. MediaWiki answers as a logged-out user whatever credentials arrive, which is all these read-only surfaces need, and their limits are already the anonymous ones. Two setups lose their credentials:

- an on-wiki gadget or user script on the same origin that relies on the user's session cookies;
- a caller that adds an `Authorization` header (an OAuth token, say) through `HttpClient.mapRequest`. Use an [authenticated request](#authenticated-requests) instead.

`Rest` and `Sparql` requests don't carry the parameter, because the REST API and WDQS already send CORS headers without it. A request you build yourself for `Core.WikimediaClient` keeps any `origin` you put in its `params`, sent instead of `*`. If its `params` carry `crossorigin`, it gets no `origin=*`. `crossorigin` is MediaWiki's authenticated-CORS mode, which needs an `Authorization` header; without one, MediaWiki rejects the request. MediaWiki also returns a 403 for a request that carries both `origin` and `crossorigin`, so don't put both in `params`.

## Authenticated requests

A request with `auth: "user"` is made as a user, with an OAuth 2 access token from the `Core.WikimediaAuth` service in context. Without one it fails with `Core.AuthFailed` (`"noCredentials"`) and sends nothing. Anonymous requests never read the service, so providing it changes nothing for `Action`, `Commons`, `Wikidata` or `Reconciliation`.

```ts
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Core } from "@thomasfosterau/effect-wikimedia";

// A fixed token, such as an owner-only consumer's.
const auth = Core.WikimediaAuth.layerStatic(Redacted.make(process.env.WIKI_TOKEN ?? ""));

// Or tokens from a refresh token, renewed a minute before they expire.
const oauth2 = Core.WikimediaAuth.layerOAuth2({
  host: "meta.wikimedia.org",
  clientId: "…",
  clientSecret: Redacted.make("…"),
  refreshToken: Redacted.make("…"),
}).pipe(Layer.provideMerge(Core.WikimediaClient.layerFetch));
```

An authenticated request sends `Authorization: Bearer <token>`. On the Action API it gets no `origin=*`; it carries `assert=user` (or `assert=bot`, with `{ assert: "bot" }`), so a session the wiki no longer recognises fails instead of acting as an anonymous user, and in a browser it carries `crossorigin`, MediaWiki's authenticated CORS mode (set `{ crossorigin }` to choose). If the wiki refuses the token (a `401`, or an Action API `assert…failed`, `notloggedin` or `mwoauth-invalid-authorization…` error), the client refreshes it once and repeats the request once. A second refusal, or a static token's first, is `Core.AuthFailed` (`"rejected"`); a refresh that fails is `"refreshFailed"`.

The library takes tokens; it doesn't run the authorization flow. The redirect to `rest.php/oauth2/authorize`, the code exchange and storing tokens stay with the application. Tokens are `Redacted`, and no error carries one: a failed authenticated or form request keeps only its error's message, never the request with its headers and body.

`Core.WikimediaClient.postForm` sends a POST with an `application/x-www-form-urlencoded` body and decodes the JSON answer like `getJson`. Its query string is built as a GET's would be, so form fields stay out of URLs and logs. It is retried only on a rate-limit answer (`maxlag`, `ratelimited`, `429`, `503`), which MediaWiki sends without performing the request; a transport failure or timeout is never retried, because a write may have happened.

## SPARQL queries

`Sparql.query` sends a query as the SPARQL 1.1 Protocol's [query operation](https://www.w3.org/TR/sparql11-protocol/#query-operation): a GET with the query in the URL while its percent-encoded form is at most `Sparql.MAX_GET_QUERY_LENGTH` (2,000) characters, and a POST with a URL-encoded body above that, since a long URL may be refused on its way to the server. Both give the same results. `method: "get"` or `"post"` forces one. A POST, like a GET, sends no `maxlag` and retries a `429` or `503` with `Retry-After`. It is not retried after a transport failure or a timeout.

`QueryOptions.host` reaches another SPARQL endpoint that serves the same protocol at `/sparql`. After the Wikidata Query Service graph split, the main graph and the scholarly-article graph each have their own host. The experimental hosts announced in February 2024 were `query-main-experimental.wikidata.org` and `query-scholarly-experimental.wikidata.org`. Check [the WDQS graph split page](https://www.wikidata.org/wiki/Wikidata:SPARQL_query_service/WDQS_graph_split) for the current production hosts before relying on either.

## Writes

`Edit.page` and `Edit.entity` write as the user in `Core.WikimediaAuth` (see `Core.WikimediaAuth.layerOAuth2`). Every edit names the revision it was made from, and fails with `Edit.EditConflict` when the page or entity has changed since: read it again, reapply the change, and send it with the new revision id. The CSRF token is fetched for each edit and travels in the POST body; after `badtoken` it is fetched once more. An edit is retried only after a `maxlag` or `ratelimited` answer, which MediaWiki sends without saving, so a timeout or a server error never sends it twice.

Automated editing is governed by each wiki's bot policy. On Wikipedia and Wikidata an account that edits in bulk needs a bot flag and the community's approval first ([Wikipedia:Bot policy](https://en.wikipedia.org/wiki/Wikipedia:Bot_policy), [Wikidata:Bots](https://www.wikidata.org/wiki/Wikidata:Bots)). Pass `bot: true` only from an account with the bot right, and keep edits slow: the client's `maxlag` handling backs off when the servers are lagged.

## Listings and continuation

`Action.query(host, params, schema)` is a `Stream` of every page of an `action=query` request. Each request merges the previous answer's `continue` object into `params`, and the stream ends when an answer has none. It is lazy: interrupting it, or taking only the first few elements, sends no further request. It stops after `maxRequests` requests (50 by default, and at most 50), so a listing over a large category reads at most 50 pages of `max` results unless you resume it.

Only continuation keys (`continue`, and keys ending in `continue` or `offset`, such as `cmcontinue` or `sroffset`) pass from an answer into the next request, so a tampered answer can't change the request's action, list or origin. `params` may not set `action`, `format`, `formatversion`, `continue`, `rawcontinue`, `origin`, `crossorigin`, `maxlag` or `assert`.

`Action.categoryMembers`, `backlinks`, `allPages`, `revisions` and `recentChanges` are typed listings built on it.

## Change feeds

`EventStreams.stream(names, schema)` reads Wikimedia's [EventStreams](https://stream.wikimedia.org/?doc) (`stream.wikimedia.org`) as a `Stream` of `{ id, event }`, with typed schemas for `recentchange`, `revision-create`, `page-create` and `page-move`. EventStreams sends every event of a stream, for every wiki, so filtering happens in the client:

```ts
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Core, EventStreams } from "@thomasfosterau/effect-wikimedia";

// Edits to English Wikipedia's articles (namespace 0), as they happen.
const articleEdits = EventStreams.stream(["recentchange"], EventStreams.RecentChange, {
  filter: (change) => change.wiki === "enwiki" && change.namespace === 0 && change.type === "edit",
}).pipe(
  Stream.runForEach(({ id, event }) => Effect.log(`${event.title} (resume from ${id})`)),
  Effect.provide(Core.wikimediaLayer),
);
```

The stream reconnects when a connection drops, sending `Last-Event-ID` so no event arrives twice, with an exponential backoff (`reconnect` takes your own `Schedule`). To survive a restart, store the last `id` you handled and pass it back as `since`; `since` also takes a `DateTime.Utc`. EventStreams keeps events for a limited time, so a consumer offline for longer misses some. Events that don't decode through your schema are skipped and counted in `EventStreams.skippedEvents`, and Wikimedia's canary events are dropped. The connection holds none of the client's per-host request slots and isn't subject to `RequestTimeout` once it is open.
