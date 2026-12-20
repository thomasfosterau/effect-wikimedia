import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { describe, expect } from "vite-plus/test";
import { Core } from "../src/index.ts";
import { provideLayer } from "./helpers/client.ts";

const Probe = Schema.Struct({ value: Schema.String });
const noRetry: Core.RetryOptions = { maxRetries: 0, maxDelaySeconds: 0 };
const etag = (version: string) => ({ etag: `"${version}"` });

const probeRequest = (
  params: Record<string, string> = { action: "probe" },
): Core.WikimediaRequest => ({
  host: "en.wikipedia.org",
  path: "/w/api.php",
  params,
  maxlagSeconds: Option.none(),
});

const textRequest = (): Core.WikimediaRequest => ({
  host: "en.wikipedia.org",
  path: "/w/rest.php/v1/page/Probe",
  maxlagSeconds: Option.none(),
});

const get = (request: Core.WikimediaRequest) =>
  Effect.gen(function* () {
    const client = yield* Core.WikimediaClient;
    return yield* client.getJson(request, Probe, noRetry);
  });

const getText = (request: Core.WikimediaRequest) =>
  Effect.gen(function* () {
    const client = yield* Core.WikimediaClient;
    return yield* client.getText(request, noRetry);
  });

const post = (request: Core.WikimediaRequest) =>
  Effect.gen(function* () {
    const client = yield* Core.WikimediaClient;
    return yield* client.postForm(request, { input: "value" }, Probe, noRetry);
  });

const recording = (routes: Core.WikimediaTestRoutes, seen: Request[]) =>
  Core.WikimediaClient.layerTest(routes, {
    onRequest: (request) => seen.push(request),
  });

const memoryLayer = () => Core.WikimediaCache.layerMemory({ capacity: 16 });

const provideCache = (
  routes: Core.WikimediaTestRoutes,
  seen: Request[],
  cache: Layer.Layer<Core.WikimediaCache> = memoryLayer(),
) => provideLayer(Layer.merge(recording(routes, seen), cache));

const spiedCache = () => {
  const reads: string[] = [];
  const writes: Core.CachedResponse[] = [];
  const layer = Layer.succeed(Core.WikimediaCache)({
    get: (key) =>
      Effect.sync(() => {
        reads.push(key);
        return Option.none();
      }),
    set: (_key, value) =>
      Effect.sync(() => {
        writes.push(value);
      }),
  });
  return { reads, writes, layer };
};

