import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Layer from "effect/Layer";
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientError } from "effect/http";
import { normaliseWikimediaHost } from "./addressing.ts";
import {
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
