/**
 * The Wikidata reconciliation service: **Match** (`searchByLabel`,
 * `searchByIdentifier` → candidate items; `resolveArticle` → a wiki
 * article's item), **Classify** (`classify` → the nearest of a caller's
 * classes) and **Enrich** (`enrich` → the selected facts and terms for a
 * confirmed QID; `facts` → statements for any properties; `leadSummary` →
 * an article's lead text). The caller supplies every class and property
 * list: no entity type or class is built in.
 *
 * Match resolves a label and/or external identifiers to candidate Wikidata
 * items ({@link WikidataCandidate}: QID + label + description, plus
 * `instance of` where cheap) for a reviewer to disambiguate. Enrich pulls the
 * selected facts for a **confirmed** QID — the item itself, its curated
 * external identifiers, dates, and images ({@link WikidataFacts}, each a
 * {@link Reconciliation.WikidataFact} tagged by kind).
 *
 * Runs over this package's `Action` and `Wikidata` modules through
 * `Core.WikimediaClient`: provide {@link wikidataLookupLayer} in production,
 * or {@link wikidataLookupClientLayer} over a stub client in tests.
 * Persistence-free: storing a chosen QID or the returned facts is the
 * caller's job.
 *
 * Every input (label, property id, identifier value) is validated before it
 * reaches a request, and every field read off a response is re-validated
 * against this namespace's allowlists (see `./normalise.ts`); an empty
 * upstream result is an empty list, and transport or decode faults fail with
 * {@link LookupFailed}.
 *
 * @copyright Thomas Foster
 * @module reconciliation/lookup
 */

import * as Action from "../action/index.ts";
import * as Core from "../core/index.ts";
import * as Wikidata from "../wikidata/index.ts";
import * as Array from "effect/Array";
import * as Cache from "effect/Cache";
import type * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as HashSet from "effect/HashSet";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  type ArticleReference,
  type ClassMatch,
  DEFAULT_CLASS_DEPTH,
  DEFAULT_TERMS_LANGUAGE,
  MAX_CANDIDATES,
  MAX_CLASS_DEPTH,
  MAX_CLASSES_PER_LEVEL,
  normaliseExternalIdValue,
  normaliseLabelQuery,
  normaliseLanguageCode,
  normalisePropertyId,
  normaliseQid,
  parseArticleReference,
  type StatementFact,
  type WikidataCandidate,
  type WikidataFacts,
} from "./candidate.ts";
import {
  dedupedQids,
  hitToCandidate,
  itemToCandidate,
  itemValues,
  normaliseFacts,
  statementFacts,
  withInstanceOf,
} from "./normalise.ts";

/**
 * The fixed Wikidata host every request in this module targets. Passed
 * explicitly to each `Wikidata` / `Action` call (their host is always a
 * parameter, never a constant they bake in) — pinning it here is this
 * namespace's choice, not the surface modules'.
 */
const WIKIDATA_HOST = "www.wikidata.org";

/** The interface language we ask Wikidata for labels / descriptions in. */
const DEFAULT_LANGUAGE = "en";

/** The `wbgetentities` facets a candidate needs — narrower than effect-wikimedia's full-item default. */
const ENTITY_PROPS = ["labels", "descriptions", "claims"] as const;

/** The `wbgetentities` facets `enrich` needs: the full item. */
const ENRICH_PROPS = ["labels", "descriptions", "aliases", "claims", "sitelinks"] as const;

/** A bad input the caller supplied — fix the input, don't retry. */
export class InvalidQuery extends Schema.TaggedError<
  InvalidQuery,
  { readonly brand: unique symbol }
