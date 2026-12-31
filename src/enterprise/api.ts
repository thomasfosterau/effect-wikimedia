import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  DecodeFailure,
  InvalidRequest,
  lenientArray,
  RequestFailed,
  requireTitle,
  type WikimediaError,
} from "../core/index.ts";
import { gunzip, untar } from "./archive.ts";
import { type ArticleOptions, EnterpriseClient, type QueryOptions } from "./client.ts";
import {
  type Article,
  ArticleWire,
  ChunkWire,
  type Project,
  ProjectsWire,
  ProjectWire,
  type Snapshot,
  type SnapshotFile,
  SnapshotWire,
  toArticle,
  toProject,
  toSnapshot,
  toSnapshotFile,
} from "./models.ts";

/** An Enterprise identifier: a project, snapshot or chunk, such as `enwiki_namespace_0`. */
const IDENTIFIER = /^[a-z0-9_-]{1,200}$/i;

const requireIdentifier = (value: string): Effect.Effect<string, InvalidRequest> =>
  IDENTIFIER.test(value)
    ? Effect.succeed(value)
    : Effect.fail(new InvalidRequest({ kind: "identifier", value }));

/** The options as a POST body, when any of them narrows the lookup. */
const queryOf = (options?: ArticleOptions): Option.Option<ArticleOptions> =>
  Option.filter(
    Option.fromUndefinedOr(options),
    (query) =>
      query.filters !== undefined || query.fields !== undefined || query.limit !== undefined,
  );

const getJson = <S extends Schema.Top>(
  path: string,
  schema: S,
  options?: ArticleOptions,
): Effect.Effect<S["Type"], WikimediaError, EnterpriseClient | S["DecodingServices"]> =>
  Effect.gen(function* () {
    const client = yield* EnterpriseClient;
    return yield* client.getJson(path, schema, queryOf(options));
  });

const decoded = <A>(rows: ReadonlyArray<A>): ReadonlyArray<Exclude<A, undefined>> =>
  Array.filter(rows, (row): row is Exclude<A, undefined> => row !== undefined);

/**
 * Looks an article up by name across every project Enterprise serves
 * (On-demand, `/v2/articles/{name}`): one result per project that has a page
 * of that name, so narrow it with a filter such as
 * `{ field: "is_part_of.identifier", value: "enwiki" }`. An empty array
 * when no project has the page. Fails with `InvalidRequest` for a malformed
 * name or a `limit` outside 1 to 10.
 */
export const article = Effect.fn("Enterprise.article")(function* (
  name: string,
  options?: ArticleOptions,
) {
  const title = yield* requireTitle(name);
  const limit = options?.limit;
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 10)) {
    return yield* new InvalidRequest({ kind: "limit", value: String(limit) });
  }
  const rows = yield* getJson(
    `/v2/articles/${encodeURIComponent(title)}`,
    lenientArray(ArticleWire),
    options,
  ).pipe(
    Effect.catchReason("RequestFailed", "HttpStatusFailure", (reason, error) =>
      reason.status === 404 ? Effect.succeed([]) : Effect.fail(error),
    ),
  );

  return Array.map(decoded(rows), toArticle);
});

/** The projects Enterprise serves (`/v2/projects`), narrowed by `options`. */
export const projects = Effect.fn("Enterprise.projects")(function* (options?: QueryOptions) {
  const rows = yield* getJson("/v2/projects", ProjectsWire, options);

  return Array.map(decoded(rows), toProject);
});

/** One project (`/v2/projects/{identifier}`), such as `enwiki`; `None` when Enterprise doesn't serve it. */
export const project = Effect.fn("Enterprise.project")(function* (
  identifier: string,
  options?: QueryOptions,
) {
  const id = yield* requireIdentifier(identifier);
  return yield* getJson(`/v2/projects/${id}`, ProjectWire, options).pipe(
    Effect.map((wire): Option.Option<Project> => Option.some(toProject(wire))),
    absentOn404,
  );
});

