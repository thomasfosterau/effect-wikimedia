import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
   * Wikimedia families {@link normaliseWikimediaHost} accepts), `"path"` (an
   * unsafe WikimediaRequest path), `"title"` and `"filename"` (a page title or
   * Commons filename {@link normaliseTitle} rejects), `"revisionId"` (not a
   * positive integer), `"entityId"` (not a
   * Wikidata entity id), `"lexemeId"` (not a Wikidata lexeme id), `"query"` (a blank search or SPARQL query),
   * `"language"` and `"type"` (a malformed language code or entity type
   * for a Wikidata search), `"queryLength"` (a SPARQL query over the length limit) and
   * `"missingLimit"` (a SPARQL query with no `LIMIT` clause, sent without
   * `allowUnbounded`), and, for the Analytics API, `"project"`, `"country"`
   * and `"range"` (a start after its end). Typed as `string`, so a caller of {@link requireTitle}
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

/**
 * Why a {@link RequestFailed} request failed: the backend in use can't serve
 * the operation, so nothing was sent. Raised rather than silently falling
 * back to another backend, such as `Wikidata`'s REST layer for lexemes.
 */
export class UnsupportedFailure extends Schema.TaggedError<
  UnsupportedFailure,
  { readonly brand: unique symbol }
>()("UnsupportedFailure", {
  /** The operation asked for, such as `"getEntities"`. */
  operation: Schema.String,
  /** The backend that can't serve it, such as `"rest"`. */
  backend: Schema.String,
}) {}

/** The reasons a {@link RequestFailed} carries, told apart by `_tag`. */
export const RequestFailedReason = Schema.Union([
  HttpStatusFailure,
  TransportFailure,
  DecodeFailure,
  TimeoutFailure,
  ApiErrorFailure,
  UnsupportedFailure,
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
      UnsupportedFailure: ({ operation, backend }) =>
        `${operation} is not supported by the ${backend} backend`,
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

/**
 * An authenticated request ({@link WikimediaRequest.auth} `"user"`) could not
 * be made as the user. Never carries a token, in its fields or its message.
 */
export class AuthFailed extends Schema.TaggedError<AuthFailed, { readonly brand: unique symbol }>()(
  "AuthFailed",
  {
    /**
     * `"noCredentials"`: no {@link WikimediaAuth} in context. `"rejected"`: the
     * wiki refused the token (HTTP `401`, or an Action API `assert…failed`,
     * `notloggedin` or `mwoauth-invalid-authorization…` error) even after one
     * refresh. `"refreshFailed"`: getting a new access token failed, or no
     * refresh token is configured.
     */
    reason: Schema.Literals(["noCredentials", "rejected", "refreshFailed"]),
    /** What went wrong, for logs: an HTTP status, an API error code or a failure's tag. */
    detail: Schema.String,
  },
) {}

/** The typed error channel every {@link WikimediaClient} method fails on. */
export type WikimediaError = InvalidRequest | RequestFailed | RateLimited | AuthFailed;
