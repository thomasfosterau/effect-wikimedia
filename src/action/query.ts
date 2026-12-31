import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  InvalidRequest,
  lenient,
  lenientArray,
  lenientField,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
  type WikimediaError,
} from "../core/index.ts";
import { timestampOf } from "./internal.ts";

/**
 * The parameters of an `action=query` request, such as
 * `{ list: "categorymembers", cmtitle: "Category:Physics" }`. `action`,
 * `format` and `formatversion` are fixed, and the continuation keys come
 * only from the API's answers.
 */
export type QueryParams = Readonly<Record<string, string>>;

/**
 * Where the next page of an `action=query` listing starts: the `continue`
 * object of the previous answer, kept to keys named `continue` or ending in
 * it or `offset` (`cmcontinue`, `sroffset`, …), with their values as text.
 */
export type Continue = Readonly<Record<string, string>>;

/** The default and largest number of requests {@link query} sends for one listing. */
export const DEFAULT_MAX_QUERY_REQUESTS = 50;

/**
 * Parameters a caller may not set: {@link query} fixes the first three, the
 * client sets the CORS, `maxlag` and `assert` ones, and the continuation keys
 * come only from the API.
 */
const RESERVED_PARAMS = [
  "action",
  "format",
  "formatversion",
  "continue",
  "rawcontinue",
  "origin",
  "crossorigin",
  "maxlag",
  "assert",
];

/**
 * A key MediaWiki's continuation protocol uses: `continue`, or a module
 * prefix and `continue` (`cmcontinue`) or `offset` (`sroffset`).
 */
const CONTINUE_KEY = /^[a-z]{0,8}(?:continue|offset)$/;

/** Bounds on a continuation copied from an untrusted answer. */
const MAX_CONTINUE_KEYS = 16;
const MAX_CONTINUE_VALUE_LENGTH = 2000;

/**
 * An answer's `continue` object: each value a string, or a number (such as
 * `list=search`'s `sroffset`), and any other value dropped.
 */
const ContinueField = Schema.Record(
  Schema.String,
  lenient(Schema.Union([Schema.String, Schema.Finite])),
);

/** The continuation keys and string values of an answer's `continue` object, bounded. */
const continuationOf = (raw: Option.Option<typeof ContinueField.Type>): Option.Option<Continue> =>
  Option.flatMap(raw, (fields) => {
    const kept = Array.take(
      Array.flatMap(
        Record.toEntries(fields),
        ([key, value]): ReadonlyArray<readonly [string, string]> => {
          const text = value === undefined ? "" : String(value);
          return value !== undefined &&
            CONTINUE_KEY.test(key) &&
            text.length <= MAX_CONTINUE_VALUE_LENGTH
            ? [[key, text]]
            : [];
        },
      ),
      MAX_CONTINUE_KEYS,
    );
    return Array.isArrayNonEmpty(kept) ? Option.some(Record.fromEntries(kept)) : Option.none();
  });

/** The `action=query` answer around a caller's `query` schema. */
const QueryEnvelope = <S extends Schema.Top>(schema: S) =>
  Schema.Struct({
    /** The query result. */
    query: Schema.optional(schema),
    /** Where the next page starts; absent on the last page. */
    continue: lenientField(ContinueField),
  });

/** One page of an `action=query` listing, as {@link queryOnce} reads it. */
export interface QueryPage<A> {
  /** The answer's `query` object, decoded through the caller's schema; `None` when it has none. */
  readonly value: Option.Option<A>;
  /** Where the next page starts; `None` on the last page. */
  readonly next: Option.Option<Continue>;
}

/** The caller's `params`, or {@link InvalidRequest} naming a reserved key. */
const checkParams = (params: QueryParams): Effect.Effect<QueryParams, InvalidRequest> =>
  Option.match(
    Array.findFirst(Record.keys(params), (key) => Array.contains(RESERVED_PARAMS, key)),
    {
      onNone: () => Effect.succeed(params),
      onSome: (key) => Effect.fail(new InvalidRequest({ kind: "queryParam", value: key })),
    },
  );

/**
 * Sends one `action=query` request with `params`, continuing from `from`
 * when given, and decodes the answer's `query` object through `schema`. Use
 * {@link query} to read every page.
 */