const absentOn404 = <A, R>(
  effect: Effect.Effect<Option.Option<A>, WikimediaError, R>,
): Effect.Effect<Option.Option<A>, WikimediaError, R> =>
  Effect.catchReason(effect, "RequestFailed", "HttpStatusFailure", (reason, error) =>
    reason.status === 404 ? Effect.succeedNone : Effect.fail(error),
  );

/** The snapshots available (`/v2/snapshots`), narrowed by `options`. */
export const snapshots = Effect.fn("Enterprise.snapshots")(function* (options?: QueryOptions) {
  const rows = yield* getJson("/v2/snapshots", lenientArray(SnapshotWire), options);

  return Array.map(decoded(rows), toSnapshot);
});

/**
 * One snapshot (`/v2/snapshots/{identifier}`), such as `enwiki_namespace_0`,
 * with its size and chunk identifiers; `None` when there is no such snapshot.
 */
export const snapshot = Effect.fn("Enterprise.snapshot")(function* (identifier: string) {
  const id = yield* requireIdentifier(identifier);
  return yield* getJson(`/v2/snapshots/${id}`, SnapshotWire).pipe(
    Effect.map((wire): Option.Option<Snapshot> => Option.some(toSnapshot(wire))),
    absentOn404,
  );
});

/** A snapshot's chunks (`/v2/snapshots/{identifier}/chunks`). */
export const chunks = Effect.fn("Enterprise.chunks")(function* (identifier: string) {
  const id = yield* requireIdentifier(identifier);
  const rows = yield* getJson(`/v2/snapshots/${id}/chunks`, lenientArray(ChunkWire));

  return Array.map(decoded(rows), (wire): SnapshotFile => toSnapshotFile(wire));
});

const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(ArticleWire));

/** The articles of a downloaded `.tar.gz` of NDJSON files, one per line, decoded as they arrive. */
const articlesOf = (bytes: Stream.Stream<Uint8Array, WikimediaError>) =>
  gunzip(bytes).pipe(
    untar,
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ""),
    Stream.mapEffect((line) =>
      Effect.mapError(
        Effect.map(decodeLine(line), toArticle),
        (cause) => new RequestFailed({ reason: new DecodeFailure({ cause }) }),
      ),
    ),
  );

const downloadOf = (path: Effect.Effect<string, InvalidRequest>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* EnterpriseClient;

      return articlesOf(client.download(yield* path));
    }),
  );

/**
 * Every article in a snapshot (`/v2/snapshots/{identifier}/download`), as a
 * `Stream` read, gunzipped, unpacked and decoded as it downloads, so memory
 * stays bounded whatever the snapshot's size. A free account has 30 snapshot
 * downloads a month: use {@link downloadChunk} to fetch a large snapshot in
 * parts. A line that doesn't decode fails the stream with
 * `RequestFailed` (`DecodeFailure`).
 */
export const downloadSnapshot = (
  identifier: string,
): Stream.Stream<Article, WikimediaError, EnterpriseClient> =>
  downloadOf(Effect.map(requireIdentifier(identifier), (id) => `/v2/snapshots/${id}/download`));

/**
 * Every article in one chunk of a snapshot
 * (`/v2/snapshots/{snapshot}/chunks/{chunk}/download`), streamed as
 * {@link downloadSnapshot} streams a whole one.
 */
export const downloadChunk = (
  snapshotIdentifier: string,
  chunkIdentifier: string,
): Stream.Stream<Article, WikimediaError, EnterpriseClient> =>
  downloadOf(
    Effect.gen(function* () {
      const snapshotId = yield* requireIdentifier(snapshotIdentifier);
      const chunkId = yield* requireIdentifier(chunkIdentifier);

      return `/v2/snapshots/${snapshotId}/chunks/${chunkId}/download`;
    }),
  );
