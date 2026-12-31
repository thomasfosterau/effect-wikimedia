import * as Array from "effect/Array";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lenientArray, type RetryOptions } from "../core/index.ts";
import {
  daySegments,
  formatHour,
  getMetrics,
  type MetricPoint,
  requireCountry,
  requireProject,
  requireRange,
  titleSegment,
  toPoints,
  decoded,
} from "./internal.ts";

/** How a page was reached: every method, the desktop site, the mobile apps or the mobile site. */
export type Access = "all-access" | "desktop" | "mobile-app" | "mobile-web";

/** Who made the request: everyone, people, self-identified crawlers, or automated traffic. */
export type Agent = "all-agents" | "user" | "spider" | "automated";

/** What {@link pageviewsPerArticle} and {@link pageviewsAggregate} take. */
export interface PageviewsOptions {
  /** The project, such as `en.wikipedia` (`all-projects` for {@link pageviewsAggregate}). */
  readonly project: string;
  /** Defaults to `all-access`. */
  readonly access?: Access;
  /** Defaults to `all-agents`. */
  readonly agent?: Agent;
  /** The first hour or day counted, in UTC. */
  readonly start: DateTime.Utc;
  /** The last hour or day counted, in UTC. */
  readonly end: DateTime.Utc;
}

const ViewsRow = Schema.Struct({ timestamp: Schema.String, views: Schema.Finite });
const ViewsResponse = Schema.Struct({ items: lenientArray(ViewsRow) });

/**
 * Page views of one article, one point per day or month, from the
 * Analytics API (`pageviews/per-article`). Data starts on 1 July 2015. An
 * empty array when AQS has no data for the range. Fails with
 * `InvalidRequest` for a malformed project or title, or a `start` after
 * `end`.
 */
export const pageviewsPerArticle = Effect.fn("Analytics.pageviewsPerArticle")(function* (
  options: PageviewsOptions & {
    /** The page title, with spaces or underscores. */
    readonly article: string;
    readonly granularity: "daily" | "monthly";
  },
  retry?: RetryOptions,
) {
  const project = yield* requireProject(options.project);
  const article = yield* titleSegment(options.article);
  yield* requireRange(options.start, options.end);
  const response = yield* getMetrics(
    `pageviews/per-article/${project}/${options.access ?? "all-access"}/${options.agent ?? "all-agents"}/${article}/${options.granularity}/${formatHour(options.start)}/${formatHour(options.end)}`,
    ViewsResponse,
    retry,
  );

  return viewPoints(response);
});

/**
 * Page views of a whole project, one point per hour, day or month
 * (`pageviews/aggregate`). An empty array when AQS has no data for the
 * range.
 */
export const pageviewsAggregate = Effect.fn("Analytics.pageviewsAggregate")(function* (
  options: PageviewsOptions & { readonly granularity: "hourly" | "daily" | "monthly" },
  retry?: RetryOptions,
) {
  const project = yield* requireProject(options.project);
  yield* requireRange(options.start, options.end);
  const response = yield* getMetrics(
    `pageviews/aggregate/${project}/${options.access ?? "all-access"}/${options.agent ?? "all-agents"}/${options.granularity}/${formatHour(options.start)}/${formatHour(options.end)}`,
    ViewsResponse,
    retry,
  );

  return viewPoints(response);
});

const viewPoints = (
  response: Option.Option<typeof ViewsResponse.Type>,
): ReadonlyArray<MetricPoint> =>
  Option.match(response, {
    onNone: () => [],
    onSome: ({ items }) => toPoints(decoded(items), (row) => [row.timestamp, row.views]),
  });

/** One row of a most-viewed list. */
export interface TopPage {
  /** The page title, with spaces. */
  readonly title: string;
  /** Its place in the list, from 1. */
  readonly rank: number;
  /** Its page views. Approximate (rounded up) for {@link topPagesPerCountry}. */
  readonly views: number;
  /** The project the page is on: only {@link topPagesPerCountry} lists several. */
  readonly project: Option.Option<string>;
}

/** The day, or the whole month, a top list covers. */
export interface TopOptions {
  /** Defaults to `all-access`. */
  readonly access?: Access;
  /** A day in the period, in UTC. */
  readonly date: DateTime.Utc;
  /** `"day"` (the default) for that day, `"month"` for its whole month. */
  readonly period?: "day" | "month";
}