export const queryOnce = Effect.fn("Action.queryOnce")(function* <S extends Schema.Top>(
  host: string,
  params: QueryParams,
  schema: S,
  from?: Continue,
  retry?: RetryOptions,
) {
  const checked = yield* checkParams(params);
  const client = yield* WikimediaClient;
  const answer = yield* client.getJson(
    {
      host,
      path: "/w/api.php",
      params: {
        ...checked,
        ...from,
        action: "query",
        format: "json",
        formatversion: "2",
        ...(from === undefined && { continue: "" }),
      },
    },
    QueryEnvelope(schema),
    retry,
  );

  const page: QueryPage<S["Type"]> = {
    value: Option.fromUndefinedOr(answer.query),
    next: continuationOf(Option.fromUndefinedOr(answer.continue)),
  };
  return page;
});

/** Options for {@link query} and the listings built on it. */
export interface QueryOptions {
  /**
   * The most requests to send for the listing, each a page of results; the
   * stream ends after the last. Defaults to, and is capped at,
   * {@link DEFAULT_MAX_QUERY_REQUESTS}.
   */
  readonly maxRequests?: number;
  /** The retry policy for each request. */
  readonly retry?: RetryOptions;
}

/**
 * Every page of an `action=query` listing, lazily: each request merges the
 * previous answer's `continue` object over `params`, and the stream ends
 * when an answer has none, or after `maxRequests` requests. Only
 * continuation keys pass from one answer to the next request. Each element
 * is one page's `query` object, decoded through `schema`; a page with none
 * is skipped. Interrupting the stream sends no further request.
 */
export const query = <S extends Schema.Top>(
  host: string,
  params: QueryParams,
  schema: S,
  options?: QueryOptions,
): Stream.Stream<S["Type"], WikimediaError, WikimediaClient | S["DecodingServices"]> => {
  const limit = Math.min(
    Math.max(Math.trunc(options?.maxRequests ?? DEFAULT_MAX_QUERY_REQUESTS), 1),
    DEFAULT_MAX_QUERY_REQUESTS,
  );
  return Stream.paginate({ from: Option.none<Continue>(), sent: 0 }, ({ from, sent }) =>
    Effect.map(
      queryOnce(host, params, schema, Option.getOrUndefined(from), options?.retry),
      ({ value, next }) =>
        [
          Option.toArray(value),
          sent + 1 < limit
            ? Option.map(next, (continuation) => ({
                from: Option.some(continuation),
                sent: sent + 1,
              }))
            : Option.none(),
        ] as const,
    ),
  );
};

// ── Typed listings ───────────────────────────────────────────────────────

/** A page in a listing: a category member, a backlink or a page of a namespace. */
export interface ListedPage {
  /** The page ID; `None` if it is absent or not a non-negative integer. */
  readonly pageId: Option.Option<number>;
  /** The title, in prefixed display form, trimmed. Entries without one are dropped. */
  readonly title: string;
  /** The namespace number; `None` if it is absent or not an integer. */
  readonly namespace: Option.Option<number>;
}

const ListedPageEntry = Schema.Struct({
  /** The page ID. */
  pageid: lenientField(Schema.Int),
  /** The title. */
  title: lenientField(Schema.String),
  /** The namespace number. */
  ns: lenientField(Schema.Int),
});

/** A namespace number as the API sent it; `None` unless it is a safe integer. */
const namespaceOf = (ns?: number): Option.Option<number> =>
  Option.filter(Option.fromUndefinedOr(ns), Number.isSafeInteger);

/** The usable entries of a list, as {@link ListedPage}s. */
const listedPages = (
  entries: NonNullable<(typeof PageListQuery.Type)[ListKey]>,
): ReadonlyArray<ListedPage> =>
  Array.getSomes(
    Array.map(entries, (entry) =>
      Option.flatMap(Option.fromUndefinedOr(entry), ({ pageid, title, ns }) =>
        Option.map(sanitiseText(title), (text) => ({
          pageId: toNonNegativeInt(pageid),
          title: text,
          namespace: namespaceOf(ns),
        })),
      ),
    ),
  );

