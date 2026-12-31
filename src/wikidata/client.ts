import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Schema from "effect/Schema";
import {
  absentOnApiError,
  InvalidRequest,
  type RetryOptions,
  WikimediaClient,
  type WikimediaError,
} from "../core/index.ts";
import {
  keepUsable,
  normaliseEntities,
  normaliseLexemes,
  stringOf,
  WbGetEntitiesResponse,
} from "./decode.ts";
import { getEntityRest, unsupported } from "./rest.ts";
import { type EntityId, LexemeId, parseEntityId, parseLexemeId } from "./ids.ts";
import { MAX_IDS_PER_REQUEST, sanitiseText, type WikidataItem } from "./model.ts";

/**
 * Which API the `Wikidata` reads go through: `"action"` (the Action API,
 * `/w/api.php`, the default) or `"rest"` (the Wikibase REST API,
 * `/w/rest.php/wikibase/v1`). Both decode into the same model. Set it with
 * {@link layerAction} or {@link layerRest}.
 *
 * The REST backend serves {@link getEntity} for items and properties. It
 * fails every other read (a lexeme, {@link getEntities}, {@link getLexemes},
 * {@link searchEntities}) with {@link Core.RequestFailed}
 * ({@link Core.UnsupportedFailure}) before sending anything, rather than
 * falling back to the Action API.
 */
export const Backend: Context.Reference<"action" | "rest"> = Context.Reference<"action" | "rest">(
  "effect-wikimedia/Wikidata/Backend",
  { defaultValue: () => "action" },
);

/** Reads `Wikidata` through the Action API (the default); see {@link Backend}. */
export const layerAction: Layer.Layer<never> = Layer.succeed(Backend, "action");

/** Reads `Wikidata` through the Wikibase REST API; see {@link Backend}. */
export const layerRest: Layer.Layer<never> = Layer.succeed(Backend, "rest");

/** Fails with {@link Core.UnsupportedFailure} when the REST backend is in use. */
const requireAction = (operation: string): Effect.Effect<void, WikimediaError> =>
  Effect.gen(function* () {
    const backend = yield* Backend;
    return yield* backend === "rest" ? Effect.fail(unsupported(operation)) : Effect.void;
  });

/** Options for {@link getEntities}. */
export interface GetEntitiesOptions {
  /** Languages to request labels / descriptions / aliases in. Defaults to all. */
  readonly languages?: readonly string[];
  /**
   * Which entity facets to fetch (`props` parameter). Defaults to
   * `["labels", "descriptions", "aliases", "claims", "sitelinks"]` — the
   * full item. Narrow it to cut response size when you only need some.
   */
  readonly props?: readonly string[];
}

const DEFAULT_PROPS = ["labels", "descriptions", "aliases", "claims", "sitelinks"] as const;

/** Validates an entity id, failing {@link InvalidRequest} (`"entityId"`) for anything else. */
const requireEntityId = (id: string): Effect.Effect<EntityId, InvalidRequest> =>
  Effect.fromOption(parseEntityId(id)).pipe(
    Effect.mapError(() => new InvalidRequest({ kind: "entityId", value: id })),
  );

/** The `props` and `languages` parameters for `options`; an empty `languages` means all languages. */
const facetParams = (options?: GetEntitiesOptions) => ({
  props: (options?.props ?? DEFAULT_PROPS).join("|"),
  languages: Array.join(options?.languages ?? [], "|"),
});

/** One `wbgetentities` request for `ids` (at most {@link MAX_IDS_PER_REQUEST}, already validated). */
const wbGetEntitiesRequest = (
  host: string,
  ids: readonly string[],
  props: string,
  languages: string,
) => ({
  host,
  path: "/w/api.php",
  params: {
    action: "wbgetentities",
    ids: ids.join("|"),
    props,
    format: "json",
    ...(languages === "" ? undefined : { languages }),
  },
});

/**
 * The typed entities `wbgetentities` returns for `ids` (at most
 * {@link MAX_IDS_PER_REQUEST}, already validated), keyed by id, read with
 * `normalise`. Wikibase reports an id it can't resolve (a `no-such-entity`
 * error) by failing the whole request, so a request of several ids that
 * fails that way is sent again one id at a time, and a lone id that does is
 * absent. Every other API error code fails.
 */