describe("WikimediaCache", () => {
  it.effect("leaves repeated requests unconditional and uncached without a layer", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const results = yield* Effect.all([get(probeRequest()), get(probeRequest())], {
        concurrency: 1,
      }).pipe(
        provideLayer(
          recording(
            {
              "api.php": [
                { body: { value: "one" }, headers: etag("v1") },
                { body: { value: "two" }, headers: etag("v2") },
              ],
            },
            seen,
          ),
        ),
      );
      expect(results).toEqual([{ value: "one" }, { value: "two" }]);
      expect(seen).toHaveLength(2);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([null, null]);
    }),
  );

  it.effect("revalidates a cached text response with both validators and replays a 304", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const lastModified = "Wed, 21 Oct 2015 07:28:00 GMT";
      const results = yield* Effect.all([getText(textRequest()), getText(textRequest())], {
        concurrency: 1,
      }).pipe(
        provideCache(
          {
            "/page/Probe": [
              { text: "<p>one</p>", headers: { ...etag("v1"), "last-modified": lastModified } },
              { status: 304, headers: etag("v1") },
            ],
          },
          seen,
        ),
      );
      expect(results).toEqual(["<p>one</p>", "<p>one</p>"]);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.headers.get("if-none-match")).toBe('"v1"');
      expect(seen[1]?.headers.get("if-modified-since")).toBe(lastModified);
    }),
  );

  it.effect("stores a changed response and uses its new validator next time", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const results = yield* Effect.all(
        [get(probeRequest()), get(probeRequest()), get(probeRequest())],
        { concurrency: 1 },
      ).pipe(
        provideCache(
          {
            "api.php": [
              { body: { value: "one" }, headers: etag("v1") },
              { body: { value: "two" }, headers: etag("v2") },
              { status: 304, headers: etag("v2") },
            ],
          },
          seen,
        ),
      );
      expect(results).toEqual([{ value: "one" }, { value: "two" }, { value: "two" }]);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([
        null,
        '"v1"',
        '"v2"',
      ]);
    }),
  );

  it.effect("serves a fresh hit without network and revalidates after its maximum age", () => {
    const seen: Request[] = [];
    const request = { ...probeRequest(), cacheMaxAgeSeconds: 60 };
    return Effect.gen(function* () {
      const results = yield* Effect.all([get(request), get(request)], { concurrency: 1 });
      expect(results).toEqual([{ value: "one" }, { value: "one" }]);
      expect(seen).toHaveLength(1);
      yield* TestClock.adjust("61 seconds");
      const revalidated = yield* get(request);
      expect(revalidated).toEqual({ value: "one" });
      expect(seen).toHaveLength(2);
      expect(seen[1]?.headers.get("if-none-match")).toBe('"v1"');
    }).pipe(
      provideCache(
        {
          "api.php": [
            { body: { value: "one" }, headers: etag("v1") },
            { status: 304, headers: etag("v1") },
          ],
        },
        seen,
      ),
    );
  });

  it.effect("forces revalidation even when the entry is within its maximum age", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const request = {
        ...probeRequest(),
        cache: "revalidate",
        cacheMaxAgeSeconds: 3600,
      } as const;
      const results = yield* Effect.all([get(request), get(request)], { concurrency: 1 }).pipe(
        provideCache(
          {
            "api.php": [
              { body: { value: "one" }, headers: etag("v1") },
              { status: 304, headers: etag("v1") },
            ],
          },
          seen,
        ),
      );
      expect(results).toEqual([{ value: "one" }, { value: "one" }]);
      expect(seen).toHaveLength(2);
      expect(seen[1]?.headers.get("if-none-match")).toBe('"v1"');
    }),
  );

  it.effect("no-store neither reads nor writes the cache", () => {
    const seen: Request[] = [];
    const bypass = { ...probeRequest(), cache: "no-store" } as const;
    return Effect.gen(function* () {
      const first = yield* get(probeRequest());
      const second = yield* get(bypass);
      const third = yield* get(probeRequest());
      expect([first, second, third]).toEqual([
        { value: "one" },
        { value: "two" },
        { value: "one" },
      ]);
      expect(seen).toHaveLength(3);
      expect(seen[1]?.headers.get("if-none-match")).toBeNull();
      expect(seen[2]?.headers.get("if-none-match")).toBe('"v1"');
    }).pipe(
      provideCache(
        {
          "api.php": [
            { body: { value: "one" }, headers: etag("v1") },
            { body: { value: "two" }, headers: etag("v2") },
            { status: 304, headers: etag("v1") },
          ],
        },
        seen,
      ),
    );
  });

  it.effect("never reads or writes the cache for authenticated requests", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const cache = spiedCache();
      const authenticatedRequest = { ...probeRequest(), auth: "user" } as const;
      const layer = Layer.merge(
        recording(
          {
            "api.php": [
              { body: { value: "one" }, headers: etag("v1") },
              { body: { value: "two" }, headers: etag("v2") },
            ],
          },
          seen,
        ),
        Layer.merge(
          cache.layer,
          Core.WikimediaAuth.layerStatic(Redacted.make("secret"), { crossorigin: false }),
        ),
      );
      const results = yield* Effect.all([get(authenticatedRequest), get(authenticatedRequest)], {
        concurrency: 1,
      }).pipe(provideLayer(layer));
      expect(results).toEqual([{ value: "one" }, { value: "two" }]);
      expect(cache.reads).toEqual([]);
      expect(cache.writes).toEqual([]);
      expect(seen.map((request) => request.headers.get("authorization"))).toEqual([
        "Bearer secret",
        "Bearer secret",
      ]);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([null, null]);
    }),
  );

  it.effect(
    "bypasses fresh and revalidating entries when a transformed request carries Authorization",
    () =>
      Effect.gen(function* () {
        const seen: Request[] = [];
        const writes: Core.CachedResponse[] = [];
        const cached: Core.CachedResponse = {
          status: 200,
          body: '{"value":"cached"}',
          headers: etag("cached"),
          storedAt: yield* Clock.currentTimeMillis,
        };
        const cacheLayer = Layer.succeed(Core.WikimediaCache)({
          get: () => Effect.succeedSome(cached),
          set: (_key, value) =>
            Effect.sync(() => {
              writes.push(value);
            }),
        });
        const bodies = [{ value: "one" }, { value: "two" }];
        let index = 0;
        const base = HttpClient.make((request, url) =>
          Effect.sync(() => {
            seen.push(new Request(url, { method: request.method, headers: request.headers }));
            const body = bodies[Math.min(index, bodies.length - 1)] ?? expect.unreachable();
            index += 1;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(body, { headers: etag(`v${index}`) }),
            );
          }),
        ).pipe(
          HttpClient.mapRequest((request) =>
            HttpClientRequest.setHeaders(request, { authorization: "Bearer external" }),
          ),
        );
        const clientLayer = Core.WikimediaClient.layer.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, base)),
        );
        const results = yield* Effect.all(
          [get(probeRequest()), get({ ...probeRequest(), cacheMaxAgeSeconds: 3600 })],
          { concurrency: 1 },
        ).pipe(provideLayer(Layer.merge(clientLayer, cacheLayer)));
        expect(results).toEqual([{ value: "one" }, { value: "two" }]);
        expect(writes).toEqual([]);
        expect(seen).toHaveLength(2);
        expect(seen.map((request) => request.headers.get("authorization"))).toEqual([
          "Bearer external",
          "Bearer external",
        ]);
        expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([null, null]);
      }),
  );

  it.effect("never reads or writes the cache for POST requests", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const cache = spiedCache();
      const results = yield* Effect.all([post(probeRequest()), post(probeRequest())], {
        concurrency: 1,
      }).pipe(
        provideLayer(
          Layer.merge(
            recording(
              {
                "api.php": [
                  { body: { value: "one" }, headers: etag("v1") },
                  { body: { value: "two" }, headers: etag("v2") },
                ],
              },
              seen,
            ),
            cache.layer,
          ),
        ),
      );
      expect(results).toEqual([{ value: "one" }, { value: "two" }]);
      expect(cache.reads).toEqual([]);
      expect(cache.writes).toEqual([]);
      expect(seen.map((request) => request.method)).toEqual(["POST", "POST"]);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([null, null]);
    }),
  );

  it.effect("does not store responses without validators", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const cache = spiedCache();
      yield* Effect.all([get(probeRequest()), get(probeRequest())], { concurrency: 1 }).pipe(
        provideLayer(
          Layer.merge(recording({ "api.php": { body: { value: "one" } } }, seen), cache.layer),
        ),
      );
      expect(cache.reads).toHaveLength(2);
      expect(cache.writes).toEqual([]);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([null, null]);
    }),
  );

  it.effect("does not cache Action API error responses", () => {
    const seen: Request[] = [];
    return Effect.gen(function* () {
      const failure = yield* Effect.flip(get(probeRequest()));
      assertInstanceOf(failure, Core.RequestFailed);
      const second = yield* get(probeRequest());
      const third = yield* get(probeRequest());
      expect([second, third]).toEqual([{ value: "ok" }, { value: "ok" }]);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([
        null,
        null,
        '"v2"',
      ]);
    }).pipe(
      provideCache(
        {
          "api.php": [
            {
              body: { error: { code: "badvalue", info: "Bad value" } },
              headers: etag("v1"),
            },
            { body: { value: "ok" }, headers: etag("v2") },
            { status: 304, headers: etag("v2") },
          ],
        },
        seen,
      ),
    );
  });

  it.effect("does not cache responses that fail schema decoding", () => {
    const seen: Request[] = [];
    return Effect.gen(function* () {
      const failure = yield* Effect.flip(get(probeRequest()));
      assertInstanceOf(failure, Core.RequestFailed);
      const second = yield* get(probeRequest());
      const third = yield* get(probeRequest());
      expect([second, third]).toEqual([{ value: "ok" }, { value: "ok" }]);
      expect(seen.map((request) => request.headers.get("if-none-match"))).toEqual([
        null,
        null,
        '"v2"',
      ]);
    }).pipe(
      provideCache(
        {
          "api.php": [
            { body: { value: 42 }, headers: etag("v1") },
            { body: { value: "ok" }, headers: etag("v2") },
            { status: 304, headers: etag("v2") },
          ],
        },
        seen,
      ),
    );
  });

  it.effect("does not cache a response whose body cannot be read", () =>
    Effect.gen(function* () {
      const cache = spiedCache();
      const base = HttpClient.make((request) =>
        Effect.sync(() => {
          const body = new ReadableStream<Uint8Array>({
            start: (controller) => controller.error(new TypeError("body read failed")),
          });
          return HttpClientResponse.fromWeb(
            request,
            new Response(body, { status: 200, headers: etag("v1") }),
          );
        }),
      );
      const clientLayer = Core.WikimediaClient.layer.pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, base)),
      );
      const failure = yield* Effect.flip(
        get(probeRequest()).pipe(provideLayer(Layer.merge(clientLayer, cache.layer))),
      );
      assertInstanceOf(failure, Core.RequestFailed);
      expect(cache.writes).toEqual([]);
    }),
  );

  it.effect("keys by host, path and sorted parameters, excluding User-Agent", () =>
    Effect.gen(function* () {
      const seen: Request[] = [];
      const cache = spiedCache();
      const run = (userAgent: string, request: Core.WikimediaRequest) =>
        get(request).pipe(
          provideLayer(
            Layer.merge(
              recording({ "": { body: { value: "one" } } }, seen).pipe(
                Layer.provideMerge(Layer.succeed(Core.UserAgent, userAgent)),
              ),
              cache.layer,
            ),
          ),
        );
      yield* run("agent-one", probeRequest({ b: "2", a: "1" }));
      yield* run("agent-two", probeRequest({ a: "1", b: "2" }));
      yield* run("agent-one", { ...probeRequest({ a: "1", b: "2" }), host: "de.wikipedia.org" });
      yield* run("agent-one", { ...probeRequest({ a: "1", b: "2" }), path: "/w/other.php" });
      expect(cache.reads).toHaveLength(4);
      expect(cache.reads[0]).toBe(cache.reads[1]);
      expect(cache.reads[0]).not.toBe(cache.reads[2]);
      expect(cache.reads[0]).not.toBe(cache.reads[3]);
      expect(cache.reads[0]).not.toContain("agent-one");
      expect(cache.reads[0]).not.toContain("agent-two");
      const key = new URL(cache.reads[0] ?? expect.unreachable());
      expect(key.host).toBe("en.wikipedia.org");
      expect(key.pathname).toBe("/w/api.php");
      expect(Array.from(key.searchParams.keys())).toEqual(["a", "b", "origin"]);
    }),
  );

  it.effect("persists entries across fresh KeyValueStore-backed layer builds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const storeContext = yield* Layer.build(KeyValueStore.layerMemory);
        const store = Context.get(storeContext, KeyValueStore.KeyValueStore);
        const cacheLayer = Core.WikimediaCache.layerKeyValueStore.pipe(
          Layer.provide(Layer.succeed(KeyValueStore.KeyValueStore, store)),
        );
        const firstContext = yield* Layer.build(cacheLayer);
        const first = Context.get(firstContext, Core.WikimediaCache);
        const key = "https://en.wikipedia.org/w/api.php?action=probe";
        const value: Core.CachedResponse = {
          status: 200,
          body: '{"value":"one"}',
          headers: { "content-type": "application/json", ...etag("v1") },
          storedAt: 123,
        };
        yield* first.set(key, value);
        const secondContext = yield* Layer.build(Layer.fresh(cacheLayer));
        const second = Context.get(secondContext, Core.WikimediaCache);
        expect(yield* second.get(key)).toEqual(Option.some(value));
        yield* store.set("effect-wikimedia:response-cache:v1:broken", "not-json");
        expect(yield* second.get("broken")).toEqual(Option.none());
      }),
    ),
  );
});
