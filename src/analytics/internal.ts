import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  InvalidRequest,
  requireTitle,
  type RetryOptions,
  lenientArray,
  WikimediaClient,
  type WikimediaError,
} from "../core/index.ts";

/** The host serving the Analytics API (AQS). */
const METRICS_HOST = "wikimedia.org";

const METRICS_PATH = "/api/rest_v1/metrics";

/** A project as AQS takes it: `en.wikipedia`, `en.wikipedia.org`, `all-projects`, `commons.wikimedia`. */
const PROJECT = /^[a-z0-9][a-z0-9.-]{0,99}$/;

/** A two-letter ISO 3166-1 alpha-2 country code. */
const COUNTRY = /^[A-Z]{2}$/;

/** Fails with `InvalidRequest` (`kind: "project"`) unless `project` is a plausible AQS project. */
export const requireProject = (project: string): Effect.Effect<string, InvalidRequest> => {
  const normalised = project.trim().toLowerCase();
  return PROJECT.test(normalised) && !normalised.includes("..")
    ? Effect.succeed(normalised)
    : Effect.fail(new InvalidRequest({ kind: "project", value: project }));
};

/** Fails with `InvalidRequest` (`kind: "country"`) unless `country` is an ISO 3166-1 alpha-2 code. */
export const requireCountry = (country: string): Effect.Effect<string, InvalidRequest> => {
  const normalised = country.trim().toUpperCase();
  return COUNTRY.test(normalised)
    ? Effect.succeed(normalised)
    : Effect.fail(new InvalidRequest({ kind: "country", value: country }));
};

/** A page title as one path segment: validated, spaces as underscores, percent-encoded. */
export const titleSegment = (title: string): Effect.Effect<string, InvalidRequest> =>
  Effect.map(requireTitle(title), encodeURIComponent);

/** Fails with `InvalidRequest` (`kind: "range"`) when `start` is after `end`. */
export const requireRange = (
  start: DateTime.Utc,
  end: DateTime.Utc,
): Effect.Effect<void, InvalidRequest> =>
  DateTime.isGreaterThan(start, end)
    ? Effect.fail(
        new InvalidRequest({
          kind: "range",
          value: `${DateTime.formatIso(start)}..${DateTime.formatIso(end)}`,
        }),
      )
    : Effect.void;

/** `YYYYMMDD` in UTC. */
const formatDay = (date: DateTime.Utc): string =>
  DateTime.formatIso(date).slice(0, 10).replaceAll("-", "");

/** `YYYYMMDDHH` in UTC. */
export const formatHour = (date: DateTime.Utc): string =>
  `${formatDay(date)}${DateTime.formatIso(date).slice(11, 13)}`;

/** The `{year}/{month}/{day}` segments of a top-list path; `all-days` for a whole month. */
export const daySegments = (date: DateTime.Utc, period: "day" | "month"): string => {
  const iso = DateTime.formatIso(date);
  return `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${period === "month" ? "all-days" : iso.slice(8, 10)}`;
};

const COMPACT = /^(\d{4})(\d{2})(\d{2})(\d{2})?$/;

/**
 * Reads an AQS timestamp: `YYYYMMDDHH` (page views), `YYYYMMDD` (unique
 * devices) or ISO 8601 (edits and editors). `None` for anything else.
 */
export const parseTimestamp = (raw: string): Option.Option<DateTime.Utc> => {
  const compact = COMPACT.exec(raw);
  const iso =
    compact === null
      ? raw
      : `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4] ?? "00"}:00:00Z`;
  return Option.map(DateTime.make(iso), DateTime.toUtc);
};

/** One point of a time series. */
export interface MetricPoint {
  /** The start of the period the value counts (an hour, day or month), in UTC. */
  readonly timestamp: DateTime.Utc;
  /** The count for the period. */
  readonly value: number;
}

/** The rows of a lenient array that decoded. */
export const decoded = <A>(rows: ReadonlyArray<A>): ReadonlyArray<Exclude<A, undefined>> =>
  Array.filter(rows, Predicate.isNotUndefined);

/** Points with a readable timestamp, in the order AQS sent them. */
export const toPoints = <A>(
  rows: ReadonlyArray<A>,
  read: (row: A) => readonly [string, number],
): ReadonlyArray<MetricPoint> =>
  Array.flatMap(rows, (row) => {
    const [timestamp, value] = read(row);
    return Option.toArray(
      Option.map(parseTimestamp(timestamp), (parsed): MetricPoint => ({
        timestamp: parsed,
        value,
      })),
    );
  });

/**
 * GETs `metrics/{path}` and decodes it with `schema`. AQS answers `404` when
 * it has no data for the request (a range before its data starts, a page
 * nobody viewed or edited); that gives `None`.
 */
export const getMetrics = <S extends Schema.Top>(
  path: string,
  schema: S,
  retry?: RetryOptions,
): Effect.Effect<
  Option.Option<S["Type"]>,
  WikimediaError,
  WikimediaClient | S["DecodingServices"]
> =>
  Effect.gen(function* () {
    const client = yield* WikimediaClient;
    return yield* client.getJson(
      { host: METRICS_HOST, path: `${METRICS_PATH}/${path}`, maxlagSeconds: Option.none() },
      schema,
      retry,
    );
  }).pipe(
    Effect.asSome,
    Effect.catchReason("RequestFailed", "HttpStatusFailure", (reason, error) =>
      reason.status === 404 ? Effect.succeedNone : Effect.fail(error),
    ),
  );

