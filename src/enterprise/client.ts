import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import {
  AuthFailed,
  DecodeFailure,
  HttpStatusFailure,
  parseRetryAfterHeader,
  RateLimited,
  RequestFailed,
  TransportFailure,
  UserAgent,
  type WikimediaError,
} from "../core/index.ts";
import { EnterpriseAuth } from "./auth.ts";

/** Wikimedia Enterprise's Metadata, On-demand and Snapshot APIs. */
const API_URL = "https://api.enterprise.wikimedia.com";

/** How many redirects a download follows to its presigned file. */
const MAX_REDIRECTS = 3;

/**
 * Requests per second the `Enterprise` client sends at most, spacing them
 * evenly. Defaults to 10, the free account's limit.
 */
export const RequestsPerSecond: Context.Reference<number> = Context.Reference<number>(
  "effect-wikimedia/Enterprise/RequestsPerSecond",
  { defaultValue: () => 10 },
);

const transport = (error: { readonly message: string }) =>
  new RequestFailed({ reason: new TransportFailure({ cause: error.message }) });

const decodeFailure = (cause: unknown) =>
  new RequestFailed({ reason: new DecodeFailure({ cause }) });

/** A `2xx` answer, or the typed failure its status means. */
const classify = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<HttpClientResponse.HttpClientResponse, WikimediaError> => {
  const { status } = response;
  if (status >= 200 && status < 300) return Effect.succeed(response);
  if (status === 429 || status === 503) {
    return Effect.fail(
      new RateLimited({
        retryAfterSeconds: Option.getOrElse(
          parseRetryAfterHeader(response.headers["retry-after"]),
          () => 1,
        ),
      }),
    );
  }
  if (status === 401) {
    return Effect.fail(
      new AuthFailed({ reason: "rejected", detail: "Wikimedia Enterprise returned HTTP 401" }),
    );
  }
  return Effect.fail(new RequestFailed({ reason: new HttpStatusFailure({ status }) }));
};

const isRedirect = (status: number) =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/** A condition on a field, in dot notation: `{ field: "is_part_of.identifier", value: "enwiki" }`. */
export interface Filter {
  /** The field, such as `in_language.identifier`. */
  readonly field: string;
  /** The value it must equal, in the field's own type. */
  readonly value: string | number | boolean;
}

/** Narrows a lookup: which projects or languages, and which fields of each result. */
export interface QueryOptions {
  /** Conditions every result meets. */
  readonly filters?: ReadonlyArray<Filter>;
  /** The fields to return, in dot notation (`name`, `version.identifier`); all of them when left out. */
  readonly fields?: ReadonlyArray<string>;
}

/** What `Enterprise.article` takes. */
export interface ArticleOptions extends QueryOptions {
  /** How many articles to return, from 1 to 10. Defaults to Enterprise's 3. */
  readonly limit?: number;
}

/**
 * The HTTP layer under the `Enterprise` functions: bearer tokens from
 * {@link EnterpriseAuth}, the {@link RequestsPerSecond} pace, one retry with a
 * new token after a `401`, and status classification (`429` and `503` are
 * {@link Core.RateLimited}). A failure never carries a token.
 */
export class EnterpriseClient extends Context.Service<
  EnterpriseClient,
  {
    /** GETs `path` (or POSTs `query` as JSON to it, when given) and decodes the JSON answer with `schema`. */
    readonly getJson: <S extends Schema.Top>(
      path: string,
      schema: S,
      query: Option.Option<ArticleOptions>,
    ) => Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]>;
    /**
     * GETs a download at `path` and streams its bytes, following the
     * redirect to the presigned file without the bearer token.
     */
    readonly download: (path: string) => Stream.Stream<Uint8Array, WikimediaError>;
  }
