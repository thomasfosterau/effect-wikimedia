/**
 * Shared client core for `@thomasfosterau/effect-wikimedia`: the
 * `HttpClient`-based service every HTTP surface module (`Action`, `Rest`,
 * `Commons`, `Wikidata`, `Sparql`) builds on, plus the cross-cutting
 * etiquette Wikimedia's API usage guidelines ask of every caller.
 *
 * The `HttpClient` layer is split into an injectable test layer and a
 * `FetchHttpClient` production layer, and it serves any Wikimedia project
 * host — Wikipedia, Wikidata, `*.wikimedia.org`, the sister projects
 * (Wiktionary, Wikisource, …), mediawiki.org and Wikifunctions — the host is
 * a **parameter** of every request, never a constant baked into the module.
 *
 * Etiquette this module owns so no surface module has to reimplement it:
 * - a polite `User-Agent`, and an `Api-User-Agent` with the same value, set
 *   on every request: the caller's own, set through {@link UserAgent}, or
 *   this package's neutral {@link USER_AGENT} (a browser may drop
 *   `User-Agent` but sends `Api-User-Agent`; see {@link UserAgent});
 * - the `maxlag` query parameter (bots/scripts are asked to send it so a
 *   lagged replica can decline cheaply rather than serving stale data);
 * - `origin=*` on every Action API (`/w/api.php`) request, so a page on
 *   another origin can read the response; MediaWiki then answers as an
 *   anonymous user (see {@link WikimediaRequest});
 * - `Retry-After` / `maxlag`-error backoff — a lagged or rate-limited
 *   response is retried after the server-requested delay, up to a bounded
 *   number of attempts, rather than either hammering the API or failing on
 *   the first transient signal; a delay longer than the caller's cap fails
 *   at once instead of retrying early.
 *
 * Untrusted-response discipline: every host and
 * path segment a caller supplies is validated before it reaches a URL
 * (SSRF / injection guard — see {@link normaliseWikimediaHost} /
 * {@link normaliseTitle}); responses decode through the lenient
 * `Unknown`-heavy schemas each surface module defines, never trusted
 * structurally until a pure normaliser has checked every field.
 *
 * @copyright Thomas Foster
 * @module
 */

import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientError } from "effect/http";

// ── Identity & etiquette constants ──────────────────────────────────────

/**
 * The default `User-Agent` and `Api-User-Agent` value this package sends
 * when the caller sets none through {@link UserAgent}: it names this package
 * and links its public npm page, and no consumer. Wikimedia's User-Agent policy
 * (https://meta.wikimedia.org/wiki/User-Agent_policy) asks every caller to
 * identify itself so abusive traffic can be contacted rather than
 * blanket-blocked, and an unidentified default `fetch` UA risks a hard block;
 * this default only identifies the library, so production callers should
 * provide their own UA with their contact details. It carries no version
 * number, because the build injects none and a hard-coded one drifts.
 */
export const USER_AGENT =
  "effect-wikimedia (+https://www.npmjs.com/package/@thomasfosterau/effect-wikimedia)";

/**
 * The value this package sends as both the `User-Agent` and the
 * `Api-User-Agent` header on every {@link WikimediaClient} request;
 * defaults to {@link USER_AGENT}. Provide your own, with your contact details,
 * as Wikimedia's User-Agent policy asks
 * (https://meta.wikimedia.org/wiki/User-Agent_policy) — for example
 * `"my-bot/1.2 (https://example.org/my-bot; bot@example.org) effect-wikimedia"`.
 *
 * Node sends both headers verbatim, as does any other server-side `fetch`
 * that doesn't restrict `User-Agent`; a Web Worker or Service Worker in a
 * browser follows the browser's rules. A browser may drop
 * `User-Agent`: the Fetch standard lets a page set it, but Chromium-based
 * browsers silently replace it with their own. Wikimedia asks browser
 * clients to identify themselves with `Api-User-Agent` instead
 * (https://www.mediawiki.org/wiki/API:Etiquette), which browsers send as
 * given, so that header carries this value to Wikimedia from a browser.
 * `Api-User-Agent` is not a CORS-safelisted header, so in a browser a
 * cross-origin request needs a CORS preflight (`OPTIONS`) first. The Action
 * API (with `origin=*`, which this package sends by default) and the REST API
 * allow the header in their preflight responses, and WDQS's nginx config
 * lists it too, though no live WDQS preflight has been checked.
 *
 * `Dumps.fromHttpRange` sends this value as `User-Agent` only. It is a
 * Node-only download from the dump host, which serves static files rather
 * than an API, and Node already sends `User-Agent` as given.
 *
 * {@link WikimediaClient} reads it once, when its layer is built;
 * `Dumps.fromHttpRange` reads it from the program's context when the stream
 * runs, unless its own `userAgent` option is set. To reach both from one
 * place, merge it into the layer
 * (`Layer.provideMerge(Layer.succeed(Core.UserAgent, ua))`) or provide it
 * outside the `Effect.provide` that builds the layer
 * (`Effect.provideService(Core.UserAgent, ua)`). `Layer.provide` reaches the
 * client only. A `provideService` the layer build doesn't see (one inside
 * `Effect.provide(layer)`, or per run on a `ManagedRuntime` made from the
 * layer) reaches the dump download only.
 */
export const UserAgent: Context.Reference<string> = Context.Reference<string>(
  "effect-wikimedia/UserAgent",
  { defaultValue: () => USER_AGENT },
);

/**
 * Sets {@link UserAgent} from the `WIKIMEDIA_USER_AGENT` configuration value
 * (an environment variable under the default `ConfigProvider`), keeping
 * {@link USER_AGENT} when it is unset. For an application that configures
 * from its environment:
 * `Core.wikimediaLayer.pipe(Layer.provideMerge(Core.userAgentFromConfig))`.
 * Fails with a `Config.ConfigError` when the value is set but blank.
 */
export const userAgentFromConfig: Layer.Layer<never, Config.ConfigError> = Layer.effect(
  UserAgent,
  Config.NonEmptyString("WIKIMEDIA_USER_AGENT").pipe(Config.withDefault(USER_AGENT)),
);

/**
 * Default `maxlag` seconds sent on every request (the etiquette guide's
 * recommended default for bots/scripts). A replica lagged past this many
 * seconds declines the request outright (HTTP 200 with an
 * `error.code: "maxlag"` body, or occasionally a `5xx`) rather than serving
 * stale data — see {@link detectMaxlagSignal}. It is also the wait, in
 * seconds, a {@link RateLimited} carries when the response has no
 * `Retry-After` header in seconds.
 */
export const DEFAULT_MAXLAG_SECONDS = 5;

/**
 * The Action API path every `/w/api.php` request uses; {@link buildUrl}
 * keys the `origin=*` parameter on it, so a surface module that targets
 * this path gets anonymous CORS without having to remember to ask for it.
 */
const ACTION_API_PATH = "/w/api.php";

// ── Typed error family ───────────────────────────────────────────────────

/**
 * A bad input the caller supplied (a host, title, id, query or option),
 * rejected before any request is sent — fix the input, don't retry.
 */
export class InvalidRequest extends Schema.TaggedError<
  InvalidRequest,
  { readonly brand: unique symbol }
