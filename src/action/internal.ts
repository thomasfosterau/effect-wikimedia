import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { lenientField, type WikimediaRequest } from "../core/index.ts";

/** A timestamp string as the API sent it, cut to 40 characters; `None` unless it is a string. */
export const timestampOf = (value?: string): Option.Option<string> =>
  Option.map(Option.fromUndefinedOr(value), (timestamp) => timestamp.slice(0, 40));

/**
 * The Action API error codes that mean the title names no page: it doesn't
 * exist (`missingtitle`) or MediaWiki rejects it (`invalidtitle`).
 */
export const MISSING_PAGE_CODES = ["missingtitle", "invalidtitle"] as const;

/** Builds the fixed-path `/w/api.php` request for a given `action` and its params. */
export function actionRequest(
  host: string,
  action: string,
  params: Record<string, string>,
): WikimediaRequest {
  return { host, path: "/w/api.php", params: { action, format: "json", ...params } };
}

/** The identity fields and flags of a `prop=…` page entry. */
export const pageEntryFields = {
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

/** The first page entry that names a stored page: not `missing`, `invalid` or `special`. */
export function storedPage<A extends PageFlags>(
  pages?: Record.ReadonlyRecord<string, A>,
): Option.Option<A> {
  return Array.findFirst(
    Record.values(pages ?? {}),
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
