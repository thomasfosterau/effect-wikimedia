/**
 * The **Action** surface: MediaWiki's `action=query` / `action=parse`
 * endpoints (`/w/api.php`) — page wikitext, page metadata, search, the
 * `parse` endpoint's typed sections / links / categories / templates, and a
 * wiki's hidden link prefixes for {@link Wikitext.stripToText}.
 *
 * Requests are anonymous: `Core` sends every `/w/api.php` request with
 * `origin=*`, so a browser page on another origin can read the response,
 * and MediaWiki then ignores any session cookies or `Authorization` header
 * (see {@link WikimediaRequest}).
 *
 * Imports only {@link Core} — never `Rest` or `Commons` — so a consumer
 * that imports only `Action` from the package barrel never pulls those
 * modules' code into a bundle.
 *
 * Untrusted-response discipline: every schema below is
 * deliberately lenient (fields optional, values left `Unknown` where their
 * shape varies) so a partial or unexpected payload decodes rather than
 * throwing; the normalisers next to each schema then extract, trim and
 * length-cap only the fields this module trusts. A hostile or malformed
 * response can at worst yield fewer / no results, never an injection into a
 * request.
 * Two result fields are HTML as the wiki sent it, trimmed and length-capped
 * but not sanitised: {@link SearchResult.snippet} and
 * {@link ParsedSection.title}. Escape or sanitise them before putting them
 * into a page.
 *
 * The five `*Response` schemas are those raw wire shapes, the decode step
 * before each `normalise*` function. Read the typed results the normalisers
 * build ({@link WikitextResult}, {@link PageMetadata},
 * {@link SearchResult}, {@link ParsedPage}, the prefix list
 * {@link normaliseHiddenLinkPrefixes} returns), not the raw fields.
 *
 * @copyright Thomas Foster
 * @module
 */

import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as R from "effect/Record";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import {
  absentOnApiError,
  InvalidRequest,
  lenientArray,
  lenientField,
  normaliseWikimediaHost,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  type WikimediaError,
  type WikimediaRequest,
  WikimediaClient,
} from "./core.ts";

/** A timestamp string as the API sent it, cut to 40 characters; `None` unless it is a string. */
const timestampOf = (value?: string): Option.Option<string> =>
  Option.map(Option.fromUndefinedOr(value), (timestamp) => timestamp.slice(0, 40));

/**
 * The Action API error codes that mean the title names no page: it doesn't
 * exist (`missingtitle`) or MediaWiki rejects it (`invalidtitle`).
 */
const MISSING_PAGE_CODES = ["missingtitle", "invalidtitle"] as const;

/** Builds the fixed-path `/w/api.php` request for a given `action` and its params. */
function actionRequest(
  host: string,
  action: string,
  params: Record<string, string>,
): WikimediaRequest {
  return { host, path: "/w/api.php", params: { action, format: "json", ...params } };
}

// ── Wikitext (action=query&prop=revisions) ───────────────────────────────

const RevisionSlot = Schema.Struct({
  /** The slot's content model (`"wikitext"`, `"Scribunto"`, …); not read. */
  contentmodel: Schema.optional(Schema.Unknown),
  // The Action API's wikitext slot content key is the literal `"*"`.
  /** The slot's content; absent when the revision's text is hidden. */
  "*": lenientField(Schema.String),
});

const Revision = Schema.Struct({
  /** The revision ID. */
  revid: lenientField(Schema.Int),
  /** When the revision was saved, as an ISO 8601 UTC string. */
  timestamp: lenientField(Schema.String),
  /** The revision's content slots; only `main` is requested. */
  slots: Schema.optional(
    Schema.Struct({
      /** The main slot, which holds the page's wikitext. */
      main: Schema.optional(RevisionSlot),
    }),
  ),
});

const WikitextPage = Schema.Struct({
  /** The page ID; absent for a missing, invalid or special title. */
  pageid: lenientField(Schema.Int),
  /** The page title, in prefixed display form. */
  title: lenientField(Schema.String),
  /** Present (as `""`) when the page does not exist. */
  missing: Schema.optional(Schema.Unknown),
  /** The latest revision, as a one-element array; absent for a missing page. */
  revisions: Schema.optional(Schema.Array(Revision)),
});

/**
 * Lenient schema for the `action=query&prop=revisions&rvslots=main` response
 * envelope: the decode step {@link getWikitext} runs before
 * {@link normaliseWikitext}. Every field is optional and every leaf `Unknown`,
 * so a partial, extended or future-shaped response decodes, but a container of
 * the wrong kind (such as a list that is not an array, or `null` where an
 * object is expected) fails the decode, which {@link getWikitext} reports as a
 * `RequestFailed`. Read the typed {@link WikitextResult} that
 * {@link normaliseWikitext} builds from it, not these fields.
 */
export const WikitextResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(
    Schema.Struct({
      /** The requested pages, keyed by page ID (a negative number for a missing, invalid or special title). */
      pages: Schema.optional(Schema.Record(Schema.String, WikitextPage)),
    }),
  ),
});
export type WikitextResponse = typeof WikitextResponse.Type;

/** A page's current wikitext (its main slot), with the page and revision it came from. */
export interface WikitextResult {
  /**
   * The page's MediaWiki page ID (`pageid`), which stays the same when the page
   * is renamed. `None` if the response's `pageid` is absent or isn't a
   * non-negative number up to `Number.MAX_SAFE_INTEGER`; a fraction is
   * truncated.
   */
  readonly pageId: Option.Option<number>;
  /**
   * The page's title as MediaWiki reports it: prefixed display form, with
   * spaces rather than underscores, after the wiki's normalisation (such as
   * an upper-case first letter). If the response has no usable title, it is
   * the title as requested after validation, with whitespace runs replaced
   * by `_`.
   */
  readonly title: string;
  /**
   * The ID (`revid`) of the revision the wikitext was read from: the page's
   * latest revision at request time. `None` if the response's `revid` is absent
   * or isn't a non-negative number up to `Number.MAX_SAFE_INTEGER`; a fraction
   * is truncated.
   */
  readonly revisionId: Option.Option<number>;
  /**
   * When that revision was saved, as the API sent it: an ISO 8601 UTC
   * string such as `2024-01-22T09:15:00Z`. It is cut to 40 characters but
   * not parsed or validated. `None` if the response has no string
   * `timestamp`.
   */
  readonly timestamp: Option.Option<string>;
  /**
   * The revision's main-slot content, exactly as the API sent it: not
   * trimmed or length-capped, and possibly empty. It is returned whatever
   * the page's content model, so a Lua module or a JSON page yields its
   * source. Redirects are not followed: a redirect page yields its own
   * `#REDIRECT [[…]]` text.
   */
  readonly wikitext: string;
}

/** Normalises a `WikitextResponse` for the requested `title`; `None` on a missing page or no wikitext. */
export function normaliseWikitext(
  response: WikitextResponse,
  title: string,
): Option.Option<WikitextResult> {
  const pages = R.values(response.query?.pages ?? {});
  const page = pages.find((p) => p.missing === undefined && p.revisions !== undefined);
  if (page === undefined) return Option.none();
  const revision = page.revisions?.[0];
  const wikitext = revision?.slots?.main?.["*"];
  if (wikitext === undefined) return Option.none();
  return Option.some({
    pageId: toNonNegativeInt(page.pageid),
    title: Option.getOrElse(sanitiseText(page.title), () => title),
    revisionId: toNonNegativeInt(revision?.revid),
    timestamp: timestampOf(revision?.timestamp),
    wikitext,
  });
}

/**
 * Fetches a page's current wikitext (`rvprop=content`, main slot) via the
 * Action API. Succeeds with `None` when the page does not exist upstream.
 */
export const getWikitext = Effect.fn("Action.getWikitext")(function* (
  host: string,
  title: string,
  retry?: RetryOptions,
) {
  const validTitle = yield* requireTitle(title);
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", {
      titles: validTitle,
      prop: "revisions",
      rvprop: "ids|timestamp|content",
      rvslots: "main",
    }),
    WikitextResponse,
    retry,
  );
  return normaliseWikitext(response, validTitle);
});