/**
 * An edits or editors response: one item per request, its `results` the
 * time series, each point an ISO 8601 `timestamp` and the count in `field`.
 */
const seriesResponse = (field: string) =>
  Schema.Struct({
    items: lenientArray(
      Schema.Struct({
        results: lenientArray(
          Schema.Struct({ timestamp: Schema.String, value: Schema.Finite }).pipe(
            Schema.encodeKeys({ value: field }),
          ),
        ),
      }),
    ),
  });

/**
 * GETs an edits or editors series at `metrics/{path}` and reads its points,
 * the count of each in `field`. An empty array for a `404`.
 */
export const getSeries = (path: string, field: string, retry?: RetryOptions) =>
  Effect.map(getMetrics(path, seriesResponse(field), retry), (response) =>
    Array.flatMap(Option.toArray(response), ({ items }) =>
      Array.flatMap(decoded(items), ({ results }) =>
        toPoints(decoded(results), (row) => [row.timestamp, row.value]),
      ),
    ),
  );

/** Who made the edits: everyone, anonymous editors, bots (by group or by name), or registered people. */
export type EditorType = "all-editor-types" | "anonymous" | "group-bot" | "name-bot" | "user";

/** Which pages: all, content (article namespaces) or non-content. */
export type PageType = "all-page-types" | "content" | "non-content";

/** How many edits an editor made in the period. */
export type ActivityLevel =
  | "all-activity-levels"
  | "1..4-edits"
  | "5..24-edits"
  | "25..99-edits"
  | "100..-edits";

/** A range of days, by day or by month: what every edits and editors series takes. */
export interface SeriesOptions {
  /** The project, such as `en.wikipedia`, or `all-projects`. */
  readonly project: string;
  /** The first day counted, in UTC. */
  readonly start: DateTime.Utc;
  /** The last day counted, in UTC. */
  readonly end: DateTime.Utc;
  /** One point per day or per month. */
  readonly granularity: "daily" | "monthly";
}

/** The validated `{project}`, and the `{granularity}/{start}/{end}` tail of a series path. */
export const seriesPath = (
  options: SeriesOptions,
): Effect.Effect<{ readonly project: string; readonly tail: string }, InvalidRequest> =>
  Effect.gen(function* () {
    const project = yield* requireProject(options.project);
    yield* requireRange(options.start, options.end);

    return {
      project,
      tail: `${options.granularity}/${formatDay(options.start)}/${formatDay(options.end)}`,
    };
  });

/** What a most-edited or most-active list ranks by. */
export type TopBy = "edits" | "net-bytes-difference" | "absolute-bytes-difference";

const TOP_FIELD: Readonly<Record<TopBy, string>> = {
  edits: "edits",
  "net-bytes-difference": "net_bytes_diff",
  "absolute-bytes-difference": "abs_bytes_diff",
};

/** What `topEditedPages` and `topEditors` take. */
export interface TopEditsOptions {
  /** The project, such as `en.wikipedia`, or `all-projects`. */
  readonly project: string;
  /** What to rank by. */
  readonly by: TopBy;
  /** Defaults to `all-editor-types`. */
  readonly editorType?: EditorType;
  /** Defaults to `all-page-types`. */
  readonly pageType?: PageType;
  /** A day in the period, in UTC. */
  readonly date: DateTime.Utc;
  /** `"day"` (the default) for that day, `"month"` for its whole month. */
  readonly period?: "day" | "month";
}

/** One row of a ranked list from the edits or editors families. */
export interface Ranked<A> {
  /** Who or what is ranked. */
  readonly subject: A;
  /** Its place in the list, from 1. */
  readonly rank: number;
  /** The edits, or bytes changed, it is ranked by. */
  readonly value: number;
}

const topResponse = (field: string, subject: string) =>
  Schema.Struct({
    items: lenientArray(
      Schema.Struct({
        results: lenientArray(
          Schema.Struct({
            top: lenientArray(
              Schema.Struct({
                rank: Schema.Int,
                value: Schema.Finite,
                subject: Schema.OptionFromNullOr(Schema.String),
              }).pipe(Schema.encodeKeys({ value: field, subject })),
            ),
          }),
        ),
      }),
    ),
  });

/**
 * GETs `{family}/top-by-{by}/…` for a day or month and reads its rows, each
 * ranked subject read from `subject` (`page_title`, `user_text`). An empty
 * array for a `404`.
 */
export const getTop = (
  family: string,
  subject: string,
  options: TopEditsOptions,
  retry?: RetryOptions,
) =>
  Effect.gen(function* () {
    const project = yield* requireProject(options.project);
    const response = yield* getMetrics(
      `${family}/top-by-${options.by}/${project}/${options.editorType ?? "all-editor-types"}/${options.pageType ?? "all-page-types"}/${daySegments(options.date, options.period ?? "day")}`,
      topResponse(TOP_FIELD[options.by], subject),
      retry,
    );

    return Array.flatMap(Option.toArray(response), ({ items }) =>
      Array.flatMap(decoded(items), ({ results }) =>
        Array.flatMap(decoded(results), ({ top }) =>
          Array.map(decoded(top), (row): Ranked<Option.Option<string>> => row),
        ),
      ),
    );
  });