>()("InvalidRequest", {
  /**
   * Which input was rejected. This package uses `"host"` (a host outside the
   * Wikimedia families {@link normaliseWikimediaHost} accepts), `"title"` and
   * `"filename"` (a page title or Commons filename {@link normaliseTitle}
   * rejects), `"revisionId"` (not a positive integer), `"entityId"` (not a
   * Wikidata entity id), `"lexemeId"` (not a Wikidata lexeme id), `"query"` (a blank search or SPARQL query),
   * `"language"` and `"type"` (a malformed language code or entity type
   * for a Wikidata search), `"queryLength"` (a SPARQL query over the length limit) and
   * `"missingLimit"` (a SPARQL query with no `LIMIT` clause, sent without
   * `allowUnbounded`). Typed as `string`, so a caller of {@link requireTitle}
   * can pass its own.
   */
  kind: Schema.String,
  /**
   * The rejected input as the caller passed it, before trimming or
   * lower-casing; a `"revisionId"` number is converted with `String`, and a
   * `"filename"` has any leading `File:` prefix removed first. Two kinds carry
   * a stand-in instead: `"queryLength"` holds the query's length in UTF-16
   * code units, and `"missingLimit"` holds the query's first 120 code
   * units.
   */
  value: Schema.String,
}) {}

/** Why a {@link RequestFailed} request failed: the server answered with a non-2xx status. */
export class HttpStatusFailure extends Schema.TaggedError<
  HttpStatusFailure,
  { readonly brand: unique symbol }
>()("HttpStatusFailure", {
  /** The response's HTTP status: any non-2xx other than `429` and `503`, which are {@link RateLimited}. */
  status: Schema.Int,
}) {}

/**
 * Why a {@link RequestFailed} request failed: the request never got a
 * response, or its body couldn't be read (a network error, a refused
 * connection, a CORS rejection in a browser).
 */
export class TransportFailure extends Schema.TaggedError<
  TransportFailure,
  { readonly brand: unique symbol }
>()("TransportFailure", {
  /** The underlying `HttpClientError`. */
  cause: Schema.Defect(),
}) {}

/**
 * Why a {@link RequestFailed} request failed: the body is not valid JSON, or
 * does not match the schema the caller decodes it with (Wikimedia changed a
 * response's shape).
 */
export class DecodeFailure extends Schema.TaggedError<
  DecodeFailure,
  { readonly brand: unique symbol }
>()("DecodeFailure", {
  /** The underlying `HttpClientError` or `SchemaError`. */
  cause: Schema.Defect(),
}) {}

/**
 * Why a {@link RequestFailed} request failed: one attempt (the request and
 * reading its body) took longer than {@link RequestTimeout} allows.
 */
export class TimeoutFailure extends Schema.TaggedError<
  TimeoutFailure,
  { readonly brand: unique symbol }
>()("TimeoutFailure", {
  /** The limit the attempt exceeded, in milliseconds. */
  millis: Schema.Finite,
}) {}

/**
 * Why a {@link RequestFailed} request failed: the Action API answered with an
 * `{ "error": { "code": … } }` body (usually with HTTP `200`) whose code is
 * neither `maxlag` nor `ratelimited`, which are {@link RateLimited}. Examples
 * are `readapidenied`, `badvalue` (a parameter the API rejects),
 * `internal_api_error_DBQueryError` (a server-side exception) and Wikibase's
 * `no-such-entity`. A surface function whose endpoint reports a missing page
 * or entity this way (`missingtitle` for {@link Action.parsePage}) catches
 * that code and succeeds with `None` instead; see {@link absentOnApiError}.
 */
export class ApiErrorFailure extends Schema.TaggedError<
  ApiErrorFailure,
  { readonly brand: unique symbol }
>()("ApiErrorFailure", {
  /** The error's machine-readable `code`, as MediaWiki sent it (cut to 200 characters). */
  code: Schema.String,
  /**
   * The error's human-readable `info`, trimmed and cut to
   * {@link MAX_TEXT_FIELD_LENGTH} characters; `None` when the body had none.
   */
  info: Schema.Option(Schema.String),
}) {}

/** The reasons a {@link RequestFailed} carries, told apart by `_tag`. */
export const RequestFailedReason = Schema.Union([
  HttpStatusFailure,
  TransportFailure,
  DecodeFailure,
  TimeoutFailure,
  ApiErrorFailure,
]);

/** The type of {@link RequestFailedReason}. */
export type RequestFailedReason = typeof RequestFailedReason.Type;

/**
 * An upstream failure that retrying won't fix: a non-2xx status, a transport
 * error, a malformed body, a timeout or an Action API error body. Not
 * retried. Match on its `reason` with
 * `Effect.catchReason("RequestFailed", "HttpStatusFailure", …)` (or
 * `"ApiErrorFailure"`, `Effect.catchReasons` / `Effect.unwrapReason`) to tell
 * a 404 from a response whose shape changed or an API error code.
 */
export class RequestFailed extends Schema.TaggedError<
  RequestFailed,
  { readonly brand: unique symbol }
>()("RequestFailed", {
  /** Why the request failed. */
  reason: RequestFailedReason,
}) {
  /**
   * A human-readable account of {@link RequestFailed.reason}, for logs
   * rather than parsing: `wikimedia returned HTTP <status>`,
   * `request failed: …`, `wikimedia response did not match the expected
   * shape: …`, `request timed out after <n> ms` or
   * `wikimedia API error <code>: <info>`.
   */
  get description(): string {
    return describeReason(this.reason);
  }
}

const describeReason: (reason: RequestFailedReason) => string =
  Match.type<RequestFailedReason>().pipe(
    Match.tagsExhaustive({
      HttpStatusFailure: ({ status }) => `wikimedia returned HTTP ${status}`,
      TransportFailure: ({ cause }) => `request failed: ${String(cause)}`,
      DecodeFailure: ({ cause }) =>
        `wikimedia response did not match the expected shape: ${String(cause)}`,
      TimeoutFailure: ({ millis }) => `request timed out after ${millis} ms`,
      ApiErrorFailure: ({ code, info }) =>
        Option.match(info, {
          onNone: () => `wikimedia API error ${code}`,
          onSome: (text) => `wikimedia API error ${code}: ${text}`,
        }),
    }),
  );

/**
 * The server declined the request as lagged (a `maxlag` error body) or
 * rate-limited (HTTP `429` or `503`, with or without `Retry-After`, or an
 * Action API `ratelimited` error body). Carries
 * the number of seconds to wait before retrying. {@link withMaxlagRetry}
 * handles this automatically; it only escapes to the caller once retries
 * are exhausted, or straight away when the server asks for a longer wait
 * than {@link RetryOptions.maxDelaySeconds} allows.
 */
export class RateLimited extends Schema.TaggedError<
  RateLimited,
  { readonly brand: unique symbol }
>()("RateLimited", {
  /**
   * Seconds to wait before retrying: finite, non-negative, and possibly
   * fractional. For a `429`, a `503`, a `maxlag` or a `ratelimited` error body alike it is the
   * response's `Retry-After` header value when that is a number of seconds
   * ({@link parseRetryAfterHeader}), and {@link DEFAULT_MAXLAG_SECONDS} when
   * the header is absent or an HTTP date. (MediaWiki answers a `maxlag` error
   * with `Retry-After` set to the larger of the request's `maxlag` parameter
   * and 5 seconds.) It is the server's figure, uncapped: when it exceeds
   * {@link RetryOptions.maxDelaySeconds}, {@link withMaxlagRetry} does not
   * retry and this error escapes as is. Once retries are exhausted, the error
   * that escapes carries the last attempt's value.
   */
  retryAfterSeconds: Schema.Finite,
}) {}

/** The typed error channel every {@link WikimediaClient} method fails on. */
export type WikimediaError = InvalidRequest | RequestFailed | RateLimited;

// ── Per-wiki addressing (host is a parameter, not a constant) ───────────

/**
 * Hosts allowed verbatim, in addition to the suffix-matched families below:
 * Wikidata's bare and `www` hosts, MediaWiki's own wiki (`www.mediawiki.org`),
 * Wikifunctions (`www.wikifunctions.org`), and multilingual Wikisource,
 * which lives on the bare `wikisource.org`. Each bare form is listed because
 * it redirects to, or is, a wiki in its own right.
 */