>()("effect-wikimedia/EnterpriseClient") {
  /** The client over the `HttpClient` and {@link EnterpriseAuth} in context. */
  static readonly layer: Layer.Layer<
    EnterpriseClient,
    never,
    HttpClient.HttpClient | EnterpriseAuth
  > = Layer.effect(EnterpriseClient)(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const auth = yield* EnterpriseAuth;
      const userAgent = yield* UserAgent;
      const perSecond = yield* RequestsPerSecond;
      const gate = yield* Semaphore.make(1);
      const nextSlot = MutableRef.make(0);

      const pace = Semaphore.withPermits(
        gate,
        1,
      )(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const at = Math.max(now, MutableRef.get(nextSlot));
          MutableRef.set(nextSlot, at + 1000 / perSecond);
          if (at > now) yield* Effect.sleep(Duration.millis(at - now));
        }),
      );

      const send = (request: HttpClientRequest.HttpClientRequest) =>
        http
          .execute(request)
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
            Effect.mapError(transport),
          );

      /** Sends `build`'s request with a token, once more with a new one after a `401`. */
      const authorized = (
        build: (headers: {
          readonly authorization: string;
          readonly "user-agent": string;
        }) => HttpClientRequest.HttpClientRequest,
      ) => {
        const attempt = pace.pipe(
          Effect.andThen(auth.accessToken),
          Effect.flatMap((token) =>
            send(
              build({ authorization: `Bearer ${Redacted.value(token)}`, "user-agent": userAgent }),
            ),
          ),
        );
        return Effect.filterOrElse(
          attempt,
          (response) => response.status !== 401,
          () => Effect.andThen(auth.invalidate, attempt),
        );
      };

      const getJson = <S extends Schema.Top>(
        path: string,
        schema: S,
        query: Option.Option<ArticleOptions>,
      ): Effect.Effect<S["Type"], WikimediaError, S["DecodingServices"]> =>
        Effect.gen(function* () {
          const url = `${API_URL}${path}`;
          const response = yield* authorized((headers) =>
            Option.match(query, {
              onNone: () => HttpClientRequest.get(url),
              onSome: (body) =>
                HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
            }).pipe(HttpClientRequest.setHeaders({ ...headers, accept: "application/json" })),
          ).pipe(Effect.flatMap(classify));
          const json = yield* Effect.mapError(response.json, decodeFailure);
          return yield* Effect.mapError(Schema.decodeEffect(schema)(json), decodeFailure);
        }).pipe(Effect.withSpan("EnterpriseClient.request", { attributes: { path } }));

      /** Follows `response`'s redirects, without the bearer token, to the file itself. */
      const follow = (
        response: HttpClientResponse.HttpClientResponse,
        hops: number,
      ): Effect.Effect<HttpClientResponse.HttpClientResponse, WikimediaError> => {
        if (!isRedirect(response.status)) return Effect.succeed(response);
        const location = Option.filter(
          Option.fromUndefinedOr(response.headers["location"]),
          (value) => value.startsWith("https://"),
        );
        if (hops >= MAX_REDIRECTS || Option.isNone(location)) {
          return Effect.fail(
            new RequestFailed({ reason: new HttpStatusFailure({ status: response.status }) }),
          );
        }
        return send(
          HttpClientRequest.get(location.value).pipe(
            HttpClientRequest.setHeaders({ "user-agent": userAgent }),
          ),
        ).pipe(Effect.flatMap((next) => follow(next, hops + 1)));
      };

      const download = (path: string): Stream.Stream<Uint8Array, WikimediaError> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const first = yield* authorized((headers) =>
              HttpClientRequest.get(`${API_URL}${path}`).pipe(
                HttpClientRequest.setHeaders(headers),
              ),
            );
            const response = yield* Effect.flatMap(follow(first, 0), classify);

            return Stream.mapError(response.stream, transport);
          }).pipe(Effect.withSpan("EnterpriseClient.download", { attributes: { path } })),
        );

      return EnterpriseClient.of({ getJson, download });
    }),
  );
}
