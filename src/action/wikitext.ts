import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  lenientField,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
} from "../core/index.ts";
import { actionRequest, timestampOf } from "./internal.ts";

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
  const pages = Record.values(response.query?.pages ?? {});
  const page = pages.find((part) => part.missing === undefined && part.revisions !== undefined);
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