const ALLOWED_HOSTS: HashSet.HashSet<string> = HashSet.make(
  "wikidata.org",
  "www.wikidata.org",
  "mediawiki.org",
  "www.mediawiki.org",
  "wikifunctions.org",
  "www.wikifunctions.org",
  "wikisource.org",
);

/**
 * Host suffixes accepted for the per-wiki families: any language edition of
 * Wikipedia (`en.wikipedia.org`, `zh-yue.wikipedia.org`, …), any other
 * Wikimedia project host (`commons.wikimedia.org`, `meta.wikimedia.org`,
 * `species.wikimedia.org`, …), any Wikidata subdomain — notably
 * `query.wikidata.org`, the Wikidata Query Service (WDQS) SPARQL endpoint the
 * `Sparql` module targets — and any language edition of the sister projects
 * that run on their own second-level domain (`en.wiktionary.org`,
 * `de.wikivoyage.org`, `fr.wikisource.org`, …). A closed list of
 * Wikimedia-owned domains: third-party MediaWiki sites (Fandom and the like)
 * stay out, so the SSRF guard still pins every request to Wikimedia.
 */
const ALLOWED_HOST_SUFFIXES: readonly string[] = [
  ".wikipedia.org",
  ".wikimedia.org",
  ".wikidata.org",
  ".wiktionary.org",
  ".wikivoyage.org",
  ".wikisource.org",
  ".wikiquote.org",
  ".wikibooks.org",
  ".wikinews.org",
  ".wikiversity.org",
];

/** Upper bound on a host string before it is even pattern-checked. */
const MAX_HOST_LENGTH = 100;

/**
 * Validates and lower-cases an untrusted wiki host. Only Wikimedia-owned
 * hosts are accepted: a subdomain of `wikipedia.org`, `wikimedia.org`,
 * `wikidata.org` or a sister project's domain (`wiktionary.org`,
 * `wikivoyage.org`, `wikisource.org`, `wikiquote.org`, `wikibooks.org`,
 * `wikinews.org`, `wikiversity.org`), or exactly `wikidata.org`,
 * `www.wikidata.org`, `mediawiki.org`, `www.mediawiki.org`,
 * `wikifunctions.org`, `www.wikifunctions.org` or `wikisource.org`. This is
 * the SSRF guard: every request this package builds
 * targets `https://<validated host><fixed path>`, so a caller (or a value
 * threaded through from an untrusted source) can never redirect a request
 * to an arbitrary host. Returns `None` for anything else.
 */
export function normaliseWikimediaHost(raw: string): Option.Option<string> {
  if (!P.isString(raw)) return Option.none();
  const cleaned = raw.trim().toLowerCase();
  if (Str.isEmpty(cleaned) || cleaned.length > MAX_HOST_LENGTH) return Option.none();
  // Hostnames only: letters, digits, dot, hyphen. Rejects anything that
  // could smuggle a path, port, or credentials into the host position.
  if (!/^[a-z0-9.-]+$/.test(cleaned)) return Option.none();
  const allowed =
    HashSet.has(ALLOWED_HOSTS, cleaned) ||
    Arr.some(
      ALLOWED_HOST_SUFFIXES,
      (suffix) => cleaned.endsWith(suffix) && cleaned.length > suffix.length,
    );
  return allowed ? Option.some(cleaned) : Option.none();
}

/** Upper bound on a MediaWiki title / filename before validation. */
export const MAX_TITLE_LENGTH = 512;

/**
 * Whether `title` is one of the relative-path forms MediaWiki's
 * `TitleParser` rejects (`title-invalid-relative`): exactly `.` or `..`, a
 * leading `./` or `../`, a `/./` or `/../` anywhere, or a trailing `/.` or
 * `/..`. `encodeURIComponent` leaves dots alone, so a bare `.` or `..` path
 * segment would otherwise be removed by `new URL`'s dot-segment
 * normalisation and the request would reach a different path.
 */
function isRelativePathTitle(title: string): boolean {
  return (
    title === "." ||
    title === ".." ||
    title.startsWith("./") ||
    title.startsWith("../") ||
    title.includes("/./") ||
    title.includes("/../") ||
    title.endsWith("/.") ||
    title.endsWith("/..")
  );
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Whether `title` from code unit `index` on holds no control character and
 * no surrogate that isn't half of a high-low pair (a lone surrogate makes
 * `encodeURIComponent` throw). One pass over UTF-16 code units rather than
 * `isWellFormed` (ES2024) or a lookbehind regex (a parse-time SyntaxError
 * before Safari 16.4), so the module loads on any runtime the package
 * supports. Recursion depth is bounded by `MAX_TITLE_LENGTH`, which callers
 * check first.
 */
function hasSafeCodeUnits(title: string, index: number): boolean {
  if (index >= title.length) return true;
  const code = title.charCodeAt(index);
  if (code < 0x20 || code === 0x7f || isLowSurrogate(code)) return false;
  if (!isHighSurrogate(code)) return hasSafeCodeUnits(title, index + 1);
  // `charCodeAt` is NaN past the end, which is no low surrogate; a valid
  // pair skips its low half.
  return isLowSurrogate(title.charCodeAt(index + 1)) && hasSafeCodeUnits(title, index + 2);
}

/**
 * Validates and canonicalises an untrusted MediaWiki title (a page title or
 * a `File:`-namespaced filename): trims, collapses internal whitespace to a
 * single underscore (MediaWiki's canonical title form), bounds length, and
 * rejects control characters, a lone UTF-16 surrogate (which makes
 * `encodeURIComponent` throw `URIError`; a valid surrogate pair such as an
 * emoji is kept), the `|`/`#` that could inject an extra query clause or a
 * fragment, the `<`, `>`, `[`, `]`, `{` and `}` that MediaWiki's default
 * `$wgLegalTitleChars` never allows (such a title names no page, so asking
 * would only spend a request), and MediaWiki's relative-path titles (`.`,
 * `..`, a leading `./` or `../`, a `/./` or `/../` anywhere, a trailing `/.`
 * or `/..`), which `new URL` would otherwise resolve into a different path. The result is still placed through `encodeURIComponent` wherever it
 * lands (a query parameter or a REST path segment) — this validation is the
 * belt to that braces. Returns `null` for unusable input.
 *
 * This is a string-level check, not full MediaWiki title parsing: it does
 * not decode `%XX` sequences, reject `~~~` or apply a wiki's own
 * `$wgLegalTitleChars`, and it knows no wiki's namespaces, so it applies the relative-path rule to the whole
 * string where MediaWiki applies it after removing a namespace prefix
 * (MediaWiki rejects `Talk:../x`; this accepts it, and as `:` encodes to
 * `%3A` the path is unchanged). A caller that strips a prefix itself, as
 * `Commons` strips `File:`, passes the stripped title. Titles that merely
 * contain dots (`Mr._Smith`, `A.B`, `...`) stay valid.
 */
