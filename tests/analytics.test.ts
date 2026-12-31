/**
 * Unit tests for the Analytics surface (`src/analytics/`): the AQS metrics
 * endpoints on `wikimedia.org`, read into typed points and ranked rows. The
 * network is stubbed with `Core.WikimediaClient.layerTest`.
 *
 * @module tests/analytics
 */

import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Analytics, Core } from "../src/index.ts";
import { stubClient } from "./helpers/client.ts";

const day = (iso: string) => DateTime.makeUnsafe(iso);
const iso = (point: { readonly timestamp: DateTime.Utc }) => DateTime.formatIso(point.timestamp);
const path = (url: string) => new URL(url).pathname;

describe("Analytics page views", () => {
  it.effect("reads an article's daily views and builds the per-article path", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/pageviews/per-article/": {
          body: {
            items: [
              { timestamp: "2023010100", views: 1200 },
              { timestamp: "2023010200", views: 980 },
            ],
          },
        },
      });
      const points = yield* Analytics.pageviewsPerArticle({
        project: "en.wikipedia",
        article: "Douglas Adams",
        granularity: "daily",
        start: day("2023-01-01T00:00:00Z"),
        end: day("2023-01-02T00:00:00Z"),
      }).pipe(provideClient);
      expect(points.map((point) => [iso(point), point.value])).toEqual([
        ["2023-01-01T00:00:00.000Z", 1200],
        ["2023-01-02T00:00:00.000Z", 980],
      ]);
      const url = new URL(urls[0] ?? "");
      expect(url.host).toBe("wikimedia.org");
      expect(url.pathname).toBe(
        "/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/all-agents/Douglas_Adams/daily/2023010100/2023010200",
      );
    }),
  );

  it.effect("percent-encodes the article segment", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({ "/pageviews/": { body: { items: [] } } });
      yield* Analytics.pageviewsPerArticle({
        project: "en.wikipedia",
        article: "AC/DC",
        granularity: "monthly",
        access: "mobile-web",
        agent: "user",
        start: day("2023-01-01T00:00:00Z"),
        end: day("2023-03-01T00:00:00Z"),
      }).pipe(provideClient);
      expect(path(urls[0] ?? "")).toContain("/mobile-web/user/AC%2FDC/monthly/");
    }),
  );

  it.effect("gives an empty series when AQS answers 404", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "/pageviews/": {
          status: 404,
          body: {
            title: "Not found.",
            detail:
              "The date(s) you used are valid, but we either do not have data for those date(s), or the project you asked for is not loaded yet.",
          },
        },
      });
      const points = yield* Analytics.pageviewsAggregate({
        project: "xx.wikipedia",
        granularity: "hourly",
        start: day("2014-01-01T00:00:00Z"),
        end: day("2014-01-02T00:00:00Z"),
      }).pipe(provideClient);
      expect(points).toEqual([]);
    }),
  );

  it.effect("still fails on other HTTP errors", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({ "/pageviews/": { status: 400, body: {} } });
      const result = yield* Effect.flip(
        Analytics.pageviewsAggregate({
          project: "en.wikipedia",
          granularity: "daily",
          start: day("2023-01-01T00:00:00Z"),
          end: day("2023-01-02T00:00:00Z"),
        }).pipe(provideClient),
      );
      expect(result).toBeInstanceOf(Core.RequestFailed);
    }),
  );

  it.effect("rejects a malformed project, a reversed range and a bad country before sending", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      const start = day("2023-01-02T00:00:00Z");
      const end = day("2023-01-01T00:00:00Z");
      const kinds = yield* Effect.all(
        [
          Effect.flip(
            Analytics.pageviewsAggregate({
              project: "../x",
              granularity: "daily",
              start: end,
              end: start,
            }),
          ),
          Effect.flip(
            Analytics.pageviewsAggregate({
              project: "en.wikipedia",
              granularity: "daily",
              start,
              end,
            }),
          ),
          Effect.flip(Analytics.topPagesPerCountry({ country: "AUS", date: start })),
          Effect.flip(
            Analytics.pageviewsPerArticle({
              project: "en.wikipedia",
              article: "..",
              granularity: "daily",
              start: end,
              end: start,
            }),
          ),
        ],
        { concurrency: 1 },
      ).pipe(provideClient);
      expect(
        kinds.map((error) => (error instanceof Core.InvalidRequest ? error.kind : "other")),
      ).toEqual(["project", "range", "country", "title"]);
      expect(urls).toEqual([]);
    }),
  );

  it.effect("reads a day's top pages, with spaces in titles", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/pageviews/top/": {
          body: {
            items: [
              {
                project: "en.wikipedia",
                access: "all-access",
                year: "2023",
                month: "01",
                day: "05",
                articles: [
                  { article: "Main_Page", views: 5000000, rank: 1 },
                  { article: "Special:Search", views: 900000, rank: 2 },
                ],
              },
            ],
          },
        },
      });
      const pages = yield* Analytics.topPages({
        project: "en.wikipedia",
        date: day("2023-01-05T12:00:00Z"),
      }).pipe(provideClient);
      expect(pages).toEqual([
        { title: "Main Page", rank: 1, views: 5000000, project: Option.none() },
        { title: "Special:Search", rank: 2, views: 900000, project: Option.none() },
      ]);
      expect(path(urls[0] ?? "")).toBe(
        "/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/2023/01/05",
      );
    }),
  );

  it.effect("reads a country's top pages over a month from views_ceil", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/pageviews/top-per-country/": {
          body: {
            items: [
              {
                articles: [
                  { article: "Main_Page", project: "en.wikipedia", views_ceil: 1000000, rank: 1 },
                  { article: "Bad row", project: "en.wikipedia", rank: 2 },
                ],
              },
            ],
          },
        },
      });
      const pages = yield* Analytics.topPagesPerCountry({
        country: "au",
        date: day("2023-01-20T00:00:00Z"),
        period: "month",
      }).pipe(provideClient);
      expect(pages).toEqual([
        { title: "Main Page", rank: 1, views: 1000000, project: Option.some("en.wikipedia") },
      ]);
      expect(path(urls[0] ?? "")).toBe(
        "/api/rest_v1/metrics/pageviews/top-per-country/AU/all-access/2023/01/all-days",
      );
    }),
  );

  it.effect("reads the countries a project's views came from", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/pageviews/top-by-country/": {
          body: {
            items: [
              {
                countries: [
                  {
                    country: "US",
                    views: "1000000000-9999999999",
                    rank: 1,
                    views_ceil: 2400000000,
                  },
                ],
              },
            ],
          },
        },
      });
      const countries = yield* Analytics.topCountries({
        project: "en.wikipedia",
        date: day("2023-01-20T00:00:00Z"),
      }).pipe(provideClient);
      expect(countries).toEqual([
        { country: "US", rank: 1, views: 2400000000, range: "1000000000-9999999999" },
      ]);
      expect(path(urls[0] ?? "")).toBe(
        "/api/rest_v1/metrics/pageviews/top-by-country/en.wikipedia/all-access/2023/01",
      );
    }),
  );
});