>()("InvalidQuery", {
  /**
   * Which input was rejected. `"label"`: a `searchByLabel` label that is
   * empty or whitespace-only. `"property"`: a `searchByIdentifier` property
   * that isn't a Wikidata property id (`P<digits>`; case and surrounding
   * whitespace are ignored). `"identifier"`: a `searchByIdentifier` value
   * that, once trimmed, is empty, longer than 256 UTF-16 code units, or has a
   * character other than ASCII letters, digits, space and `.` `_` `:` `/`
   * `-`; also an item id argument that isn't one (`Q<digits>`), and a
   * `facts` property id that isn't one. `"language"`: a language code
   * `normaliseLanguageCode` rejects. `"article"`: an article reference
   * `parseArticleReference` rejects, or an invalid default host.
   */
  kind: Schema.Literals(["label", "property", "identifier", "language", "article"]),
  /** The rejected input exactly as the caller passed it, before any trimming or case folding. */
  value: Schema.String,
}) {}

/** An upstream transport / decode failure (network, 5xx, malformed body). */
export class LookupFailed extends Schema.TaggedError<
  LookupFailed,
  { readonly brand: unique symbol }
>()("LookupFailed", {
  /**
   * A human-readable account of the failure, for logs rather than parsing.
   * It is the `description` of the underlying `Core.RequestFailed`, or a
   * sentence naming a `Core.RateLimited` that outlasted the client's
   * retries or asked for a longer wait than they allow (with the seconds
   * the server asked to wait) or an unexpected
   * `Core.InvalidRequest` (with its `kind` and `value`). The underlying
   * error's tag and fields are not kept separately.
   */
  description: Schema.String,
}) {}

/** The typed error channel of every {@link WikidataLookup} method. */
export type LookupError = InvalidQuery | LookupFailed;

/** An external identifier to reconcile against: a Wikidata property + value. */
export interface ExternalIdentifier {
  /** The Wikidata property id for the identifier scheme, e.g. `"P214"` (VIAF). */
  readonly property: string;
  /** The identifier value in that scheme, e.g. a VIAF number. */
  readonly value: string;
}

/** Options for `WikidataLookup.enrich`. */
export interface EnrichOptions {
  /** The language of the returned terms (label, description, aliases). Defaults to `"en"`. */
  readonly language?: string;
}

/** Options for `WikidataLookup.classify`. */
export interface ClassifyOptions {
  /**
   * How many `subclass of` (P279) steps to take above the item's direct
   * classes: {@link DEFAULT_CLASS_DEPTH} by default, clamped to
   * `0`–{@link MAX_CLASS_DEPTH}.
   */
  readonly maxDepth?: number;
}

/** Options for `WikidataLookup.resolveArticle` and `WikidataLookup.leadSummary`. */
export interface ArticleOptions {
  /** The wiki a bare title is looked up on. Defaults to `DEFAULT_ARTICLE_HOST` (English Wikipedia); ignored for a URL. */
  readonly host?: string;
}

/** The Wikidata item a wiki article is linked to. */
export interface ArticleItem {
  /** The linked item's id (`Q<digits>`). */
  readonly qid: string;
  /** The article's wiki host, such as `"en.wikipedia.org"`. */
  readonly host: string;
  /** The article's title after normalisation and after following a redirect. */
  readonly title: string;
}

/**
 * Wikidata Match contract. Each method returns a (possibly empty) list of
 * candidate matches, and fails on the typed channel for a bad input
 * ({@link InvalidQuery}) or an upstream fault ({@link LookupFailed}). An
 * empty upstream result is an empty list, **not** an error.
 */
