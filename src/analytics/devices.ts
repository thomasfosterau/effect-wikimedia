import type * as DateTime from "effect/DateTime";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lenientArray, type RetryOptions } from "../core/index.ts";
import { decoded, getMetrics, parseTimestamp, type SeriesOptions, seriesPath } from "./internal.ts";

/** One point of {@link uniqueDevices}. */
export interface UniqueDevices {
  /** The start of the day or month counted, in UTC. */
  readonly timestamp: DateTime.Utc;
  /** The estimated number of unique devices: `underestimate` plus `offset`. */
  readonly devices: number;
  /** Devices counted from their last-access cookie. */
  readonly underestimate: number;
  /** The estimate of devices that sent no cookie. */
  readonly offset: number;
}

const DevicesRow = Schema.Struct({
  timestamp: Schema.String,
  devices: Schema.Finite,
  offset: Schema.Finite,
  underestimate: Schema.Finite,
});
const DevicesResponse = Schema.Struct({ items: lenientArray(DevicesRow) });

/**
 * Unique devices that visited a project, per day or month
 * (`unique-devices`). AQS answers only for projects with at least 1000
 * unique devices in the period, and an empty array otherwise.
 */
export const uniqueDevices = Effect.fn("Analytics.uniqueDevices")(function* (
  options: SeriesOptions & {
    /** The site visited; defaults to `all-sites`. */
    readonly accessSite?: "all-sites" | "desktop-site" | "mobile-site";
  },
  retry?: RetryOptions,
) {
  const { project, tail } = yield* seriesPath(options);
  const response = yield* getMetrics(
    `unique-devices/${project}/${options.accessSite ?? "all-sites"}/${tail}`,
    DevicesResponse,
    retry,
  );

  return Array.flatMap(Option.toArray(response), ({ items }) =>
    Array.flatMap(decoded(items), (row) =>
      Option.toArray(
        Option.map(parseTimestamp(row.timestamp), (timestamp): UniqueDevices => ({
          timestamp,
          devices: row.devices,
          underestimate: row.underestimate,
          offset: row.offset,
        })),
      ),
    ),
  );
});