const fetchWith = <A>(
  normalise: (response: WbGetEntitiesResponse) => Record<string, A>,
  client: WikimediaClient["Service"],
  host: string,
  ids: readonly string[],
  props: string,
  languages: string,
  retry?: RetryOptions,
): Effect.Effect<Record<string, A>, WikimediaError> =>
  client
    .getJson(wbGetEntitiesRequest(host, ids, props, languages), WbGetEntitiesResponse, retry)
    .pipe(
      absentOnApiError(["no-such-entity"]),
      Effect.flatMap(
        Option.match({
          onSome: (response) => Effect.succeed(normalise(response)),
          onNone: () =>
            ids.length === 1
              ? Effect.succeed(Record.empty<string, A>())
              : Effect.map(
                  Effect.forEach(
                    ids,
                    (id) => fetchWith(normalise, client, host, [id], props, languages, retry),
                    { concurrency: 1 },
                  ),
                  mergeRecords,
                ),
        }),
      ),
    );

/** Merges keyed records, later keys winning. */
const mergeRecords = <A>(records: readonly Record<string, A>[]): Record<string, A> =>
  Array.reduce(records, Record.empty<string, A>(), (merged, record) =>
    Object.assign(merged, record),
  );

/** {@link fetchWith} reading items. */
const fetchEntities = (
  client: WikimediaClient["Service"],
  host: string,
  ids: readonly string[],
  props: string,
  languages: string,
  retry?: RetryOptions,
): Effect.Effect<Record<string, WikidataItem>, WikimediaError> =>
  fetchWith(normaliseEntities, client, host, ids, props, languages, retry);

/**
 * Fetches typed Wikidata entities by id via `wbgetentities`, transparently
 * chunking the request at {@link MAX_IDS_PER_REQUEST} ids per call and
 * merging the chunks into one `id → item` record. Ids are validated
 * (`Q`/`P`/`L`) before any request — a malformed id fails
 * {@link InvalidRequest} rather than reaching the wire — and re-validated on
 * the way out, so a hostile echoed id can never key the result. `host` is
 * typically `"www.wikidata.org"`. Entities absent upstream (a `missing`
 * entry, or a `no-such-entity` error) are simply not in the returned record.
 * Fails with {@link Core.RateLimited} for a `429` / `503` or a `maxlag` /
 * `ratelimited` error once `retry` is exhausted, and with
 * {@link Core.RequestFailed} for any other API error code
 * ({@link Core.ApiErrorFailure}), non-2xx status, transport error or body
 * that does not decode.
 */
export const getEntities = Effect.fn("Wikidata.getEntities")(function* (
  host: string,
  ids: readonly string[],
  options?: GetEntitiesOptions,
  retry?: RetryOptions,
) {
  const validated = yield* Effect.forEach(ids, requireEntityId, { concurrency: 1 });
  yield* requireAction("getEntities");
  const client = yield* WikimediaClient;
  const { props, languages } = facetParams(options);
  const records = yield* Effect.forEach(
    Array.chunksOf(validated, MAX_IDS_PER_REQUEST),
    (group) => fetchEntities(client, host, group, props, languages, retry),
    { concurrency: 1 },
  );

  return mergeRecords(records);
});

/** Validates a lexeme id, failing {@link InvalidRequest} (`"lexemeId"`) for anything else. */
const requireLexemeId = (id: string): Effect.Effect<LexemeId, InvalidRequest> =>
  Effect.fromOption(parseLexemeId(id)).pipe(
    Effect.mapError(() => new InvalidRequest({ kind: "lexemeId", value: id })),
  );

/**
 * Fetches typed Wikidata **lexemes** by id via `wbgetentities`, with their
 * lemmas, language, lexical category, statements, forms and senses, chunked
 * and merged as {@link getEntities} does. Wikibase sends a lexeme's lemmas,
 * forms and senses whatever `props` asks for, in every language, so this
 * asks only for `claims` and takes no language filter. Ids are validated as
 * lexeme ids (`L` + digits) before any request, failing
 * {@link InvalidRequest} (`"lexemeId"`); a form or sense id is not accepted,
 * so fetch its lexeme. A lexeme absent upstream is not in the result. Fails
 * as {@link getEntities} does.
 */
