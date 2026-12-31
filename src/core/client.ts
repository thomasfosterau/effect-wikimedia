import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  type HttpClientError,
} from "effect/http";
import { normaliseWikimediaHost } from "./addressing.ts";
import { type CachedResponse, WikimediaCache, type WikimediaCacheMode } from "./cache.ts";
import {
  AuthFailed,
  DecodeFailure,
  HttpStatusFailure,
  InvalidRequest,
  RateLimited,
  RequestFailed,
  TimeoutFailure,
  TransportFailure,
  type WikimediaError,
} from "./errors.ts";
import { ACTION_API_PATH, DEFAULT_MAXLAG_SECONDS, UserAgent } from "./identity.ts";
import { MAX_TEXT_FIELD_LENGTH } from "./lenient.ts";
import {
  detectApiError,
  MAX_ERROR_CODE_LENGTH,
  MaxConcurrentRequests,
  parseRetryAfterHeader,
  RATE_LIMIT_CODES,
  RequestTimeout,
  type RetryOptions,
  RetryPolicy,
  withMaxlagRetry,
} from "./retry.ts";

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
 *
 * A request with {@link WikimediaRequest.auth} `"user"` is made as the user
 * instead; see there.
 */
export interface WikimediaRequest {
  /** The wiki host, e.g. `"en.wikipedia.org"` — validated by {@link normaliseWikimediaHost}. */
  readonly host: string;
  /**
   * The fixed API path, e.g. `"/w/api.php"` or `"/w/rest.php/v1/page/Douglas_Adams"`;
   * it must start with a single `/` and contain no backslashes or control characters.
   * One that resolves to `"/w/api.php"` adds `origin=*` to the query string.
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
  /**
   * `"anonymous"` (the default) or `"user"`. A `"user"` request takes its
   * bearer token from the {@link WikimediaAuth} in context, failing with
   * {@link AuthFailed} (`"noCredentials"`) when there is none, and sends it
   * as `Authorization: Bearer`. On the Action API it gets no `origin=*`: it
   * carries `assert=user` (or `bot`, from {@link WikimediaAuth}) so a lost
   * session fails instead of acting anonymously, and `crossorigin` when
   * {@link WikimediaAuth} says so (in a browser, by default). A `401`, or an
   * Action API `assert…failed`, `notloggedin` or
   * `mwoauth-invalid-authorization…` error, refreshes the token once and
   * repeats the request once; a second rejection is {@link AuthFailed}
   * (`"rejected"`).
   */
  readonly auth?: "anonymous" | "user";
  /**
   * How an anonymous GET uses a {@link WikimediaCache} in context. `"default"`
   * serves a fresh entry or revalidates a stale one, `"revalidate"` always
   * revalidates, and `"no-store"` bypasses both reads and writes. Defaults to
   * `"default"`. Authenticated requests, POSTs and streams always bypass it.
   */
  readonly cache?: WikimediaCacheMode;
  /**
   * How long a cached response stays fresh in seconds when
   * {@link WikimediaRequest.cache} is `"default"`. Defaults to `0`, so repeated
   * requests revalidate instead of being served directly from the cache.
   */
  readonly cacheMaxAgeSeconds?: number;
}

/** What an authenticated request adds to its Action API query string. */
interface AuthParams {
  readonly assert: "user" | "bot";
  readonly crossorigin: boolean;
}

/** The URL of `request` before its query string is added. */
const requestUrl = (request: WikimediaRequest): URL =>
  new URL(`https://${request.host}${request.path}`);