// ── Page metadata (action=query&prop=info) ───────────────────────────────

/** The identity fields and flags of a `prop=…` page entry. */
const pageEntryFields = {
  /** The page ID; absent for a missing, invalid or special title. */
  pageid: lenientField(Schema.Int),
  /** The page title, in prefixed display form; the target's when a redirect was followed. */
  title: lenientField(Schema.String),
  /** Present (as `""`) when the page does not exist. */
  missing: Schema.optional(Schema.Unknown),
  /** Present (as `""`) when MediaWiki rejects the title; the entry then has `invalidreason`. */
  invalid: Schema.optional(Schema.Unknown),
  /** Present (as `""`) for a `Special:` or `Media:` title, which names no stored page. */
  special: Schema.optional(Schema.Unknown),
};

const MetadataPage = Schema.Struct({
  ...pageEntryFields,
  /** The page's content model. */
  contentmodel: lenientField(Schema.String),
  /** MediaWiki's code for the page's content language. */
  pagelanguage: lenientField(Schema.String),
  /** When the page was last touched, as an ISO 8601 UTC string. */
  touched: lenientField(Schema.String),
  /** The ID of the page's latest revision. */
  lastrevid: lenientField(Schema.Int),
  /** The latest revision's size in bytes. */
  length: lenientField(Schema.Int),
  /**
   * The page's full URL (`fullurl`, requested with `inprop=url`); not
   * MediaWiki's separate `canonicalurl`.
   */
  fullurl: lenientField(Schema.String),
});

/**
 * Lenient schema for the `action=query&prop=info` response envelope: the decode
 * step {@link getPageMetadata} runs before {@link normalisePageMetadata}. Every
 * field is optional and every leaf `Unknown`, so a partial, extended or
 * future-shaped response decodes, but a container of the wrong kind (such as a
 * list that is not an array, or `null` where an object is expected) fails the
 * decode, which {@link getPageMetadata} reports as a `RequestFailed`. Read the
 * typed {@link PageMetadata} that {@link normalisePageMetadata} builds from it,
 * not these fields.
 */
export const PageMetadataResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(
    Schema.Struct({
      /** The requested pages, keyed by page ID (a negative number for a missing, invalid or special title). */
      pages: Schema.optional(Schema.Record(Schema.String, MetadataPage)),
    }),
  ),
});
export type PageMetadataResponse = typeof PageMetadataResponse.Type;

/**
 * A page's identity and bookkeeping metadata, from `prop=info&inprop=url`.
 * Every field except `title` is `None` when the response lacks it or it
 * fails its check.
 */
export interface PageMetadata {
  /**
   * The page's MediaWiki page ID (`pageid`), which stays the same when the page
   * is renamed. `None` if the response's `pageid` is absent or isn't a
   * non-negative number up to `Number.MAX_SAFE_INTEGER`; a fraction is
   * truncated.
   */
  readonly pageId: Option.Option<number>;
  /**
   * The page's title as MediaWiki reports it: prefixed display form, with
   * spaces rather than underscores, after the wiki's normalisation (such as
   * an upper-case first letter). If the response has no usable title, it is
   * the title as requested after validation, with whitespace runs replaced
   * by `_`.
   */
  readonly title: string;
  /**
   * The page's content model (`contentmodel`), which says how its source is
   * interpreted: `wikitext` for most pages, or another model such as
   * `Scribunto` (a Lua module), `json`, `css` or `javascript`.
   */
  readonly contentModel: Option.Option<string>;
  /**
   * MediaWiki's code for the page's content language (`pagelanguage`), such
   * as `en`. It is MediaWiki's own code, which is not always a BCP 47 tag.
   * It is usually the wiki's content language.
   */
  readonly language: Option.Option<string>;
  /**
   * When the page was last touched (`touched`), as the API sent it: an ISO
   * 8601 UTC string such as `2024-01-22T09:15:00Z`, cut to 40 characters
   * but not parsed or validated. MediaWiki updates it on an edit and also
   * whenever the page's cached rendering is invalidated (a purge, or an edit
   * to a template it uses), so it can be later than the latest revision.
   */
  readonly touched: Option.Option<string>;
  /** The ID (`lastrevid`) of the page's latest revision. */
  readonly lastRevisionId: Option.Option<number>;
  /**
   * The size of the latest revision's content (`length`), in bytes of its
   * UTF-8 encoding, not characters. `None` above 100,000,000.
   */
  readonly length: Option.Option<number>;
  /**
   * The page's full URL (`fullurl`, not MediaWiki's separate `canonicalurl`) as
   * the queried wiki builds it, such as
   * `https://en.wikipedia.org/wiki/Douglas_Adams`. It is re-parsed with `URL`
   * and returned in that serialisation; `None` unless it is an absolute
   * `https:` URL of at most 2000 characters.
   */
  readonly fullUrl: Option.Option<string>;
}

/** A URL string, re-validated as `https:` before being trusted, or `None`. */
function toHttpsUrl(value?: string): Option.Option<string> {
  if (value === undefined || Str.isEmpty(value) || value.length > 2000) return Option.none();
  return parseUrl(value).pipe(
    Option.filter((parsed) => parsed.protocol === "https:"),
    Option.map((parsed) => parsed.toString()),
  );
}

/** `new URL(value)`, or `None` when it throws on an unparseable URL. */
const parseUrl = Option.liftThrowable((value: string) => new URL(value));

/**
 * Normalises a `PageMetadataResponse` for the requested `title`. Returns
 * `None` when the response has no entry for a stored page: every entry is
 * flagged `missing`, `invalid` (a title MediaWiki rejects) or `special` (a
 * `Special:` or `Media:` title), or there are no entries.
 */
export function normalisePageMetadata(
  response: PageMetadataResponse,
  title: string,
): Option.Option<PageMetadata> {
  return Option.map(storedPage(response.query?.pages), (page): PageMetadata => ({
    pageId: toNonNegativeInt(page.pageid),
    title: Option.getOrElse(sanitiseText(page.title), () => title),
    contentModel: sanitiseText(page.contentmodel),
    language: sanitiseText(page.pagelanguage),
    touched: timestampOf(page.touched),
    lastRevisionId: toNonNegativeInt(page.lastrevid),
    length: toNonNegativeInt(page.length, 100_000_000),
    fullUrl: toHttpsUrl(page.fullurl),
  }));
}

/**
 * Fetches a page's identity and bookkeeping metadata via the Action API's
 * `prop=info`. Succeeds with `None` when the title names no stored page upstream:
 * the page does not exist, MediaWiki rejects the title as invalid (for
 * example `Talk:../Foo`, a relative path after the namespace prefix, which
 * {@link Core.requireTitle} lets through), it is a `Special:` or `Media:` title, existing or not, or it is
 * an interwiki title (`fr:Foo` on an English wiki), which the API reports
 * under `query.interwiki` with no page entry.
 * Fails with {@link InvalidRequest}, before any request is sent, for an
 * invalid host or a title {@link Core.requireTitle} rejects;
 * {@link Core.RateLimited} for a `429` / `503` or a `maxlag` / `ratelimited`
 * error once `retry` (default {@link Core.RetryPolicy}) is exhausted; and
 * {@link Core.RequestFailed} for any other non-2xx status, a transport error,
 * an API error code other than `missingtitle` / `invalidtitle`
 * ({@link Core.ApiErrorFailure}) or a response that does not decode.
 */
export const getPageMetadata = Effect.fn("Action.getPageMetadata")(function* (
  host: string,
  title: string,
  retry?: RetryOptions,
) {
  const validTitle = yield* requireTitle(title);
  const client = yield* WikimediaClient;
  const response = yield* client
    .getJson(
      actionRequest(host, "query", { titles: validTitle, prop: "info", inprop: "url" }),
      PageMetadataResponse,
      retry,
    )
    .pipe(absentOnApiError(MISSING_PAGE_CODES));
  return Option.flatMap(response, (found) => normalisePageMetadata(found, validTitle));
});

// ── Article item and lead (action=query, redirects followed) ────────────

