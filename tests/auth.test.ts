import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import { describe, expect } from "vite-plus/test";
import { Core } from "../src/index.ts";
import { provideLayer } from "./helpers/client.ts";
import { PromiseRejected } from "./helpers/fixtures.ts";

const Probe = Schema.Struct({ ok: Schema.optional(Schema.Boolean) });

const ACCESS = "access-token-secret";
const REFRESHED = "refreshed-access-token-secret";
const REFRESH = "refresh-token-secret";
const CLIENT_SECRET = "client-secret-value";

/** No retries, so each test sees exactly the requests it expects. */
const noRetry: Core.RetryOptions = { maxRetries: 0, maxDelaySeconds: 0 };

/** One authenticated Action API GET on en.wikipedia.org. */
const userGet = Effect.fn("userGet")(function* () {
  const client = yield* Core.WikimediaClient;
  return yield* client.getJson(
    { host: "en.wikipedia.org", path: "/w/api.php", params: { action: "probe" }, auth: "user" },
    Probe,
    noRetry,
  );
});

/** The requests a test client saw, with each one's body read as text. */
interface Seen {
  readonly url: URL;
  readonly method: string;
  readonly authorization: Option.Option<string>;
  readonly contentType: Option.Option<string>;
  readonly body: Promise<string>;
}

/** A test client answering `routes`, recording each request into `seen`. */
const recording = (routes: Core.WikimediaTestRoutes, seen: Seen[]) =>
  Core.WikimediaClient.layerTest(routes, {
    onRequest: (request) =>
      void seen.push({
        url: new URL(request.url),
        method: request.method,
        authorization: Option.fromNullishOr(request.headers.get("authorization")),
        contentType: Option.fromNullishOr(request.headers.get("content-type")),
        body: request.clone().text(),
      }),
  });

/** Reads a recorded request's body. */
const bodyOf = (seen: Seen) =>
  Effect.tryPromise({ try: () => seen.body, catch: (cause) => new PromiseRejected({ cause }) });

/** A client whose every request fails in transport, after `seen` records it. */
const unreachable = (seen: Seen[]) =>
  Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
    const request = new Request(input, init);
    seen.push({
      url: new URL(request.url),
      method: request.method,
      authorization: Option.fromNullishOr(request.headers.get("authorization")),
      contentType: Option.fromNullishOr(request.headers.get("content-type")),
      body: request.clone().text(),
    });
    return Promise.reject(new TypeError("network down"));
  });

/** {@link Core.WikimediaAuth.layerStatic} over a recording test client. */
const withStatic = (seen: Seen[], routes: Core.WikimediaTestRoutes, options?: Core.AuthOptions) =>
  Layer.merge(
    recording(routes, seen),
    Core.WikimediaAuth.layerStatic(Redacted.make(ACCESS), { crossorigin: false, ...options }),
  );

/** {@link Core.WikimediaAuth.layerOAuth2} over a recording test client. */
const withOAuth2 = (seen: Seen[], routes: Core.WikimediaTestRoutes) => {
  const client = recording(routes, seen);
  return Layer.provideMerge(
    Core.WikimediaAuth.layerOAuth2({
      host: "meta.wikimedia.org",
      clientId: "client-id",
      clientSecret: Redacted.make(CLIENT_SECRET),
      refreshToken: Redacted.make(REFRESH),
      crossorigin: false,
    }),
    client,
  );
};

/** `JSON.stringify` through the `Schema` JSON boundary (encoding `Unknown` is the identity). */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const SECRETS = [ACCESS, REFRESHED, REFRESH, CLIENT_SECRET];

/** The secrets that any rendering of `error` a log line or report could show contains. */
const leakedSecrets = (error: Core.WikimediaError): ReadonlyArray<string> => {
  const rendered = [String(error), error.message, encodeJson(error)].join("\n");
  return SECRETS.filter((secret) => rendered.includes(secret));
};

describe("anonymous requests", () => {
  it.effect("keep origin=* and send no Authorization header", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      yield* Effect.gen(function* () {
        const client = yield* Core.WikimediaClient;
        return yield* client.getJson(
          { host: "en.wikipedia.org", path: "/w/api.php", params: { action: "probe" } },
          Probe,
        );
      }).pipe(provideLayer(withStatic(seen, { "api.php": { body: { ok: true } } })));
      expect(seen[0]?.url.searchParams.get("origin")).toBe("*");
      expect(seen[0]?.url.searchParams.has("assert")).toBe(false);
      expect(seen[0]?.authorization).toEqual(Option.none());
    }),
  );
});

