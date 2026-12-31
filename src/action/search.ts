import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  InvalidRequest,
  lenientField,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
} from "../core/index.ts";
import { actionRequest } from "./internal.ts";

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
  const results = Array.getSomes(
    Array.map(response.query?.search ?? [], (hit) =>
      Option.map(sanitiseText(hit.title), (title): SearchResult => ({
        pageId: toNonNegativeInt(hit.pageid),
        title,
        snippet: sanitiseText(hit.snippet),
        wordCount: toNonNegativeInt(hit.wordcount),
      })),
    ),
  );
  return Array.take(results, MAX_SEARCH_RESULTS);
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