const ArticlePage = Schema.Struct({
  ...pageEntryFields,
  /** The ID of the page's latest revision (`prop=info`). */
  lastrevid: lenientField(Schema.Int),
  /** The page's full URL (`prop=info&inprop=url`). */
  fullurl: lenientField(Schema.String),
  /** The page's properties (`prop=pageprops`); only `wikibase_item` is requested. */
  pageprops: Schema.optional(
    Schema.Struct({
      /** The id of the Wikidata item the page is linked to. */
      wikibase_item: lenientField(Schema.String),
    }),
  ),
  /** The plain-text extract (`prop=extracts`, TextExtracts). */
  extract: lenientField(Schema.String),
});

/** `from` → `to` title renames in a query response (`normalized`, `converted`, `redirects`). */
const TitleRenames = lenientArray(
  Schema.Struct({
    /** The title before the rename. */
    from: lenientField(Schema.String),
    /** The title after it. */
    to: lenientField(Schema.String),
  }),
);

/**
 * Lenient schema for the `action=query&redirects=1` response envelope that
 * {@link getWikibaseItem} and {@link getLeadExtract} decode before
 * {@link normaliseWikibaseItem} and {@link normaliseLeadExtract}. It has
 * only the fields those two request (`prop=pageprops`, and for the lead
 * also `prop=info|extracts`). Every field is optional, so a partial
 * response decodes; a container of the wrong kind fails the decode, which
 * both report as a `RequestFailed`.
 */
export const ArticleResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(
    Schema.Struct({
      /** How MediaWiki normalised each requested title (`foo_bar` → `Foo bar`). */
      normalized: Schema.optional(TitleRenames),
      /** How MediaWiki converted a title to another variant of the wiki's language. */
      converted: Schema.optional(TitleRenames),
      /** The redirects followed, from the redirect's title to its target's. */
      redirects: Schema.optional(TitleRenames),
      /** The requested pages after redirects, keyed by page ID. */
      pages: Schema.optional(Schema.Record(Schema.String, ArticlePage)),
    }),
  ),
  /** Present when a batch's extracts didn't all fit in the response. */
  continue: Schema.optional(Schema.Unknown),
});
export type ArticleResponse = typeof ArticleResponse.Type;

/** The first page entry that names a stored page: not `missing`, `invalid` or `special`. */
function storedPage<A extends PageFlags>(pages?: R.ReadonlyRecord<string, A>): Option.Option<A> {
  return Arr.findFirst(
    R.values(pages ?? {}),
    (page) =>
      page.missing === undefined && page.invalid === undefined && page.special === undefined,
  );
}

/** The flags MediaWiki sets on a page entry that names no stored page. */
interface PageFlags {
  readonly missing?: unknown;
  readonly invalid?: unknown;
  readonly special?: unknown;
}

/** A Wikidata item id (`Q<digits>`), upper-cased, or `None`. */
function toItemId(value?: string): Option.Option<string> {
  return Option.filter(
    Option.map(sanitiseText(value), (id) => id.toUpperCase()),
    (id) => /^Q[1-9]\d{0,18}$/.test(id),
  );
}

// ── Batched article lookups ──────────────────────────────────────────────

/** How many titles one `prop=pageprops` request carries: the Action API's anonymous limit. */
const MAX_ITEM_TITLES_PER_REQUEST = 50;

/** How many titles one lead request carries: TextExtracts' `exlimit` with `exintro`. */
const MAX_LEAD_TITLES_PER_REQUEST = 20;

/** The most characters a batch's `titles` parameter may take once percent-encoded. */
const MAX_TITLES_PARAM_LENGTH = 6000;

/** How many renames (normalisation, variant conversion, redirects) a title may follow. */
const MAX_TITLE_RENAMES = 5;

/** The parameters every article lookup sends: follow a redirect, and ask for the linked item. */
const ARTICLE_PARAMS = { redirects: "1", ppprop: "wikibase_item" } as const;

/** A title compared the way MediaWiki writes it, with spaces rather than underscores. */
const spaced = (title: string): string => title.replaceAll("_", " ");

/** A rename list as a `from → to` map, keyed and valued by {@link spaced} titles. */
const renameMap = (renames: typeof TitleRenames.Type = []): HashMap.HashMap<string, string> =>
  HashMap.fromIterable(
    Arr.filterMap(renames, (rename) =>
      Option.match(
        Option.zipWith(
          Option.fromUndefinedOr(rename?.from),
          Option.fromUndefinedOr(rename?.to),
          (from, to) => [spaced(from), spaced(to)] as const,
        ),
        { onNone: () => Result.failVoid, onSome: Result.succeed },
      ),
    ),
  );

/**
 * The part of a batched `response` that answers the requested `title`: the
 * one-page response for the page `title` ends at, after the response's
 * normalisation, variant conversion and redirects, or a response with no
 * page when it names none.
 */
const responseFor = (response: ArticleResponse, title: string): ArticleResponse => {
  const query = response.query;
  const renames = Arr.map([query?.normalized, query?.converted, query?.redirects], renameMap);
  const target = Arr.reduce(Arr.range(1, MAX_TITLE_RENAMES), spaced(title), (current) =>
    Option.getOrElse(
      Arr.findFirst(renames, (renamed) => HashMap.get(renamed, current)),
      () => current,
    ),
  );
  const entry = Arr.findFirst(R.toEntries(query?.pages ?? {}), ([, candidate]) =>
    Option.exists(Option.fromUndefinedOr(candidate.title), (found) => spaced(found) === target),
  );
  return {
    query: {
      pages: Option.match(entry, {
        onNone: () => ({}),
        onSome: ([key, found]) => R.singleton(key, found),
      }),
    },
  };
};

/** The length of `titles` as a percent-encoded `titles` parameter. */
const titlesParamLength = (titles: readonly string[]): number =>
  encodeURIComponent(titles.join("|")).length;

/** Splits `titles` into runs whose `titles` parameter stays within {@link MAX_TITLES_PARAM_LENGTH}. */
const chunkTitles = (titles: readonly string[]): ReadonlyArray<readonly string[]> =>
  Arr.reduce(titles, Arr.empty<readonly string[]>(), (chunks, title) =>
    Option.match(
      Option.filter(
        Arr.last(chunks),
        (run) => titlesParamLength([...run, title]) <= MAX_TITLES_PARAM_LENGTH,
      ),
      {
        onNone: () => [...chunks, [title]],
        onSome: (run) => [...chunks.slice(0, -1), [...run, title]],
      },
    ),
  );

/** One article lookup kind: its request parameters, batch size, and when a page needs fetching again. */
interface ArticleQuery {
  readonly params: Record<string, string>;
  readonly batchSize: number;
  /** Whether a stored page in a continued batch response was left incomplete. */
  readonly incomplete: (page: typeof ArticlePage.Type) => boolean;
}

/** Each title's answer in one batch. */
type ArticleAnswers = HashMap.HashMap<string, ArticleResponse>;

/**
 * Fetches the article lookups `titles` (validated, distinct) with one
 * request per chunk, answering each title with {@link responseFor}. A lone
 * title gets the whole response, as an unbatched lookup did. When a batch's
 * response is cut short (`continue`), the titles whose pages it left
 * incomplete are fetched again in a smaller batch.
 */
const fetchArticles = (
  client: WikimediaClient["Service"],
  host: string,
  query: ArticleQuery,
  titles: readonly string[],
  retry: Option.Option<RetryOptions>,
): Effect.Effect<ArticleAnswers, WikimediaError> =>
  Effect.map(
    Effect.forEach(
      chunkTitles(titles),
      (chunk) =>
        Effect.flatMap(
          client.getJson(
            actionRequest(host, "query", {
              titles: chunk.join("|"),
              ...ARTICLE_PARAMS,
              ...query.params,
            }),
            ArticleResponse,
            Option.getOrUndefined(retry),
          ),
          (response) => answersFor(client, host, query, chunk, retry, response),
        ),
      { concurrency: 1 },
    ),
    (answers) =>
      Arr.reduce(answers, HashMap.empty<string, ArticleResponse>(), (merged, next) =>
        HashMap.union(merged, next),
      ),
  );

