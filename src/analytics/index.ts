/**
 * The **Analytics** surface: Wikimedia's Analytics API (AQS,
 * `https://wikimedia.org/api/rest_v1/metrics/`): page views, unique
 * devices, edits, edited pages, editors and new accounts, as time series of
 * {@link MetricPoint}s or ranked lists.
 *
 * Requests go through {@link Core.WikimediaClient}, so they carry the
 * package's User-Agent and share its retry, rate-limit and cache handling.
 * AQS answers `404` when it has no data for a request; these functions give
 * an empty array then, rather than failing. Every date is read and written in
 * UTC: a series takes its first and last hour or day, a top list a day in its
 * period.
 *
 * Imports only {@link Core}, so importing `Analytics` pulls no other
 * surface into a bundle.
 *
 * @copyright Thomas Foster
 * @module
 */

export {
  type Access,
  type Agent,
  pageviewsAggregate,
  pageviewsPerArticle,
  type PageviewsOptions,
  topCountries,
  type TopCountry,
  type TopOptions,
  type TopPage,
  topPages,
  topPagesPerCountry,
} from "./pageviews.ts";
export {
  type AggregateSeriesOptions,
  bytesDifferenceAggregate,
  bytesDifferencePerPage,
  editedPages,
  editsAggregate,
  editsPerPage,
  newPages,
  type PageSeriesOptions,
  topEditedPages,
} from "./edits.ts";
export { editors, newRegisteredUsers, topEditors } from "./editors.ts";
export { type UniqueDevices, uniqueDevices } from "./devices.ts";
export {
  type ActivityLevel,
  type EditorType,
  type MetricPoint,
  type PageType,
  type Ranked,
  type SeriesOptions,
  type TopBy,
  type TopEditsOptions,
} from "./internal.ts";