export class WikidataLookup extends Context.Service<
  WikidataLookup,
  {
    /** Search candidate items by display label. */
    readonly searchByLabel: (
      label: string,
    ) => Effect.Effect<readonly WikidataCandidate[], LookupError>;
    /** Find candidate items carrying a given external identifier. */
    readonly searchByIdentifier: (
      identifier: ExternalIdentifier,
    ) => Effect.Effect<readonly WikidataCandidate[], LookupError>;
    /**
     * Fetch the selected enrichment facts for a **confirmed** QID: the
     * item itself, then its curated external identifiers, dates and
     * images, each a {@link Reconciliation.WikidataFact} tagged by kind,
     * and its terms in `options.language` with its sitelinks. Returns
     * `None` when the item is absent upstream; fails `InvalidQuery` for a
     * non-QID input or a malformed language.
     */
    readonly enrich: (
      qid: string,
      options?: EnrichOptions,
    ) => Effect.Effect<Option.Option<WikidataFacts>, LookupError>;
    /**
     * Fetch the item's statements for each of `properties`, whatever
     * their datatype, as {@link StatementFact}s (see
     * `Reconciliation.statementFacts` for what is kept). Returns `None`
     * when the item is absent upstream; fails `InvalidQuery` for a non-QID
     * or a malformed property id.
     */
    readonly facts: (
      qid: string,
      properties: readonly string[],
    ) => Effect.Effect<Option.Option<readonly StatementFact[]>, LookupError>;
    /**
     * Find which of `classes` the item is an instance of, and how near
     * each is: walks the item's `instance of` (P31) classes, then
     * `subclass of` (P279) level by level, following preferred and normal
     * statements only. Each level's classes are fetched together in
     * batched `wbgetentities` requests (50 ids per request), not a
     * query-service call, and concurrent `classify` calls share them; with
     * a {@link ClassHierarchyCache} provided, a class already fetched is
     * not fetched again. Returns each class
     * reached, at the depth it was first reached, nearest first (ties in
     * the order of `classes`); empty when none is reached or the item is
     * absent. Stops once every class is found, after `options.maxDepth`
     * steps, or when a level has nothing new to follow; a level follows at
     * most {@link MAX_CLASSES_PER_LEVEL} classes. Fails `InvalidQuery` for
     * a non-QID item or class.
     */
    readonly classify: (
      qid: string,
      classes: readonly string[],
      options?: ClassifyOptions,
    ) => Effect.Effect<readonly ClassMatch[], LookupError>;
    /**
     * Resolve a wiki article (a URL, or a title on `options.host`; see
     * `parseArticleReference`) to the Wikidata item it is linked to,
     * following a redirect. Returns `None` when the page doesn't exist or
     * is linked to no item; fails `InvalidQuery` for an unusable reference.
     */
    readonly resolveArticle: (
      article: string,
      options?: ArticleOptions,
    ) => Effect.Effect<Option.Option<ArticleItem>, LookupError>;
    /**
     * Fetch an article's lead section as plain text, with its URL,
     * revision id and linked item, for storing with CC BY-SA attribution
     * (see `Action.getLeadExtract`). Takes the same references as
     * `resolveArticle`. Returns `None` when the page doesn't exist or has
     * no lead text.
     */
    readonly leadSummary: (
      article: string,
      options?: ArticleOptions,
    ) => Effect.Effect<Option.Option<Action.LeadExtract>, LookupError>;
  }
>()("effect-wikimedia/WikidataLookup") {}

/**
 * Maps effect-wikimedia's typed error channel onto this service's
 * {@link LookupFailed}. `InvalidRequest` is included defensively — every
 * request this module builds already validates its inputs against this
 * layer's own policy before calling effect-wikimedia, so the general
 * package should never see anything it rejects; if it somehow does, that's
 * an upstream/transport concern from this service's contract, not a caller
 * input error.
 */
function toLookupFailed(error: Core.WikimediaError): LookupFailed {
  return Match.valueTags(error, {
    RequestFailed: ({ description }) => new LookupFailed({ description }),
    RateLimited: ({ retryAfterSeconds }) =>
      new LookupFailed({
        description: `wikidata rate-limited the request (retry after ${retryAfterSeconds}s)`,
      }),
    AuthFailed: ({ detail }) =>
      new LookupFailed({ description: `unexpected authentication failure (${detail})` }),
    InvalidRequest: ({ kind, value }) =>
      new LookupFailed({
        description: `unexpected invalid request building the wikidata query (${kind}: ${value})`,
      }),
  });
}

/** Validates an item id, failing {@link InvalidQuery} (`"identifier"`) for anything else. */
function requireQid(qid: string): Effect.Effect<string, InvalidQuery> {
  return Effect.fromOption(
    normaliseQid(qid),
    () => new InvalidQuery({ kind: "identifier", value: qid }),
  );
}

