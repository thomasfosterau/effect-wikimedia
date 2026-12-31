import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ApiErrorFailure, RequestFailed, type WikimediaError } from "./errors.ts";
import { DEFAULT_MAXLAG_SECONDS } from "./identity.ts";
import { sanitiseText } from "./lenient.ts";

/**
 * Parses an HTTP `Retry-After` header value. Only the integer-seconds form
 * is supported (the HTTP-date form is rare from Wikimedia and not needed by
 * this package); returns `None` for anything else, including a missing
 * header.
 */
export function parseRetryAfterHeader(value?: string): Option.Option<number> {
  if (!Predicate.isString(value)) return Option.none();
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
    Predicate.isObjectOrArray(body) &&
    Predicate.hasProperty(body, "error") &&
    Predicate.isObjectOrArray(body.error) &&
    Predicate.hasProperty(body.error, "code") &&
    body.error.code === "maxlag";
  return isMaxlag ? Option.some(DEFAULT_MAXLAG_SECONDS) : Option.none();
}

/** The Action API's error envelope, in the default (`bc`) error format. */
const ApiErrorEnvelope = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, info: Schema.optional(Schema.Unknown) }),
});

/** The Action API error codes that mean "slow down" and become {@link RateLimited}. */
export const RATE_LIMIT_CODES: HashSet.HashSet<string> = HashSet.make("maxlag", "ratelimited");

/** Upper bound on an error code copied from an untrusted response body. */
export const MAX_ERROR_CODE_LENGTH = 200;

/**
 * Reads an Action API error envelope (`{ "error": { "code": … } }`) from
 * `body`: `None` when the body is not one.
 */
export const detectApiError = (body: Schema.Json): Option.Option<ApiErrorFailure> =>
  Option.map(Schema.decodeUnknownOption(ApiErrorEnvelope)(body), ({ error }) =>
    ApiErrorFailure.make({
      code: error.code.slice(0, MAX_ERROR_CODE_LENGTH),
      info: Predicate.isString(error.info) ? sanitiseText(error.info) : Option.none(),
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
          Predicate.isTagged(error.reason, "ApiErrorFailure") &&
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
        Predicate.isTagged(input, "RateLimited") &&
        input.retryAfterSeconds <= options.maxDelaySeconds,
    ),
    Schedule.modifyDelay(({ input, attempt }) => {
      const seconds = Predicate.isTagged(input, "RateLimited") ? input.retryAfterSeconds : 0;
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
