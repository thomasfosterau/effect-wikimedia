/**
 * Unit tests for the Commons surface (`src/commons.ts`): `Special:FilePath`
 * URL construction and file info lookup. The network is stubbed with
 * `Core.WikimediaClient.layerTest` — no live network anywhere in this suite.
 *
 * @module tests/commons
 */

import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import { assert, describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { Commons, Core } from "../src/index.ts";
import { stubClient } from "./helpers/client.ts";

// ── FilePath URL construction ───────────────────────────────────────────

describe("filePathUrl", () => {
  it("builds the Special:FilePath URL for a bare filename, canonicalising spaces to underscores", () => {
    expect(Option.getOrNull(Commons.filePathUrl("Douglas adams portrait.jpg"))).toBe(
      "https://commons.wikimedia.org/wiki/Special:FilePath/Douglas_adams_portrait.jpg",
    );
  });

  it("strips a leading File: prefix", () => {
    expect(Option.getOrNull(Commons.filePathUrl("File:Douglas adams portrait.jpg"))).toBe(
      "https://commons.wikimedia.org/wiki/Special:FilePath/Douglas_adams_portrait.jpg",
    );
  });

  it("appends a validated width for a thumbnail request", () => {
    const url = Option.getOrNull(Commons.filePathUrl("Example.jpg", { width: 300 }));
    expect(url).toBe("https://commons.wikimedia.org/wiki/Special:FilePath/Example.jpg?width=300");
  });

  it("rejects a width outside sane bounds", () => {
    expect(Option.getOrNull(Commons.filePathUrl("Example.jpg", { width: 0 }))).toBeNull();
    expect(Option.getOrNull(Commons.filePathUrl("Example.jpg", { width: 1.5 }))).toBeNull();
    expect(Option.getOrNull(Commons.filePathUrl("Example.jpg", { width: 1_000_000 }))).toBeNull();
  });

  it("rejects a filename that would inject a query clause or fragment", () => {
    expect(Option.getOrNull(Commons.filePathUrl("Foo|Bar.jpg"))).toBeNull();
    expect(Option.getOrNull(Commons.filePathUrl("Foo#Bar.jpg"))).toBeNull();
  });

  it.each([".", "..", "File:..", "file:.", "./Foo.jpg", "Foo/../Bar.jpg", "Foo/.."])(
    "rejects the relative-path filename %j, with or without the File: prefix",
    (filename) => {
      expect(Option.getOrNull(Commons.filePathUrl(filename)), filename).toBeNull();
    },
  );

  it.each(["Foo\uD800Bar.jpg", "File:Foo\uDC00Bar.jpg", "\uD83D.jpg"])(
    "rejects a filename with a lone UTF-16 surrogate (%j)",
    (filename) => {
      expect(Option.getOrNull(Commons.filePathUrl(filename))).toBeNull();
    },
  );

  it("keeps a filename with a valid surrogate pair", () => {
    expect(Option.getOrNull(Commons.filePathUrl("Smile \u{1F600}.jpg"))).toBe(
      "https://commons.wikimedia.org/wiki/Special:FilePath/Smile_%F0%9F%98%80.jpg",
    );
  });

  it("keeps a filename that merely contains dots", () => {
    expect(Option.getOrNull(Commons.filePathUrl("Mr. Smith.jpg"))).toBe(
      "https://commons.wikimedia.org/wiki/Special:FilePath/Mr._Smith.jpg",
    );
    expect(Option.getOrNull(Commons.filePathUrl("..."))).toBe(
      "https://commons.wikimedia.org/wiki/Special:FilePath/...",
    );
  });

  it("rejects blank input", () => {
    expect(Option.getOrNull(Commons.filePathUrl(""))).toBeNull();
    expect(Option.getOrNull(Commons.filePathUrl("   "))).toBeNull();
  });
});

// ── File info (Action API imageinfo) ─────────────────────────────────────

describe("Commons.getFileInfo", () => {
  it.effect("extracts URL, dimensions, MIME, and size", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=imageinfo": {
          status: 200,
          body: {
            query: {
              pages: {
                "555": {
                  pageid: 555,
                  title: "File:Douglas adams portrait.jpg",
                  imageinfo: [
                    {
                      url: "https://upload.wikimedia.org/wikipedia/commons/d/douglas.jpg",
                      descriptionurl:
                        "https://commons.wikimedia.org/wiki/File:Douglas_adams_portrait.jpg",
                      width: 800,
                      height: 600,
                      mime: "image/jpeg",
                      size: 123456,
                    },
                  ],
                },
              },
            },
          },
        },
      });
      const result = yield* Commons.getFileInfo(
        "commons.wikimedia.org",
        "Douglas adams portrait.jpg",
      ).pipe(provideClient);
      expect(result).toEqual(
        Option.some({
          title: "File:Douglas adams portrait.jpg",
          url: Option.some("https://upload.wikimedia.org/wikipedia/commons/d/douglas.jpg"),
          descriptionUrl: Option.some(
            "https://commons.wikimedia.org/wiki/File:Douglas_adams_portrait.jpg",
          ),
          width: Option.some(800),
          height: Option.some(600),
          mime: Option.some("image/jpeg"),
          size: Option.some(123456),
          licence: Option.none(),
        }),
      );
      expect(urls[0]).toContain("titles=File%3ADouglas_adams_portrait.jpg");
    }),
  );

  it.effect("reads the licence and attribution from extmetadata as plain text", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=imageinfo": {
          status: 200,
          body: {
            query: {
              pages: {
                "555": {
                  title: "File:Douglas adams portrait.jpg",
                  imageinfo: [
                    {
                      extmetadata: {
                        LicenseShortName: { value: "CC BY-SA 2.0", source: "commons-desc-page" },
                        LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/2.0" },
                        UsageTerms: { value: "Creative Commons Attribution-Share Alike 2.0" },
                        Artist: {
                          value:
                            '<a href="https://www.flickr.com/people/x">michael&nbsp;hughes</a> &amp; co &#8211; <script>x</script>',
                        },
                        Credit: { value: "<span>Own work</span>" },
                        AttributionRequired: { value: "true" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      });
      const result = yield* Commons.getFileInfo(
        "commons.wikimedia.org",
        "Douglas adams portrait.jpg",
      ).pipe(provideClient);
      expect(Option.flatMap(result, (info) => info.licence)).toEqual(
        Option.some({
          shortName: "CC BY-SA 2.0",
          url: Option.some("https://creativecommons.org/licenses/by-sa/2.0"),
          usageTerms: Option.some("Creative Commons Attribution-Share Alike 2.0"),
          artist: Option.some("michael hughes & co – x"),
          credit: Option.some("Own work"),
          attributionRequired: Option.some(true),
        }),
      );
      expect(urls[0]).toContain("iiprop=url%7Csize%7Cmime%7Cextmetadata");
      expect(urls[0]).toContain("iiextmetadatafilter=LicenseShortName");
    }),
  );

  it.effect("has no licence when the page names none", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=imageinfo": {
          status: 200,
          body: {
            query: {
              pages: {
                "1": {
                  title: "File:A.jpg",
                  imageinfo: [{ extmetadata: { Artist: { value: "Someone" } } }],
                },
              },
            },
          },
        },
      });
      const result = yield* Commons.getFileInfo("commons.wikimedia.org", "A.jpg").pipe(
        provideClient,
      );
      expect(Option.flatMap(result, (info) => info.licence)).toEqual(Option.none());
    }),
  );

  it.effect("drops a non-web licence URL, an unknown flag and a non-string value", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=imageinfo": {
          status: 200,
          body: {
            query: {
              pages: {
                "2": {
                  title: "File:B.jpg",
                  imageinfo: [
                    {
                      extmetadata: {
                        LicenseShortName: { value: "Public domain" },
                        LicenseUrl: { value: "javascript:alert(1)" },
                        AttributionRequired: { value: "maybe" },
                        Artist: { value: 42 },
                        Credit: "not an object",
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      });
      const result = yield* Commons.getFileInfo("commons.wikimedia.org", "B.jpg").pipe(
        provideClient,
      );
      expect(Option.flatMap(result, (info) => info.licence)).toEqual(
        Option.some({
          shortName: "Public domain",
          url: Option.none(),
          usageTerms: Option.none(),
          artist: Option.none(),
          credit: Option.none(),
          attributionRequired: Option.none(),
        }),
      );
    }),
  );

  it.effect("drops a media URL on a host outside the allowed family", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=imageinfo": {
          status: 200,
          body: {
            query: {
              pages: {
                "555": {
                  pageid: 555,
                  title: "File:Example.jpg",
                  imageinfo: [{ url: "https://evil.example.com/steal.jpg" }],
                },
              },
            },
          },
        },
      });
      const result = yield* Commons.getFileInfo("commons.wikimedia.org", "Example.jpg").pipe(
        provideClient,
      );
      expect(Option.flatMap(result, (info) => info.url)).toEqual(Option.none());
      expect(Option.isSome(result)).toBe(true);
    }),
  );

  it.effect("succeeds with None when the file does not exist upstream", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=imageinfo": {
          status: 200,
          body: {
            query: { pages: { "-1": { ns: 6, title: "File:Nonexistent.jpg", missing: "" } } },
          },
        },
      });
      expect(
        yield* Commons.getFileInfo("commons.wikimedia.org", "Nonexistent.jpg").pipe(provideClient),
      ).toEqual(Option.none());
    }),
  );

  it.effect("rejects a blank filename before any request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      assertInstanceOf(
        yield* Effect.flip(Commons.getFileInfo("commons.wikimedia.org", "   ").pipe(provideClient)),
        Core.InvalidRequest,
      );
      expect(urls).toEqual([]);
    }),
  );

  it.effect.each([".", "..", "File:..", "../Foo.jpg"])(
    "rejects the relative-path filename %j before any request",
    (filename) =>
      Effect.gen(function* () {
        const { urls, provideClient } = stubClient({});
        assertInstanceOf(
          yield* Effect.flip(
            Commons.getFileInfo("commons.wikimedia.org", filename).pipe(provideClient),
          ),
          Core.InvalidRequest,
        );
        expect(urls).toEqual([]);
      }),
  );

  it.effect.each(["Foo\uD800Bar.jpg", "File:Foo\uDC00Bar.jpg"])(
    "rejects the lone-surrogate filename %j before any request",
    (filename) =>
      Effect.gen(function* () {
        const { urls, provideClient } = stubClient({});
        assertInstanceOf(
          yield* Effect.flip(
            Commons.getFileInfo("commons.wikimedia.org", filename).pipe(provideClient),
          ),
          Core.InvalidRequest,
        );
        expect(urls).toEqual([]);
      }),
  );
});