const TopArticle = Schema.Struct({
  article: Schema.String,
  rank: Schema.Int,
  views: Schema.optional(Schema.Finite),
  views_ceil: Schema.optional(Schema.Finite),
  project: Schema.optional(Schema.String),
});
const TopResponse = Schema.Struct({
  items: lenientArray(Schema.Struct({ articles: lenientArray(TopArticle) })),
});

const toTopPages = (response: Option.Option<typeof TopResponse.Type>): ReadonlyArray<TopPage> =>
  Array.flatMap(Option.toArray(response), ({ items }) =>
    Array.flatMap(decoded(items), ({ articles }) =>
      Array.flatMap(decoded(articles), (row) =>
        Option.toArray(
          Option.map(Option.fromUndefinedOr(row.views ?? row.views_ceil), (views): TopPage => ({
            title: row.article.replaceAll("_", " "),
            rank: row.rank,
            views,
            project: Option.fromUndefinedOr(row.project),
          })),
        ),
      ),
    ),
  );

/**
 * The most-viewed pages of a project on a day or in a month
 * (`pageviews/top`), up to 1000, most viewed first. An empty array when AQS
 * has no data for the period.
 */
export const topPages = Effect.fn("Analytics.topPages")(function* (
  options: TopOptions & {
    /** The project, such as `en.wikipedia`. */
    readonly project: string;
  },
  retry?: RetryOptions,
) {
  const project = yield* requireProject(options.project);
  const response = yield* getMetrics(
    `pageviews/top/${project}/${options.access ?? "all-access"}/${daySegments(options.date, options.period ?? "day")}`,
    TopResponse,
    retry,
  );

  return toTopPages(response);
});

/**
 * The most-viewed pages from one country, across projects, on a day or in a
 * month (`pageviews/top-per-country`). Views are rounded up, to protect
 * readers' privacy.
 */
export const topPagesPerCountry = Effect.fn("Analytics.topPagesPerCountry")(function* (
  options: TopOptions & {
    /** An ISO 3166-1 alpha-2 country code, such as `AU`. */
    readonly country: string;
  },
  retry?: RetryOptions,
) {
  const country = yield* requireCountry(options.country);
  const response = yield* getMetrics(
    `pageviews/top-per-country/${country}/${options.access ?? "all-access"}/${daySegments(options.date, options.period ?? "day")}`,
    TopResponse,
    retry,
  );

  return toTopPages(response);
});

/** One row of {@link topCountries}. */
export interface TopCountry {
  /** The ISO 3166-1 alpha-2 country code. */
  readonly country: string;
  /** Its place in the list, from 1. */
  readonly rank: number;
  /** Its page views, rounded up. */
  readonly views: number;
  /** The bucket AQS puts the views in, such as `"100000-999999"`. */
  readonly range: string;
}

const CountryRow = Schema.Struct({
  country: Schema.String,
  rank: Schema.Int,
  views: Schema.String,
  views_ceil: Schema.Finite,
});
const CountriesResponse = Schema.Struct({
  items: lenientArray(Schema.Struct({ countries: lenientArray(CountryRow) })),
});

/**
 * The countries a project's page views came from in a month
 * (`pageviews/top-by-country`), most first.
 */
export const topCountries = Effect.fn("Analytics.topCountries")(function* (
  options: {
    /** The project, such as `en.wikipedia`, or `all-projects`. */
    readonly project: string;
    /** Defaults to `all-access`. */
    readonly access?: Access;
    /** A day in the month, in UTC. */
    readonly date: DateTime.Utc;
  },
  retry?: RetryOptions,
) {
  const project = yield* requireProject(options.project);
  const month = daySegments(options.date, "month").slice(0, 7);
  const response = yield* getMetrics(
    `pageviews/top-by-country/${project}/${options.access ?? "all-access"}/${month}`,
    CountriesResponse,
    retry,
  );

  return Array.flatMap(Option.toArray(response), ({ items }) =>
    Array.flatMap(decoded(items), ({ countries }) =>
      Array.map(decoded(countries), (row): TopCountry => ({
        country: row.country,
        rank: row.rank,
        views: row.views_ceil,
        range: row.views,
      })),
    ),
  );
});