export const getLexemes = Effect.fn("Wikidata.getLexemes")(function* (
  host: string,
  ids: readonly string[],
  retry?: RetryOptions,
) {
  const validated = yield* Effect.forEach(ids, requireLexemeId, { concurrency: 1 });
  yield* requireAction("getLexemes");
  const client = yield* WikimediaClient;
  const records = yield* Effect.forEach(
    Array.chunksOf(Array.dedupe(validated), MAX_IDS_PER_REQUEST),
    (group) => fetchWith(normaliseLexemes, client, host, group, "claims", "", retry),
    { concurrency: 1 },
  );

  return mergeRecords(records);
});

/** One entity looked up through the shared resolver; equal facets and host share a request. */
class GetEntity extends Request.TaggedClass("GetEntity")<
  {
    readonly host: string;
    readonly id: EntityId;
    readonly props: string;
    readonly languages: string;
    readonly retry: Option.Option<RetryOptions>;
  },
  Option.Option<WikidataItem>,
  WikimediaError,
  WikimediaClient
> {}

/**
 * Resolves concurrent {@link GetEntity} requests with one `wbgetentities`
 * call per client, host, facet set and retry policy, of at most
 * {@link MAX_IDS_PER_REQUEST} ids. A failed call fails every request in it.
 */
const entityResolver = RequestResolver.makeGrouped<
  GetEntity,
  readonly [WikimediaClient["Service"], string, string, string, Option.Option<RetryOptions>]
>({
  key: ({ request, context }) =>
    [
      Context.get(context, WikimediaClient),
      request.host,
      request.props,
      request.languages,
      request.retry,
    ] as const,
  resolver: (entries, [client, host, props, languages, retry]) =>
    fetchEntities(
      client,
      host,
      Array.dedupe(Array.map(entries, (entry) => entry.request.id)),
      props,
      languages,
      Option.getOrUndefined(retry),
    ).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.forEach(
          entries,
          (entry) =>
            Request.complete(
              entry,
              Exit.map(exit, (items) => Record.get(items, entry.request.id)),
            ),
          { concurrency: 1, discard: true },
        ),
      ),
    ),
}).pipe(RequestResolver.batchN(MAX_IDS_PER_REQUEST));

/**
 * Fetches one typed Wikidata entity by id via `wbgetentities`, batching it
 * with the other lookups running at the same time: concurrent calls with the
 * same `host`, `options` and `retry` share one request of up to
 * {@link MAX_IDS_PER_REQUEST} ids, so running many of them under
 * `Effect.forEach(…, { concurrency })` costs a request per 50 ids rather than
 * one per id. The id is validated (`Q`/`P`/`L`) first, failing
 * {@link InvalidRequest} without a request. Returns `None` when the entity is
 * absent upstream. A failed request fails every lookup it carried. Use
 * {@link getEntities} when you already hold the list of ids.
 */
export const getEntity = Effect.fn("Wikidata.getEntity")(function* (
  host: string,
  id: string,
  options?: GetEntitiesOptions,
  retry?: RetryOptions,
) {
  const validated = yield* requireEntityId(id);
  if ((yield* Backend) === "rest") return yield* getEntityRest(host, validated, retry);
  return yield* Effect.request(
    new GetEntity({
      host,
      id: validated,
      ...facetParams(options),
      retry: Option.fromUndefinedOr(retry),
    }),
    entityResolver,
  );
});

/** Cap on how many search results a single call returns. */
export const MAX_SEARCH_RESULTS = 50;

const RawSearchHit = Schema.Struct({
  /** The matched entity's id (`"Q42"`); a hit without a valid one is dropped. */
  id: Schema.optional(Schema.Json),
  /** The entity's label in the display language. */
  label: Schema.optional(Schema.Json),
  /** The entity's description in the display language. */
  description: Schema.optional(Schema.Json),
  /** Which term the query matched. */
  match: Schema.optional(
    Schema.Struct({
      /** The kind of term matched (`"label"`, `"alias"`, …). */
      type: Schema.optional(Schema.Json),
      /** The matched term's language code. */
      language: Schema.optional(Schema.Json),
      /** The matched term's text. */
      text: Schema.optional(Schema.Json),
    }),
  ),
});

