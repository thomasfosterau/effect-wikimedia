/**
 * Unit tests for the Enterprise surface (`src/enterprise/`): the account's
 * token lifecycle, request pacing and retries, the On-demand and metadata
 * endpoints, and snapshot downloads unpacked from `.tar.gz`. The network is
 * a stubbed `FetchHttpClient.Fetch`.
 *
 * @module tests/enterprise
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Array from "effect/Array";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { Core, Enterprise } from "../src/index.ts";
import { provideLayer } from "./helpers/client.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
}

type Handler = (request: Sent) => Response;

const hostOf = (url: string) => new URL(url).host;
const isAuth = (url: string) => hostOf(url) === "auth.enterprise.wikimedia.com";

type Json = Schema.Json;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const json = (body: Json, status = 200) => Response.json(body, { status });

const tokens = (count: number) => ({
  id_token: `id-${count}`,
  access_token: `access-${count}`,
  refresh_token: `refresh-${count}`,
  expires_in: 86_400,
});

/** Answers the auth endpoints like Enterprise does, counting logins and refreshes. */
const authServer = (options: { readonly refreshFails?: boolean } = {}) => {
  const counts = { login: 0, refresh: 0, revoke: 0 };
  const handle = (request: Sent): Option.Option<Response> => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/login") {
      counts.login += 1;
      return Option.some(json(tokens(counts.login)));
    }
    if (path === "/v1/token-refresh") {
      counts.refresh += 1;
      return Option.some(
        options.refreshFails === true
          ? json({ message: "no" }, 401)
          : json({ ...tokens(counts.login), access_token: `refreshed-${counts.refresh}` }),
      );
    }
    if (path === "/v1/token-revoke") {
      counts.revoke += 1;
      return Option.some(new Response(null, { status: 204 }));
    }
    return Option.none();
  };
  return { counts, handle };
};

/**
 * The Enterprise client over a stubbed `fetch`: auth requests go to `auth`,
 * the rest to `api`. `sent` records every request, auth included.
 */