/**
 * Each of `chunk`'s answers in `response`, fetching again the titles a
 * continued response left incomplete (unless that is all of them, which
 * would not make progress).
 */
const answersFor = (
  client: WikimediaClient["Service"],
  host: string,
  query: ArticleQuery,
  chunk: readonly string[],
  retry: Option.Option<RetryOptions>,
  response: ArticleResponse,
): Effect.Effect<ArticleAnswers, WikimediaError> => {
  if (chunk.length === 1)
    return Effect.succeed(
      HashMap.fromIterable(Arr.map(chunk, (title) => [title, response] as const)),
    );
  const answers = HashMap.fromIterable(
    Arr.map(chunk, (title) => [title, responseFor(response, title)] as const),
  );
  const incomplete = Arr.filter(
    chunk,
    (title) =>
      response.continue !== undefined &&
      Option.exists(
        Option.flatMap(HashMap.get(answers, title), (answer) => storedPage(answer.query?.pages)),
        query.incomplete,
      ),
  );
  return Arr.match(incomplete, {
    onEmpty: () => Effect.succeed(answers),
    onNonEmpty: (again) =>
      again.length === chunk.length
        ? Effect.succeed(answers)
        : Effect.map(fetchArticles(client, host, query, again, retry), (refetched) =>
            HashMap.union(answers, refetched),
          ),
  });
};

/** One article looked up through an {@link articleResolver}; equal hosts and retry policies share a request. */
class GetArticle extends Request.TaggedClass("GetArticle")<
  {
    readonly host: string;
    readonly title: string;
    readonly retry: Option.Option<RetryOptions>;
  },
  ArticleResponse,
  WikimediaError,
  WikimediaClient
> {}

/**
 * Resolves concurrent {@link GetArticle} requests with one `action=query`
 * per client, host and retry policy, of at most `query.batchSize` titles. A
 * failed request fails every lookup in it.
 */
const articleResolver = (query: ArticleQuery) =>
  RequestResolver.makeGrouped<
    GetArticle,
    readonly [WikimediaClient["Service"], string, Option.Option<RetryOptions>]
  >({
    key: ({ request, context }) =>
      [Context.get(context, WikimediaClient), request.host, request.retry] as const,
    resolver: (entries, [client, host, retry]) =>
      fetchArticles(
        client,
        host,
        query,
        Arr.dedupe(Arr.map(entries, (entry) => entry.request.title)),
        retry,
      ).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.forEach(
            entries,
            (entry) =>
              Request.complete(
                entry,
                Exit.map(exit, (answers) =>
                  Option.getOrElse(
                    HashMap.get(answers, entry.request.title),
                    (): ArticleResponse => ({}),
                  ),
                ),
              ),
            { concurrency: 1, discard: true },
          ),
        ),
      ),
  }).pipe(RequestResolver.batchN(query.batchSize));

/** Resolves {@link getWikibaseItem} lookups. */
const itemResolver = articleResolver({
  params: { prop: "pageprops" },
  batchSize: MAX_ITEM_TITLES_PER_REQUEST,
  incomplete: () => false,
});

/** Resolves {@link getLeadExtract} lookups. */
const leadResolver = articleResolver({
  params: {
    prop: "extracts|info|pageprops",
    exintro: "1",
    explaintext: "1",
    exsectionformat: "plain",
    exlimit: "max",
    inprop: "url",
  },
  batchSize: MAX_LEAD_TITLES_PER_REQUEST,
  incomplete: (page) => page.extract === undefined,
});

/**
 * Validates `title`, then looks it up through `resolver`, batched with the
 * lookups of the same kind running at the same time.
 */
const queryArticle = Effect.fnUntraced(function* (
  resolver: typeof itemResolver,
  host: string,
  title: string,
  retry?: RetryOptions,
) {
  const validTitle = yield* requireTitle(title);
  const response = yield* Effect.request(
    new GetArticle({ host, title: validTitle, retry: Option.fromUndefinedOr(retry) }),
    resolver,
  );
  return { validTitle, response };
});

/** A wiki page and the Wikidata item it is linked to, from {@link getWikibaseItem}. */
export interface WikibaseItemLink {
  /**
   * The page's MediaWiki page ID (`pageid`). `None` if the response's
   * `pageid` is absent or isn't a non-negative safe integer.
   */
  readonly pageId: Option.Option<number>;
  /**
   * The page's title as MediaWiki reports it, after normalisation and after
   * following a redirect: for `UK` on English Wikipedia it is
   * `United Kingdom`. If the response has no usable title, it is the title
   * as requested after validation.
   */
  readonly title: string;
  /** The linked Wikidata item's id (`Q<digits>`), upper-cased and validated. */
  readonly itemId: string;
}

/**
 * Normalises an {@link ArticleResponse} into the page's
 * {@link WikibaseItemLink}; `None` when it names no stored page or the page
 * has no valid `wikibase_item` page property.
 */
export function normaliseWikibaseItem(
  response: ArticleResponse,
  title: string,
): Option.Option<WikibaseItemLink> {
  return Option.flatMap(storedPage(response.query?.pages), (page) =>
    Option.map(toItemId(page.pageprops?.wikibase_item), (itemId): WikibaseItemLink => ({
      pageId: toNonNegativeInt(page.pageid),
      title: Option.getOrElse(sanitiseText(page.title), () => title),
      itemId,
    })),
  );
}

/**
 * Fetches the Wikidata item a wiki page is linked to, from its
 * `wikibase_item` page property (`prop=pageprops`), following a redirect
 * (`redirects=1`) so a redirect title yields its target's item. Succeeds
 * with `None` when the title names no stored page, or the page is linked to
 * no item. Fails with {@link InvalidRequest} for an invalid host or title,
 * and as {@link getPageMetadata} does otherwise.
 *
 * Concurrent calls for the same `host` and `retry` share one request of up
 * to 50 titles, so running many under `Effect.forEach(…, { concurrency })`
 * costs a request per 50 titles rather than one per title; each call still
 * gets the page its own title resolves to. A failed request fails every
 * lookup it carried.
 */
export const getWikibaseItem = Effect.fn("Action.getWikibaseItem")(function* (
  host: string,
  title: string,
  retry?: RetryOptions,
) {
  const { validTitle, response } = yield* queryArticle(itemResolver, host, title, retry);
  return normaliseWikibaseItem(response, validTitle);
});

/** Upper bound, in UTF-16 code units, on {@link LeadExtract.text}. */
export const MAX_EXTRACT_LENGTH = 20_000;

/**
 * A page's lead section as plain text, with what a caller needs to store it
 * under CC BY-SA: the page URL and the revision it was read from.
 */
export interface LeadExtract {
  /** The page's MediaWiki page ID (`pageid`); `None` if absent or not a non-negative safe integer. */
  readonly pageId: Option.Option<number>;
  /**
   * The page's title as MediaWiki reports it, after normalisation and after
   * following a redirect. If the response has no usable title, it is the
   * title as requested after validation.
   */
  readonly title: string;
  /**
   * The lead section (the text before the first heading) as plain text,
   * from the TextExtracts extension: markup, references, infoboxes and
   * tables removed, paragraphs separated by `\n`. Trimmed and cut at
   * {@link MAX_EXTRACT_LENGTH} code units; never empty.
   */
  readonly text: string;
  /**
   * The ID (`lastrevid`) of the page's latest revision when the extract was
   * made, which the extract was rendered from. Cite it with
   * {@link LeadExtract.url} for attribution.
   */
  readonly revisionId: Option.Option<number>;
  /**
   * The page's full URL (`fullurl`), such as
   * `https://en.wikipedia.org/wiki/Douglas_Adams`; `None` unless it is an
   * absolute `https:` URL of at most 2000 characters.
   */
  readonly url: Option.Option<string>;
  /** The id of the Wikidata item the page is linked to, if any, validated as {@link WikibaseItemLink.itemId} is. */
  readonly itemId: Option.Option<string>;
}

/**
 * Normalises an {@link ArticleResponse} into the page's {@link LeadExtract};
 * `None` when it names no stored page or the extract is absent or blank.
 */