/** An edits-family series answer, its counts under `field`. */
const series = (field: string) => ({
  body: {
    items: [
      {
        project: "en.wikipedia",
        granularity: "monthly",
        results: [
          { timestamp: "2023-01-01T00:00:00.000Z", [field]: 12 },
          { timestamp: "2023-02-01T00:00:00.000Z", [field]: -3 },
          { timestamp: "not a date", [field]: 1 },
        ],
      },
    ],
  },
});

describe("Analytics edits and editors", () => {
  const range = {
    project: "en.wikipedia",
    granularity: "monthly" as const,
    start: day("2023-01-01T00:00:00Z"),
    end: day("2023-02-28T00:00:00Z"),
  };

  it.effect("reads a page's edits and drops points with an unreadable timestamp", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({ "/edits/per-page/": series("edits") });
      const points = yield* Analytics.editsPerPage({ ...range, title: "Douglas Adams" }).pipe(
        provideClient,
      );
      expect(points.map((point) => [iso(point), point.value])).toEqual([
        ["2023-01-01T00:00:00.000Z", 12],
        ["2023-02-01T00:00:00.000Z", -3],
      ]);
      expect(path(urls[0] ?? "")).toBe(
        "/api/rest_v1/metrics/edits/per-page/en.wikipedia/Douglas_Adams/all-editor-types/monthly/20230101/20230228",
      );
    }),
  );

  it.effect("reads each family's field from its own path", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/edits/aggregate/": series("edits"),
        "/bytes-difference/net/per-page/": series("net_bytes_diff"),
        "/bytes-difference/absolute/aggregate/": series("abs_bytes_diff"),
        "/edited-pages/new/": series("new_pages"),
        "/edited-pages/aggregate/": series("edited_pages"),
        "/editors/aggregate/": series("editors"),
        "/registered-users/new/": series("new_registered_users"),
      });
      const values = yield* Effect.all(
        [
          Analytics.editsAggregate({ ...range, editorType: "user", pageType: "content" }),
          Analytics.bytesDifferencePerPage({ ...range, title: "Foo", kind: "net" }),
          Analytics.bytesDifferenceAggregate({ ...range, kind: "absolute" }),
          Analytics.newPages(range),
          Analytics.editedPages({ ...range, activityLevel: "5..24-edits" }),
          Analytics.editors({ ...range, activityLevel: "100..-edits" }),
          Analytics.newRegisteredUsers(range),
        ],
        { concurrency: 1 },
      ).pipe(provideClient);
      expect(values.map((points) => points.map((point) => point.value))).toEqual(
        values.map(() => [12, -3]),
      );
      expect(urls.map(path)).toEqual([
        "/api/rest_v1/metrics/edits/aggregate/en.wikipedia/user/content/monthly/20230101/20230228",
        "/api/rest_v1/metrics/bytes-difference/net/per-page/en.wikipedia/Foo/all-editor-types/monthly/20230101/20230228",
        "/api/rest_v1/metrics/bytes-difference/absolute/aggregate/en.wikipedia/all-editor-types/all-page-types/monthly/20230101/20230228",
        "/api/rest_v1/metrics/edited-pages/new/en.wikipedia/all-editor-types/all-page-types/monthly/20230101/20230228",
        "/api/rest_v1/metrics/edited-pages/aggregate/en.wikipedia/all-editor-types/all-page-types/5..24-edits/monthly/20230101/20230228",
        "/api/rest_v1/metrics/editors/aggregate/en.wikipedia/all-editor-types/all-page-types/100..-edits/monthly/20230101/20230228",
        "/api/rest_v1/metrics/registered-users/new/en.wikipedia/monthly/20230101/20230228",
      ]);
    }),
  );

  it.effect("ranks the most-edited pages and drops rows without a title", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/edited-pages/top-by-net-bytes-difference/": {
          body: {
            items: [
              {
                results: [
                  {
                    timestamp: "2023-01-01T00:00:00.000Z",
                    top: [
                      { page_title: "Douglas_Adams", net_bytes_diff: 4096, rank: 1 },
                      { page_title: null, net_bytes_diff: 10, rank: 2 },
                    ],
                  },
                ],
              },
            ],
          },
        },
      });
      const pages = yield* Analytics.topEditedPages({
        project: "en.wikipedia",
        by: "net-bytes-difference",
        date: day("2023-01-09T00:00:00Z"),
        period: "month",
      }).pipe(provideClient);
      expect(pages).toEqual([{ subject: "Douglas Adams", rank: 1, value: 4096 }]);
      expect(path(urls[0] ?? "")).toBe(
        "/api/rest_v1/metrics/edited-pages/top-by-net-bytes-difference/en.wikipedia/all-editor-types/all-page-types/2023/01/all-days",
      );
    }),
  );

  it.effect("ranks the most active editors, an anonymous one as None", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "/editors/top-by-edits/": {
          body: {
            items: [
              {
                results: [
                  {
                    top: [
                      { user_text: "Ada", edits: 300, rank: 1 },
                      { user_text: null, edits: 120, rank: 2 },
                    ],
                  },
                ],
              },
            ],
          },
        },
      });
      const people = yield* Analytics.topEditors({
        project: "en.wikipedia",
        by: "edits",
        date: day("2023-01-09T00:00:00Z"),
      }).pipe(provideClient);
      expect(people).toEqual([
        { subject: Option.some("Ada"), rank: 1, value: 300 },
        { subject: Option.none(), rank: 2, value: 120 },
      ]);
    }),
  );
});

describe("Analytics.uniqueDevices", () => {
  it.effect("reads devices with their underestimate and offset", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "/unique-devices/": {
          body: {
            items: [
              {
                project: "en.wikipedia",
                "access-site": "mobile-site",
                granularity: "daily",
                timestamp: "20230101",
                devices: 1500,
                offset: 500,
                underestimate: 1000,
              },
            ],
          },
        },
      });
      const points = yield* Analytics.uniqueDevices({
        project: "en.wikipedia",
        accessSite: "mobile-site",
        granularity: "daily",
        start: day("2023-01-01T00:00:00Z"),
        end: day("2023-01-01T00:00:00Z"),
      }).pipe(provideClient);
      expect(
        points.map((point) => [iso(point), point.devices, point.underestimate, point.offset]),
      ).toEqual([["2023-01-01T00:00:00.000Z", 1500, 1000, 500]]);
      expect(path(urls[0] ?? "")).toBe(
        "/api/rest_v1/metrics/unique-devices/en.wikipedia/mobile-site/daily/20230101/20230101",
      );
    }),
  );
});