const stub = (
  api: Handler,
  options: {
    readonly auth?: ReturnType<typeof authServer>;
    readonly perSecond?: number;
  } = {},
) => {
  const auth = options.auth ?? authServer();
  const sent: Sent[] = [];
  const layer = Enterprise.EnterpriseClient.layer.pipe(
    Layer.provide(
      Enterprise.EnterpriseAuth.layer({ username: "ada", password: Redacted.make("hunter2") }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.sync(FetchHttpClient.Fetch)(() => async (input, init) => {
        const request = new Request(input, init);
        const text = await request.text();
        const entry: Sent = {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: text === "" ? undefined : decodeJson(text),
        };
        sent.push(entry);
        return Option.getOrElse(auth.handle(entry), () => api(entry));
      }),
    ),
    Layer.provide(
      Layer.sync(Enterprise.RequestsPerSecond)(() => options.perSecond ?? Number.POSITIVE_INFINITY),
    ),
  );
  const apiCalls = () =>
    sent.filter((state) => hostOf(state.url) === "api.enterprise.wikimedia.com");
  return { sent, apiCalls, counts: auth.counts, provide: provideLayer(layer) };
};

const article = (name: string): Json => ({
  name,
  identifier: 42,
  url: `https://en.wikipedia.org/wiki/${name}`,
  date_modified: "2024-05-01T12:00:00Z",
  in_language: { identifier: "en" },
  is_part_of: { identifier: "enwiki" },
  namespace: { identifier: 0 },
  version: { identifier: 1001, editor: { name: "Ada", is_bot: false } },
  categories: [{ name: "Category:Rodents", url: "https://en.wikipedia.org/wiki/Category:Rodents" }],
});

describe("Enterprise authentication", () => {
  it.effect("logs in once, sends the bearer token, and revokes the refresh token at the end", () =>
    Effect.gen(function* () {
      const server = stub(() => json([article("Squirrel")]));
      yield* server.provide(
        Effect.gen(function* () {
          yield* Enterprise.article("Squirrel");
          yield* Enterprise.article("Squirrel");
        }),
      );
      expect(server.counts).toEqual({ login: 1, refresh: 0, revoke: 1 });
      const [login] = server.sent;
      expect(login?.url).toBe("https://auth.enterprise.wikimedia.com/v1/login");
      expect(login?.body).toEqual({ username: "ada", password: "hunter2" });
      expect(server.apiCalls().map((apiCall) => apiCall.headers.get("authorization"))).toEqual([
        "Bearer access-1",
        "Bearer access-1",
      ]);
      const revoke = server.sent.at(-1);
      expect(revoke?.body).toEqual({ refresh_token: "refresh-1" });
    }),
  );

  it.effect("refreshes an expired access token, and logs in again after 90 days", () =>
    Effect.gen(function* () {
      const server = stub(() => json([]));
      yield* server.provide(
        Effect.gen(function* () {
          yield* Enterprise.article("Squirrel");
          yield* TestClock.adjust(DAY);
          yield* Enterprise.article("Squirrel");
          yield* TestClock.adjust(90 * DAY);
          yield* Enterprise.article("Squirrel");
        }),
      );
      expect(server.counts.login).toBe(2);
      expect(server.counts.refresh).toBe(1);
      const refresh = server.sent.find((sent) => sent.url.endsWith("/v1/token-refresh"));
      expect(refresh?.body).toEqual({ username: "ada", refresh_token: "refresh-1" });
      expect(server.apiCalls().map((apiCall) => apiCall.headers.get("authorization"))).toEqual([
        "Bearer access-1",
        "Bearer refreshed-1",
        "Bearer access-2",
      ]);
    }),
  );

  it.effect("logs in again when a refresh is refused", () =>
    Effect.gen(function* () {
      const server = stub(() => json([]), { auth: authServer({ refreshFails: true }) });
      yield* server.provide(
        Effect.gen(function* () {
          yield* Enterprise.article("Squirrel");
          yield* TestClock.adjust(DAY);
          yield* Enterprise.article("Squirrel");
        }),
      );
      expect(server.counts).toEqual({ login: 2, refresh: 1, revoke: 1 });
    }),
  );

  it.effect("fails with AuthFailed, without the password, when the login is refused", () =>
    Effect.gen(function* () {
      const server = stub(() => json([]), {
        auth: {
          counts: { login: 0, refresh: 0, revoke: 0 },
          handle: (request) =>
            isAuth(request.url)
              ? Option.some(json({ message: "bad credentials" }, 401))
              : Option.none(),
        },
      });
      const exit = yield* Effect.exit(server.provide(Enterprise.article("Squirrel")));
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : Option.none();
      expect(Option.getOrUndefined(error)).toBeInstanceOf(Core.AuthFailed);
      expect(encodeJson(Option.getOrUndefined(error))).not.toContain("hunter2");
    }),
  );

  it.effect("retries once with a new token after a 401, then fails with AuthFailed", () =>
    Effect.gen(function* () {
      const once = stub((request) =>
        request.headers.get("authorization") === "Bearer access-1"
          ? json({ message: "expired" }, 401)
          : json([article("Squirrel")]),
      );
      const found = yield* once.provide(Enterprise.article("Squirrel"));
      expect(found).toHaveLength(1);
      expect(once.counts.refresh).toBe(1);

      const always = stub(() => json({ message: "no" }, 401));
      const error = yield* Effect.flip(always.provide(Enterprise.article("Squirrel")));
      expect(error).toBeInstanceOf(Core.AuthFailed);
      expect(always.apiCalls()).toHaveLength(2);
    }),
  );

  it.effect("uses a fixed token from layerToken without logging in", () =>
    Effect.gen(function* () {
      const sent: string[] = [];
      const layer = Enterprise.EnterpriseClient.layer.pipe(
        Layer.provide(Enterprise.EnterpriseAuth.layerToken(Redacted.make("fixed"))),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.sync(FetchHttpClient.Fetch)(() => (input, init) => {
            sent.push(new Request(input, init).headers.get("authorization") ?? "");
            return Promise.resolve(json([]));
          }),
        ),
      );
      yield* provideLayer(layer)(Enterprise.projects());
      expect(sent).toEqual(["Bearer fixed"]);
    }),
  );
});

