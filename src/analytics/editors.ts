import * as Effect from "effect/Effect";
import type { RetryOptions } from "../core/index.ts";
import {
  type ActivityLevel,
  type EditorType,
  getSeries,
  getTop,
  type PageType,
  type SeriesOptions,
  seriesPath,
  type TopEditsOptions,
} from "./internal.ts";

/**
 * Editors active on a project, one point per day or month
 * (`editors/aggregate`), counting only editors at `activityLevel`.
 */
export const editors = Effect.fn("Analytics.editors")(function* (
  options: SeriesOptions & {
    /** Defaults to `all-editor-types`. */
    readonly editorType?: EditorType;
    /** Defaults to `all-page-types`. */
    readonly pageType?: PageType;
    /** Defaults to `all-activity-levels`. */
    readonly activityLevel?: ActivityLevel;
  },
  retry?: RetryOptions,
) {
  const { project, tail } = yield* seriesPath(options);
  return yield* getSeries(
    `editors/aggregate/${project}/${options.editorType ?? "all-editor-types"}/${options.pageType ?? "all-page-types"}/${options.activityLevel ?? "all-activity-levels"}/${tail}`,
    "editors",
    retry,
  );
});

/** Accounts registered on a project, one point per day or month (`registered-users/new`). */
export const newRegisteredUsers = Effect.fn("Analytics.newRegisteredUsers")(function* (
  options: SeriesOptions,
  retry?: RetryOptions,
) {
  const { project, tail } = yield* seriesPath(options);
  return yield* getSeries(`registered-users/new/${project}/${tail}`, "new_registered_users", retry);
});

/**
 * The most active editors of a project on a day or in a month
 * (`editors/top-by-…`). An anonymous editor's name is `None`.
 */
export const topEditors = Effect.fn("Analytics.topEditors")(function* (
  options: TopEditsOptions,
  retry?: RetryOptions,
) {
  return yield* getTop("editors", "user_text", options, retry);
});
