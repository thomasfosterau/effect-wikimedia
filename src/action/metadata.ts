import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import {
  absentOnApiError,
  lenientField,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
} from "../core/index.ts";
import {
  actionRequest,
  MISSING_PAGE_CODES,
  pageEntryFields,
  storedPage,
  timestampOf,
} from "./internal.ts";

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
export function toHttpsUrl(value?: string): Option.Option<string> {
  if (value === undefined || String.isEmpty(value) || value.length > 2000) return Option.none();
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
 * Fails with {@link Core.InvalidRequest}, before any request is sent, for an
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
