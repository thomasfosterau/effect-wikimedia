/**
 * Wikimedia Enterprise (`api.enterprise.wikimedia.com`): current articles
 * on demand, project and snapshot metadata, and whole-project snapshots
 * streamed article by article. Enterprise has accounts of its own; a free
 * one allows 5,000 On-demand requests and 15 snapshot downloads a month
 * at most 10 requests a second, which {@link RequestsPerSecond} keeps to.
 *
 * Provide {@link EnterpriseClient.layer} with an {@link EnterpriseAuth}
 * layer and an `HttpClient`:
 *
 * @example
 * ```ts
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 * import * as Redacted from "effect/Redacted";
 * import { FetchHttpClient } from "effect/http";
 * import { Enterprise } from "@thomasfosterau/effect-wikimedia";
 *
 * const EnterpriseLive = Enterprise.EnterpriseClient.layer.pipe(
 *   Layer.provide(
 *     Enterprise.EnterpriseAuth.layer({
 *       username: "me",
 *       password: Redacted.make("secret"),
 *     }),
 *   ),
 *   Layer.provide(FetchHttpClient.layer),
 * );
 *
 * const squirrel = Enterprise.article("Squirrel", {
 *   filters: [{ field: "is_part_of.identifier", value: "enwiki" }],
 *   fields: ["name", "abstract", "version.identifier"],
 * }).pipe(Effect.provide(EnterpriseLive));
 * ```
 *
 * @module
 */
export { EnterpriseAuth, type EnterpriseCredentials } from "./auth.ts";
export {
  type ArticleOptions,
  EnterpriseClient,
  type Filter,
  type QueryOptions,
  RequestsPerSecond,
} from "./client.ts";
export {
  article,
  chunks,
  downloadChunk,
  downloadSnapshot,
  project,
  projects,
  snapshot,
  snapshots,
} from "./api.ts";
export type {
  Article,
  ArticleEvent,
  Editor,
  Image,
  License,
  NamedPage,
  Project,
  Revision,
  Snapshot,
  SnapshotFile,
} from "./models.ts";