describe("Enterprise requests", () => {
  it.effect("keeps to RequestsPerSecond", () =>
    Effect.gen(function* () {
      const server = stub(() => json([]), { perSecond: 2 });
      yield* server.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.all([Enterprise.projects(), Enterprise.projects()], { concurrency: 2 }),
          );
          yield* TestClock.adjust(1);
          expect(server.apiCalls()).toHaveLength(1);
          yield* TestClock.adjust(500);
          yield* Fiber.join(fiber);
          expect(server.apiCalls()).toHaveLength(2);
        }),
      );
    }),
  );

  it.effect("turns 429 into RateLimited with the Retry-After delay", () =>
    Effect.gen(function* () {
      const server = stub(
        () => new Response("slow down", { status: 429, headers: { "retry-after": "7" } }),
      );
      const error = yield* Effect.flip(server.provide(Enterprise.projects()));
      expect(error).toBeInstanceOf(Core.RateLimited);
      expect(error).toMatchObject({ retryAfterSeconds: 7 });
    }),
  );

  it.effect("rejects a malformed name, limit or identifier before sending anything", () =>
    Effect.gen(function* () {
      const server = stub(() => json([]));
      const failures = yield* Effect.all(
        [
          Effect.flip(server.provide(Enterprise.article("Squirrel", { limit: 11 }))),
          Effect.flip(server.provide(Enterprise.snapshot("../etc"))),
          Effect.flip(
            server.provide(Enterprise.downloadChunk("enwiki", "a/b").pipe(Stream.runDrain)),
          ),
        ],
        { concurrency: 1 },
      );
      expect(
        failures.map((failure) => failure instanceof Core.InvalidRequest && failure.kind),
      ).toEqual(["limit", "identifier", "identifier"]);
      expect(server.apiCalls()).toEqual([]);
    }),
  );
});