export function normaliseLeadExtract(
  response: ArticleResponse,
  title: string,
): Option.Option<LeadExtract> {
  return Option.flatMap(storedPage(response.query?.pages), (page) =>
    Option.map(
      Option.filter(Option.map(Option.fromUndefinedOr(page.extract), Str.trim), Str.isNonEmpty),
      (text): LeadExtract => ({
        pageId: toNonNegativeInt(page.pageid),
        title: Option.getOrElse(sanitiseText(page.title), () => title),
        text: text.slice(0, MAX_EXTRACT_LENGTH),
        revisionId: toNonNegativeInt(page.lastrevid),
        url: toHttpsUrl(page.fullurl),
        itemId: toItemId(page.pageprops?.wikibase_item),
      }),
    ),
  );
}

/**
 * Fetches a page's lead section as plain text (`prop=extracts` with
 * `exintro` and `explaintext`, from the TextExtracts extension that
 * Wikipedia runs), with its URL, latest revision id and linked Wikidata item
 * in the same request, following a redirect. Succeeds with `None` when the
 * title names no stored page or the page has no lead text (TextExtracts
 * returns none for some pages, such as those that open with a heading).
 * Fails with {@link InvalidRequest} for an invalid host or title, and as
 * {@link getPageMetadata} does otherwise.
 *
 * Concurrent calls for the same `host` and `retry` share one request of up
 * to 20 titles (TextExtracts' limit), as {@link getWikibaseItem}'s do.
 */
export const getLeadExtract = Effect.fn("Action.getLeadExtract")(function* (
  host: string,
  title: string,
  retry?: RetryOptions,
) {
  const { validTitle, response } = yield* queryArticle(leadResolver, host, title, retry);
  return normaliseLeadExtract(response, validTitle);
});

// ── Search (action=query&list=search) ────────────────────────────────────

/** Cap on how many search results a single call returns. */
export const MAX_SEARCH_RESULTS = 50;

const SearchHit = Schema.Struct({
  /** The matching page's ID. */
  pageid: lenientField(Schema.Int),
  /** The matching page's title, in prefixed display form. */
  title: lenientField(Schema.String),
  /** An HTML excerpt around the match. */
  snippet: lenientField(Schema.String),
  /** The page's word count. */
  wordcount: lenientField(Schema.Int),
});

/**
 * Lenient schema for the `action=query&list=search` response envelope: the
 * decode step {@link search} runs before {@link normaliseSearch}. Every field
 * is optional and every leaf `Unknown`, so a partial, extended or future-shaped
 * response decodes, but a container of the wrong kind (such as a list that is
 * not an array, or `null` where an object is expected) fails the decode, which
 * {@link search} reports as a `RequestFailed`. Read the typed
 * {@link SearchResult}s that {@link normaliseSearch} builds from it, not these
 * fields.
 */
export const SearchResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(
    Schema.Struct({
      /** The hits, in the search engine's relevance order. */
      search: Schema.optional(Schema.Array(SearchHit)),
    }),
  ),
});
export type SearchResponse = typeof SearchResponse.Type;

/** One search hit, with its HTML-snippet excerpt (Wikimedia wraps matches in `<span class="searchmatch">`). */
export interface SearchResult {
  /**
   * The matching page's MediaWiki page ID (`pageid`). `None` if the hit's
   * `pageid` is absent or isn't a non-negative number up to
   * `Number.MAX_SAFE_INTEGER`; a fraction is truncated.
   */
  readonly pageId: Option.Option<number>;
  /**
   * The matching page's title as MediaWiki reports it: prefixed display
   * form, with spaces rather than underscores. Trimmed, and never empty: a
   * hit without a usable title is dropped from the results.
   */
  readonly title: string;
  /**
   * An excerpt of the page's text around the match, as HTML: matched terms
   * are wrapped in `<span class="searchmatch">`. It is trimmed and capped at
   * {@link Core.MAX_TEXT_FIELD_LENGTH} UTF-16 code units but not sanitised, so
   * escape or sanitise it before putting it into a page. `None` if the
   * excerpt is absent or empty.
   */
  readonly snippet: Option.Option<string>;
  /** The number of words in the page (`wordcount`), as the search index counts them. */
  readonly wordCount: Option.Option<number>;
}

/** Normalises a `SearchResponse`, bounding the result count and dropping unusably-titled hits. */
export function normaliseSearch(response: SearchResponse): readonly SearchResult[] {
  const results = Arr.getSomes(
    Arr.map(response.query?.search ?? [], (hit) =>
      Option.map(sanitiseText(hit.title), (title): SearchResult => ({
        pageId: toNonNegativeInt(hit.pageid),
        title,
        snippet: sanitiseText(hit.snippet),
        wordCount: toNonNegativeInt(hit.wordcount),
      })),
    ),
  );
  return Arr.take(results, MAX_SEARCH_RESULTS);
}

/** Options for {@link search}. */
export interface SearchOptions {
  /** Max results, bounded by {@link MAX_SEARCH_RESULTS}. Defaults to 10. */
  readonly limit?: number;
}

/** Full-text searches a wiki via `list=search`. An empty upstream result is an empty list, not an error. */
export const search = Effect.fn("Action.search")(function* (
  host: string,
  query: string,
  options?: SearchOptions,
  retry?: RetryOptions,
) {
  const cleaned = sanitiseText(query);
  if (Option.isNone(cleaned)) return yield* new InvalidRequest({ kind: "query", value: query });
  const cleanedQuery = cleaned.value;
  const limit = Math.min(Math.max(options?.limit ?? 10, 1), MAX_SEARCH_RESULTS);
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", {
      list: "search",
      srsearch: cleanedQuery,
      srlimit: String(limit),
    }),
    SearchResponse,
    retry,
  );
  return normaliseSearch(response);
});

// ── Parse (action=parse) ─────────────────────────────────────────────────

/**
 * One `tocdata` section: Parsoid's `SectionMetadata` as MediaWiki's JSON
 * codec writes it, which leaves out a field at its default (an empty string,
 * `0` or `-1`).
 */
const ParseSection = Schema.Struct({
  /** The heading's nesting depth in the table of contents; not read. */
  tocLevel: Schema.optional(Schema.Unknown),
  /** The heading level, as a number (`2` for `== x ==`). */
  hLevel: lenientField(Schema.Union([Schema.Finite, Schema.FiniteFromString])),
  /** The heading's text, as HTML. */
  line: lenientField(Schema.String),
  /** The heading's fragment ID. */
  anchor: lenientField(Schema.String),
});

/** The `tocdata` table of contents, from `prop=tocdata`. */
const ParseTocData = Schema.Struct({
  /** The page's section headings, in document order. */
  sections: Schema.optional(Schema.Array(ParseSection)),
});

/** A link/category/template entry keyed by the wikitext `"*"` (page-title) convention. */
const TitledEntry = Schema.Struct({
  /** The entry's title (a category's in database form, without its prefix). */
  "*": lenientField(Schema.String),
});

const ParseResult = Schema.Struct({
  /** The parsed page's title, in prefixed display form. */
  title: lenientField(Schema.String),
  /** The parsed page's ID. */
  pageid: lenientField(Schema.Int),
  /**
   * The page's table of contents (`prop=tocdata`, which replaced
   * `prop=sections`, deprecated in MediaWiki 1.46).
   */
  tocdata: Schema.optional(ParseTocData),
  /** The wiki pages the page links to. */
  links: Schema.optional(Schema.Array(TitledEntry)),
  /** The categories the page is in. */
  categories: Schema.optional(Schema.Array(TitledEntry)),
  /** The pages transcluded while parsing. */
  templates: Schema.optional(Schema.Array(TitledEntry)),
});

/**
 * Lenient schema for the `action=parse` response envelope: the decode step
 * {@link parsePage} runs before {@link normaliseParse}. Every field is optional
 * and every leaf `Unknown`, so a partial, extended or future-shaped response
 * decodes, but a container of the wrong kind (such as a list that is not an
 * array, or `null` where an object is expected) fails the decode, which
 * {@link parsePage} reports as a `RequestFailed`. Read the typed
 * {@link ParsedPage} that {@link normaliseParse} builds from it, not these
 * fields.
 */