/** The page lists {@link listing} reads. */
type ListKey = "categorymembers" | "backlinks" | "allpages";

const PageListQuery = Schema.Struct({
  /** `list=categorymembers`'s entries. */
  categorymembers: lenientField(lenientArray(ListedPageEntry)),
  /** `list=backlinks`'s entries. */
  backlinks: lenientField(lenientArray(ListedPageEntry)),
  /** `list=allpages`'s entries. */
  allpages: lenientField(lenientArray(ListedPageEntry)),
});

/** Reads every page of the `key` list of page entries. */
const listing = (host: string, key: ListKey, params: QueryParams, options?: QueryOptions) =>
  query(host, { list: key, ...params }, PageListQuery, options).pipe(
    Stream.flatMap((page) => Stream.fromIterable(listedPages(page[key] ?? []))),
  );

/** A namespace filter: one namespace number or several. */
export type Namespaces = number | ReadonlyArray<number>;

/** The `…namespace` parameter for `namespace`, when given. */
const namespaceParam = (prefix: string, namespace?: Namespaces): QueryParams =>
  namespace === undefined
    ? {}
    : { [`${prefix}namespace`]: Array.join(Array.map(Array.ensure(namespace), String), "|") };

/** The canonical namespace prefix MediaWiki accepts for a category on every wiki. */
const CATEGORY_PREFIX = "Category:";

/** Options for {@link categoryMembers}. */
export interface CategoryMembersOptions extends QueryOptions {
  /** Only members in this namespace, or these. */
  readonly namespace?: Namespaces;
  /** Only these kinds of member: pages, subcategories or files. Defaults to all three. */
  readonly type?: ReadonlyArray<"page" | "subcat" | "file">;
}

/**
 * The members of a category (`list=categorymembers`), in the category's
 * sort order. `category` is its name, with or without the canonical
 * `Category:` prefix (a localised prefix is read as part of the name).
 */
export const categoryMembers = (
  host: string,
  category: string,
  options?: CategoryMembersOptions,
): Stream.Stream<ListedPage, WikimediaError, WikimediaClient> =>
  Stream.unwrap(
    Effect.map(requireTitle(category, "category"), (name) =>
      listing(
        host,
        "categorymembers",
        {
          cmtitle: name.startsWith(CATEGORY_PREFIX) ? name : `${CATEGORY_PREFIX}${name}`,
          cmlimit: "max",
          ...namespaceParam("cm", options?.namespace),
          ...(options?.type !== undefined && { cmtype: Array.join(options.type, "|") }),
        },
        options,
      ),
    ),
  );

/** Options for {@link backlinks}. */
export interface BacklinksOptions extends QueryOptions {
  /** Only linking pages in this namespace, or these. */
  readonly namespace?: Namespaces;
}

/** The pages that link to `title` (`list=backlinks`). */
export const backlinks = (
  host: string,
  title: string,
  options?: BacklinksOptions,
): Stream.Stream<ListedPage, WikimediaError, WikimediaClient> =>
  Stream.unwrap(
    Effect.map(requireTitle(title), (target) =>
      listing(
        host,
        "backlinks",
        { bltitle: target, bllimit: "max", ...namespaceParam("bl", options?.namespace) },
        options,
      ),
    ),
  );

/** Options for {@link allPages}. */
export interface AllPagesOptions extends QueryOptions {
  /** The namespace to list. Defaults to 0, the main namespace. */
  readonly namespace?: number;
  /** Only titles starting with this, without the namespace prefix. */
  readonly prefix?: string;
}

/** Every page in a namespace (`list=allpages`), in title order. */
export const allPages = (
  host: string,
  options?: AllPagesOptions,
): Stream.Stream<ListedPage, WikimediaError, WikimediaClient> =>
  Stream.unwrap(
    Effect.map(
      options?.prefix === undefined
        ? Effect.succeed(Option.none<string>())
        : Effect.asSome(requireTitle(options.prefix, "prefix")),
      (prefix) =>
        listing(
          host,
          "allpages",
          {
            aplimit: "max",
            ...(options?.namespace !== undefined && { apnamespace: String(options.namespace) }),
            ...Option.match(prefix, { onNone: () => ({}), onSome: (apprefix) => ({ apprefix }) }),
          },
          options,
        ),
    ),
  );