export function normaliseTitle(raw: string): Option.Option<string> {
  if (!P.isString(raw)) return Option.none();
  const collapsed = raw.trim().replace(/\s+/g, "_");
  const valid =
    !Str.isEmpty(collapsed) &&
    collapsed.length <= MAX_TITLE_LENGTH &&
    hasSafeCodeUnits(collapsed, 0) &&
    !/[|#<>[\]{}]/.test(collapsed) &&
    !isRelativePathTitle(collapsed);
  return valid ? Option.some(collapsed) : Option.none();
}

/**
 * Validates a title/filename and fails {@link InvalidRequest} for anything
 * {@link normaliseTitle} rejects (blank, too long, control characters, a
 * lone UTF-16 surrogate, `|`, `#`, `<`, `>`, `[`, `]`, `{` or `}`, or a relative-path title such as `.` or
 * `..`), before any request is sent — the `yield*`-able form of {@link normaliseTitle} every surface
 * module's request-building functions start with. `kind` names the field in
 * the resulting error (`"title"` for a page title, `"filename"` for a
 * Commons file).
 */
export function requireTitle(value: string, kind = "title"): Effect.Effect<string, InvalidRequest> {
  return Effect.fromOption(normaliseTitle(value), () => new InvalidRequest({ kind, value }));
}

/**
 * Validates a positive integer revision id and fails {@link InvalidRequest}
 * for anything else — the `yield*`-able form the Rest surface's
 * revision-keyed functions start with.
 */
export function requireRevisionId(revisionId: number): Effect.Effect<number, InvalidRequest> {
  if (!Number.isInteger(revisionId) || revisionId <= 0) {
    return Effect.fail(new InvalidRequest({ kind: "revisionId", value: String(revisionId) }));
  }
  return Effect.succeed(revisionId);
}

// ── Lenient response fields ──────────────────────────────────────────────

/**
 * Counts the response leaves {@link lenient} dropped because they didn't
 * decode. A rising count means Wikimedia changed a response's shape: watch
 * it (or the matching `Debug` log line, `wikimedia: lenient field dropped`,
 * annotated with the decode issue) to notice API drift before results look
 * wrong.
 */
export const lenientDrops = Metric.counter("wikimedia_lenient_drops", {
  description: "Wikimedia response leaves dropped because they did not decode",
  incremental: true,
});

const formatIssue = SchemaIssue.makeFormatterDefault();

/** Records one {@link lenient} drop: a `Debug` log line and a {@link lenientDrops} tick. */
const recordLenientDrop = (issue: SchemaIssue.Issue) =>
  Effect.logDebug("wikimedia: lenient field dropped").pipe(
    Effect.annotateLogs({ issue: formatIssue(issue).slice(0, 500) }),
    Effect.andThen(Metric.update(lenientDrops, 1)),
    Effect.as(Option.none()),
  );

/**
 * `schema`, made lenient: a value that doesn't decode with it is dropped
 * rather than failing the decode. Each surface's response schemas wrap their
 * leaves in {@link lenientField} (and array elements in {@link lenientArray}), so one
 * malformed leaf in a Wikimedia response degrades to absent while the rest
 * of the response still decodes, and the normalisers read typed values.
 * Every drop is logged at `Debug` level and counted in {@link lenientDrops},
 * so a shape change upstream is visible rather than silent.
 */
export const lenient = <S extends Schema.Top>(schema: S) =>
  schema.pipe(Schema.catchDecoding(recordLenientDrop));

/**
 * An optional struct field of type `schema` that is absent, not a decode
 * failure, when the response holds a value of the wrong kind there:
 * {@link lenient} as an optional key.
 */
export const lenientField = <S extends Schema.Top>(schema: S) => Schema.optional(lenient(schema));

/**
 * An array of `schema` elements in which an element that doesn't decode is
 * `undefined`, in place, while the others decode: {@link lenient} per
 * element. Wrap it in {@link lenientField} for an array field whose value may
 * itself be of the wrong kind.
 */
export const lenientArray = <S extends Schema.Top>(schema: S) =>
  Schema.Array(Schema.optional(lenient(schema)));

// ── Shared response-field sanitisers ─────────────────────────────────────

/** Upper bound on a free-text field copied from an untrusted response body. */
export const MAX_TEXT_FIELD_LENGTH = 4000;

/** Trims and length-clamps an untrusted free-text value; `None` when it is absent or blank. */
export function sanitiseText(value?: string): Option.Option<string> {
  if (value === undefined) return Option.none();
  const trimmed = value.trim();
  return Str.isEmpty(trimmed)
    ? Option.none()
    : Option.some(trimmed.slice(0, MAX_TEXT_FIELD_LENGTH));
}

/**
 * Truncates a number to an integer and keeps it when it is between `0` and
 * `max` inclusive; `None` when it is absent, not finite, or out of range.
 */
export function toNonNegativeInt(
  value?: number,
  max = Number.MAX_SAFE_INTEGER,
): Option.Option<number> {
  if (value === undefined || !Number.isFinite(value)) return Option.none();
  const int = Math.trunc(value);
  return int >= 0 && int <= max ? Option.some(int) : Option.none();
}

// ── Maxlag / retry-after etiquette ───────────────────────────────────────

/**
 * Parses an HTTP `Retry-After` header value. Only the integer-seconds form
 * is supported (the HTTP-date form is rare from Wikimedia and not needed by
 * this package); returns `None` for anything else, including a missing
 * header.
 */
export function parseRetryAfterHeader(value?: string): Option.Option<number> {
  if (!P.isString(value)) return Option.none();
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return Option.none();
  const seconds = Number(trimmed);
  return Number.isFinite(seconds) && seconds >= 0 ? Option.some(seconds) : Option.none();
}

/**
 * Detects the Action API's in-body maxlag signal: a `200 OK` response whose
 * JSON body is `{ error: { code: "maxlag", ... } }` (the REST/Parsoid surface
 * signals lag via HTTP status instead — see {@link parseRetryAfterHeader}).
 * Returns the etiquette-recommended backoff in seconds
 * ({@link DEFAULT_MAXLAG_SECONDS}) when detected, or `None` when the body
 * carries no maxlag signal. It reads only the body: MediaWiki also sends a
 * `Retry-After` header with this error (the larger of the request's `maxlag`
 * parameter and 5 seconds), and {@link WikimediaClient} waits for that header's
 * value when it is a number of seconds (failing instead of retrying when it
 * exceeds {@link RetryOptions.maxDelaySeconds}), using this function's figure
 * only when the header is absent or an HTTP date.
 */
export function detectMaxlagSignal(body: Schema.Json): Option.Option<number> {
  const isMaxlag =
    P.isObjectOrArray(body) &&
    P.hasProperty(body, "error") &&
    P.isObjectOrArray(body.error) &&
    P.hasProperty(body.error, "code") &&
    body.error.code === "maxlag";
  return isMaxlag ? Option.some(DEFAULT_MAXLAG_SECONDS) : Option.none();
}

/** The Action API's error envelope, in the default (`bc`) error format. */
const ApiErrorEnvelope = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, info: Schema.optional(Schema.Unknown) }),
});

/** The Action API error codes that mean "slow down" and become {@link RateLimited}. */
const RATE_LIMIT_CODES: HashSet.HashSet<string> = HashSet.make("maxlag", "ratelimited");

/** Upper bound on an error code copied from an untrusted response body. */
const MAX_ERROR_CODE_LENGTH = 200;

/**
 * Reads an Action API error envelope (`{ "error": { "code": … } }`) from
 * `body`: `None` when the body is not one.
 */
const detectApiError = (body: Schema.Json): Option.Option<ApiErrorFailure> =>
  Option.map(Schema.decodeUnknownOption(ApiErrorEnvelope)(body), ({ error }) =>
    ApiErrorFailure.make({
      code: error.code.slice(0, MAX_ERROR_CODE_LENGTH),
      info: P.isString(error.info) ? sanitiseText(error.info) : Option.none(),
    }),
  );

/**
 * Turns a {@link RequestFailed} failure whose reason is an
 * {@link ApiErrorFailure} with one of `codes` (the codes an endpoint uses to
 * say the page or entity asked for doesn't exist) into a success with
 * `None`, and wraps every other success in `Some`. Every other failure,
 * including an {@link ApiErrorFailure} with any other code, passes through.
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect";
 * import * as Schema from "effect/Schema";
 * import { Core } from "@thomasfosterau/effect-wikimedia";
 *
 * const parsed = Effect.gen(function* () {
 *   const client = yield* Core.WikimediaClient;
 *   return yield* client
 *     .getJson(
 *       { host: "en.wikipedia.org", path: "/w/api.php", params: { action: "parse", page: "Nope" } },
 *       Schema.Struct({ parse: Schema.optional(Schema.Unknown) }),
 *     )
 *     .pipe(Core.absentOnApiError(["missingtitle"]));
 * });
 * ```
 */