/** Parses an article reference, failing {@link InvalidQuery} (`"article"`) when it is unusable. */
function requireArticle(
  article: string,
  options?: ArticleOptions,
): Effect.Effect<ArticleReference, InvalidQuery> {
  return Effect.fromOption(
    parseArticleReference(article, options?.host),
    () => new InvalidQuery({ kind: "article", value: article }),
  );
}

// ── Class hierarchy cache ─────────────────────────────────────────────

/** The superclasses an item's preferred and normal `subclass of` (P279) statements name; none for an absent item. */
function superclassesOf(item: Option.Option<Wikidata.WikidataItem>): readonly string[] {
  return Option.match(item, {
    onNone: () => Array.empty<string>(),
    onSome: (found) => itemValues(found, "P279"),
  });
}

/**
 * The `subclass of` (P279) superclasses of Wikidata classes, fetched once
 * per class and shared by every `WikidataLookup.classify` call until
 * they expire. Without it, each `classify` call fetches every class on its
 * walk again, so classifying many records re-downloads the same upper
 * classes each time. With it, a class's superclasses can lag a Wikidata
 * edit by up to the cache's time to live, which is why it is opt-in:
 * provide {@link classHierarchyCacheLayer} to the lookup layer.
 *
 * ```ts
 * const lookupLayer = Reconciliation.wikidataLookupClientLayer.pipe(
 *   Layer.provide(Reconciliation.classHierarchyCacheLayer({ timeToLive: "6 hours" })),
 *   Layer.provide(Core.wikimediaLayer),
 * );
 * ```
 *
 * Concurrent lookups of the same class share one request, uncached classes
 * looked up together share batched `wbgetentities` requests, and a failed
 * lookup is not kept, so the next call tries again.
 */
export class ClassHierarchyCache extends Context.Service<
  ClassHierarchyCache,
  {
    /**
     * The classes the preferred and normal `subclass of` statements of
     * class `qid` name, in claim order without repeats; empty for a class
     * absent upstream. `qid` must already be a validated item id.
     */
    readonly superclasses: (qid: string) => Effect.Effect<readonly string[], Core.WikimediaError>;
  }
>()("effect-wikimedia/ClassHierarchyCache") {}

/** How long {@link ClassHierarchyCache} keeps a class's superclasses by default. */
export const DEFAULT_CLASS_HIERARCHY_TTL: Duration.Input = "6 hours";

/** How many classes {@link ClassHierarchyCache} keeps by default. */
export const DEFAULT_CLASS_HIERARCHY_CAPACITY = 10_000;

/** Options for {@link classHierarchyCacheLayer}. */
export interface ClassHierarchyCacheOptions {
  /** How long a class's superclasses are kept; {@link DEFAULT_CLASS_HIERARCHY_TTL} by default. */
  readonly timeToLive?: Duration.Input;
  /**
   * How many classes are kept, the least recently used dropped first;
   * {@link DEFAULT_CLASS_HIERARCHY_CAPACITY} by default.
   */
  readonly capacity?: number;
  /** The retry policy for each lookup; the `Core.RetryPolicy` in context by default. */
  readonly retry?: Core.RetryOptions;
}

/**
 * Makes a {@link ClassHierarchyCache} over the `Core.WikimediaClient` in
 * context, with a cache of its own. Most programs provide
 * {@link classHierarchyCacheLayer} instead.
 */
export const makeClassHierarchyCache = Effect.fnUntraced(function* (
  options: ClassHierarchyCacheOptions = {},
) {
  const client = yield* Core.WikimediaClient;
  const timeToLive = options.timeToLive ?? DEFAULT_CLASS_HIERARCHY_TTL;
  const cache = yield* Cache.makeWith(
    (qid: string) =>
      Wikidata.getEntity(WIKIDATA_HOST, qid, { props: ["claims"] }, options.retry).pipe(
        Effect.map(superclassesOf),
        Effect.provideService(Core.WikimediaClient, client),
      ),
    {
      capacity: options.capacity ?? DEFAULT_CLASS_HIERARCHY_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? timeToLive : 0),
    },
  );

  return ClassHierarchyCache.of({ superclasses: (qid) => Cache.get(cache, qid) });
});

