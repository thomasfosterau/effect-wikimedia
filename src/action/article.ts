import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lenientArray, lenientField, sanitiseText } from "../core/index.ts";
import { pageEntryFields } from "./internal.ts";

/** One page entry of an article lookup: info, URL, Wikidata item and lead extract. */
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
/** The decoded {@link ArticlePage}. */
export type ArticlePage = typeof ArticlePage.Type;

/** `from` → `to` title renames in a query response (`normalized`, `converted`, `redirects`). */
export const TitleRenames = lenientArray(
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

/** A Wikidata item id (`Q<digits>`), upper-cased, or `None`. */
export function toItemId(value?: string): Option.Option<string> {
  return Option.filter(
    Option.map(sanitiseText(value), (id) => id.toUpperCase()),
    (id) => /^Q[1-9]\d{0,18}$/.test(id),
  );
}