export const absentOnApiError =
  (codes: ReadonlyArray<string>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
    self.pipe(
      Effect.asSome,
      Effect.catchIf(
        (error: E) =>
          error instanceof RequestFailed &&
          P.isTagged(error.reason, "ApiErrorFailure") &&
          codes.includes(error.reason.code),
        () => Effect.succeedNone,
      ),
    );

/** Bounds how many extra attempts / how long a single wait can be for {@link withMaxlagRetry}. */
export interface RetryOptions {
  /**
   * Extra attempts after the first, made only after a {@link RateLimited}
   * failure; `0` (or less) disables retrying. {@link DEFAULT_RETRY_OPTIONS}
   * sets 3.
   */
  readonly maxRetries: number;
  /**
   * Upper bound, in seconds, on any single wait. A {@link RateLimited} whose
   * {@link RateLimited.retryAfterSeconds} is at most this is waited out in
   * full and retried; one asking for longer fails at once, with no wait and
   * no retry, so no request goes out before the server allows it. The waits
   * for one request therefore total at most `maxRetries × maxDelaySeconds`
   * (a function that splits its work into several requests gives each its
   * own retries). {@link DEFAULT_RETRY_OPTIONS} sets 30.
   */
  readonly maxDelaySeconds: number;
}

/** The etiquette guide's default: a few retries, capped at a short wait each. */
export const DEFAULT_RETRY_OPTIONS: RetryOptions = { maxRetries: 3, maxDelaySeconds: 30 };

/**
 * The {@link RetryOptions} every {@link WikimediaClient} request uses when
 * the call passes none; defaults to {@link DEFAULT_RETRY_OPTIONS}. Read when
 * each request runs, so `Effect.provideService(Core.RetryPolicy, options)`
 * around a program (or one call) changes the policy without threading a
 * `retry` argument through every surface function. A `retry` argument a
 * call does pass wins over it.
 */
export const RetryPolicy: Context.Reference<RetryOptions> = Context.Reference<RetryOptions>(
  "effect-wikimedia/RetryPolicy",
  { defaultValue: () => DEFAULT_RETRY_OPTIONS },
);

/**
 * The `Schedule` {@link withMaxlagRetry} retries with: up to
 * `options.maxRetries` recurrences, each after the failure's own
 * {@link RateLimited.retryAfterSeconds}, and only while the failure is a
 * {@link RateLimited} asking for no more than `options.maxDelaySeconds`.
 * Logs each wait at `Debug` level. Exported so a caller can compose it with a
 * schedule of their own; for example, to add a total time budget,
 * `Schedule.both(Core.maxlagSchedule(options), Schedule.during("2 minutes"))`.
 */
export const maxlagSchedule = (
  options: RetryOptions,
): Schedule.Schedule<number, WikimediaError> => {
  const recurrences: Schedule.Schedule<number, WikimediaError> = Schedule.recurs(
    Math.max(0, options.maxRetries),
  );
  return recurrences.pipe(
    Schedule.while(
      ({ input }) =>
        P.isTagged(input, "RateLimited") && input.retryAfterSeconds <= options.maxDelaySeconds,
    ),
    Schedule.modifyDelay(({ input, attempt }) => {
      const seconds = P.isTagged(input, "RateLimited") ? input.retryAfterSeconds : 0;
      return Effect.logDebug("Wikimedia asked this client to wait before retrying").pipe(
        Effect.annotateLogs({ retryAfterSeconds: seconds, attempt }),
        Effect.as(Duration.seconds(seconds)),
      );
    }),
  );
};

/**
 * Retries `attempt` on {@link RateLimited}, sleeping the server-requested
 * delay between attempts, up to `options.maxRetries` extra attempts
 * ({@link maxlagSchedule}). Once retries are exhausted, the last
 * {@link RateLimited} error propagates to the caller; so does one asking for a
 * longer wait than `options.maxDelaySeconds`, straight away, rather than
 * retrying sooner than the server allows. Any other failure
 * (`InvalidRequest`, `RequestFailed`) is never retried — those are not
 * transient.
 */
export function withMaxlagRetry<A, R>(
  attempt: Effect.Effect<A, WikimediaError, R>,
  options: RetryOptions = DEFAULT_RETRY_OPTIONS,
): Effect.Effect<A, WikimediaError, R> {
  return Effect.retry(attempt, maxlagSchedule(options));
}

/**
 * The longest one {@link WikimediaClient} attempt (the request and reading
 * its body) may take before it fails with a {@link RequestFailed} whose
 * reason is {@link TimeoutFailure}; defaults to 2 minutes, comfortably
 * above the Wikidata Query Service's own 60-second query limit. Read when each request runs, so
 * `Effect.provideService(Core.RequestTimeout, "2 minutes")` changes it for a
 * program or a call. A timed-out attempt is not retried.
 */
export const RequestTimeout: Context.Reference<Duration.Input> = Context.Reference<Duration.Input>(
  "effect-wikimedia/RequestTimeout",
  { defaultValue: () => "2 minutes" },
);

/**
 * The most {@link WikimediaClient} attempts in flight at once to any one
 * host; defaults to {@link DEFAULT_MAX_CONCURRENT_REQUESTS}. Wikimedia's API
 * etiquette asks clients to make requests in series where they can, so the
 * client holds one permit per attempt and a call over the limit waits for a
 * free one, however many fibers fan out. A permit is held for the request
 * and reading its body, not during a retry's wait, and waiting for one
 * doesn't count against {@link RequestTimeout}. Each host has its own limit,
 * so `en.wikipedia.org` and `www.wikidata.org` don't wait on each other.
 *
 * A {@link RateLimited} answer (`429`, `503` or a `maxlag` error) pauses its
 * host for the wait the server asked for: every request to that host waits
 * it out before it is sent, whichever fiber it comes from, and one whose
 * {@link RetryOptions.maxDelaySeconds} is shorter than the time left fails
 * with {@link RateLimited} without being sent. Other hosts carry on.
 *
 * Read once, when the client's layer is built, like {@link UserAgent}: set it
 * with `Core.wikimediaLayer.pipe(Layer.provide(Layer.succeed(Core.MaxConcurrentRequests, 1)))`.
 * A value below 1, or one that isn't an integer, is rounded down to an
 * integer of at least 1. Every layer build has its own permits, so two
 * clients built separately don't share a limit.
 */
export const MaxConcurrentRequests: Context.Reference<number> = Context.Reference<number>(
  "effect-wikimedia/MaxConcurrentRequests",
  { defaultValue: () => DEFAULT_MAX_CONCURRENT_REQUESTS },
);

/** The default {@link MaxConcurrentRequests}: two attempts in flight per host. */
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 2;

// ── HTTP plumbing ─────────────────────────────────────────────────────

/**
 * One request against a validated per-wiki host and a fixed API path.
 *
 * A request whose `path` resolves to `"/w/api.php"` (the Action API) is sent
 * with `origin=*` added to its query string. That is MediaWiki's anonymous
 * CORS mode: without an `origin` parameter the Action API sends no
 * `Access-Control-*` headers, so a browser page on another origin couldn't
 * read the response. In exchange MediaWiki answers as an anonymous user
 * whatever credentials arrive, and marks the response
 * `MediaWiki-Login-Suppressed: true`. It ignores the session cookies a
 * same-origin on-wiki gadget would send, and it ignores an `Authorization`
 * header injected through `HttpClient.mapRequest`. Every Action API call
 * the `Action`, `Commons`, `Wikidata` and `Reconciliation` surfaces make
 * is therefore anonymous; their limits are already the anonymous ones.
 * REST (`/w/rest.php`) and WDQS requests are left unchanged, since both
 * send CORS headers without the parameter.
 *
 * An `origin` the caller puts in `params` is sent as given, in place of
 * `*`, never alongside it. A `crossorigin` there (MediaWiki's authenticated
 * CORS mode) suppresses `origin=*` too, since MediaWiki rejects a request
 * carrying both with HTTP 403.
 */
export interface WikimediaRequest {
  /** The wiki host, e.g. `"en.wikipedia.org"` — validated by {@link normaliseWikimediaHost}. */
  readonly host: string;
  /**
   * The fixed API path, e.g. `"/w/api.php"` or `"/w/rest.php/v1/page/Douglas_Adams"`;
   * one that resolves to `"/w/api.php"` adds `origin=*` to the query string.
   */
  readonly path: string;
  /**
   * Query parameters; percent-encoded by `URLSearchParams`, never interpolated
   * into the path. An `origin` here replaces the `origin=*` the Action API path
   * otherwise gets, and a `crossorigin` here suppresses it. A lone UTF-16
   * surrogate in a value is sent as U+FFFD (`URLSearchParams` replaces it, and
   * never throws), unlike in a title, which {@link normaliseTitle} rejects.
   */
  readonly params?: Record<string, string>;
  /**
   * Seconds to send as `maxlag`, or `Option.none()` to omit the parameter
   * entirely (some REST endpoints don't accept it). Defaults to
   * {@link DEFAULT_MAXLAG_SECONDS}.
   */
  readonly maxlagSeconds?: Option.Option<number>;
}

/** The URL of `request` before its query string is added. */
const requestUrl = (request: WikimediaRequest): URL =>
  new URL(`https://${request.host}${request.path}`);

/** Whether `request` targets the Action API (`/w/api.php`). */
const isActionApi = (request: WikimediaRequest): boolean =>
  requestUrl(request).pathname === ACTION_API_PATH;

/** The Action API's `warnings` block: one entry per module that warned. */
const ApiWarnings = Schema.Struct({
  warnings: Schema.Record(Schema.String, Schema.Json),
});

/** How many distinct warnings one client remembers having logged. */
const MAX_LOGGED_WARNINGS = 1000;

/**
 * Each module's warning text in an Action API body: `{ "*": text }` in
 * `formatversion=1`, `{ "warnings": text }` in `formatversion=2`, or a
 * placeholder for any other shape, so the module still shows up.
 */
const readWarnings = (body: Schema.Json): ReadonlyArray<readonly [string, string]> =>
  Option.match(Schema.decodeUnknownOption(ApiWarnings)(body), {
    onNone: () => [],
    onSome: ({ warnings }) =>
      Arr.map(R.toEntries(warnings), ([module, entry]) => {
        const text =
          P.isObjectOrArray(entry) && P.hasProperty(entry, "*") && P.isString(entry["*"])
            ? entry["*"]
            : P.isObjectOrArray(entry) &&
                P.hasProperty(entry, "warnings") &&
                P.isString(entry.warnings)
              ? entry.warnings
              : "(a warning in a shape this client does not read)";
        return [module.slice(0, MAX_ERROR_CODE_LENGTH), text.slice(0, MAX_TEXT_FIELD_LENGTH)];
      }),
  });

/**
 * Builds the request URL for an already-validated {@link WikimediaRequest}.
 * `host` must already have passed {@link normaliseWikimediaHost} — this
 * function does not re-validate it, so every call site validates first and
 * fails with {@link InvalidRequest} before reaching here.
 *
 * Adds `origin=*` here, on the Action API path, rather than in each surface
 * module, because every request passes through this one function: a future
 * surface that calls `/w/api.php` can't forget it.
 */
function buildUrl(request: WikimediaRequest): string {
  const url = requestUrl(request);
  const search = new URLSearchParams(request.params ?? {});
  const maxlag = request.maxlagSeconds ?? Option.some(DEFAULT_MAXLAG_SECONDS);
  if (Option.isSome(maxlag)) search.set("maxlag", String(maxlag.value));
  if (url.pathname === ACTION_API_PATH && !search.has("origin") && !search.has("crossorigin")) {
    search.set("origin", "*");
  }
  url.search = search.toString();
  return url.toString();
}

/**
 * The seconds a {@link RateLimited} response asks the client to wait, given
 * its `Retry-After` header: the header's value when that is a number of
 * seconds, otherwise {@link DEFAULT_MAXLAG_SECONDS}. Shared by the
 * `429` / `503` path and the `maxlag` error-body path, so both honour the
 * server's figure the same way.
 */
function retryAfterSeconds(retryAfterHeader?: string): number {
  return Option.getOrElse(parseRetryAfterHeader(retryAfterHeader), () => DEFAULT_MAXLAG_SECONDS);
}

/**
 * The {@link RequestFailedReason} for an `HttpClientError`: a body that
 * couldn't be parsed is a {@link DecodeFailure}, anything else a
 * {@link TransportFailure}.
 */
const fromHttpClientError = (error: HttpClientError.HttpClientError): RequestFailed =>
  new RequestFailed({
    reason:
      P.isTagged(error.reason, "DecodeError") || P.isTagged(error.reason, "EmptyBodyError")
        ? new DecodeFailure({ cause: error })
        : new TransportFailure({ cause: error }),
  });

/**
 * Normalises `request.host`, failing with {@link InvalidRequest} for a host
 * outside the allowed Wikimedia families.
 */
const validated = (request: WikimediaRequest): Effect.Effect<WikimediaRequest, InvalidRequest> =>
  Option.match(normaliseWikimediaHost(request.host), {
    onNone: () => Effect.fail(new InvalidRequest({ kind: "host", value: request.host })),
    onSome: (host) => Effect.succeed({ ...request, host }),
  });

/**
 * The requests in flight to one host: its {@link MaxConcurrentRequests}
 * permits, and the clock time (milliseconds) before which no request may be
 * sent to it, set when the host answers {@link RateLimited}.
 */
interface HostGate {
  readonly semaphore: Semaphore.Semaphore;
  readonly notBefore: MutableRef.MutableRef<number>;
}

/**
 * Waits until `gate`'s host may be sent to again. A pause longer than
 * `policy.maxDelaySeconds` fails at once with a {@link RateLimited} for the
 * time left, sending nothing, as a request rate-limited for that long would.
 */
const awaitHost = (gate: HostGate, policy: RetryOptions): Effect.Effect<void, RateLimited> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => {
    const waitMillis = MutableRef.get(gate.notBefore) - now;
    if (waitMillis <= 0) return Effect.void;
    const seconds = Math.ceil(waitMillis / 1000);
    return seconds > policy.maxDelaySeconds
      ? Effect.fail(new RateLimited({ retryAfterSeconds: seconds }))
      : Effect.sleep(Duration.millis(waitMillis));
  });