// ── Structured data (MediaInfo) ──────────────────────────────────────────

/** A depicts (P180) statement whose value is `qid`. */
const depicts = (qid: string) => ({
  mainsnak: {
    snaktype: "value",
    property: "P180",
    datatype: "wikibase-item",
    datavalue: { type: "wikibase-entityid", value: { "entity-type": "item", id: qid } },
  },
  type: "statement",
  rank: "normal",
});

/**
 * Commons as a route function: `File:Missing.jpg` does not exist,
 * `File:Bare.jpg` (page 2) has no structured data, and every other file
 * `File:N.jpg` is page `N + 100` with an English caption and a depicts
 * statement.
 */
const commonsRoutes = (request: Request): Core.WikimediaTestResponse => {
  const params = new URL(request.url).searchParams;
  if (params.get("action") === "query") {
    const asked = (params.get("titles") ?? "").split("|");
    const normalized = asked
      .filter((title) => title.includes("_"))
      .map((from) => ({ from, to: from.replaceAll("_", " ") }));
    const titles = asked.map((title) => title.replaceAll("_", " "));
    return {
      body: {
        query: {
          normalized,
          pages: Record.fromEntries(
            titles.map((title, index) => {
              if (title === "File:Missing.jpg") return [`-${index + 1}`, { title, missing: "" }];
              const pageid = title.startsWith("File:Bare") ? 2 : Number(title.slice(5, -4)) + 100;
              return [String(pageid), { pageid, title }];
            }),
          ),
        },
      },
    };
  }
  const ids = (params.get("ids") ?? "").split("|");
  return {
    body: {
      entities: Record.fromEntries(
        ids.map((id) =>
          id === "M2"
            ? [id, { id, missing: "" }]
            : [
                id,
                {
                  type: "mediainfo",
                  id,
                  labels: { en: { language: "en", value: `Caption of ${id}` } },
                  statements: { P180: [depicts("Q42")] },
                },
              ],
        ),
      ),
    },
  };
};

