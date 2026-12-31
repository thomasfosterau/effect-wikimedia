import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Result from "effect/Result";
import * as String from "effect/String";
import {
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  type WikimediaError,
  WikimediaClient,
} from "../core/index.ts";
import { type ArticlePage, ArticleResponse, TitleRenames, toItemId } from "./article.ts";
import { actionRequest, storedPage } from "./internal.ts";
import { toHttpsUrl } from "./metadata.ts";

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
    Array.filterMap(renames, (rename) =>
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
  const renames = Array.map([query?.normalized, query?.converted, query?.redirects], renameMap);
  const target = Array.reduce(Array.range(1, MAX_TITLE_RENAMES), spaced(title), (current) =>
    Option.getOrElse(
      Array.findFirst(renames, (renamed) => HashMap.get(renamed, current)),
      () => current,
    ),
  );
  const entry = Array.findFirst(Record.toEntries(query?.pages ?? {}), ([, candidate]) =>
    Option.exists(Option.fromUndefinedOr(candidate.title), (found) => spaced(found) === target),
  );
  return {
    query: {
      pages: Option.match(entry, {
        onNone: () => ({}),
        onSome: ([key, found]) => Record.singleton(key, found),
      }),
    },
  };
};

/** The length of `titles` as a percent-encoded `titles` parameter. */
const titlesParamLength = (titles: readonly string[]): number =>
  encodeURIComponent(titles.join("|")).length;

/** Splits `titles` into runs whose `titles` parameter stays within {@link MAX_TITLES_PARAM_LENGTH}. */
const chunkTitles = (titles: readonly string[]): ReadonlyArray<readonly string[]> =>
  Array.reduce(titles, Array.empty<readonly string[]>(), (chunks, title) =>
    Option.match(
      Option.filter(
        Array.last(chunks),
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
  readonly incomplete: (page: ArticlePage) => boolean;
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
      Array.reduce(answers, HashMap.empty<string, ArticleResponse>(), (merged, next) =>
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
      HashMap.fromIterable(Array.map(chunk, (title) => [title, response] as const)),
    );
  const answers = HashMap.fromIterable(
    Array.map(chunk, (title) => [title, responseFor(response, title)] as const),
  );
  const incomplete = Array.filter(
    chunk,
    (title) =>
      response.continue !== undefined &&
      Option.exists(
        Option.flatMap(HashMap.get(answers, title), (answer) => storedPage(answer.query?.pages)),
        query.incomplete,
      ),
  );
  return Array.match(incomplete, {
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
        Array.dedupe(Array.map(entries, (entry) => entry.request.title)),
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
 * no item. Fails with {@link Core.InvalidRequest} for an invalid host or title,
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
      Option.filter(
        Option.map(Option.fromUndefinedOr(page.extract), String.trim),
        String.isNonEmpty,
      ),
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
 * Fails with {@link Core.InvalidRequest} for an invalid host or title, and as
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