/** Pauses `gate`'s host for the wait a {@link RateLimited} answer asks for. */
const pauseHost = (gate: HostGate, error: WikimediaError): Effect.Effect<void> =>
  P.isTagged(error, "RateLimited")
    ? Effect.map(Clock.currentTimeMillis, (now) => {
        MutableRef.update(gate.notBefore, (current) =>
          Math.max(current, now + error.retryAfterSeconds * 1000),
        );
      })
    : Effect.void;

/**
 * Runs one attempt under one of `gate`'s permits (a host's
 * {@link MaxConcurrentRequests} slot), then under {@link RequestTimeout} and
 * in its own span, and retries it under `retry` or the {@link RetryPolicy}
 * in context. The permit is released between attempts, so a retry's wait
 * doesn't hold it. A {@link RateLimited} answer pauses the whole host: every
 * attempt to it, from any fiber, waits out the server's `Retry-After` before
 * it is sent, rather than only the attempt that received it.
 */
const send = <A, R>(
  attempt: Effect.Effect<A, WikimediaError, R>,
  gate: HostGate,
  retry?: RetryOptions,
): Effect.Effect<A, WikimediaError, R> =>
  Effect.gen(function* () {
    const timeout = Duration.fromInputUnsafe(yield* RequestTimeout);
    const policy = retry ?? (yield* RetryPolicy);
    const timed = attempt.pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new RequestFailed({
              reason: new TimeoutFailure({ millis: Duration.toMillis(timeout) }),
            }),
          ),
      }),
      Effect.withSpan("WikimediaClient.attempt"),
      Effect.tapError((error) => pauseHost(gate, error)),
    );
    return yield* withMaxlagRetry(
      Semaphore.withPermit(gate.semaphore)(Effect.andThen(awaitHost(gate, policy), timed)),
      policy,
    );
  });