export const ParseResponse = Schema.Struct({
  /** The parse result; absent on an error response, such as for a missing page. */
  parse: Schema.optional(ParseResult),
});
export type ParseResponse = typeof ParseResponse.Type;

/** One section heading from a parsed page. */
export interface ParsedSection {
  /**
   * The heading's level: the number of `=` around it in wikitext, so `2` for
   * `== Life ==`, or the `<hN>` number of an HTML heading. `None` unless the
   * response's `hLevel` is a number, or a numeric string, from 0 to 20; a
   * fraction is truncated, and an empty string reads as `0`.
   */
  readonly level: Option.Option<number>;
  /**
   * The heading's text as HTML (the API's `line`), not wikitext: MediaWiki
   * renders it and keeps only some inline tags (such as `<i>`, `<b>`,
   * `<sup>`, `<sub>` and `<span>`). It is trimmed and capped at
   * {@link Core.MAX_TEXT_FIELD_LENGTH} UTF-16 code units but not sanitised, so
   * escape or sanitise it before putting it into a page. Never empty: a
   * section without a usable heading is dropped.
   */
  readonly title: string;
  /**
   * The heading's fragment ID (`anchor`), for linking to the section as
   * `#anchor`, such as `Early_life`. MediaWiki makes it unique within the
   * page, adding `_2`, `_3` and so on to repeated headings. `None` if the
   * response has none.
   */
  readonly anchor: Option.Option<string>;
}

/** A parsed page's structural outline — headings, outgoing links, categories, and transcluded templates. */
export interface ParsedPage {
  /**
   * The parsed page's MediaWiki page ID (`pageid`). `None` if the response's
   * `pageid` is absent or isn't a non-negative number up to
   * `Number.MAX_SAFE_INTEGER`; a fraction is truncated.
   */
  readonly pageId: Option.Option<number>;
  /**
   * The parsed page's title as MediaWiki reports it: prefixed display form,
   * with spaces rather than underscores. Redirects are not followed, so for a
   * redirect page this is the redirect's own title. If the response has no
   * usable title, it is the title as requested after validation, with
   * whitespace runs replaced by `_`.
   */
  readonly title: string;
  /**
   * The page's section headings in document order, including those a
   * transcluded page contributes. A heading without usable text is skipped,
   * and at most {@link MAX_PARSE_ENTRIES} are kept.
   */
  readonly sections: readonly ParsedSection[];
  /**
   * The titles of the wiki pages the rendered page links to (`links`), prefixed
   * and with spaces, such as `Help:Contents`. They include links added by
   * transcluded templates and links to pages that don't exist. Interwiki and
   * interlanguage links, category assignments, file embeds (`[[File:…]]`) and
   * `Special:` links are not included. In the API's order, which groups them by
   * namespace rather than following the page, at most
   * {@link MAX_PARSE_ENTRIES}.
   */
  readonly links: readonly string[];
  /**
   * The categories the page is in (`categories`), including hidden ones and
   * those added by templates. Each is the category's name in database form:
   * no `Category:` prefix, and underscores rather than spaces, such as
   * `English_novelists`. In the API's order, at most
   * {@link MAX_PARSE_ENTRIES}.
   */
  readonly categories: readonly string[];
  /**
   * The titles of the pages transcluded while parsing (`templates`), directly
   * or through other templates, prefixed and with spaces, such as
   * `Template:Infobox writer`. They include modules a template invokes
   * (`Module:` pages) and pages that don't exist. In the API's order, which
   * groups them by namespace rather than following the page, at most
   * {@link MAX_PARSE_ENTRIES}.
   */
  readonly templates: readonly string[];
}

/** Cap on how many entries any single list field (sections/links/categories/templates) keeps. */
export const MAX_PARSE_ENTRIES = 500;

function titledEntries(entries: readonly (typeof TitledEntry.Type)[] = []): readonly string[] {
  const titles = Arr.getSomes(Arr.map(entries, (entry) => sanitiseText(entry["*"])));
  return Arr.take(titles, MAX_PARSE_ENTRIES);
}

/** Normalises a `ParseResponse`; `None` when the endpoint returned no `parse` result (page missing). */
export function normaliseParse(response: ParseResponse, title: string): Option.Option<ParsedPage> {
  const parsed = response.parse;
  if (parsed === undefined) return Option.none();
  const sections = Arr.take(
    Arr.getSomes(
      Arr.map(parsed.tocdata?.sections ?? [], (section) =>
        Option.map(sanitiseText(section.line), (sectionTitle): ParsedSection => ({
          level: toNonNegativeInt(section.hLevel, 20),
          title: sectionTitle,
          anchor: sanitiseText(section.anchor),
        })),
      ),
    ),
    MAX_PARSE_ENTRIES,
  );
  return Option.some({
    pageId: toNonNegativeInt(parsed.pageid),
    title: Option.getOrElse(sanitiseText(parsed.title), () => title),
    sections,
    links: titledEntries(parsed.links),
    categories: titledEntries(parsed.categories),
    templates: titledEntries(parsed.templates),
  });
}

/**
 * Parses a page via `action=parse` (`prop=tocdata|links|categories|templates`),
 * returning its section outline, outgoing links, categories, and transcluded
 * templates. Succeeds with `None` when the page does not exist upstream or
 * MediaWiki rejects the title (the endpoint answers a `missingtitle` or
 * `invalidtitle` error). Fails with {@link InvalidRequest}, before any
 * request is sent, for an invalid host or title; {@link Core.RateLimited}
 * for a `429` / `503` or a `maxlag` / `ratelimited` error once `retry`
 * (default {@link Core.RetryPolicy}) is exhausted; and
 * {@link Core.RequestFailed} for any other non-2xx status, a transport
 * error, any other API error code ({@link Core.ApiErrorFailure}) or a
 * response that does not decode.
 */
export const parsePage = Effect.fn("Action.parsePage")(function* (
  host: string,
  title: string,
  retry?: RetryOptions,
) {
  const validTitle = yield* requireTitle(title);
  const client = yield* WikimediaClient;
  const response = yield* client
    .getJson(
      actionRequest(host, "parse", {
        page: validTitle,
        prop: "tocdata|links|categories|templates",
      }),
      ParseResponse,
      retry,
    )
    .pipe(absentOnApiError(MISSING_PAGE_CODES));
  return Option.flatMap(response, (found) => normaliseParse(found, validTitle));
});

// ── Hidden link prefixes (action=query&meta=siteinfo) ────────────────────

const SiteNamespace = Schema.Struct({
  /** The namespace number (6 is File, 14 is Category). */
  id: lenientField(Schema.Int),
  /** The namespace's canonical (English) name. */
  canonical: lenientField(Schema.String),
  /** The namespace's localised name (`formatversion=1` writes it under `*`). */
  "*": lenientField(Schema.String),
});

const SiteNamespaceAlias = Schema.Struct({
  /** The number of the namespace the alias names. */
  id: lenientField(Schema.Int),
  /** The alias (`formatversion=1` writes it under `*`). */
  "*": lenientField(Schema.String),
});

const SiteInterwiki = Schema.Struct({
  /** The interwiki prefix, such as `fr` or `wikt`. */
  prefix: lenientField(Schema.String),
  /** The language's name; present only when the prefix is a language code. */
  language: Schema.optional(Schema.Unknown),
  /** Present when the prefix is one of `$wgExtraInterlanguageLinkPrefixes`. */
  extralanglink: Schema.optional(Schema.Unknown),
  /** Present when the prefix names this wiki itself, so a link through it is a local link. */
  localinterwiki: Schema.optional(Schema.Unknown),
});

/** The `query` fields `siprop=namespaces|namespacealiases|interwikimap` returns. */
const siteinfoLinkFields = {
  /** The wiki's namespaces, keyed by namespace number. */
  namespaces: Schema.optional(Schema.Record(Schema.String, SiteNamespace)),
  /** The wiki's namespace aliases, such as `Image` for File. */
  namespacealiases: Schema.optional(Schema.Array(SiteNamespaceAlias)),
  /** The wiki's interwiki prefixes. */
  interwikimap: Schema.optional(Schema.Array(SiteInterwiki)),
};