describe("Commons.getStructuredData", () => {
  it.effect("reads a file's captions and a depicts statement", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient(commonsRoutes);
      const info = yield* Commons.getStructuredData("File:7.jpg").pipe(provideClient);
      assert(Option.isSome(info));
      expect(info.value.id).toBe("M107");
      expect(info.value.captions).toEqual({ en: "Caption of M107" });
      const [statement] = info.value.statements["P180"] ?? [];
      expect(statement?.mainsnak).toMatchObject({
        property: "P180",
        value: { id: "Q42" },
      });
    }),
  );

  it.effect(
    "is Some and empty for a file without structured data, and None for a missing file",
    () =>
      Effect.gen(function* () {
        const { provideClient } = stubClient(commonsRoutes);
        const [bare, missing] = yield* Effect.all(
          [Commons.getStructuredData("Bare.jpg"), Commons.getStructuredData("Missing.jpg")],
          { concurrency: 1 },
        ).pipe(provideClient);
        expect(bare).toEqual(Option.some({ id: "M2", captions: {}, statements: {} }));
        expect(missing).toEqual(Option.none());
      }),
  );

  it.effect("keys a file by the filename given when Commons normalises its title", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient(commonsRoutes);
      const found = yield* Commons.getStructuredDataMany(["Bare_file.jpg", "9.jpg"]).pipe(
        provideClient,
      );
      expect(Record.keys(found)).toEqual(expect.arrayContaining(["9.jpg", "Bare_file.jpg"]));
      expect(Record.keys(found)).toHaveLength(2);
      expect(found["Bare_file.jpg"]?.id).toBe("M2");
    }),
  );

  it.effect("looks up 120 files with 3 wbgetentities requests, keyed by the filenames given", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(commonsRoutes);
      const filenames = Array.from({ length: 120 }, (_, index) => `${index + 1}.jpg`);
      const found = yield* Commons.getStructuredDataMany(filenames).pipe(provideClient);
      expect(Record.keys(found)).toHaveLength(120);
      expect(found["120.jpg"]?.id).toBe("M220");
      expect(urls.filter((url) => url.includes("action=wbgetentities"))).toHaveLength(3);
    }),
  );
});
