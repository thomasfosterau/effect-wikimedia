import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  absentOnApiError,
  lenientField,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
} from "../core/index.ts";
import { actionRequest, MISSING_PAGE_CODES } from "./internal.ts";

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
  const titles = Array.getSomes(Array.map(entries, (entry) => sanitiseText(entry["*"])));
  return Array.take(titles, MAX_PARSE_ENTRIES);
}

/** Normalises a `ParseResponse`; `None` when the endpoint returned no `parse` result (page missing). */
export function normaliseParse(response: ParseResponse, title: string): Option.Option<ParsedPage> {
  const parsed = response.parse;
  if (parsed === undefined) return Option.none();
  const sections = Array.take(
    Array.getSomes(
      Array.map(parsed.tocdata?.sections ?? [], (section) =>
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
 * `invalidtitle` error). Fails with {@link Core.InvalidRequest}, before any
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