const hasInvalidPathCharacters = (path: string): boolean =>
  Array.some(
    globalThis.Array.from({ length: path.length }, (_, index) => index),
    (index) => {
      const code = path.charCodeAt(index);
      return code === 0x5c || code < 0x20 || code === 0x7f;
    },
  );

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
      Array.map(Record.toEntries(warnings), ([module, entry]) => {
        const text =
          Predicate.isObjectOrArray(entry) &&
          Predicate.hasProperty(entry, "*") &&
          Predicate.isString(entry["*"])
            ? entry["*"]
            : Predicate.isObjectOrArray(entry) &&
                Predicate.hasProperty(entry, "warnings") &&
                Predicate.isString(entry.warnings)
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
function buildUrl(request: WikimediaRequest, auth: Option.Option<AuthParams>): string {
  const url = requestUrl(request);
  const search = new URLSearchParams(request.params ?? {});
  const maxlag = request.maxlagSeconds ?? Option.some(DEFAULT_MAXLAG_SECONDS);
  if (Option.isSome(maxlag)) search.set("maxlag", globalThis.String(maxlag.value));
  if (url.pathname === ACTION_API_PATH) {
    if (Option.isSome(auth)) {
      if (!search.has("assert")) search.set("assert", auth.value.assert);
      if (auth.value.crossorigin && !search.has("crossorigin")) search.set("crossorigin", "");
    } else if (!search.has("origin") && !search.has("crossorigin")) {
      search.set("origin", "*");
    }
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
const fromHttpClientError = (
  error: HttpClientError.HttpClientError,
  sensitive = false,
): RequestFailed => {
  // The error holds the request, headers and body included: for a request
  // carrying a token or a form, keep only its message (method, URL, reason).
  const cause = sensitive ? error.message : error;
  return new RequestFailed({
    reason:
      Predicate.isTagged(error.reason, "DecodeError") ||
      Predicate.isTagged(error.reason, "EmptyBodyError")
        ? new DecodeFailure({ cause })
        : new TransportFailure({ cause }),
  });
};

/** Action API error codes that mean the wiki did not accept the request's credentials. */
const isAuthErrorCode = (code: string): boolean =>
  code === "notloggedin" ||
  (code.startsWith("assert") && code.endsWith("failed")) ||
  code.startsWith("mwoauth-invalid-authorization");

/** Whether `error` is the wiki refusing a request's token, which a refresh may fix. */
const isRejected = (error: WikimediaError): boolean =>
  Predicate.isTagged(error, "AuthFailed") && error.reason === "rejected";

/** How authenticated Action API requests identify themselves and reach the wiki. */
export interface AuthOptions {
  /**
   * The `assert` every authenticated Action API request carries, so a lost
   * session fails with {@link AuthFailed} instead of acting anonymously:
   * `"user"` (the default) or `"bot"`, for an account with the bot right.
   */
  readonly assert?: "user" | "bot";
  /**
   * Whether to send MediaWiki's authenticated CORS parameter `crossorigin`,
   * for a browser page on another origin. Defaults to `true` where a
   * `document` exists and `false` elsewhere.
   */
  readonly crossorigin?: boolean;
}

/**
 * Where {@link WikimediaClient} gets the bearer token for a request whose
 * {@link WikimediaRequest.auth} is `"user"`. Anonymous requests never read it.
 */
export class WikimediaAuth extends Context.Service<
  WikimediaAuth,
  {
    /** The current access token, refreshed first when it has expired and can be refreshed. */
    readonly accessToken: Effect.Effect<Redacted.Redacted, AuthFailed>;
    /**
     * Gets a new access token after the wiki rejected the current one. Fails
     * with {@link AuthFailed} (`"refreshFailed"`) when it cannot.
     */
    readonly refresh: Effect.Effect<Redacted.Redacted, AuthFailed>;
    /** The `assert` value for authenticated Action API requests. */
    readonly assert: "user" | "bot";
    /** Whether authenticated Action API requests send `crossorigin`. */
    readonly crossorigin: boolean;
  }
>()("effect-wikimedia/WikimediaAuth") {
  /**
   * A fixed access token, such as an owner-only OAuth 2 consumer's. A token
   * the wiki rejects is not refreshed: the request fails with
   * {@link AuthFailed} (`"rejected"`).
   */
  static layerStatic(token: Redacted.Redacted, options?: AuthOptions): Layer.Layer<WikimediaAuth> {
    return Layer.succeed(WikimediaAuth)({
      accessToken: Effect.succeed(token),
      refresh: Effect.fail(
        new AuthFailed({
          reason: "rejected",
          detail: "the wiki rejected the token, and no refresh token is configured",
        }),
      ),
      ...resolveOptions(options),
    });
  }

  /**
   * Access tokens from a MediaWiki OAuth 2 provider
   * (`rest.php/oauth2/access_token`), got with a refresh token and kept until
   * a minute before they expire. A refresh token the provider rotates is
   * replaced by the new one. The token endpoint is called through the
   * {@link WikimediaClient} in context, so it gets the same User-Agent,
   * host validation and rate-limit handling as every other request.
   */
  static layerOAuth2(options: OAuth2Options): Layer.Layer<WikimediaAuth, never, WikimediaClient> {
    return Layer.effect(WikimediaAuth)(makeOAuth2(options));
  }
}

/** Options for {@link WikimediaAuth.layerOAuth2}. */
export interface OAuth2Options extends AuthOptions {
  /** The wiki that issued the token, e.g. `"meta.wikimedia.org"`. */
  readonly host: string;
  /** The OAuth 2 consumer's client id. */
  readonly clientId: string;
  /** The consumer's secret; leave it out for a non-confidential client. */
  readonly clientSecret?: Redacted.Redacted;
  /** The refresh token the authorization flow gave the application. */
  readonly refreshToken: Redacted.Redacted;
}

/** The OAuth 2 token endpoint's answer to a `refresh_token` grant. */
const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.optional(Schema.Finite),
  refresh_token: Schema.optional(Schema.String),
});

/** Seconds before its expiry that a cached token is treated as expired. */
const EXPIRY_MARGIN_SECONDS = 60;

/** A cached access token and the clock time (ms) it stops being used, if it expires. */
interface CachedToken {
  readonly token: Redacted.Redacted;
  readonly expiresAt: Option.Option<number>;
}

const resolveOptions = (options?: AuthOptions) => ({
  assert: options?.assert ?? "user",
  crossorigin: options?.crossorigin ?? Predicate.hasProperty(globalThis, "document"),
});

/**
 * A token-free account of a failed token request: its tag, and the status or
 * API error code where there is one. A decode failure's own message could
 * quote the response, token included, so it is never used.
 */
const safeDetail = (error: WikimediaError): string =>
  Match.valueTags(error, {
    RequestFailed: ({ reason }) =>
      Match.valueTags(reason, {
        HttpStatusFailure: ({ status }) => `token endpoint returned HTTP ${status}`,
        ApiErrorFailure: ({ code }) => `token endpoint error ${code}`,
        TransportFailure: () => "token endpoint unreachable",
        DecodeFailure: () => "token endpoint answered in an unexpected shape",
        TimeoutFailure: () => "token endpoint timed out",
        UnsupportedFailure: () => "token endpoint not supported",
      }),
    RateLimited: () => "token endpoint rate-limited the request",
    InvalidRequest: ({ kind }) => `token endpoint request invalid (${kind})`,
    AuthFailed: ({ detail }) => detail,
  });

const makeOAuth2 = (
  options: OAuth2Options,
): Effect.Effect<WikimediaAuth["Service"], never, WikimediaClient> =>
  Effect.gen(function* () {
    const client = yield* WikimediaClient;
    const refreshToken = yield* SynchronizedRef.make(options.refreshToken);
    const cache = yield* SynchronizedRef.make(Option.none<CachedToken>());

    const fetchToken: Effect.Effect<CachedToken, AuthFailed> = SynchronizedRef.modifyEffect(
      refreshToken,
      (current) =>
        Effect.gen(function* () {
          const response = yield* client
            .postForm(
              {
                host: options.host,
                path: "/w/rest.php/oauth2/access_token",
                maxlagSeconds: Option.none(),
              },
              {
                grant_type: "refresh_token",
                refresh_token: Redacted.value(current),
                client_id: options.clientId,
                ...(options.clientSecret !== undefined && {
                  client_secret: Redacted.value(options.clientSecret),
                }),
              },
              TokenResponse,
            )
            .pipe(
              Effect.mapError(
                (error) => new AuthFailed({ reason: "refreshFailed", detail: safeDetail(error) }),
              ),
            );
          const now = yield* Clock.currentTimeMillis;

          const cached: CachedToken = {
            token: Redacted.make(response.access_token),
            expiresAt: Option.map(
              Option.fromUndefinedOr(response.expires_in),
              (seconds) => now + (seconds - EXPIRY_MARGIN_SECONDS) * 1000,
            ),
          };
          const next = Option.match(Option.fromUndefinedOr(response.refresh_token), {
            onNone: () => current,
            onSome: (rotated) => Redacted.make(rotated),
          });
          return [cached, next] as const;
        }),
    );

    const accessToken = SynchronizedRef.modifyEffect(cache, (cached) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const fresh = Option.filter(cached, ({ expiresAt }) =>
          Option.match(expiresAt, { onNone: () => true, onSome: (at) => now < at }),
        );
        const usable = Option.isSome(fresh) ? fresh.value : yield* fetchToken;

        return [usable.token, Option.some(usable)] as const;
      }),
    );

    const refresh = SynchronizedRef.modifyEffect(cache, () =>
      Effect.map(fetchToken, (renewed) => [renewed.token, Option.some(renewed)] as const),
    );

    return WikimediaAuth.of({ accessToken, refresh, ...resolveOptions(options) });
  });