// ── Revisions ────────────────────────────────────────────────────────────

/** One revision of a page, as {@link revisions} reads it. */
export interface Revision {
  /** The revision ID; `None` if it is absent or not a non-negative integer. */
  readonly revisionId: Option.Option<number>;
  /** The previous revision's ID, 0 for a page's first; `None` if absent. */
  readonly parentId: Option.Option<number>;
  /** When it was saved, as the API sent it (ISO 8601). */
  readonly timestamp: Option.Option<string>;
  /** Who saved it: a user name or an IP address; `None` if hidden or absent. */
  readonly user: Option.Option<string>;
  /** The edit summary, trimmed and capped; `None` if hidden, absent or empty. */
  readonly comment: Option.Option<string>;
  /** The page's size after it, in bytes. */
  readonly size: Option.Option<number>;
  /** Whether it was marked minor. */
  readonly minor: boolean;
}

const RevisionEntry = Schema.Struct({
  /** The revision ID. */
  revid: lenientField(Schema.Int),
  /** The parent revision's ID. */
  parentid: lenientField(Schema.Int),
  /** When it was saved. */
  timestamp: lenientField(Schema.String),
  /** Who saved it. */
  user: lenientField(Schema.String),
  /** The edit summary. */
  comment: lenientField(Schema.String),
  /** The size in bytes. */
  size: lenientField(Schema.Int),
  /** `true` for a minor edit. */
  minor: lenientField(Schema.Boolean),
});

const RevisionsQuery = Schema.Struct({
  /** The page, with a slice of its revisions. */
  pages: lenientField(
    lenientArray(
      Schema.Struct({
        /** The revisions on this page of results. */
        revisions: lenientField(lenientArray(RevisionEntry)),
      }),
    ),
  ),
});

/** The revisions of every page entry in a {@link RevisionsQuery} answer. */
const revisionsOf = (answer: typeof RevisionsQuery.Type): ReadonlyArray<Revision> =>
  Array.flatMap(answer.pages ?? [], (page) =>
    Array.getSomes(
      Array.map(page?.revisions ?? [], (entry) =>
        Option.map(Option.fromUndefinedOr(entry), (revision) => ({
          revisionId: toNonNegativeInt(revision.revid),
          parentId: toNonNegativeInt(revision.parentid),
          timestamp: timestampOf(revision.timestamp),
          user: sanitiseText(revision.user),
          comment: sanitiseText(revision.comment),
          size: toNonNegativeInt(revision.size),
          minor: revision.minor === true,
        })),
      ),
    ),
  );

/** Options for {@link revisions}. */
export interface RevisionsOptions extends QueryOptions {
  /** The newest revision to list, inclusive. Defaults to the latest. */
  readonly start?: DateTime.Utc;
  /** The oldest revision to list, inclusive. Defaults to the first. */
  readonly end?: DateTime.Utc;
}

/** A page's revisions (`prop=revisions`), newest first, without their content. */
export const revisions = (
  host: string,
  title: string,
  options?: RevisionsOptions,
): Stream.Stream<Revision, WikimediaError, WikimediaClient> =>
  Stream.unwrap(
    Effect.map(requireTitle(title), (target) =>
      query(
        host,
        {
          prop: "revisions",
          titles: target,
          rvprop: "ids|timestamp|user|comment|size|flags",
          rvlimit: "max",
          ...timeParams("rv", options),
        },
        RevisionsQuery,
        options,
      ).pipe(Stream.flatMap((answer) => Stream.fromIterable(revisionsOf(answer)))),
    ),
  );

/** The `…start` / `…end` parameters for a newest-first listing. */
const timeParams = (
  prefix: string,
  options?: { readonly start?: DateTime.Utc; readonly end?: DateTime.Utc },
) => ({
  ...(options?.start !== undefined && { [`${prefix}start`]: DateTime.formatIso(options.start) }),
  ...(options?.end !== undefined && { [`${prefix}end`]: DateTime.formatIso(options.end) }),
});

// ── Recent changes ───────────────────────────────────────────────────────