/**
 * Provides a {@link ClassHierarchyCache} over the `Core.WikimediaClient` in
 * context. Each build of the layer has its own cache, so build it once (as
 * `Effect.provide` at the program's entry point does) to share the cache.
 */
export const classHierarchyCacheLayer = (
  options: ClassHierarchyCacheOptions = {},
): Layer.Layer<ClassHierarchyCache, never, Core.WikimediaClient> =>
  Layer.effect(ClassHierarchyCache)(makeClassHierarchyCache(options));

// ── Service implementation ────────────────────────────────────────────

/**
 * Builds the {@link WikidataLookup} service over a `Core.WikimediaClient`.
 * Wrapped by {@link wikidataLookupClientLayer} (which tests drive with a
 * stub client) and {@link wikidataLookupLayer} (production, over
 * effect-wikimedia's `Core.wikimediaLayer`); not exported because both
 * layers live in this module.
 */
const makeWikidataLookup = Effect.fnUntraced(function* () {
  // Resolved once at layer-build time (mirrors effect-wikimedia's own
  // `WikimediaClient` construction over `HttpClient`) so every service
  // method below is `R = never`, matching the `WikidataLookup` contract —
  // callers depend on the service, not on effect-wikimedia's context.
  const client = yield* Core.WikimediaClient;
  const classCache = yield* Effect.serviceOption(ClassHierarchyCache);

  /** Runs an effect-wikimedia call against the resolved client, mapping its error channel onto {@link LookupFailed}. */
  const run = <A>(
    effect: Effect.Effect<A, Core.WikimediaError, Core.WikimediaClient>,
  ): Effect.Effect<A, LookupFailed> =>
    effect.pipe(
      Effect.provideService(Core.WikimediaClient, client),
      Effect.mapError(toLookupFailed),
    );

  const searchByLabel = Effect.fn("WikidataLookup.searchByLabel")(function* (label: string) {
    const normalised = normaliseLabelQuery(label);
    if (Option.isNone(normalised)) {
      return yield* new InvalidQuery({ kind: "label", value: label });
    }
    const query = normalised.value;
    const hits = yield* run(
      Wikidata.searchEntities(WIKIDATA_HOST, query, {
        language: DEFAULT_LANGUAGE,
        type: "item",
        limit: MAX_CANDIDATES,
      }),
    );
    const candidates = Array.flatMap(hits, hitToCandidate);
    if (Array.isReadonlyArrayEmpty(candidates)) return candidates;
    // One batched claims fetch fills each candidate's `instanceOf`.
    const entities = yield* run(
      Wikidata.getEntities(
        WIKIDATA_HOST,
        Array.dedupe(Array.map(candidates, (candidate) => candidate.qid)),
        { props: ["claims"] },
      ),
    );

    return Array.map(candidates, (candidate) =>
      withInstanceOf(candidate, Record.get(entities, candidate.qid)),
    );
  });

  const searchByIdentifier = Effect.fn("WikidataLookup.searchByIdentifier")(function* (
    identifier: ExternalIdentifier,
  ) {
    const propertyId = normalisePropertyId(identifier.property);
    if (Option.isNone(propertyId)) {
      return yield* new InvalidQuery({ kind: "property", value: identifier.property });
    }
    const idValue = normaliseExternalIdValue(identifier.value);
    if (Option.isNone(idValue)) {
      return yield* new InvalidQuery({ kind: "identifier", value: identifier.value });
    }
    const property = propertyId.value;
    const value = idValue.value;

    // `haswbstatement:"P<prop>=<value>"` is the cheap "items carrying this
    // identifier" search. Both halves are validated above, and the quotes
    // keep a space or `:` in the value from starting another CirrusSearch
    // keyword.
    const hits = yield* run(
      Action.search(WIKIDATA_HOST, `haswbstatement:"${property}=${value}"`, {
        limit: MAX_CANDIDATES,
      }),
    );
    const qids = dedupedQids(hits);
    if (Array.isReadonlyArrayEmpty(qids)) return Array.empty<WikidataCandidate>();

    // One batched enrichment call resolves label / description / P31 for
    // every matched QID. The ids are all validated `Q<digits>`.
    const entities = yield* run(
      Wikidata.getEntities(WIKIDATA_HOST, qids, {
        languages: [DEFAULT_LANGUAGE],
        props: ENTITY_PROPS,
      }),
    );

    return Array.getSomes(
      Array.map(qids, (qid) =>
        Option.map(Record.get(entities, qid), (item) =>
          itemToCandidate(item, qid, DEFAULT_LANGUAGE),
        ),
      ),
    );
  });

  /**
   * Fetches the item `id` (a validated QID) with the `props` facets. Concurrent
   * calls with the same facets share one batched `wbgetentities` request.
   */
  const fetchItem = (id: string, props: readonly string[], languages?: readonly string[]) =>
    run(
      Wikidata.getEntity(
        WIKIDATA_HOST,
        id,
        languages === undefined ? { props } : { props, languages },
      ),
    );

  /**
   * The superclasses of class `id` (a validated QID): from the
   * {@link ClassHierarchyCache} when one was provided, otherwise from a
   * claims fetch that concurrent calls share.
   */
  const superclasses = (id: string): Effect.Effect<readonly string[], LookupFailed> =>
    Option.match(classCache, {
      onNone: () => Effect.map(fetchItem(id, ["claims"]), superclassesOf),
      onSome: (cache) => run(cache.superclasses(id)),
    });

  const enrich = Effect.fn("WikidataLookup.enrich")(function* (
    qid: string,
    options?: EnrichOptions,
  ) {
    const validated = yield* requireQid(qid);
    const requested = options?.language ?? DEFAULT_TERMS_LANGUAGE;
    const language = yield* Effect.fromOption(
      normaliseLanguageCode(requested),
      () => new InvalidQuery({ kind: "language", value: requested }),
    );
    const item = yield* fetchItem(validated, ENRICH_PROPS, [language]);

    return Option.map(item, (found) => normaliseFacts(found, validated, language));
  });

  const facts = Effect.fn("WikidataLookup.facts")(function* (
    qid: string,
    properties: readonly string[],
  ) {
    const validated = yield* requireQid(qid);
    const propertyIds = yield* Effect.forEach(
      properties,
      (property) =>
        Effect.fromOption(
          normalisePropertyId(property),
          () => new InvalidQuery({ kind: "property", value: property }),
        ),
      { concurrency: 1 },
    );
    const item = yield* fetchItem(validated, ["claims"]);

    return Option.map(item, (found) => statementFacts(found, Array.dedupe(propertyIds)));
  });

  const classify = Effect.fn("WikidataLookup.classify")(function* (
    qid: string,
    classes: readonly string[],
    options?: ClassifyOptions,
  ) {
    const validated = yield* requireQid(qid);
    const targets = Array.dedupe(yield* Effect.forEach(classes, requireQid, { concurrency: 1 }));
    if (Array.isReadonlyArrayEmpty(targets)) return Array.empty<ClassMatch>();
    const maxDepth = Math.min(
      Math.max(Math.trunc(options?.maxDepth ?? DEFAULT_CLASS_DEPTH), 0),
      MAX_CLASS_DEPTH,
    );
    const root = yield* fetchItem(validated, ["claims"]);
    const direct = Option.match(root, {
      onNone: () => Array.empty<string>(),
      onSome: (item) => itemValues(item, "P31"),
    });
    const wanted = HashSet.fromIterable(targets);
    const firstLevel = Array.take(direct, MAX_CLASSES_PER_LEVEL);

    /** Records the wanted classes in `frontier`, then follows P279 a level up until done. */
    const walk = (
      frontier: readonly string[],
      visited: HashSet.HashSet<string>,
      depth: number,
      found: HashMap.HashMap<string, number>,
    ): Effect.Effect<HashMap.HashMap<string, number>, LookupFailed> => {
      const matched = Array.reduce(frontier, found, (acc, cls) =>
        HashSet.has(wanted, cls) && !HashMap.has(acc, cls) ? HashMap.set(acc, cls, depth) : acc,
      );
      if (
        Array.isReadonlyArrayEmpty(frontier) ||
        HashMap.size(matched) === targets.length ||
        depth >= maxDepth
      ) {
        return Effect.succeed(matched);
      }
      // One lookup per class, run together so that the uncached ones share
      // batched `wbgetentities` requests.
      return Effect.flatMap(
        Effect.forEach(frontier, superclasses, { concurrency: "unbounded" }),
        (level) => {
          const next = Array.take(
            Array.filter(Array.dedupe(Array.flatten(level)), (cls) => !HashSet.has(visited, cls)),
            MAX_CLASSES_PER_LEVEL,
          );
          return walk(next, HashSet.union(visited, HashSet.fromIterable(next)), depth + 1, matched);
        },
      );
    };

    const found = yield* walk(
      firstLevel,
      HashSet.fromIterable(firstLevel),
      0,
      HashMap.empty<string, number>(),
    );

    return Array.sort(
      Array.filterMap(targets, (cls) =>
        Option.match(HashMap.get(found, cls), {
          onNone: () => Result.failVoid,
          onSome: (depth) => Result.succeed<ClassMatch>({ qid: cls, depth }),
        }),
      ),
      Order.mapInput(Order.Number, (match: ClassMatch) => match.depth),
    );
  });

  const resolveArticle = Effect.fn("WikidataLookup.resolveArticle")(function* (
    article: string,
    options?: ArticleOptions,
  ) {
    const reference = yield* requireArticle(article, options);
    const link = yield* run(Action.getWikibaseItem(reference.host, reference.title));

    return Option.map(link, (found): ArticleItem => ({
      qid: found.itemId,
      host: reference.host,
      title: found.title,
    }));
  });

  const leadSummary = Effect.fn("WikidataLookup.leadSummary")(function* (
    article: string,
    options?: ArticleOptions,
  ) {
    const reference = yield* requireArticle(article, options);
    return yield* run(Action.getLeadExtract(reference.host, reference.title));
  });

  return {
    searchByLabel,
    searchByIdentifier,
    enrich,
    facts,
    classify,
    resolveArticle,
    leadSummary,
  } as const;
});

/**
 * {@link WikidataLookup} layer over whatever `Core.WikimediaClient` is in
 * context, using the {@link ClassHierarchyCache} in context, if any, for
 * `classify`. The production graph supplies {@link Core.wikimediaLayer} (see
 * {@link wikidataLookupLayer}); a test supplies a stub `Core.WikimediaClient`
 * directly under the same slot (see `tests/reconciliation/lookup.test.ts` —
 * stubbing at this layer rather than at `FetchHttpClient` keeps that suite
 * decoupled from the surface modules' own URL-building / wire-decode tests). Kept
 * separate from {@link wikidataLookupLayer} so tests can inject their own
 * client without bundling the global fetch.
 */
export const wikidataLookupClientLayer: Layer.Layer<WikidataLookup, never, Core.WikimediaClient> =
  Layer.effect(WikidataLookup)(makeWikidataLookup());

/**
 * Production {@link WikidataLookup} layer, backed by `Core.wikimediaLayer`
 * (the global `fetch` via `FetchHttpClient`).
 */
export const wikidataLookupLayer: Layer.Layer<WikidataLookup> = wikidataLookupClientLayer.pipe(
  Layer.provide(Core.wikimediaLayer),
);
