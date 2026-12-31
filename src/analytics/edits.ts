import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { RetryOptions } from "../core/index.ts";
import {
  type ActivityLevel,
  type EditorType,
  getSeries,
  getTop,
  type PageType,
  type Ranked,
  type SeriesOptions,
  seriesPath,
  titleSegment,
  type TopEditsOptions,
} from "./internal.ts";

/** What the per-page series take: one page, and whose edits count. */
export interface PageSeriesOptions extends SeriesOptions {
  /** The page title, with spaces or underscores. */
  readonly title: string;
  /** Defaults to `all-editor-types`. */
  readonly editorType?: EditorType;
}

/** What the project-wide series take: whose edits, and on which pages. */
export interface AggregateSeriesOptions extends SeriesOptions {
  /** Defaults to `all-editor-types`. */
  readonly editorType?: EditorType;
  /** Defaults to `all-page-types`. */
  readonly pageType?: PageType;
}

const perPage = (family: string, field: string, options: PageSeriesOptions, retry?: RetryOptions) =>
  Effect.gen(function* () {
    const { project, tail } = yield* seriesPath(options);
    const title = yield* titleSegment(options.title);
    return yield* getSeries(
      `${family}/per-page/${project}/${title}/${options.editorType ?? "all-editor-types"}/${tail}`,
      field,
      retry,
    );
  });

const aggregate = (
  path: string,
  field: string,
  options: AggregateSeriesOptions,
  retry?: RetryOptions,
) =>
  Effect.gen(function* () {
    const { project, tail } = yield* seriesPath(options);
    return yield* getSeries(
      `${path}/${project}/${options.editorType ?? "all-editor-types"}/${options.pageType ?? "all-page-types"}/${tail}`,
      field,
      retry,
    );
  });

/**
 * Edits to one page, one point per day or month (`edits/per-page`),
 * redirects included. An empty array when AQS has no data for the range.
 */
export const editsPerPage = Effect.fn("Analytics.editsPerPage")(function* (
  options: PageSeriesOptions,
  retry?: RetryOptions,
) {
  return yield* perPage("edits", "edits", options, retry);
});

/** Edits to a whole project, one point per day or month (`edits/aggregate`). */
export const editsAggregate = Effect.fn("Analytics.editsAggregate")(function* (
  options: AggregateSeriesOptions,
  retry?: RetryOptions,
) {
  return yield* aggregate("edits/aggregate", "edits", options, retry);
});

/**
 * How much one page changed, in bytes (`bytes-difference/{kind}/per-page`):
 * `"net"` adds what was added and subtracts what was removed, so it can be
 * negative; `"absolute"` adds both.
 */
export const bytesDifferencePerPage = Effect.fn("Analytics.bytesDifferencePerPage")(function* (
  options: PageSeriesOptions & { readonly kind: "net" | "absolute" },
  retry?: RetryOptions,
) {
  return yield* perPage(
    `bytes-difference/${options.kind}`,
    `${options.kind === "net" ? "net" : "abs"}_bytes_diff`,
    options,
    retry,
  );
});

/** How much a whole project changed, in bytes (`bytes-difference/{kind}/aggregate`). */
export const bytesDifferenceAggregate = Effect.fn("Analytics.bytesDifferenceAggregate")(function* (
  options: AggregateSeriesOptions & { readonly kind: "net" | "absolute" },
  retry?: RetryOptions,
) {
  return yield* aggregate(
    `bytes-difference/${options.kind}/aggregate`,
    `${options.kind === "net" ? "net" : "abs"}_bytes_diff`,
    options,
    retry,
  );
});

/** Pages created on a project, redirects excluded (`edited-pages/new`). */
export const newPages = Effect.fn("Analytics.newPages")(function* (
  options: AggregateSeriesOptions,
  retry?: RetryOptions,
) {
  return yield* aggregate("edited-pages/new", "new_pages", options, retry);
});

/**
 * Pages edited on a project, redirects excluded, counting only editors at
 * `activityLevel` (`edited-pages/aggregate`).
 */
export const editedPages = Effect.fn("Analytics.editedPages")(function* (
  options: AggregateSeriesOptions & {
    /** Defaults to `all-activity-levels`. */
    readonly activityLevel?: ActivityLevel;
  },
  retry?: RetryOptions,
) {
  const { project, tail } = yield* seriesPath(options);
  return yield* getSeries(
    `edited-pages/aggregate/${project}/${options.editorType ?? "all-editor-types"}/${options.pageType ?? "all-page-types"}/${options.activityLevel ?? "all-activity-levels"}/${tail}`,
    "edited_pages",
    retry,
  );
});

/**
 * The most-edited pages of a project on a day or in a month
 * (`edited-pages/top-by-…`), each with its title (spaces, not underscores).
 */
export const topEditedPages = Effect.fn("Analytics.topEditedPages")(function* (
  options: TopEditsOptions,
  retry?: RetryOptions,
) {
  const rows = yield* getTop("edited-pages", "page_title", options, retry);

  return Array.flatMap(rows, ({ subject, rank, value }) =>
    Option.toArray(
      Option.map(subject, (title): Ranked<string> => ({
        subject: title.replaceAll("_", " "),
        rank,
        value,
      })),
    ),
  );
});