/** One entry of a wiki's recent changes, as {@link recentChanges} reads it. */
export interface RecentChange {
  /** The kind of change: `"edit"`, `"new"`, `"log"`, `"categorize"` or another the wiki sends. */
  readonly type: Option.Option<string>;
  /** The changed page's title, trimmed. Entries without one are dropped. */
  readonly title: string;
  /** The namespace number. */
  readonly namespace: Option.Option<number>;
  /** The page ID. */
  readonly pageId: Option.Option<number>;
  /** The revision the change made. */
  readonly revisionId: Option.Option<number>;
  /** The revision before it. */
  readonly oldRevisionId: Option.Option<number>;
  /** When it happened, as the API sent it (ISO 8601). */
  readonly timestamp: Option.Option<string>;
  /** Who made it; `None` if hidden or absent. */
  readonly user: Option.Option<string>;
  /** The edit summary; `None` if hidden, absent or empty. */
  readonly comment: Option.Option<string>;
  /** Whether a bot made it. */
  readonly bot: boolean;
  /** Whether it was marked minor. */
  readonly minor: boolean;
}

const RecentChangeEntry = Schema.Struct({
  /** The kind of change. */
  type: lenientField(Schema.String),
  /** The page title. */
  title: lenientField(Schema.String),
  /** The namespace number. */
  ns: lenientField(Schema.Int),
  /** The page ID. */
  pageid: lenientField(Schema.Int),
  /** The new revision ID. */
  revid: lenientField(Schema.Int),
  /** The previous revision ID. */
  old_revid: lenientField(Schema.Int),
  /** When it happened. */
  timestamp: lenientField(Schema.String),
  /** Who made it. */
  user: lenientField(Schema.String),
  /** The edit summary. */
  comment: lenientField(Schema.String),
  /** `true` for a bot edit. */
  bot: lenientField(Schema.Boolean),
  /** `true` for a minor edit. */
  minor: lenientField(Schema.Boolean),
});

const RecentChangesQuery = Schema.Struct({
  /** The changes on this page of results. */
  recentchanges: lenientField(lenientArray(RecentChangeEntry)),
});

/** Options for {@link recentChanges}. */
export interface RecentChangesOptions extends QueryOptions {
  /** The newest change to list, inclusive. Defaults to now. */
  readonly start?: DateTime.Utc;
  /** The oldest change to list, inclusive. */
  readonly end?: DateTime.Utc;
  /** Only changes in this namespace, or these. */
  readonly namespace?: Namespaces;
  /** Only these kinds of change. */
  readonly type?: ReadonlyArray<"edit" | "new" | "log" | "categorize" | "external">;
}

/** A wiki's recent changes (`list=recentchanges`), newest first. */
export const recentChanges = (
  host: string,
  options?: RecentChangesOptions,
): Stream.Stream<RecentChange, WikimediaError, WikimediaClient> =>
  query(
    host,
    {
      list: "recentchanges",
      rcprop: "title|ids|timestamp|user|comment|sizes|flags",
      rclimit: "max",
      ...timeParams("rc", options),
      ...namespaceParam("rc", options?.namespace),
      ...(options?.type !== undefined && { rctype: Array.join(options.type, "|") }),
    },
    RecentChangesQuery,
    options,
  ).pipe(
    Stream.flatMap((answer) =>
      Stream.fromIterable(
        Array.getSomes(
          Array.map(answer.recentchanges ?? [], (entry) =>
            Option.flatMap(Option.fromUndefinedOr(entry), (change) =>
              Option.map(sanitiseText(change.title), (title): RecentChange => ({
                type: Option.map(sanitiseText(change.type), (type) => type.slice(0, 40)),
                title,
                namespace: namespaceOf(change.ns),
                pageId: toNonNegativeInt(change.pageid),
                revisionId: toNonNegativeInt(change.revid),
                oldRevisionId: toNonNegativeInt(change.old_revid),
                timestamp: timestampOf(change.timestamp),
                user: sanitiseText(change.user),
                comment: sanitiseText(change.comment),
                bot: change.bot === true,
                minor: change.minor === true,
              })),
            ),
          ),
        ),
      ),
    ),
  );