/**
 * The {@link WikimediaAuth} in context, or {@link AuthFailed} (`"noCredentials"`).
 */
const requireAuth: Effect.Effect<WikimediaAuth["Service"], AuthFailed> = Effect.flatMap(
  Effect.serviceOption(WikimediaAuth),
  (auth) =>
    Effect.fromOption(auth).pipe(
      Effect.mapError(
        () =>
          new AuthFailed({
            reason: "noCredentials",
            detail: "an authenticated request needs a WikimediaAuth in context",
          }),
      ),
    ),
);

/**
 * Normalises `request.host` and validates `request.path`, failing with
 * {@link InvalidRequest} for a host outside the allowed Wikimedia families or
 * a path that could change the URL authority or origin.
 */
const validated = (request: WikimediaRequest): Effect.Effect<WikimediaRequest, InvalidRequest> =>
  Effect.gen(function* () {
    const host = yield* Effect.fromOption(
      normaliseWikimediaHost(request.host),
      () => new InvalidRequest({ kind: "host", value: request.host }),
    );
    const valid = { ...request, host };
    const url = Option.liftThrowable(requestUrl)(valid);
    if (
      Option.isNone(url) ||
      url.value.origin !== `https://${host}` ||
      url.value.username !== "" ||
      url.value.password !== "" ||
      !valid.path.startsWith("/") ||
      valid.path.startsWith("//") ||
      hasInvalidPathCharacters(valid.path)
    ) {
      return yield* new InvalidRequest({ kind: "path", value: request.path });
    }

    return valid;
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
  Predicate.isTagged(error, "RateLimited")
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
/** `effect`, failing with a {@link TimeoutFailure} once {@link RequestTimeout} passes. */
const withRequestTimeout = <A, R>(effect: Effect.Effect<A, WikimediaError, R>) =>
  Effect.gen(function* () {
    const timeout = Duration.fromInputUnsafe(yield* RequestTimeout);
    return yield* effect.pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new RequestFailed({
              reason: new TimeoutFailure({ millis: Duration.toMillis(timeout) }),
            }),
          ),
      }),
    );
  });