describe("authenticated requests", () => {
  it.effect("send the bearer token and assert=user, without origin=*", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const result = yield* userGet().pipe(
        provideLayer(withStatic(seen, { "api.php": { body: { ok: true } } })),
      );
      expect(result).toEqual({ ok: true });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.authorization).toEqual(Option.some(`Bearer ${ACCESS}`));
      expect(seen[0]?.url.searchParams.get("assert")).toBe("user");
      expect(seen[0]?.url.searchParams.has("origin")).toBe(false);
      expect(seen[0]?.url.searchParams.has("crossorigin")).toBe(false);
    }),
  );

  it.effect("send crossorigin, never origin, in browser mode, and assert=bot when asked", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      yield* userGet().pipe(
        provideLayer(
          withStatic(
            seen,
            { "api.php": { body: { ok: true } } },
            { crossorigin: true, assert: "bot" },
          ),
        ),
      );
      expect(seen[0]?.url.searchParams.has("crossorigin")).toBe(true);
      expect(seen[0]?.url.searchParams.has("origin")).toBe(false);
      expect(seen[0]?.url.searchParams.get("assert")).toBe("bot");
    }),
  );

  it.effect("fail with noCredentials, sending nothing, when no WikimediaAuth is provided", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        userGet().pipe(provideLayer(recording({ "": { body: { ok: true } } }, seen))),
      );
      assertInstanceOf(error, Core.AuthFailed);
      expect(error.reason).toBe("noCredentials");
      expect(seen).toEqual([]);
    }),
  );

  it.effect("fail as rejected when a static token is refused, after one attempt", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        userGet().pipe(
          provideLayer(
            withStatic(seen, {
              "api.php": { body: { error: { code: "assertuserfailed", info: "Not logged in" } } },
            }),
          ),
        ),
      );
      assertInstanceOf(error, Core.AuthFailed);
      expect(error.reason).toBe("rejected");
      expect(seen).toHaveLength(1);
    }),
  );
});

describe("WikimediaAuth.layerOAuth2", () => {
  it.effect("gets a token with the refresh token and reuses it until it expires", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      yield* Effect.all([userGet(), userGet()], { concurrency: 1 }).pipe(
        provideLayer(
          withOAuth2(seen, {
            "oauth2/access_token": { body: { access_token: ACCESS, expires_in: 3600 } },
            "api.php": { body: { ok: true } },
          }),
        ),
      );
      expect(seen.map(({ url }) => url.pathname)).toEqual([
        "/w/rest.php/oauth2/access_token",
        "/w/api.php",
        "/w/api.php",
      ]);
      const [token] = seen;
      expect(token?.method).toBe("POST");
      expect(Option.getOrElse(token?.contentType ?? Option.none(), () => "")).toContain(
        "application/x-www-form-urlencoded",
      );
      expect(token?.url.search).toBe("");
      const form = new URLSearchParams(yield* bodyOf(seen[0] ?? expect.unreachable()));
      expect(Record.fromEntries(form)).toEqual({
        grant_type: "refresh_token",
        refresh_token: REFRESH,
        client_id: "client-id",
        client_secret: CLIENT_SECRET,
      });
    }),
  );

  it.effect("refreshes a rejected token once and repeats the request once", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      let tokens = 0;
      const result = yield* userGet().pipe(
        provideLayer(
          withOAuth2(seen, (request) => {
            if (request.url.includes("oauth2/access_token")) {
              tokens += 1;
              return {
                body: { access_token: tokens === 1 ? ACCESS : REFRESHED, refresh_token: "next" },
              };
            }
            return request.headers.get("authorization") === `Bearer ${REFRESHED}`
              ? { body: { ok: true } }
              : { status: 401 };
          }),
        ),
      );
      expect(result).toEqual({ ok: true });
      expect(seen.map(({ authorization }) => authorization)).toEqual([
        Option.none(),
        Option.some(`Bearer ${ACCESS}`),
        Option.none(),
        Option.some(`Bearer ${REFRESHED}`),
      ]);
      // The provider rotated the refresh token, so the second grant uses the new one.
      const second = new URLSearchParams(yield* bodyOf(seen[2] ?? expect.unreachable()));
      expect(second.get("refresh_token")).toBe("next");
    }),
  );

  it.effect("fails as rejected when the refreshed token is refused too", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        userGet().pipe(
          provideLayer(
            withOAuth2(seen, {
              "oauth2/access_token": { body: { access_token: ACCESS } },
              "api.php": { status: 401 },
            }),
          ),
        ),
      );
      assertInstanceOf(error, Core.AuthFailed);
      expect(error.reason).toBe("rejected");
      expect(seen).toHaveLength(4);
    }),
  );

  it.effect("fails with refreshFailed, holding no secret, when the token endpoint refuses", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        userGet().pipe(
          provideLayer(
            withOAuth2(seen, {
              "oauth2/access_token": {
                status: 400,
                body: { error: "invalid_grant", refresh_token: REFRESH },
              },
            }),
          ),
        ),
      );
      assertInstanceOf(error, Core.AuthFailed);
      expect(error.reason).toBe("refreshFailed");
      expect(error.detail).toBe("token endpoint returned HTTP 400");
      expect(leakedSecrets(error)).toEqual([]);
    }),
  );

  it.effect("fails with refreshFailed, holding no secret, on a token response it can't read", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        userGet().pipe(
          provideLayer(
            withOAuth2(seen, {
              "oauth2/access_token": { body: { access_token: 42, refresh_token: REFRESH } },
            }),
          ),
        ),
      );
      assertInstanceOf(error, Core.AuthFailed);
      expect(error.reason).toBe("refreshFailed");
      expect(leakedSecrets(error)).toEqual([]);
    }),
  );
});