/**
 * Lenient schema for the
 * `action=query&meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap`
 * response envelope: the decode step {@link getHiddenLinkPrefixes} runs before
 * {@link normaliseHiddenLinkPrefixes}. Every field is optional and every leaf
 * `Unknown`, so a partial or extended response decodes, but a container of the
 * wrong kind (such as an alias list that is not an array) fails the decode,
 * which {@link getHiddenLinkPrefixes} reports as a `RequestFailed`.
 */
export const SiteinfoResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(Schema.Struct(siteinfoLinkFields)),
});
export type SiteinfoResponse = typeof SiteinfoResponse.Type;

/** Cap on how many prefixes {@link normaliseHiddenLinkPrefixes} keeps. */
export const MAX_HIDDEN_LINK_PREFIXES = 2000;

/** Whether `id` is the File (6) or Category (14) namespace, whose links render outside the prose. */
const isHiddenLinkNamespace = (id?: number): boolean => id === 6 || id === 14;

/** A prefix from the response, or `None` when it is not a usable namespace or interwiki name. */
function linkPrefix(value?: string): Option.Option<string> {
  return Option.filter(
    sanitiseText(value),
    (prefix) => prefix.length <= 255 && !/[:|[\]{}#<>]/.test(prefix),
  );
}

/** Whether an interwiki entry is an interlanguage prefix other than this wiki's own. */
function isInterlanguage(iw: SiteinfoInterwiki): boolean {
  return (
    (iw.language !== undefined || iw.extralanglink !== undefined) && iw.localinterwiki === undefined
  );
}

type SiteinfoInterwiki = typeof SiteInterwiki.Type;

/**
 * Normalises a `SiteinfoResponse` to the link prefixes whose wikilinks render
 * outside the prose: the File and Category namespaces' canonical and
 * localised names and their aliases, then the interlanguage prefixes (an
 * interwiki prefix that is a language code or an extra interlanguage prefix,
 * less one naming this wiki itself). Deduplicated, in response order, and
 * capped at {@link MAX_HIDDEN_LINK_PREFIXES}; a value that is not a string,
 * is empty, or holds a character a title prefix cannot is dropped.
 */
export function normaliseHiddenLinkPrefixes(response: SiteinfoResponse): readonly string[] {
  const query = response.query;
  const namespaces = R.values(query?.namespaces ?? {}).filter((ns) => isHiddenLinkNamespace(ns.id));
  const aliases = (query?.namespacealiases ?? []).filter((alias) =>
    isHiddenLinkNamespace(alias.id),
  );
  const candidates = [
    ...namespaces.flatMap((ns) => [ns.canonical, ns["*"]]),
    ...aliases.map((alias) => alias["*"]),
    ...(query?.interwikimap ?? []).filter(isInterlanguage).map((iw) => iw.prefix),
  ];
  return Arr.take(
    Arr.dedupe(Arr.getSomes(Arr.map(candidates, linkPrefix))),
    MAX_HIDDEN_LINK_PREFIXES,
  );
}

/**
 * Fetches the link prefixes whose wikilinks render outside the prose on
 * `host` (its File and Category namespace names and aliases, and its
 * interlanguage prefixes) from the Action API's
 * `meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap`, for
 * {@link Wikitext.StripToTextOptions.hiddenLinkPrefixes}:
 *
 * ```ts
 * const hiddenLinkPrefixes = yield* Action.getHiddenLinkPrefixes("de.wikipedia.org");
 * Wikitext.stripToText(doc, { hiddenLinkPrefixes });
 * ```
 *
 * A wiki's set changes rarely, so fetch it once per wiki and reuse it, or
 * use {@link SiteTextConfigCache}, which does that for you.
 * Fails with {@link InvalidRequest}, before any request is sent, for an
 * invalid host; {@link Core.RateLimited} for a `429` / `503` or a `maxlag` /
 * `ratelimited` error once `retry` (default {@link Core.RetryPolicy}) is
 * exhausted; and {@link Core.RequestFailed} for any other non-2xx status, a
 * transport error, any other API error code ({@link Core.ApiErrorFailure})
 * or a response that does not decode.
 */
export const getHiddenLinkPrefixes = Effect.fn("Action.getHiddenLinkPrefixes")(function* (
  host: string,
  retry?: RetryOptions,
) {
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", {
      meta: "siteinfo",
      siprop: "namespaces|namespacealiases|interwikimap",
    }),
    SiteinfoResponse,
    retry,
  );
  return normaliseHiddenLinkPrefixes(response);
});

// ── Redirect magic words (action=query&meta=siteinfo&siprop=magicwords) ──

const SiteMagicWord = Schema.Struct({
  /** The magic word's internal name, such as `redirect`. */
  name: lenientField(Schema.String),
  /** The magic word's spellings on this wiki, localised ones first. */
  aliases: lenientField(lenientArray(Schema.String)),
});

/** The `query` field `siprop=magicwords` returns. */
const siteinfoMagicWordFields = {
  /** The wiki's magic words, each with its spellings. */
  magicwords: Schema.optional(Schema.Array(SiteMagicWord)),
};

/**
 * Lenient schema for the `action=query&meta=siteinfo&siprop=magicwords`
 * response envelope: the decode step {@link getRedirectAliases} runs before
 * {@link normaliseRedirectAliases}. Every field is optional and every leaf
 * `Unknown`, so a partial or extended response decodes, but a container of
 * the wrong kind (such as a magic-word list that is not an array) fails the
 * decode, which {@link getRedirectAliases} reports as a `RequestFailed`.
 */
export const MagicWordsResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(Schema.Struct(siteinfoMagicWordFields)),
});
export type MagicWordsResponse = typeof MagicWordsResponse.Type;

/** Cap on how many spellings {@link normaliseRedirectAliases} keeps. */
export const MAX_REDIRECT_ALIASES = 100;

/** A spelling from the response, or `None` when it is not a usable redirect word. */
function redirectAlias(value?: string): Option.Option<string> {
  return Option.filter(sanitiseText(value), (alias) => alias.length <= 255);
}

/**
 * Normalises a `MagicWordsResponse` to the spellings of the `redirect` magic
 * word, for {@link Wikitext.RedirectTargetOptions.aliases}: trimmed,
 * deduplicated, in response order (a wiki lists its localised spellings
 * before `#REDIRECT`, which stays in the list), and capped at
 * {@link MAX_REDIRECT_ALIASES}; a value that is not a string, is empty, or is
 * longer than 255 characters is dropped. A response with no `redirect`
 * entry gives `[]`.
 */
export function normaliseRedirectAliases(response: MagicWordsResponse): readonly string[] {
  const redirect = (response.query?.magicwords ?? []).filter((word) => word.name === "redirect");
  return Arr.take(
    Arr.dedupe(
      Arr.getSomes(
        Arr.map(
          Arr.flatMap(redirect, (word) => word.aliases ?? []),
          redirectAlias,
        ),
      ),
    ),
    MAX_REDIRECT_ALIASES,
  );
}

/**
 * Fetches the spellings of the redirect magic word on `host` (such as
 * `#WEITERLEITUNG` and `#REDIRECT` on the German Wikipedia) from the Action
 * API's `meta=siteinfo&siprop=magicwords`, for
 * {@link Wikitext.RedirectTargetOptions.aliases}:
 *
 * ```ts
 * const aliases = yield* Action.getRedirectAliases("de.wikipedia.org");
 * Wikitext.redirectTarget(doc, { aliases });
 * ```
 *
 * `redirectTarget` matches them case-insensitively, as MediaWiki does for
 * its English `redirect` magic word; the response's `case-sensitive` flag is
 * not read, so on a wiki whose localised word is case-sensitive a
 * differently cased spelling is accepted too. A wiki's set changes rarely,
 * so fetch it once per wiki and reuse it, or use {@link SiteTextConfigCache}.
 * Fails with {@link InvalidRequest}, before any request is sent, for an
 * invalid host; {@link Core.RateLimited} for a `429` / `503` or a `maxlag` /
 * `ratelimited` error once `retry` (default {@link Core.RetryPolicy}) is
 * exhausted; and {@link Core.RequestFailed} for any other non-2xx status, a
 * transport error, any other API error code ({@link Core.ApiErrorFailure})
 * or a response that does not decode.
 */