describe("Enterprise lookups", () => {
  it.effect("GETs an article by name and reads it into a typed Article", () =>
    Effect.gen(function* () {
      const server = stub(() => json([article("Red_squirrel"), null]));
      const [found, ...rest] = yield* server.provide(Enterprise.article("Red squirrel"));
      expect(rest).toEqual([]);
      const [call] = server.apiCalls();
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://api.enterprise.wikimedia.com/v2/articles/Red_squirrel");
      expect(found?.name).toEqual(Option.some("Red squirrel"));
      expect(found?.project).toEqual(Option.some("enwiki"));
      expect(
        Option.map(found?.version ?? Option.none(), (revision) => revision.identifier),
      ).toEqual(Option.some(1001));
      expect(found?.categories.map((category) => category.name)).toEqual(["Category:Rodents"]);
      expect(Option.isSome(found?.dateModified ?? Option.none())).toBe(true);
    }),
  );

  it.effect("POSTs filters, fields and limit when given", () =>
    Effect.gen(function* () {
      const server = stub(() => json([{ name: "Squirrel" }]));
      yield* server.provide(
        Enterprise.article("Squirrel", {
          filters: [{ field: "is_part_of.identifier", value: "enwiki" }],
          fields: ["name"],
          limit: 1,
        }),
      );
      const [call] = server.apiCalls();
      expect(call?.method).toBe("POST");
      expect(call?.body).toEqual({
        filters: [{ field: "is_part_of.identifier", value: "enwiki" }],
        fields: ["name"],
        limit: 1,
      });
    }),
  );

  it.effect("answers an empty array when no project has the article", () =>
    Effect.gen(function* () {
      const server = stub(() => json({ message: "not found" }, 404));
      expect(yield* server.provide(Enterprise.article("Nope"))).toEqual([]);
    }),
  );

  it.effect("reads projects, a snapshot and its chunks, and None for a missing snapshot", () =>
    Effect.gen(function* () {
      const server = stub((request) => {
        const path = new URL(request.url).pathname;
        if (path === "/v2/projects") {
          return json([
            { identifier: "enwiki", name: "Wikipedia", in_language: { identifier: "en" } },
          ]);
        }
        if (path === "/v2/snapshots/enwiki_namespace_0") {
          return json({
            identifier: "enwiki_namespace_0",
            version: "abc",
            is_part_of: { identifier: "enwiki" },
            namespace: { identifier: 0 },
            size: { value: 1234.5, unit_text: "MB" },
            chunks: ["enwiki_namespace_0_chunk_0", "enwiki_namespace_0_chunk_1"],
          });
        }
        if (path === "/v2/snapshots/enwiki_namespace_0/chunks") {
          return json([{ identifier: "enwiki_namespace_0_chunk_0" }]);
        }
        return json({ message: "not found" }, 404);
      });
      const result = yield* server.provide(
        Effect.all(
          [
            Enterprise.projects(),
            Enterprise.snapshot("enwiki_namespace_0"),
            Enterprise.chunks("enwiki_namespace_0"),
            Enterprise.snapshot("dewiki_namespace_0"),
          ],
          { concurrency: 1 },
        ),
      );
      const [projects, snapshot, chunks, missing] = result;
      expect(projects.map((project) => [project.identifier, project.language])).toEqual([
        ["enwiki", Option.some("en")],
      ]);
      expect(Option.map(snapshot, (found) => found.chunks)).toEqual(
        Option.some(["enwiki_namespace_0_chunk_0", "enwiki_namespace_0_chunk_1"]),
      );
      expect(Option.flatMap(snapshot, (found) => found.sizeMegabytes)).toEqual(Option.some(1234.5));
      expect(chunks.map((chunk) => chunk.identifier)).toEqual(["enwiki_namespace_0_chunk_0"]);
      expect(missing).toEqual(Option.none());
    }),
  );
});

/** A ustar header block for a file of `size` bytes, of tar type `type`. */
const tarHeader = (name: string, size: number, type = "0") => {
  const block = new Uint8Array(512);
  const ascii = (text: string, at: number) => block.set(new TextEncoder().encode(text), at);
  ascii(name, 0);
  ascii("0000644\0", 100);
  if (name.startsWith("big/")) {
    // GNU's base-256 size: the high bit set, then the size big-endian.
    block.set([0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, size >> 8, size & 0xff], 124);
  } else {
    ascii(`${size.toString(8).padStart(11, "0")}\0`, 124);
  }
  ascii(type, 156);
  ascii("ustar\u000000", 257);
  return block;
};

/** A file's tar entry: its header, its bytes, and the padding to a whole block. */
const tarEntry = ([name, content]: readonly [string, string]) => {
  const bytes = new TextEncoder().encode(content);
  return [tarHeader(name, bytes.length), bytes, new Uint8Array((512 - (bytes.length % 512)) % 512)];
};