describe("a failed authenticated request", () => {
  it.effect("holds no token in its fields or message", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        userGet().pipe(
          provideLayer(
            Layer.merge(
              Core.WikimediaClient.layerFetch,
              Core.WikimediaAuth.layerStatic(Redacted.make(ACCESS), { crossorigin: false }),
            ),
          ),
          unreachable(seen),
        ),
      );
      assertInstanceOf(error, Core.RequestFailed);
      assertInstanceOf(error.reason, Core.TransportFailure);
      expect(seen[0]?.authorization).toEqual(Option.some(`Bearer ${ACCESS}`));
      expect(leakedSecrets(error)).toEqual([]);
    }),
  );
});

/** One `postForm` to the Action API with a secret in the form. */
const post = (retry?: Core.RetryOptions) =>
  Effect.gen(function* () {
    const client = yield* Core.WikimediaClient;
    return yield* client.postForm(
      { host: "en.wikipedia.org", path: "/w/api.php", params: { action: "probe" } },
      { text: "hello", token: CLIENT_SECRET },
      Probe,
      retry,
    );
  });

describe("postForm", () => {
  it.effect("sends the form in the body, and the query string as a GET would", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      yield* post().pipe(provideLayer(recording({ "api.php": { body: { ok: true } } }, seen)));
      const [request] = seen;
      expect(request?.method).toBe("POST");
      expect(request?.url.searchParams.get("action")).toBe("probe");
      expect(request?.url.searchParams.get("maxlag")).toBe(String(Core.DEFAULT_MAXLAG_SECONDS));
      expect(request?.url.searchParams.get("origin")).toBe("*");
      expect(request?.url.searchParams.has("token")).toBe(false);
      const form = new URLSearchParams(yield* bodyOf(request ?? expect.unreachable()));
      expect(form.get("text")).toBe("hello");
    }),
  );

  it.effect("retries a maxlag answer, which MediaWiki sends without performing the request", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const result = yield* post({ maxRetries: 1, maxDelaySeconds: 0 }).pipe(
        provideLayer(
          recording(
            {
              "api.php": [
                {
                  body: { error: { code: "maxlag", info: "Waiting" } },
                  headers: { "retry-after": "0" },
                },
                { body: { ok: true } },
              ],
            },
            seen,
          ),
        ),
      );
      expect(result).toEqual({ ok: true });
      expect(seen).toHaveLength(2);
    }),
  );

  it.effect("never retries a transport failure, and its error holds no form field", () =>
    Effect.gen(function* () {
      const seen: Seen[] = [];
      const error = yield* Effect.flip(
        post({ maxRetries: 3, maxDelaySeconds: 0 }).pipe(
          provideLayer(Core.WikimediaClient.layerFetch),
          unreachable(seen),
        ),
      );
      assertInstanceOf(error, Core.RequestFailed);
      expect(seen).toHaveLength(1);
      expect(leakedSecrets(error)).toEqual([]);
    }),
  );
});