const send = <A, R>(
  attempt: Effect.Effect<A, WikimediaError, R>,
  gate: HostGate,
  retry?: RetryOptions,
): Effect.Effect<A, WikimediaError, R> =>
  Effect.gen(function* () {
    const policy = retry ?? (yield* RetryPolicy);
    const timed = withRequestTimeout(attempt).pipe(
      Effect.withSpan("WikimediaClient.attempt"),
      Effect.tapError((error) => pauseHost(gate, error)),
    );
    return yield* withMaxlagRetry(
      Semaphore.withPermit(gate.semaphore)(Effect.andThen(awaitHost(gate, policy), timed)),
      policy,
    );
  });

/** The cache state for one anonymous GET. */
interface CacheCall {
  readonly service: WikimediaCache["Service"];
  readonly key: string;
  readonly cached: Option.Option<CachedResponse>;
  readonly fresh: Option.Option<CachedResponse>;
}

/** How one request is sent: its credentials, its form body, and whether its errors must drop the request. */
interface Call {
  readonly auth: Option.Option<WikimediaAuth["Service"]>;
  readonly form: Option.Option<Readonly<Record<string, string>>>;
  readonly sensitive: boolean;
  readonly cache: Option.Option<CacheCall>;
}

interface RequestCache {
  readonly headers: Readonly<Record<string, string>>;
  readonly cache: Option.Option<CacheCall>;
  readonly fresh: Option.Option<CachedResponse>;
  readonly revalidating: Option.Option<CachedResponse>;
}

interface ProcessedResponse {
  readonly response: HttpClientResponse.HttpClientResponse;
  readonly request: HttpClientRequest.HttpClientRequest;
  readonly cache: Option.Option<CacheCall>;
  readonly revalidating: Option.Option<CachedResponse>;
  readonly fresh: boolean;
}

interface PendingCache {
  readonly cache: CacheCall;
  readonly value: CachedResponse;
}

interface ResolvedResponse {
  readonly response: HttpClientResponse.HttpClientResponse;
  readonly pending: Option.Option<PendingCache>;
}