/** A `.tar.gz` of the given files, after a directory entry, the way snapshots come. */
const snapshotArchive = (files: ReadonlyArray<readonly [string, string]>) =>
  Effect.tryPromise({
    try: () =>
      new Response(
        new Blob([
          tarHeader("articles/", 0, "5"),
          ...Array.flatMap(files, tarEntry),
          new Uint8Array(1024),
        ])
          .stream()
          .pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer(),
    catch: (cause) => new Core.RequestFailed({ reason: new Core.DecodeFailure({ cause }) }),
  }).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

/** `bytes` in pieces of `size`, so headers and lines straddle chunk boundaries. */
const inPieces = (bytes: Uint8Array, size: number) =>
  Stream.toReadableStream(
    Stream.fromIterable(
      Array.makeBy(Math.ceil(bytes.length / size), (index) =>
        bytes.slice(index * size, (index + 1) * size),
      ),
    ),
  );

const ndjson = (...rows: ReadonlyArray<Json>) =>
  Array.map(rows, (row) => encodeJson(row)).join("\n");

describe("Enterprise snapshot downloads", () => {
  const presigned = "https://storage.example.org/enwiki.tar.gz?signature=x";

  it.effect("follows the redirect without the token and streams every article", () =>
    Effect.gen(function* () {
      const archive = yield* snapshotArchive([
        ["articles/enwiki_0.ndjson", `${ndjson(article("Squirrel"), article("Chipmunk"))}\n`],
        ["big/enwiki_1.ndjson", ndjson(article("Marmot"))],
      ]);
      const server = stub((request) =>
        request.url === presigned
          ? new Response(inPieces(archive, 100), { status: 200 })
          : new Response(null, { status: 307, headers: { location: presigned } }),
      );
      const articles = yield* server.provide(
        Stream.runCollect(Enterprise.downloadSnapshot("enwiki_namespace_0")),
      );
      expect(articles.map((value) => Option.getOrNull(value.name))).toEqual([
        "Squirrel",
        "Chipmunk",
        "Marmot",
      ]);
      const [first, second] = server.sent.filter((sent) => !isAuth(sent.url));
      expect(first?.url).toBe(
        "https://api.enterprise.wikimedia.com/v2/snapshots/enwiki_namespace_0/download",
      );
      expect(first?.headers.get("authorization")).toBe("Bearer access-1");
      expect(second?.url).toBe(presigned);
      expect(second?.headers.get("authorization")).toBeNull();
    }),
  );

  it.effect("fails with a DecodeFailure on a corrupt archive or a line that isn't an article", () =>
    Effect.gen(function* () {
      const corrupt = stub(() => new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 }));
      const broken = yield* Effect.flip(
        corrupt.provide(Stream.runDrain(Enterprise.downloadChunk("enwiki", "chunk_0"))),
      );
      expect(broken).toBeInstanceOf(Core.RequestFailed);
      expect(broken).toMatchObject({ reason: { _tag: "DecodeFailure" } });

      const archive = yield* snapshotArchive([
        ["a.ndjson", `${ndjson(article("Squirrel"))}\nnot json\n`],
      ]);
      const garbled = stub(() => new Response(archive, { status: 200 }));
      const failed = yield* Effect.flip(
        garbled.provide(Stream.runDrain(Enterprise.downloadChunk("enwiki", "chunk_0"))),
      );
      expect(failed).toMatchObject({ reason: { _tag: "DecodeFailure" } });
    }),
  );

  it.effect("refuses a redirect to a non-https location", () =>
    Effect.gen(function* () {
      const server = stub(
        () => new Response(null, { status: 307, headers: { location: "http://insecure.example" } }),
      );
      const error = yield* Effect.flip(
        server.provide(Stream.runDrain(Enterprise.downloadSnapshot("enwiki_namespace_0"))),
      );
      expect(error).toMatchObject({ reason: { status: 307 } });
    }),
  );
});

/** A `fetch` that never reaches the server, as when the network is down. */
const offline = (): Response => {
  throw new TypeError("fetch failed");
};

/** The parts of an article that only a full record has. */
const summary = (record: Enterprise.Article) => ({
  mainEntity: record.mainEntity,
  additionalEntities: record.additionalEntities,
  html: record.html,
  wikitext: record.wikitext,
  licenses: record.licenses.map((license) => license.identifier),
  editorGroups: Option.flatMap(record.version, (version) =>
    Option.map(version.editor, (editor) => editor.groups),
  ),
  tags: Option.map(record.version, (version) => version.tags),
  imageWidth: Option.flatMap(record.image, (image) => image.width),
  event: Option.map(record.event, (event) => event.type),
});

