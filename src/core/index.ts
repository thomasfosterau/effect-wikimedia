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

export { type CachedResponse, WikimediaCache, type WikimediaCacheMode } from "./cache.ts";
export { DEFAULT_MAXLAG_SECONDS, USER_AGENT, UserAgent, userAgentFromConfig } from "./identity.ts";
export {
  ApiErrorFailure,
  AuthFailed,
  DecodeFailure,
  HttpStatusFailure,
  InvalidRequest,
  RateLimited,
  RequestFailed,
  RequestFailedReason,
  TimeoutFailure,
  UnsupportedFailure,
  TransportFailure,
  type WikimediaError,
} from "./errors.ts";
export {
  MAX_TITLE_LENGTH,
  normaliseTitle,
  normaliseWikimediaHost,
  requireRevisionId,
  requireTitle,
} from "./addressing.ts";
export {
  lenient,
  lenientArray,
  lenientDrops,
  lenientField,
  MAX_TEXT_FIELD_LENGTH,
  sanitiseText,
  toNonNegativeInt,
} from "./lenient.ts";
export {
  absentOnApiError,
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_RETRY_OPTIONS,
  detectMaxlagSignal,
  MaxConcurrentRequests,
  maxlagSchedule,
  parseRetryAfterHeader,
  RequestTimeout,
  type RetryOptions,
  RetryPolicy,
  withMaxlagRetry,
} from "./retry.ts";
export {
  type AuthOptions,
  type OAuth2Options,
  WikimediaAuth,
  WikimediaClient,
  wikimediaClientLayer,
  wikimediaLayer,
  type WikimediaRequest,
  type WikimediaTestOptions,
  type WikimediaTestResponse,
  type WikimediaTestRoutes,
} from "./client.ts";