const cacheKey = (request: WikimediaRequest): string => {
  const url = new URL(buildUrl(request, Option.none()));
  const params = Array.sort(
    globalThis.Array.from(url.searchParams.entries()),
    Order.Tuple([Order.String, Order.String]),
  );
  url.search = new URLSearchParams(params).toString();
  return url.toString();
};

const REPRESENTATION_HEADERS = ["content-type", "etag", "last-modified"] as const;

const representationHeaders = (headers: Headers.Headers): Readonly<Record<string, string>> =>
  Record.fromEntries(
    Array.filterMap(REPRESENTATION_HEADERS, (name) =>
      Result.fromOption(
        Option.map(Headers.get(headers, name), (value) => [name, value] as const),
        () => undefined,
      ),
    ),
  );

const hasValidators = (headers: Readonly<Record<string, string>>): boolean =>
  headers.etag !== undefined || headers["last-modified"] !== undefined;

const conditionalHeaders = (cached: CachedResponse) =>
  Record.fromEntries(
    Array.filterMap(
      [
        ["if-none-match", cached.headers.etag],
        ["if-modified-since", cached.headers["last-modified"]],
      ] as const,
      ([name, value]) =>
        Result.fromOption(
          Option.map(Option.fromUndefinedOr(value), (present) => [name, present] as const),
          () => undefined,
        ),
    ),
  );

const replayResponse = (
  request: HttpClientRequest.HttpClientRequest,
  cached: CachedResponse,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      String.isEmpty(cached.body) && [204, 205, 304].includes(cached.status) ? null : cached.body,
      { status: cached.status, headers: cached.headers },
    ),
  );

const freshCached = (call: Call): Option.Option<CachedResponse> =>
  Option.flatMap(call.cache, (cache) => cache.fresh);

const requestCache = (call: Call, headers: Readonly<Record<string, string>>): RequestCache => {
  const cache = call.cache;
  const fresh = freshCached(call);
  const revalidating = Option.isSome(fresh)
    ? Option.none()
    : Option.flatMap(cache, (current) =>
        Option.filter(current.cached, ({ headers: cachedHeaders }) => hasValidators(cachedHeaders)),
      );
  return {
    headers: Option.match(revalidating, {
      onNone: () => headers,
      onSome: (cached) => ({ ...headers, ...conditionalHeaders(cached) }),
    }),
    cache,
    fresh,
    revalidating,
  };
};

const responseFailure = (
  response: HttpClientResponse.HttpClientResponse,
  auth: Option.Option<WikimediaAuth["Service"]>,
): Option.Option<WikimediaError> => {
  if (response.status === 401 && Option.isSome(auth)) {
    return Option.some(
      new AuthFailed({ reason: "rejected", detail: "wikimedia returned HTTP 401" }),
    );
  }
  if (response.status === 429 || response.status === 503) {
    return Option.some(
      new RateLimited({ retryAfterSeconds: retryAfterSeconds(response.headers["retry-after"]) }),
    );
  }
  if (response.status < 200 || response.status >= 300) {
    return Option.some(
      new RequestFailed({ reason: new HttpStatusFailure({ status: response.status }) }),
    );
  }
  return Option.none();
};

const prepareNetworkResponse = (
  request: HttpClientRequest.HttpClientRequest,
  response: HttpClientResponse.HttpClientResponse,
  cache: CacheCall,
): Effect.Effect<ResolvedResponse, WikimediaError> =>
  Effect.gen(function* () {
    const headers = representationHeaders(response.headers);
    if (!hasValidators(headers) || Headers.has(request.headers, "authorization")) {
      return { response, pending: Option.none() };
    }
    const body = yield* response.text.pipe(
      Effect.mapError((error) => fromHttpClientError(error, false)),
    );
    const cached: CachedResponse = {
      status: response.status,
      body,
      headers,
      storedAt: yield* Clock.currentTimeMillis,
    };

    return {
      response: replayResponse(request, cached),
      pending: Option.some({ cache, value: cached }),
    };
  });

const revalidatedResponse = (
  request: HttpClientRequest.HttpClientRequest,
  response: HttpClientResponse.HttpClientResponse,
  cache: CacheCall,
  cached: CachedResponse,
): Effect.Effect<ResolvedResponse> =>
  Effect.gen(function* () {
    const refreshed: CachedResponse = {
      ...cached,
      headers: { ...cached.headers, ...representationHeaders(response.headers) },
      storedAt: yield* Clock.currentTimeMillis,
    };

    return {
      response: replayResponse(request, refreshed),
      pending: Option.some({ cache, value: refreshed }),
    };
  });