/**
 * Lenient schema for the `wbsearchentities` response envelope: the decode
 * step {@link searchEntities} runs before {@link normaliseSearch}. Every
 * field is optional and every leaf `Unknown`, so a partial, extended or
 * future-shaped response decodes, but a container of the wrong kind (a
 * `search` that is not an array, a `null` hit) fails the decode, which
 * {@link searchEntities} reports as a `RequestFailed`. Read the typed
 * {@link SearchHit}s that {@link normaliseSearch} builds from it, not these
 * fields.
 */
export const WbSearchResponse = Schema.Struct({
  /** The hits, in Wikibase's relevance order. */
  search: Schema.optional(Schema.Array(RawSearchHit)),
});
export type WbSearchResponse = typeof WbSearchResponse.Type;

/** One `wbsearchentities` hit — the matched entity id plus its display label / description. */
export interface SearchHit {
  /** The matched entity's id, validated and upper-cased. */
  readonly id: EntityId;
  /**
   * The entity's label in the search language, trimmed and cut at 4,000
   * UTF-16 code units; `None` when the entity has none to show.
   */
  readonly label: Option.Option<string>;
  /**
   * The entity's short description in the search language, trimmed and cut
   * at 4,000 UTF-16 code units; `None` when it has none.
   */
  readonly description: Option.Option<string>;
  /**
   * How the search matched, as Wikibase reports it (such as `"label"` or
   * `"alias"`); `None` when Wikibase did not say.
   */
  readonly matchType: Option.Option<string>;
  /**
   * The matched text (a label or alias), which may differ from
   * {@link SearchHit.label} when an alias or another language matched;
   * `None` when Wikibase did not say.
   */
  readonly matchText: Option.Option<string>;
}

/**
 * Normalises a `wbsearchentities` response, dropping hits whose id isn't a
 * valid entity id and keeping at most {@link MAX_SEARCH_RESULTS}.
 */
export function normaliseSearch(response: WbSearchResponse): readonly SearchHit[] {
  return keepUsable(response.search ?? [], MAX_SEARCH_RESULTS, (hit) =>
    Option.map(Option.flatMap(stringOf(hit.id), parseEntityId), (id): SearchHit => ({
      id,
      label: sanitiseText(hit.label),
      description: sanitiseText(hit.description),
      matchType: sanitiseText(hit.match?.type),
      matchText: sanitiseText(hit.match?.text),
    })),
  );
}

/** Options for {@link searchEntities}. */
export interface SearchEntitiesOptions {
  /** Language to search / return labels in. Defaults to `"en"`. */
  readonly language?: string;
  /** Entity type to search — `"item"`, `"property"`, `"lexeme"`. Defaults to `"item"`. */
  readonly type?: string;
  /** Max results, bounded by {@link MAX_SEARCH_RESULTS}. Defaults to 10. */
  readonly limit?: number;
}

const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;
const SEARCH_TYPE_PATTERN = /^[a-z-]{1,20}$/;

/**
 * Searches Wikidata entities by label / alias via `wbsearchentities`.
 * The query is bounded and the language / type parameters are validated
 * against a strict pattern before the request is built (so neither can
 * smuggle an extra query clause); an empty upstream result is an empty
 * list, not an error, while an API error body fails with
 * {@link Core.RequestFailed} ({@link Core.ApiErrorFailure}).
 */
export const searchEntities = Effect.fn("Wikidata.searchEntities")(function* (
  host: string,
  query: string,
  options?: SearchEntitiesOptions,
  retry?: RetryOptions,
) {
  const cleaned = sanitiseText(query);
  if (Option.isNone(cleaned)) return yield* new InvalidRequest({ kind: "query", value: query });
  const cleanedQuery = cleaned.value;
  const language = options?.language ?? "en";
  if (!LANGUAGE_PATTERN.test(language)) {
    return yield* new InvalidRequest({ kind: "language", value: language });
  }
  const type = options?.type ?? "item";
  if (!SEARCH_TYPE_PATTERN.test(type)) {
    return yield* new InvalidRequest({ kind: "type", value: type });
  }
  const limit = Math.min(Math.max(options?.limit ?? 10, 1), MAX_SEARCH_RESULTS);
  yield* requireAction("searchEntities");
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    {
      host,
      path: "/w/api.php",
      params: {
        action: "wbsearchentities",
        search: cleanedQuery.slice(0, 300),
        language,
        uselang: language,
        type,
        limit: String(limit),
        format: "json",
      },
    },
    WbSearchResponse,
    retry,
  );

  return normaliseSearch(response);
});