/**
 * Builds the {@link WikimediaClient} service over an `HttpClient`, sending
 * the {@link UserAgent} in context at build time as both `User-Agent` and
 * `Api-User-Agent`. Wrapped by {@link WikimediaClient.layer}.
 */
const makeWikimediaClient = Effect.fnUntraced(function* () {
  const baseClient = yield* HttpClient.HttpClient;
  const userAgent = yield* UserAgent;
  const maxConcurrent = Math.max(1, Math.floor(yield* MaxConcurrentRequests));
  const hostGates = MutableHashMap.empty<string, HostGate>();
  /** The gate for `host`, made the first time the host is requested. */
  const hostGate = (host: string): HostGate =>
    Option.getOrElse(MutableHashMap.get(hostGates, host), () => {
      const gate: HostGate = {
        semaphore: Semaphore.makeUnsafe(maxConcurrent),
        notBefore: MutableRef.make(0),
      };
      MutableHashMap.set(hostGates, host, gate);
      return gate;
    });
  const client = baseClient.pipe(
    HttpClient.mapRequest((req) =>
      req.pipe(
        // Chromium drops `User-Agent` on `fetch` but sends `Api-User-Agent`,
        // the header Wikimedia's API etiquette asks browser clients to use.
        HttpClientRequest.setHeaders({ "user-agent": userAgent, "api-user-agent": userAgent }),
        HttpClientRequest.acceptJson,
      ),
    ),
  );

  /**
   * Runs one attempt for a validated request and classifies the response:
   * a `429`/`503` becomes {@link RateLimited}, any other non-2xx becomes
   * {@link RequestFailed}. Shared by `getJson` and `getText` so the
   * status-classification logic exists once.
   */
  const respond = Effect.fnUntraced(function* (validRequest: WikimediaRequest) {
    yield* Effect.annotateCurrentSpan({
      "wikimedia.host": validRequest.host,
      "wikimedia.path": validRequest.path,
    });
    const response = yield* client
      .get(buildUrl(validRequest))
      .pipe(Effect.mapError(fromHttpClientError));
    yield* Effect.annotateCurrentSpan("http.response.status_code", response.status);
    if (response.status === 429 || response.status === 503) {
      return yield* new RateLimited({
        retryAfterSeconds: retryAfterSeconds(response.headers["retry-after"]),
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new RequestFailed({
        reason: new HttpStatusFailure({ status: response.status }),
      });
    }
    return response;
  });

  const loggedWarnings = MutableHashSet.empty<string>();

  /**
   * Logs each of the Action API `warnings` in `body` (MediaWiki's deprecation
   * notices among them) at `Warning` level, once per host, module and text for
   * this client, and annotates the attempt's span with them all.
   */
  const reportWarnings = Effect.fnUntraced(function* (
    request: WikimediaRequest,
    body: Schema.Json,
  ) {
    const warnings = readWarnings(body);
    if (!Arr.isReadonlyArrayNonEmpty(warnings)) return;
    yield* Effect.annotateCurrentSpan(
      "wikimedia.warnings",
      Arr.map(warnings, ([module, text]) => `${module}: ${text}`).join("\n"),
    );
    const unseen = Arr.filter(warnings, ([module, text]) => {
      const key = `${request.host}\u0000${module}\u0000${text}`;
      if (
        MutableHashSet.has(loggedWarnings, key) ||
        MutableHashSet.size(loggedWarnings) >= MAX_LOGGED_WARNINGS
      )
        return false;
      MutableHashSet.add(loggedWarnings, key);
      return true;
    });
    yield* Effect.forEach(
      unseen,
      ([module, text]) =>
        Effect.logWarning("wikimedia: Action API warning").pipe(
          Effect.annotateLogs({
            "wikimedia.host": request.host,
            "wikimedia.module": module,
            "wikimedia.warning": text,
          }),
        ),
      { concurrency: 1, discard: true },
    );
  });

  const getJsonOnce = Effect.fnUntraced(function* <S extends Schema.Top>(
    request: WikimediaRequest,
    schema: S,
  ): Effect.fn.Return<S["Type"], WikimediaError, S["DecodingServices"]> {
    const response = yield* respond(request);
    const body = yield* response.json.pipe(Effect.mapError(fromHttpClientError));
    if (isActionApi(request)) {
      yield* reportWarnings(request, body);
      const apiError = detectApiError(body);
      if (Option.isSome(apiError)) {
        yield* Effect.annotateCurrentSpan("wikimedia.error.code", apiError.value.code);
        return yield* HashSet.has(RATE_LIMIT_CODES, apiError.value.code)
          ? new RateLimited({
              retryAfterSeconds: retryAfterSeconds(response.headers["retry-after"]),
            })
          : new RequestFailed({ reason: apiError.value });
      }
    }
    return yield* Schema.decodeEffect(schema)(body).pipe(
      Effect.mapError(
        (error) => new RequestFailed({ reason: new DecodeFailure({ cause: error }) }),
      ),
    );
  });

  const getJson = <S extends Schema.Top>(
    request: WikimediaRequest,
    schema: S,
    retry?: RetryOptions,
  ): Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]> =>
    Effect.flatMap(validated(request), (valid) =>
      send(getJsonOnce(valid, schema), hostGate(valid.host), retry),
    );

  const getText = (
    request: WikimediaRequest,
    retry?: RetryOptions,
  ): Effect.Effect<string, WikimediaError> =>
    Effect.flatMap(validated(request), (valid) =>
      send(
        respond(valid).pipe(
          Effect.flatMap((response) => response.text),
          Effect.mapError((error) =>
            P.isTagged(error, "HttpClientError") ? fromHttpClientError(error) : error,
          ),
        ),
        hostGate(valid.host),
        retry,
      ),
    );

  return { getJson, getText } as const;
});

/**
 * One response {@link WikimediaClient.layerTest} answers a request with.
 */
export interface WikimediaTestResponse {
  /** The HTTP status; `200` when omitted. */
  readonly status?: number;
  /**
   * The body, encoded as JSON. Ignored when {@link WikimediaTestResponse.text}
   * is set; omit both for an empty body.
   */
  readonly body?: unknown;
  /**
   * A raw text body, sent as is with `content-type: text/html; charset=utf-8`
   * unless {@link WikimediaTestResponse.headers} sets one (the REST/Parsoid
   * HTML endpoints).
   */
  readonly text?: string;
  /** Response headers, such as `retry-after`; they override the default `content-type`. */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * The responses {@link WikimediaClient.layerTest} answers with. Either a
 * record keyed by URL substring, where the first key (in insertion order)
 * that the request URL contains answers, an array answering its responses
 * one per request and then repeating the last, and an unmatched request
 * answers `404` with an empty body (an empty-string key matches every URL,
 * so it serves as a fallback); or a function from the outgoing `Request` to
 * its response.
 */
export type WikimediaTestRoutes =
  | Readonly<Record<string, WikimediaTestResponse | ReadonlyArray<WikimediaTestResponse>>>
  | ((request: Request) => WikimediaTestResponse);

/**
 * Options for {@link WikimediaClient.layerTest}.
 */
export interface WikimediaTestOptions {
  /**
   * Called with each request as it reaches the wire, after the client has
   * added its headers and query parameters, so a test can assert on the
   * URLs and `User-Agent` sent.
   */
  readonly onRequest?: (request: Request) => void;
}

/** The {@link WikimediaTestResponse} as a fetch `Response`. */
const toResponse = (route: WikimediaTestResponse): Response => {
  const isText = route.text !== undefined;
  const headers = {
    "content-type": isText ? "text/html; charset=utf-8" : "application/json",
    ...route.headers,
  };
  const init = { status: route.status ?? 200, headers };
  if (isText) return new Response(route.text, init);
  return route.body === undefined ? new Response(null, init) : Response.json(route.body, init);
};

const notFound: WikimediaTestResponse = { status: 404 };

/**
 * A `fetch` answering from `routes`. Each call builds fresh per-route
 * counters, so a sequence restarts each time the test layer is built.
 */
const testFetch = (
  routes: WikimediaTestRoutes,
  options?: WikimediaTestOptions,
): typeof globalThis.fetch => {
  const answered = MutableHashMap.empty<string, number>();
  const route = (request: Request): WikimediaTestResponse => {
    if (P.isFunction(routes)) return routes(request);
    return Option.match(
      Arr.findFirst(R.keys(routes), (key) => request.url.includes(key)),
      {
        onNone: () => notFound,
        onSome: (key) => {
          const answer = routes[key];
          if (answer === undefined) return notFound;
          if (!Arr.isArray(answer)) return answer;
          const index = Option.getOrElse(MutableHashMap.get(answered, key), () => 0);
          MutableHashMap.set(answered, key, index + 1);
          return answer[Math.min(index, answer.length - 1)] ?? notFound;
        },
      },
    );
  };
  return (input, init) => {
    const request = new Request(input, init);
    options?.onRequest?.(request);
    return Promise.resolve(toResponse(route(request)));
  };
};

/**
 * Shared client contract every HTTP surface module (`Action`, `Rest`,
 * `Commons`, `Wikidata`, `Sparql`) depends on. `getJson` decodes a JSON body
 * through a caller-supplied lenient schema; `getText` reads a raw text body (the REST/Parsoid HTML
 * endpoints return `text/html`, not JSON). Both apply the UA policy, the
 * `maxlag` parameter, the Action API's `origin=*` (which makes those
 * requests anonymous; see {@link WikimediaRequest}), and
 * {@link withMaxlagRetry} automatically — callers
 * never see a transient maxlag/rate-limit signal unless retries exhaust.
 */
export class WikimediaClient extends Context.Service<
  WikimediaClient,
  {
    /**
     * Sends a GET for `request` and decodes the JSON body through `schema`.
     * Fails with {@link InvalidRequest} for a host outside the allowed
     * families, {@link RateLimited} for a `429` / `503` or a `maxlag` /
     * `ratelimited` error body once `retry` (default {@link RetryPolicy}) is
     * exhausted, and {@link RequestFailed} for any other non-2xx status, a
     * transport error, any other Action API error body
     * ({@link ApiErrorFailure}), a body that does not match `schema`, or an
     * attempt that outlasts {@link RequestTimeout}.
     *
     * For an Action API request (`/w/api.php`) it also reads the body's
     * `warnings` block, MediaWiki's deprecation notices among them: each is
     * logged at `Warning` level once per host, module and text for this
     * client, and all of them annotate the attempt's span as
     * `wikimedia.warnings`.
     */
    readonly getJson: <S extends Schema.Top>(
      request: WikimediaRequest,
      schema: S,
      retry?: RetryOptions,
    ) => Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]>;
    /**
     * Sends a GET for `request` and returns the raw body as text, undecoded
     * (the REST/Parsoid HTML endpoints answer `text/html`). Fails with
     * {@link InvalidRequest} for a host outside the allowed families,
     * {@link RateLimited} for a `429` / `503` once `retry` (default
     * {@link RetryPolicy}) is exhausted, and {@link RequestFailed} for any
     * other non-2xx status, a transport error, or an attempt that outlasts
     * {@link RequestTimeout}.
     */
    readonly getText: (
      request: WikimediaRequest,
      retry?: RetryOptions,
    ) => Effect.Effect<string, WikimediaError>;
  }
>()("effect-wikimedia/Client") {
  /**
   * {@link WikimediaClient} layer over whatever `HttpClient` is in context.
   * Sets the `User-Agent` and `Api-User-Agent` headers to the
   * {@link UserAgent} in context when the layer is built ({@link USER_AGENT}
   * if none is provided).
   */
  static readonly layer: Layer.Layer<WikimediaClient, never, HttpClient.HttpClient> =
    Layer.effect(this)(makeWikimediaClient());

  /**
   * Production {@link WikimediaClient} layer, backed by the global `fetch`
   * via `FetchHttpClient`. Sets the `User-Agent` and `Api-User-Agent`
   * headers to the {@link UserAgent} in context when the layer is built; set
   * yours with
   * `Core.WikimediaClient.layerFetch.pipe(Layer.provideMerge(Layer.succeed(Core.UserAgent, ua)))`
   * (see {@link UserAgent} for which form reaches `Dumps.fromHttpRange` too).
   */
  static readonly layerFetch: Layer.Layer<WikimediaClient> = this.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
  );

  /**
   * The real {@link WikimediaClient} over a `fetch` that answers from
   * `routes` (see {@link WikimediaTestRoutes}) and never reaches the
   * network, for testing code that depends on the client. The client's own
   * policy still runs: host validation, headers, `maxlag`, status
   * classification, retries (under the {@link RetryPolicy} in context) and
   * decoding.
   *
   * @example
   * ```ts
   * import * as Effect from "effect/Effect";
   * import { Core } from "@thomasfosterau/effect-wikimedia";
   *
   * declare const program: Effect.Effect<void, Core.WikimediaError, Core.WikimediaClient>;
   *
   * const offline = program.pipe(
   *   Effect.provide(
   *     Core.WikimediaClient.layerTest({
   *       "action=query": { body: { query: { pages: [] } } },
   *       "/page/Douglas_Adams/html": { text: "<p>Douglas Adams</p>" },
   *       "": { status: 503, headers: { "retry-after": "1" } },
   *     }),
   *   ),
   * );
   * ```
   */
  static layerTest(
    routes: WikimediaTestRoutes,
    options?: WikimediaTestOptions,
  ): Layer.Layer<WikimediaClient> {
    return WikimediaClient.layer.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.sync(FetchHttpClient.Fetch)(() => testFetch(routes, options))),
    );
  }
}

/**
 * {@link WikimediaClient} layer over whatever `HttpClient` is in context: an
 * alias of {@link WikimediaClient.layer}.
 */
export const wikimediaClientLayer: Layer.Layer<WikimediaClient, never, HttpClient.HttpClient> =
  WikimediaClient.layer;

/**
 * Production {@link WikimediaClient} layer, backed by the global `fetch` via
 * `FetchHttpClient`: an alias of {@link WikimediaClient.layerFetch}. Set
 * your `User-Agent` with
 * `Core.wikimediaLayer.pipe(Layer.provideMerge(Layer.succeed(Core.UserAgent, ua)))`
 * (see {@link UserAgent} for which form reaches `Dumps.fromHttpRange` too).
 */
export const wikimediaLayer: Layer.Layer<WikimediaClient> = WikimediaClient.layerFetch;