describe("Enterprise failures and full records", () => {
  it.effect("reads every part of a full article", () =>
    Effect.gen(function* () {
      const server = stub(() =>
        json([
          {
            name: "Squirrel",
            abstract: "A rodent.",
            main_entity: { identifier: "Q9482" },
            additional_entities: [{ identifier: "Q1" }, {}],
            article_body: { html: "<p>A rodent.</p>", wikitext: "A rodent." },
            license: [{ identifier: "CC-BY-SA-4.0", name: "CC BY-SA 4.0" }],
            version: {
              identifier: 7,
              editor: { name: "Ada", groups: ["sysop"], is_anonymous: false },
              tags: ["mobile edit"],
            },
            image: { content_url: "https://upload.wikimedia.org/s.jpg", width: 640 },
            event: { identifier: "e1", type: "update", date_created: "2024-05-01T12:00:00Z" },
          },
        ]),
      );
      const articles = yield* server.provide(Enterprise.article("Squirrel"));
      expect(articles.map(summary)).toEqual([
        {
          mainEntity: Option.some("Q9482"),
          additionalEntities: ["Q1"],
          html: Option.some("<p>A rodent.</p>"),
          wikitext: Option.some("A rodent."),
          licenses: [Option.some("CC-BY-SA-4.0")],
          editorGroups: Option.some(["sysop"]),
          tags: Option.some(["mobile edit"]),
          imageWidth: Option.some(640),
          event: Option.some("update"),
        },
      ]);
    }),
  );

  it.effect("reads one project and the snapshot list, and None for a missing project", () =>
    Effect.gen(function* () {
      const server = stub((request) => {
        const path = new URL(request.url).pathname;
        if (path === "/v2/projects/enwiki") return json({ identifier: "enwiki", code: "wiki" });
        if (path === "/v2/snapshots") return json([{ identifier: "enwiki_namespace_0" }]);
        return json({ message: "not found" }, 404);
      });
      const [found, missing, list] = yield* server.provide(
        Effect.all(
          [Enterprise.project("enwiki"), Enterprise.project("xxwiki"), Enterprise.snapshots()],
          { concurrency: 1 },
        ),
      );
      expect(Option.map(found, (project) => project.code)).toEqual(
        Option.some(Option.some("wiki")),
      );
      expect(missing).toEqual(Option.none());
      expect(list.map((snapshot) => snapshot.identifier)).toEqual(["enwiki_namespace_0"]);
    }),
  );

  it.effect("fails with RequestFailed on an unreachable host, a non-JSON answer or a 500", () =>
    Effect.gen(function* () {
      const unreachable = stub(offline);
      const garbled = stub(() => new Response("<html>", { status: 200 }));
      const broken = stub(() => json({ message: "oops" }, 500));
      const errors = yield* Effect.forEach(
        [unreachable, garbled, broken],
        (server) => Effect.flip(server.provide(Enterprise.projects())),
        { concurrency: 1 },
      );
      expect(errors).toMatchObject([
        { reason: { _tag: "TransportFailure" } },
        { reason: { _tag: "DecodeFailure" } },
        { reason: { status: 500 } },
      ]);
    }),
  );

  it.effect("reads a 503 without Retry-After as RateLimited for a second", () =>
    Effect.gen(function* () {
      const server = stub(() => new Response("busy", { status: 503 }));
      const error = yield* Effect.flip(server.provide(Enterprise.projects()));
      expect(error).toBeInstanceOf(Core.RateLimited);
      expect(error).toMatchObject({ retryAfterSeconds: 1 });
    }),
  );

  it.effect("names the failing auth step: unreachable, non-JSON or the wrong shape", () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<() => Response> = [
        offline,
        () => new Response("<html>", { status: 200 }),
        () => json({ unexpected: true }),
      ];
      const details = yield* Effect.forEach(
        answers,
        (answer) =>
          Effect.flip(
            stub(() => json([]), {
              auth: {
                counts: { login: 0, refresh: 0, revoke: 0 },
                handle: (request) => (isAuth(request.url) ? Option.some(answer()) : Option.none()),
              },
            }).provide(Enterprise.projects()),
          ),
        { concurrency: 1 },
      );
      expect(details.map((detail) => detail instanceof Core.AuthFailed && detail.detail)).toEqual([
        "/v1/login was unreachable",
        "/v1/login answered with no JSON",
        "/v1/login answered in an unexpected shape",
      ]);
    }),
  );
});