const commitCache = (pending: Option.Option<PendingCache>): Effect.Effect<void> =>
  Option.match(pending, {
    onNone: () => Effect.void,
    onSome: ({ cache, value }) => cache.service.set(cache.key, value),
  });

const prepareCache = (request: WikimediaRequest, call: Call): Effect.Effect<Call> => {
  const mode = request.cache ?? "default";
  if (mode === "no-store" || Option.isSome(call.auth) || Option.isSome(call.form)) {
    return Effect.succeed(call);
  }
  return Effect.gen(function* () {
    const service = yield* Effect.serviceOption(WikimediaCache);
    if (Option.isNone(service)) return call;
    const key = cacheKey(request);
    const stored = yield* service.value.get(key);
    const cached = Option.filter(stored, ({ headers }) => hasValidators(headers));
    const maxAgeSeconds = Math.max(0, request.cacheMaxAgeSeconds ?? 0);
    const now = yield* Clock.currentTimeMillis;

    const fresh =
      mode === "default" &&
      Option.isSome(cached) &&
      now - cached.value.storedAt < maxAgeSeconds * 1000
        ? cached
        : Option.none();
    return {
      ...call,
      cache: Option.some({ service: service.value, key, cached, fresh }),
    };
  });
};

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
        (withAgent) =>
          Option.isSome(Headers.get(withAgent.headers, "accept"))
            ? withAgent
            : HttpClientRequest.acceptJson(withAgent),
      ),
    ),
  );

  const processRequest = (
    request: HttpClientRequest.HttpClientRequest,
    call: Call,
    cache: RequestCache,
  ): Effect.Effect<ProcessedResponse, WikimediaError> =>
    Effect.gen(function* () {
      const fetchOptions = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
      return yield* Effect.gen(function* () {
        const preprocessed = yield* client.preprocess(request);
        const bypassCache =
          Option.isSome(cache.cache) && Headers.has(preprocessed.headers, "authorization");
        const effectiveCache = bypassCache ? Option.none() : cache.cache;
        const effectiveFresh = bypassCache ? Option.none() : cache.fresh;
        const effectiveRevalidating = bypassCache ? Option.none() : cache.revalidating;
        if (Option.isSome(effectiveFresh)) {
          return {
            response: replayResponse(preprocessed, effectiveFresh.value),
            request: preprocessed,
            cache: effectiveCache,
            revalidating: effectiveRevalidating,
            fresh: true,
          };
        }
        const sentRequest = bypassCache
          ? preprocessed.pipe(
              HttpClientRequest.removeHeader("if-none-match"),
              HttpClientRequest.removeHeader("if-modified-since"),
            )
          : preprocessed;
        const response = yield* client.postprocess(Effect.succeed(sentRequest));

        return {
          response,
          request: sentRequest,
          cache: effectiveCache,
          revalidating: effectiveRevalidating,
          fresh: false,
        };
      }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          ...Option.getOrElse(fetchOptions, () => ({})),
          redirect: "manual",
        }),
        Effect.mapError((error) => fromHttpClientError(error, call.sensitive)),
      );
    });

  /**
   * Runs one attempt for a validated request and classifies the response:
   * a `429`/`503` becomes {@link RateLimited}, any other non-2xx becomes
   * {@link RequestFailed}. Shared by `getJson` and `getText` so the
   * status-classification logic exists once.
   */
  const respond = Effect.fnUntraced(function* (
    validRequest: WikimediaRequest,
    call: Call,
    headers: Readonly<Record<string, string>> = {},
  ) {
    yield* Effect.annotateCurrentSpan({
      "wikimedia.host": validRequest.host,
      "wikimedia.path": validRequest.path,
    });
    const url = buildUrl(validRequest, call.auth);
    const cache = requestCache(call, headers);
    const base = Option.match(call.form, {
      onNone: () => HttpClientRequest.get(url),
      onSome: (form) => HttpClientRequest.post(url).pipe(HttpClientRequest.bodyUrlParams(form)),
    });
    const withHeaders = HttpClientRequest.setHeaders(base, cache.headers);
    const request = Option.isSome(call.auth)
      ? HttpClientRequest.bearerToken(withHeaders, yield* call.auth.value.accessToken)
      : withHeaders;
    const processed = yield* processRequest(request, call, cache);
    if (processed.fresh) return { response: processed.response, pending: Option.none() };
    const { response } = processed;
    yield* Effect.annotateCurrentSpan("http.response.status_code", response.status);
    if (
      response.status === 304 &&
      Option.isSome(processed.cache) &&
      Option.isSome(processed.revalidating)
    ) {
      return yield* revalidatedResponse(
        processed.request,
        response,
        processed.cache.value,
        processed.revalidating.value,
      );
    }
    const failure = responseFailure(response, call.auth);
    if (Option.isSome(failure)) return yield* failure.value;

    return Option.isSome(processed.cache)
      ? yield* prepareNetworkResponse(processed.request, response, processed.cache.value)
      : { response, pending: Option.none() };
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
    if (!Array.isReadonlyArrayNonEmpty(warnings)) return;
    yield* Effect.annotateCurrentSpan(
      "wikimedia.warnings",
      Array.map(warnings, ([module, text]) => `${module}: ${text}`).join("\n"),
    );
    const unseen = Array.filter(warnings, ([module, text]) => {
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
    call: Call,
  ): Effect.fn.Return<S["Type"], WikimediaError, S["DecodingServices"]> {
    const { response, pending } = yield* respond(request, call);
    const body = yield* response.json.pipe(
      Effect.mapError((error) => fromHttpClientError(error, call.sensitive)),
    );
    if (isActionApi(request)) {
      yield* reportWarnings(request, body);
      const apiError = detectApiError(body);
      if (Option.isSome(apiError)) {
        yield* Effect.annotateCurrentSpan("wikimedia.error.code", apiError.value.code);
        if (Option.isSome(call.auth) && isAuthErrorCode(apiError.value.code)) {
          return yield* new AuthFailed({
            reason: "rejected",
            detail: `wikimedia API error ${apiError.value.code}`,
          });
        }
        return yield* HashSet.has(RATE_LIMIT_CODES, apiError.value.code)
          ? new RateLimited({
              retryAfterSeconds: retryAfterSeconds(response.headers["retry-after"]),
            })
          : new RequestFailed({ reason: apiError.value });
      }
    }
    const decoded = yield* Schema.decodeEffect(schema)(body).pipe(
      Effect.mapError(
        (error) => new RequestFailed({ reason: new DecodeFailure({ cause: error }) }),
      ),
    );
    yield* commitCache(pending);

    return decoded;
  });

  /**
   * Validates `request`, reads its credentials, and sends `attempt` through
   * {@link send}; an authenticated request the wiki rejects is sent once more
   * after a token refresh.
   */
  const execute = <A, R>(
    request: WikimediaRequest,
    form: Option.Option<Record<string, string>>,
    attempt: (valid: WikimediaRequest, call: Call) => Effect.Effect<A, WikimediaError, R>,
    retry?: RetryOptions,
  ): Effect.Effect<A, WikimediaError, R> =>
    Effect.gen(function* () {
      const valid = yield* validated(request);
      const auth = request.auth === "user" ? Option.some(yield* requireAuth) : Option.none();
      const baseCall: Call = {
        auth,
        form,
        sensitive: Option.isSome(auth) || Option.isSome(form),
        cache: Option.none(),
      };
      const call = yield* prepareCache(valid, baseCall);
      const run = attempt(valid, call);
      const once = Option.isSome(freshCached(call)) ? run : send(run, hostGate(valid.host), retry);
      return yield* Option.match(auth, {
        onNone: () => once,
        onSome: (service) =>
          once.pipe(Effect.catchIf(isRejected, () => Effect.andThen(service.refresh, once))),
      });
    });

  const getJson = <S extends Schema.Top>(
    request: WikimediaRequest,
    schema: S,
    retry?: RetryOptions,
  ): Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]> =>
    execute(request, Option.none(), (valid, call) => getJsonOnce(valid, schema, call), retry);

  const postForm = <S extends Schema.Top>(
    request: WikimediaRequest,
    body: Readonly<Record<string, string>>,
    schema: S,
    retry?: RetryOptions,
  ): Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]> =>
    execute(request, Option.some(body), (valid, call) => getJsonOnce(valid, schema, call), retry);

  const getText = (
    request: WikimediaRequest,
    retry?: RetryOptions,
  ): Effect.Effect<string, WikimediaError> =>
    execute(
      request,
      Option.none(),
      (valid, call) =>
        Effect.gen(function* () {
          const { response, pending } = yield* respond(valid, call);
          const text = yield* response.text.pipe(
            Effect.mapError((error) => fromHttpClientError(error, call.sensitive)),
          );
          yield* commitCache(pending);

          return text;
        }),
      retry,
    );

  const getStream = (
    request: WikimediaRequest,
    headers?: Readonly<Record<string, string>>,
  ): Stream.Stream<Uint8Array, WikimediaError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const valid = yield* validated(request);
        const call: Call = {
          auth: Option.none(),
          form: Option.none(),
          sensitive: false,
          cache: Option.none(),
        };
        const { response } = yield* withRequestTimeout(respond(valid, call, headers)).pipe(
          Effect.withSpan("WikimediaClient.connect"),
        );

        return Stream.mapError(response.stream, (error) => fromHttpClientError(error, false));
      }),
    );

  return { getJson, getText, getStream, postForm } as const;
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
    if (Predicate.isFunction(routes)) return routes(request);
    return Option.match(
      Array.findFirst(Record.keys(routes), (key) => request.url.includes(key)),
      {
        onNone: () => notFound,
        onSome: (key) => {
          const answer = routes[key];
          if (answer === undefined) return notFound;
          if (!Array.isArray(answer)) return answer;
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
 * HTTP redirects are refused rather than followed.
 */
export class WikimediaClient extends Context.Service<
  WikimediaClient,
  {
    /**
     * Sends a GET for `request` and decodes the JSON body through `schema`.
     * Fails with {@link InvalidRequest} for an invalid host or path,
     * {@link RateLimited} for a `429` / `503` or a `maxlag` / `ratelimited`
     * error body once `retry` (default {@link RetryPolicy}) is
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
     * {@link InvalidRequest} for an invalid host or path, {@link RateLimited}
     * for a `429` / `503` once `retry` (default
     * {@link RetryPolicy}) is exhausted, and {@link RequestFailed} for any
     * other non-2xx status, a transport error, or an attempt that outlasts
     * {@link RequestTimeout}.
     */
    readonly getText: (
      request: WikimediaRequest,
      retry?: RetryOptions,
    ) => Effect.Effect<string, WikimediaError>;
    /**
     * Sends a GET for `request`, adding `headers`, and streams the body's
     * bytes as they arrive, for long-lived responses such as Server-Sent
     * Events. Only the connection is held to {@link RequestTimeout}: once a
     * `2xx` answer arrives, the body streams for as long as the server sends
     * it. The request is anonymous, holds no {@link MaxConcurrentRequests}
     * slot and is never retried; a caller that resumes reconnects itself.
     * Fails with {@link InvalidRequest} for an invalid host or path,
     * {@link RateLimited} for a `429` / `503`, and {@link RequestFailed} for
     * any other non-2xx status, a transport error
     * (while connecting or mid-body) or a connection that outlasts
     * {@link RequestTimeout}. Interrupting the stream cancels the body.
     * An `accept` in `headers` replaces the default `application/json`.
     */
    readonly getStream: (
      request: WikimediaRequest,
      headers?: Readonly<Record<string, string>>,
    ) => Stream.Stream<Uint8Array, WikimediaError>;
    /**
     * Sends a POST for `request` with `body` as an
     * `application/x-www-form-urlencoded` form, and decodes the JSON answer
     * as `getJson` does, failing the same ways. The
     * query string is built as for a GET (`maxlag`, `origin=*` or the
     * {@link WikimediaRequest.auth} parameters), so form fields stay out of
     * the URL. Retries follow `retry` (default {@link RetryPolicy}), which
     * repeats a request only on a {@link RateLimited} answer: a `maxlag` or
     * `ratelimited` error, a `429` or a `503`, which MediaWiki sends without
     * performing the request. A transport failure or timeout is never
     * retried, since a write may have happened. A failure never carries the
     * request, so neither the form nor a token reaches an error.
     */
    readonly postForm: <S extends Schema.Top>(
      request: WikimediaRequest,
      body: Readonly<Record<string, string>>,
      schema: S,
      retry?: RetryOptions,
    ) => Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]>;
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
   * policy still runs: host and path validation, redirect refusal, headers,
   * `maxlag`, status classification, retries (under the {@link RetryPolicy} in
   * context) and decoding.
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