export const getRedirectAliases = Effect.fn("Action.getRedirectAliases")(function* (
  host: string,
  retry?: RetryOptions,
) {
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", { meta: "siteinfo", siprop: "magicwords" }),
    MagicWordsResponse,
    retry,
  );
  return normaliseRedirectAliases(response);
});

// ── Both, in one request ──────────────────────────────────────────

/**
 * Lenient schema for the
 * `action=query&meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap|magicwords`
 * response envelope: the decode step {@link getSiteTextConfig} runs before
 * {@link normaliseSiteTextConfig}. Its `query` holds the fields of both
 * {@link SiteinfoResponse} and {@link MagicWordsResponse}, with the same
 * leniency.
 */
export const SiteTextConfigResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(Schema.Struct({ ...siteinfoLinkFields, ...siteinfoMagicWordFields })),
});
export type SiteTextConfigResponse = typeof SiteTextConfigResponse.Type;

/**
 * A wiki's settings for reading its wikitext as text: the two values the
 * `Wikitext` queries take per wiki, from one siteinfo request.
 */
export interface SiteTextConfig {
  /**
   * The link prefixes whose wikilinks render outside the prose, as
   * {@link getHiddenLinkPrefixes} returns them, for
   * {@link Wikitext.StripToTextOptions.hiddenLinkPrefixes}.
   */
  readonly hiddenLinkPrefixes: readonly string[];
  /**
   * The spellings of the redirect magic word, as {@link getRedirectAliases}
   * returns them, for {@link Wikitext.RedirectTargetOptions.aliases}.
   */
  readonly redirectAliases: readonly string[];
}

/**
 * Normalises a `SiteTextConfigResponse` to both values:
 * {@link normaliseHiddenLinkPrefixes} and {@link normaliseRedirectAliases}
 * of the same response.
 */
export function normaliseSiteTextConfig(response: SiteTextConfigResponse): SiteTextConfig {
  return {
    hiddenLinkPrefixes: normaliseHiddenLinkPrefixes(response),
    redirectAliases: normaliseRedirectAliases(response),
  };
}

/**
 * Fetches both of a wiki's text settings, its hidden link prefixes and its
 * redirect spellings, in one Action API request
 * (`meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap|magicwords`),
 * where {@link getHiddenLinkPrefixes} and {@link getRedirectAliases} make one
 * each:
 *
 * ```ts
 * const { hiddenLinkPrefixes, redirectAliases } = yield* Action.getSiteTextConfig("de.wikipedia.org");
 * Wikitext.stripToText(doc, { hiddenLinkPrefixes });
 * Wikitext.redirectTarget(doc, { aliases: redirectAliases });
 * ```
 *
 * A wiki's settings change rarely, so fetch them once per wiki and reuse
 * them, or use {@link SiteTextConfigCache}. Fails as {@link getHiddenLinkPrefixes} does.
 */
export const getSiteTextConfig = Effect.fn("Action.getSiteTextConfig")(function* (
  host: string,
  retry?: RetryOptions,
) {
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", {
      meta: "siteinfo",
      siprop: "namespaces|namespacealiases|interwikimap|magicwords",
    }),
    SiteTextConfigResponse,
    retry,
  );
  return normaliseSiteTextConfig(response);
});

// ── Cached text settings ──────────────────────────────────────────

/**
 * Per-wiki text settings, fetched once per wiki and shared: one
 * {@link getSiteTextConfig} request per host, reused until it expires.
 * Concurrent lookups for the same host share one request, and a failed
 * lookup is not kept, so the next call tries again. Build it with
 * {@link siteTextConfigCacheLayer}:
 *
 * ```ts
 * const program = Effect.gen(function* () {
 *   const settings = yield* Action.SiteTextConfigCache;
 *   const hiddenLinkPrefixes = yield* settings.getHiddenLinkPrefixes("de.wikipedia.org");
 *   const aliases = yield* settings.getRedirectAliases("de.wikipedia.org"); // no second request
 * }).pipe(
 *   Effect.provide(Action.siteTextConfigCacheLayer().pipe(Layer.provideMerge(Core.wikimediaLayer))),
 * );
 * ```
 *
 * Hosts are cached by their normalised form, so `DE.wikipedia.org` and
 * `de.wikipedia.org` share an entry. Each method fails as
 * {@link getSiteTextConfig} does.
 */
export class SiteTextConfigCache extends Context.Service<
  SiteTextConfigCache,
  {
    /** Both of `host`'s text settings, as {@link getSiteTextConfig} returns them. */
    readonly getSiteTextConfig: (host: string) => Effect.Effect<SiteTextConfig, WikimediaError>;
    /** `host`'s hidden link prefixes, as {@link getHiddenLinkPrefixes} returns them. */
    readonly getHiddenLinkPrefixes: (
      host: string,
    ) => Effect.Effect<readonly string[], WikimediaError>;
    /** `host`'s redirect spellings, as {@link getRedirectAliases} returns them. */
    readonly getRedirectAliases: (host: string) => Effect.Effect<readonly string[], WikimediaError>;
  }
>()("effect-wikimedia/Action/SiteTextConfigCache") {}

/** How long {@link SiteTextConfigCache} keeps a wiki's settings by default. */
export const DEFAULT_SITE_TEXT_CONFIG_TTL: Duration.Input = "6 hours";

/** How many wikis {@link SiteTextConfigCache} keeps by default. */
export const DEFAULT_SITE_TEXT_CONFIG_CAPACITY = 1000;

/** Options for {@link siteTextConfigCacheLayer}. */
export interface SiteTextConfigCacheOptions {
  /** How long a wiki's settings are kept; {@link DEFAULT_SITE_TEXT_CONFIG_TTL} by default. */
  readonly timeToLive?: Duration.Input;
  /**
   * How many wikis are kept, the least recently used dropped first;
   * {@link DEFAULT_SITE_TEXT_CONFIG_CAPACITY} by default.
   */
  readonly capacity?: number;
  /** The retry policy for each lookup; the {@link Core.RetryPolicy} in context by default. */
  readonly retry?: RetryOptions;
}

/**
 * Makes a {@link SiteTextConfigCache} over the {@link WikimediaClient} in
 * context, with a cache of its own. Most programs provide
 * {@link siteTextConfigCacheLayer} instead.
 */
export const makeSiteTextConfigCache = Effect.fnUntraced(function* (
  options: SiteTextConfigCacheOptions = {},
) {
  const timeToLive = options.timeToLive ?? DEFAULT_SITE_TEXT_CONFIG_TTL;
  const cache = yield* Cache.makeWith((host: string) => getSiteTextConfig(host, options.retry), {
    capacity: options.capacity ?? DEFAULT_SITE_TEXT_CONFIG_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? timeToLive : 0),
  });
  const lookup = (host: string): Effect.Effect<SiteTextConfig, WikimediaError> =>
    Option.match(normaliseWikimediaHost(host), {
      onNone: () => Effect.fail(new InvalidRequest({ kind: "host", value: host })),
      onSome: (key) => Cache.get(cache, key),
    });
  return SiteTextConfigCache.of({
    getSiteTextConfig: lookup,
    getHiddenLinkPrefixes: (host) =>
      Effect.map(lookup(host), (config) => config.hiddenLinkPrefixes),
    getRedirectAliases: (host) => Effect.map(lookup(host), (config) => config.redirectAliases),
  });
});

/**
 * Provides a {@link SiteTextConfigCache} over the {@link WikimediaClient} in
 * context. Each build of the layer has its own cache, so build it once (as
 * `Effect.provide` at the program's entry point does) to share the cache.
 */
export const siteTextConfigCacheLayer = (
  options: SiteTextConfigCacheOptions = {},
): Layer.Layer<SiteTextConfigCache, never, WikimediaClient> =>
  Layer.effect(SiteTextConfigCache)(makeSiteTextConfigCache(options));
