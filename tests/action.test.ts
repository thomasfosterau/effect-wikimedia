import { nth } from "./helpers/narrow.ts";
/**
 * Unit tests for the Action surface (`src/action.ts`): wikitext fetch, page
 * metadata, search, and `parse` (sections/links/categories/templates). The
 * network is stubbed with `Core.WikimediaClient.layerTest` — no live network anywhere
 * in this suite.
 *
 * @module tests/action
 */

import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as String from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { Action, Core, Wikitext } from "../src/index.ts";
import { stubClient } from "./helpers/client.ts";

describe("Action.getWikitext", () => {
  it.effect("extracts the main slot's wikitext, revision id, and timestamp", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "action=query": {
          status: 200,
          body: {
            query: {
              pages: {
                "42": {
                  pageid: 42,
                  title: "Douglas Adams",
                  revisions: [
                    {
                      revid: 987654,
                      timestamp: "2024-01-01T00:00:00Z",
                      slots: {
                        main: {
                          contentmodel: "wikitext",
                          "*": "'''Douglas Adams''' was a writer.",
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      });
      const result = yield* Action.getWikitext("en.wikipedia.org", "Douglas Adams").pipe(
        provideClient,
      );
      expect(result).toEqual(
        Option.some({
          pageId: Option.some(42),
          title: "Douglas Adams",
          revisionId: Option.some(987654),
          timestamp: Option.some("2024-01-01T00:00:00Z"),
          wikitext: "'''Douglas Adams''' was a writer.",
        }),
      );
      expect(urls[0]).toContain("action=query");
      expect(urls[0]).toContain("rvslots=main");
      expect(urls[0]).toContain("titles=Douglas_Adams");
    }),
  );

  it.effect("returns None for a missing page", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=query": {
          status: 200,
          body: { query: { pages: { "-1": { ns: 0, title: "Nonexistent", missing: "" } } } },
        },
      });
      const result = yield* Action.getWikitext("en.wikipedia.org", "Nonexistent").pipe(
        provideClient,
      );
      expect(result).toEqual(Option.none());
    }),
  );

  it.effect("rejects a blank title before any request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      assertInstanceOf(
        yield* Effect.flip(Action.getWikitext("en.wikipedia.org", "   ").pipe(provideClient)),
        Core.InvalidRequest,
      );
      expect(urls).toEqual([]);
    }),
  );

  it.effect.each([".", "..", "../Foo", "Foo/.."])(
    "rejects the relative-path title %j before any request",
    (title) =>
      Effect.gen(function* () {
        const { urls, provideClient } = stubClient({});
        assertInstanceOf(
          yield* Effect.flip(Action.getWikitext("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        expect(urls).toEqual([]);
      }),
  );

  // Unrejected, `URLSearchParams` replaces the surrogate with U+FFFD and the
  // request asks for a different title.
  it.effect.each(["Foo\uD800Bar", "Foo\uDC00Bar"])(
    "rejects the lone-surrogate title %j before any request, from every title-taking function",
    (title) =>
      Effect.gen(function* () {
        const { urls, provideClient } = stubClient({});
        assertInstanceOf(
          yield* Effect.flip(Action.getWikitext("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        assertInstanceOf(
          yield* Effect.flip(Action.getPageMetadata("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        assertInstanceOf(
          yield* Effect.flip(Action.parsePage("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        expect(urls).toEqual([]);
      }),
  );

  // MediaWiki's default `$wgLegalTitleChars` never allows these.
  it.effect.each(["Foo<Bar", "Foo>Bar", "Foo[Bar", "Foo]Bar", "Foo{Bar", "Foo}Bar"])(
    "rejects the illegal-character title %j before any request, from every title-taking function",
    (title) =>
      Effect.gen(function* () {
        const { urls, provideClient } = stubClient({});
        assertInstanceOf(
          yield* Effect.flip(Action.getWikitext("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        assertInstanceOf(
          yield* Effect.flip(Action.getPageMetadata("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        assertInstanceOf(
          yield* Effect.flip(Action.parsePage("en.wikipedia.org", title).pipe(provideClient)),
          Core.InvalidRequest,
        );
        expect(urls).toEqual([]);
      }),
  );

  it.effect("reaches a sister-project host such as Wiktionary", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "action=query": {
          status: 200,
          body: {
            query: {
              pages: {
                "7": {
                  pageid: 7,
                  title: "cat",
                  revisions: [
                    {
                      revid: 123,
                      timestamp: "2024-01-01T00:00:00Z",
                      slots: { main: { contentmodel: "wikitext", "*": "==English==" } },
                    },
                  ],
                },
              },
            },
          },
        },
      });
      const result = yield* Action.getWikitext("en.wiktionary.org", "cat").pipe(provideClient);
      expect(Option.map(result, (page) => page.wikitext)).toEqual(Option.some("==English=="));
      expect(urls[0]).toMatch(/^https:\/\/en\.wiktionary\.org\/w\/api\.php\?/);
    }),
  );

  it.effect("rejects an invalid host before any request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      assertInstanceOf(
        yield* Effect.flip(
          Action.getWikitext("evil.example.com", "Douglas Adams").pipe(provideClient),
        ),
        Core.InvalidRequest,
      );
      expect(urls).toEqual([]);
    }),
  );
});

describe("Action.getPageMetadata", () => {
  it.effect("extracts identity and bookkeeping fields", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=info": {
          status: 200,
          body: {
            query: {
              pages: {
                "42": {
                  pageid: 42,
                  title: "Douglas Adams",
                  contentmodel: "wikitext",
                  pagelanguage: "en",
                  touched: "2024-01-01T00:00:00Z",
                  lastrevid: 987654,
                  length: 54321,
                  fullurl: "https://en.wikipedia.org/wiki/Douglas_Adams",
                },
              },
            },
          },
        },
      });
      const result = yield* Action.getPageMetadata("en.wikipedia.org", "Douglas Adams").pipe(
        provideClient,
      );
      expect(result).toEqual(
        Option.some({
          pageId: Option.some(42),
          title: "Douglas Adams",
          contentModel: Option.some("wikitext"),
          language: Option.some("en"),
          touched: Option.some("2024-01-01T00:00:00Z"),
          lastRevisionId: Option.some(987654),
          length: Option.some(54321),
          fullUrl: Option.some("https://en.wikipedia.org/wiki/Douglas_Adams"),
        }),
      );
    }),
  );

  it.effect("drops a non-https fullurl rather than trusting it", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=info": {
          status: 200,
          body: {
            query: { pages: { "42": { pageid: 42, title: "X", fullurl: "javascript:alert(1)" } } },
          },
        },
      });
      const result = yield* Action.getPageMetadata("en.wikipedia.org", "X").pipe(provideClient);
      expect(Option.flatMap(result, (page) => page.fullUrl)).toEqual(Option.none());
      expect(Option.isSome(result)).toBe(true);
    }),
  );

  it.effect("returns None for a missing page", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=info": { status: 200, body: { query: { pages: { "-1": { missing: "" } } } } },
      });
      expect(
        yield* Action.getPageMetadata("en.wikipedia.org", "Nonexistent").pipe(provideClient),
      ).toEqual(Option.none());
    }),
  );

  // MediaWiki's `ApiQuery` writes an invalid title as `{ title, invalidreason,
  // invalid }` and an existing special page as `{ ns, title, special }`, with
  // no `missing` flag on either (`formatversion=1`, the default this client
  // requests, sends each flag as `""`).
  it.effect("returns None for a title the API reports as invalid", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=info": {
          status: 200,
          body: {
            query: {
              pages: {
                "-1": {
                  title: "Talk:../Foo",
                  invalidreason:
                    "Title has relative path. Relative page titles (./, ../) are invalid, because they will often be unreachable when handled by user's browser.",
                  invalid: "",
                },
              },
            },
          },
        },
      });
      expect(
        yield* Action.getPageMetadata("en.wikipedia.org", "Talk:../Foo").pipe(provideClient),
      ).toEqual(Option.none());
      expect(urls).toHaveLength(1);
    }),
  );

  it.effect("fails RequestFailed with the code when the API rejects a parameter", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=query": {
          body: { error: { code: "badvalue", info: 'Unrecognized value for parameter "inprop".' } },
        },
      });
      const error = yield* Effect.flip(
        Action.getPageMetadata("en.wikipedia.org", "Douglas Adams").pipe(provideClient),
      );
      assertInstanceOf(error, Core.RequestFailed);
      assertInstanceOf(error.reason, Core.ApiErrorFailure);
      expect(error.reason.code).toBe("badvalue");
      expect(error.reason.info).toEqual(Option.some('Unrecognized value for parameter "inprop".'));
    }),
  );

  it.effect("fails rather than reading an access error as a missing page", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=query": {
          body: { error: { code: "readapidenied", info: "You need read permission." } },
        },
      });
      const error = yield* Effect.flip(
        Action.getWikitext("en.wikipedia.org", "Douglas Adams").pipe(provideClient),
      );
      assertInstanceOf(error, Core.RequestFailed);
      assertInstanceOf(error.reason, Core.ApiErrorFailure);
      expect(error.reason.code).toBe("readapidenied");
    }),
  );

  it.effect("returns None for an existing special page", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "prop=info": {
          status: 200,
          body: { query: { pages: { "-1": { ns: -1, title: "Special:Random", special: "" } } } },
        },
      });
      expect(
        yield* Action.getPageMetadata("en.wikipedia.org", "Special:Random").pipe(provideClient),
      ).toEqual(Option.none());
    }),
  );
});

describe("Action.search", () => {
  it.effect("parses hits and collapses the result to the requested limit", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "list=search": {
          status: 200,
          body: {
            query: {
              search: [
                {
                  pageid: 42,
                  title: "Douglas Adams",
                  snippet: "<span>Douglas</span> Adams",
                  wordcount: 3000,
                },
              ],
            },
          },
        },
      });
      const result = yield* Action.search("en.wikipedia.org", "Douglas Adams", { limit: 5 }).pipe(
        provideClient,
      );
      expect(result).toEqual([
        {
          pageId: Option.some(42),
          title: "Douglas Adams",
          snippet: Option.some("<span>Douglas</span> Adams"),
          wordCount: Option.some(3000),
        },
      ]);
      expect(urls[0]).toContain("srlimit=5");
    }),
  );

  it.effect("returns an empty list when there are no matches (not an error)", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "list=search": { status: 200, body: { query: { search: [] } } },
      });
      expect(yield* Action.search("en.wikipedia.org", "zzz").pipe(provideClient)).toEqual([]);
    }),
  );

  it.effect("rejects a blank query before any request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      assertInstanceOf(
        yield* Effect.flip(Action.search("en.wikipedia.org", "   ").pipe(provideClient)),
        Core.InvalidRequest,
      );
      expect(urls).toEqual([]);
    }),
  );
});

describe("Action.parsePage", () => {
  it.effect("extracts sections, links, categories, and templates", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=parse": {
          status: 200,
          body: {
            parse: {
              title: "Douglas Adams",
              pageid: 42,
              tocdata: {
                sections: [{ tocLevel: 1, hLevel: 2, line: "Life", anchor: "Life" }],
                extensionData: [],
              },
              links: [{ ns: 0, "*": "The Hitchhiker's Guide to the Galaxy" }],
              categories: [{ sortkey: "", "*": "English novelists" }],
              templates: [{ ns: 10, "*": "Infobox writer" }],
            },
          },
        },
      });
      const result = yield* Action.parsePage("en.wikipedia.org", "Douglas Adams").pipe(
        provideClient,
      );
      expect(result).toEqual(
        Option.some({
          pageId: Option.some(42),
          title: "Douglas Adams",
          sections: [{ level: Option.some(2), title: "Life", anchor: Option.some("Life") }],
          links: ["The Hitchhiker's Guide to the Galaxy"],
          categories: ["English novelists"],
          templates: ["Infobox writer"],
        }),
      );
    }),
  );

  // Hand-derived from MediaWiki's ApiParse (`prop=tocdata`, which writes
  // `jsonCodec->toJsonArray(TOCData)`) and Parsoid's
  // `SectionMetadata::toJsonArray()`, which omits a field at its default and
  // `linkAnchor` when it equals `anchor`. No live network.
  it.effect("reads the tocdata table of contents and requests it rather than sections", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "action=parse": {
          status: 200,
          body: {
            parse: {
              title: "Douglas Adams",
              pageid: 8091,
              tocdata: {
                sections: [
                  {
                    tocLevel: 1,
                    hLevel: 2,
                    line: "Early life",
                    number: "1",
                    index: "1",
                    fromTitle: "Douglas_Adams",
                    codepointOffset: 3054,
                    anchor: "Early_life",
                  },
                  {
                    tocLevel: 2,
                    hLevel: 3,
                    line: "<i>The Hitchhiker's Guide</i> & radio",
                    number: "1.1",
                    index: "2",
                    fromTitle: "Douglas_Adams",
                    codepointOffset: 5120,
                    anchor: "The_Hitchhiker's_Guide_&_radio",
                    linkAnchor: "The_Hitchhiker's_Guide_&amp;_radio",
                  },
                  { tocLevel: 1, hLevel: 2, number: "2", index: "3", anchor: "Empty" },
                ],
                extensionData: [],
              },
              showtoc: true,
            },
          },
        },
      });
      const result = yield* Action.parsePage("en.wikipedia.org", "Douglas Adams").pipe(
        provideClient,
      );
      expect(Option.map(result, (page) => page.sections)).toEqual(
        Option.some([
          { level: Option.some(2), title: "Early life", anchor: Option.some("Early_life") },
          {
            level: Option.some(3),
            title: "<i>The Hitchhiker's Guide</i> & radio",
            anchor: Option.some("The_Hitchhiker's_Guide_&_radio"),
          },
        ]),
      );
      const prop = new URL(urls[0] ?? "").searchParams.get("prop");
      expect(prop?.split("|")).toEqual(["tocdata", "links", "categories", "templates"]);
    }),
  );

  it.effect("returns None when the endpoint has no parse result", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=parse": { status: 200, body: { error: { code: "missingtitle" } } },
      });
      expect(
        yield* Action.parsePage("en.wikipedia.org", "Nonexistent").pipe(provideClient),
      ).toEqual(Option.none());
    }),
  );

  it.effect("returns None for a title the endpoint rejects as invalid", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=parse": { body: { error: { code: "invalidtitle", info: 'Bad title "<".' } } },
      });
      expect(
        yield* Action.parsePage("en.wikipedia.org", "Talk:../Foo").pipe(provideClient),
      ).toEqual(Option.none());
    }),
  );

  it.effect("fails RateLimited on a ratelimited error once retries are exhausted", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "action=parse": {
          body: { error: { code: "ratelimited", info: "You've exceeded your rate limit." } },
          headers: { "retry-after": "0" },
        },
      });
      const error = yield* Effect.flip(
        Action.parsePage("en.wikipedia.org", "Douglas Adams", {
          maxRetries: 1,
          maxDelaySeconds: 0,
        }).pipe(provideClient),
      );
      assertInstanceOf(error, Core.RateLimited);
      expect(urls).toHaveLength(2);
    }),
  );

  it.effect("fails RequestFailed with the code on a server-side exception", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "action=parse": {
          body: {
            error: {
              code: "internal_api_error_DBQueryError",
              info: "[abc123] Caught exception of type Wikimedia\\Rdbms\\DBQueryError",
            },
          },
        },
      });
      const error = yield* Effect.flip(
        Action.parsePage("en.wikipedia.org", "Douglas Adams").pipe(provideClient),
      );
      assertInstanceOf(error, Core.RequestFailed);
      assertInstanceOf(error.reason, Core.ApiErrorFailure);
      expect(error.reason.code).toBe("internal_api_error_DBQueryError");
    }),
  );
});

describe("Action.getRedirectAliases", () => {
  // The `formatversion=1` shape dewiki's siteinfo answers with, cut down.
  const dewikiMagicWords = {
    query: {
      magicwords: [
        {
          name: "notoc",
          aliases: ["__KEIN_INHALTSVERZEICHNIS__", "__NOTOC__"],
          "case-sensitive": "",
        },
        { name: "redirect", aliases: ["#WEITERLEITUNG", "#REDIRECT"] },
      ],
    },
  };

  it.effect("collects the redirect magic word's spellings and asks only for magicwords", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "meta=siteinfo": { status: 200, body: dewikiMagicWords },
      });
      const aliases = yield* Action.getRedirectAliases("de.wikipedia.org").pipe(provideClient);
      expect(aliases).toEqual(["#WEITERLEITUNG", "#REDIRECT"]);
      const url = new URL(nth(urls, 0));
      expect(url.host).toBe("de.wikipedia.org");
      expect(url.searchParams.get("meta")).toBe("siteinfo");
      expect(url.searchParams.get("siprop")).toBe("magicwords");
    }),
  );

  it.effect("feeds Wikitext.redirectTarget so a localised redirect is recognised", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "meta=siteinfo": { status: 200, body: dewikiMagicWords },
      });
      const aliases = yield* Action.getRedirectAliases("de.wikipedia.org").pipe(provideClient);
      const doc = Wikitext.parse("#weiterleitung [[Berlin]]");
      expect(Wikitext.redirectTarget(doc)).toEqual(Option.none());
      expect(Wikitext.redirectTarget(doc, { aliases })).toEqual(Option.some("Berlin"));
    }),
  );

  it.effect("drops unusable values and returns nothing without a redirect entry", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "meta=siteinfo": {
          status: 200,
          body: {
            query: {
              magicwords: [
                {
                  name: "redirect",
                  aliases: ["  ", 7, " #UMLEITUNG ", "#UMLEITUNG", "#".repeat(256)],
                },
                { name: "redirect" },
              ],
            },
          },
        },
      });
      expect(yield* Action.getRedirectAliases("de.wikipedia.org").pipe(provideClient)).toEqual([
        "#UMLEITUNG",
      ]);
      expect(Action.normaliseRedirectAliases({})).toEqual([]);
      expect(
        Action.normaliseRedirectAliases({
          query: { magicwords: [{ name: "notoc", aliases: ["x"] }] },
        }),
      ).toEqual([]);
    }),
  );

  it("caps the list at MAX_REDIRECT_ALIASES", () => {
    const aliases = Array.makeBy(Action.MAX_REDIRECT_ALIASES + 10, (index) => `#R${index}`);
    expect(
      Action.normaliseRedirectAliases({ query: { magicwords: [{ name: "redirect", aliases }] } }),
    ).toHaveLength(Action.MAX_REDIRECT_ALIASES);
  });

  it.effect("fails with RequestFailed when the magic-word list is not an array", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "meta=siteinfo": { status: 200, body: { query: { magicwords: { redirect: "#R" } } } },
      });
      assertInstanceOf(
        yield* Effect.flip(Action.getRedirectAliases("de.wikipedia.org").pipe(provideClient)),
        Core.RequestFailed,
      );
    }),
  );

  it.effect("fails with InvalidRequest for a host outside the allowed set", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      assertInstanceOf(
        yield* Effect.flip(Action.getRedirectAliases("evil.example.com").pipe(provideClient)),
        Core.InvalidRequest,
      );
      expect(urls).toEqual([]);
    }),
  );
});

describe("Action.getHiddenLinkPrefixes", () => {
  // The `formatversion=1` shape dewiki's siteinfo answers with, cut down.
  const dewikiSiteinfo = {
    query: {
      namespaces: {
        "0": { id: 0, case: "first-letter", "*": "" },
        "2": { id: 2, case: "first-letter", canonical: "User", "*": "Benutzer" },
        "6": { id: 6, case: "first-letter", canonical: "File", "*": "Datei" },
        "14": { id: 14, case: "first-letter", canonical: "Category", "*": "Kategorie" },
      },
      namespacealiases: [
        { id: 6, "*": "Bild" },
        { id: 6, "*": "Image" },
        { id: 2, "*": "Benutzerin" },
      ],
      interwikimap: [
        { prefix: "de", local: "", language: "Deutsch", localinterwiki: "", url: "x" },
        { prefix: "fr", local: "", language: "français", url: "x" },
        { prefix: "ar", local: "", language: "العربية", url: "x" },
        { prefix: "simple", local: "", language: "Simple English", url: "x" },
        { prefix: "wikt", local: "", url: "x" },
        { prefix: "commons", local: "", url: "x" },
        { prefix: "extra", extralanglink: "", url: "x" },
      ],
    },
  };

  it.effect(
    "collects the File and Category names, their aliases and the interlanguage prefixes",
    () =>
      Effect.gen(function* () {
        const { urls, provideClient } = stubClient({
          "meta=siteinfo": { status: 200, body: dewikiSiteinfo },
        });
        const prefixes =
          yield* Action.getHiddenLinkPrefixes("de.wikipedia.org").pipe(provideClient);
        expect(prefixes).toEqual([
          "File",
          "Datei",
          "Category",
          "Kategorie",
          "Bild",
          "Image",
          "fr",
          "ar",
          "simple",
          "extra",
        ]);
        const url = new URL(nth(urls, 0));
        expect(url.host).toBe("de.wikipedia.org");
        expect(url.searchParams.get("siprop")).toBe("namespaces|namespacealiases|interwikimap");
      }),
  );

  it.effect("feeds Wikitext.stripToText so localised file, category and language links drop", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "meta=siteinfo": { status: 200, body: dewikiSiteinfo },
      });
      const hiddenLinkPrefixes =
        yield* Action.getHiddenLinkPrefixes("de.wikipedia.org").pipe(provideClient);
      const doc = Wikitext.parse(
        "Berlin[[Datei:B.jpg|mini|Brandenburger Tor]] ist eine [[Stadt]].[[Kategorie:Ort]][[fr:Berlin]]",
      );
      expect(Wikitext.stripToText(doc, { hiddenLinkPrefixes })).toBe("Berlin ist eine Stadt.");
    }),
  );

  it.effect("drops unusable values and returns nothing for an error response", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({
        "meta=siteinfo": {
          status: 200,
          body: {
            query: {
              namespaces: { "6": { id: 6, canonical: 6, "*": "  " } },
              namespacealiases: [{ id: 14, "*": "Bad:Alias" }, { id: 14 }, { id: 14, "*": "Kat" }],
              interwikimap: [{ prefix: "x|y", language: "Bad" }, { language: "No prefix" }],
            },
          },
        },
      });
      expect(yield* Action.getHiddenLinkPrefixes("de.wikipedia.org").pipe(provideClient)).toEqual([
        "Kat",
      ]);
      expect(Action.normaliseHiddenLinkPrefixes({})).toEqual([]);
    }),
  );

  it("caps the list at MAX_HIDDEN_LINK_PREFIXES", () => {
    const interwikimap = Array.makeBy(Action.MAX_HIDDEN_LINK_PREFIXES + 10, (index) => ({
      prefix: `l${index}`,
      language: "L",
    }));
    expect(Action.normaliseHiddenLinkPrefixes({ query: { interwikimap } })).toHaveLength(
      Action.MAX_HIDDEN_LINK_PREFIXES,
    );
  });

  it.effect("fails with InvalidRequest for a host outside the allowed set", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({});
      assertInstanceOf(
        yield* Effect.flip(Action.getHiddenLinkPrefixes("evil.example.com").pipe(provideClient)),
        Core.InvalidRequest,
      );
      expect(urls).toEqual([]);
    }),
  );
});

describe("Action.getSiteTextConfig", () => {
  // A cut-down dewiki siteinfo answer to all four `siprop`s at once.
  const dewiki = {
    query: {
      namespaces: {
        "6": { id: 6, canonical: "File", "*": "Datei" },
        "14": { id: 14, canonical: "Category", "*": "Kategorie" },
      },
      namespacealiases: [{ id: 6, "*": "Bild" }],
      interwikimap: [{ prefix: "fr", language: "français" }, { prefix: "wikt" }],
      magicwords: [{ name: "redirect", aliases: ["#WEITERLEITUNG", "#REDIRECT"] }],
    },
  };

  it.effect("gets both values in one request, as the two single calls normalise them", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "meta=siteinfo": { status: 200, body: dewiki },
      });
      const config = yield* Action.getSiteTextConfig("de.wikipedia.org").pipe(provideClient);
      expect(config).toEqual({
        hiddenLinkPrefixes: ["File", "Datei", "Category", "Kategorie", "Bild", "fr"],
        redirectAliases: ["#WEITERLEITUNG", "#REDIRECT"],
      });
      expect(config.hiddenLinkPrefixes).toEqual(Action.normaliseHiddenLinkPrefixes(dewiki));
      expect(config.redirectAliases).toEqual(Action.normaliseRedirectAliases(dewiki));
      expect(urls).toHaveLength(1);
      expect(new URL(urls[0] ?? "").searchParams.get("siprop")).toBe(
        "namespaces|namespacealiases|interwikimap|magicwords",
      );
    }),
  );

  it.effect("feeds both Wikitext queries", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({ "meta=siteinfo": { status: 200, body: dewiki } });
      const { hiddenLinkPrefixes, redirectAliases } =
        yield* Action.getSiteTextConfig("de.wikipedia.org").pipe(provideClient);
      const doc = Wikitext.parse("#weiterleitung [[Berlin]] [[Datei:x.jpg|thumb|Bild]]");
      expect(Wikitext.redirectTarget(doc, { aliases: redirectAliases })).toEqual(
        Option.some("Berlin"),
      );
      expect(Wikitext.stripToText(doc, { hiddenLinkPrefixes })).not.toContain("Bild");
    }),
  );

  it.effect(
    "gives empty lists for an empty query, and fails RequestFailed on a malformed one",
    () =>
      Effect.gen(function* () {
        expect(Action.normaliseSiteTextConfig({})).toEqual({
          hiddenLinkPrefixes: [],
          redirectAliases: [],
        });
        const { provideClient } = stubClient({
          "meta=siteinfo": { status: 200, body: { query: { magicwords: { redirect: "#R" } } } },
        });
        assertInstanceOf(
          yield* Effect.flip(Action.getSiteTextConfig("de.wikipedia.org").pipe(provideClient)),
          Core.RequestFailed,
        );
      }),
  );
});

describe("Action.SiteTextConfigCache", () => {
  const dewiki = {
    query: {
      namespaces: { "6": { id: 6, canonical: "File", "*": "Datei" } },
      magicwords: [{ name: "redirect", aliases: ["#WEITERLEITUNG", "#REDIRECT"] }],
    },
  };

  /** A stub client answering each request with the next of `statuses` (the last repeats), recording URLs. */
  const countingFetch = (...statuses: readonly number[]) => {
    const { urls, provideClient } = stubClient({
      "": statuses.map((status) => ({ status, body: status === 200 ? dewiki : {} })),
    });
    return {
      urls,
      provide: <A, E, R>(
        use: (settings: Action.SiteTextConfigCache["Service"]) => Effect.Effect<A, E, R>,
      ) =>
        Action.makeSiteTextConfigCache({ timeToLive: "1 hour" }).pipe(
          Effect.flatMap(use),
          provideClient,
        ),
    };
  };

  it.effect("sends one request for repeated lookups of a host, whichever value is asked for", () =>
    Effect.gen(function* () {
      const { urls, provide } = countingFetch(200);
      const [config, prefixes, aliases] = yield* provide(
        Effect.fnUntraced(function* (settings) {
          return [
            yield* settings.getSiteTextConfig("de.wikipedia.org"),
            yield* settings.getHiddenLinkPrefixes("DE.wikipedia.org"),
            yield* settings.getRedirectAliases("de.wikipedia.org"),
          ] as const;
        }),
      );
      expect(config).toEqual(Action.normaliseSiteTextConfig(dewiki));
      expect(prefixes).toEqual(["File", "Datei"]);
      expect(aliases).toEqual(["#WEITERLEITUNG", "#REDIRECT"]);
      expect(urls).toHaveLength(1);
      expect(new URL(urls[0] ?? "").searchParams.get("siprop")).toBe(
        "namespaces|namespacealiases|interwikimap|magicwords",
      );
    }),
  );

  it.effect("shares one request between concurrent lookups, and keeps hosts apart", () =>
    Effect.gen(function* () {
      const { urls, provide } = countingFetch(200);
      const results = yield* provide(
        Effect.fnUntraced(function* (settings) {
          return yield* Effect.all(
            [
              ...Array.replicate(settings.getHiddenLinkPrefixes("de.wikipedia.org"), 5),
              settings.getHiddenLinkPrefixes("fr.wikipedia.org"),
            ],
            { concurrency: "unbounded" },
          );
        }),
      );
      expect(results).toHaveLength(6);
      expect(
        Array.sort(
          urls.map((url) => new URL(url).host),
          String.Order,
        ),
      ).toEqual(["de.wikipedia.org", "fr.wikipedia.org"]);
    }),
  );

  it.effect("does not keep a failure, so the next lookup tries again", () =>
    Effect.gen(function* () {
      const { urls, provide } = countingFetch(500, 200);
      const [first, second] = yield* provide(
        Effect.fnUntraced(function* (settings) {
          return [
            yield* Effect.flip(settings.getRedirectAliases("de.wikipedia.org")),
            yield* settings.getRedirectAliases("de.wikipedia.org"),
          ] as const;
        }),
      );
      assertInstanceOf(first, Core.RequestFailed);
      expect(second).toEqual(["#WEITERLEITUNG", "#REDIRECT"]);
      expect(urls).toHaveLength(2);
    }),
  );

  it.effect("fetches again once the entry outlives its time to live", () =>
    Effect.gen(function* () {
      const { urls, provide } = countingFetch(200);
      yield* provide(
        Effect.fnUntraced(function* (settings) {
          yield* settings.getSiteTextConfig("de.wikipedia.org");
          yield* TestClock.adjust("59 minutes");
          yield* settings.getSiteTextConfig("de.wikipedia.org");
          expect(urls).toHaveLength(1);
          yield* TestClock.adjust("2 minutes");
          yield* settings.getSiteTextConfig("de.wikipedia.org");
        }),
      );
      expect(urls).toHaveLength(2);
    }),
  );

  it.effect("fails with InvalidRequest for a host outside the allowed set, sending nothing", () =>
    Effect.gen(function* () {
      const { urls, provide } = countingFetch(200);
      const error = yield* provide(
        Effect.fnUntraced(function* (settings) {
          return yield* Effect.flip(settings.getSiteTextConfig("evil.example.com"));
        }),
      );
      assertInstanceOf(error, Core.InvalidRequest);
      expect(urls).toEqual([]);
    }),
  );
});

/** An `ArticleResponse` with one page titled `X` carrying `fields`. */
const page = (fields: {
  readonly missing?: string;
  readonly pageid?: number;
  readonly pageprops?: { readonly wikibase_item: string };
  readonly extract?: string;
}) => ({ query: { pages: { "1": { title: "X", ...fields } } } });

describe("Action.getWikibaseItem", () => {
  it.effect("follows a redirect and returns the target page's item", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=pageprops": {
          status: 200,
          body: {
            query: {
              redirects: [{ from: "UK", to: "United Kingdom" }],
              pages: {
                "31717": {
                  pageid: 31717,
                  title: "United Kingdom",
                  pageprops: { wikibase_item: "q145" },
                },
              },
            },
          },
        },
      });
      const link = yield* Action.getWikibaseItem("en.wikipedia.org", "UK").pipe(provideClient);
      expect(link).toEqual(
        Option.some({ pageId: Option.some(31717), title: "United Kingdom", itemId: "Q145" }),
      );
      expect(urls[0]).toContain("redirects=1");
    }),
  );

  it("is None for a missing page, a page with no item, or a malformed item id", () => {
    expect(Action.normaliseWikibaseItem(page({ missing: "" }), "X")).toEqual(Option.none());
    expect(Action.normaliseWikibaseItem(page({ pageid: 1 }), "X")).toEqual(Option.none());
    expect(
      Action.normaliseWikibaseItem(page({ pageprops: { wikibase_item: "Q1|Q2" } }), "X"),
    ).toEqual(Option.none());
  });
});

/** The titles a request asked for, as sent. */
const requestedTitles = (url: string) => (new URL(url).searchParams.get("titles") ?? "").split("|");

/** The fields a stubbed article page carries besides its id and title. */
interface PageFields {
  readonly extract?: string;
}

/**
 * An article response for `titles` (as sent): each normalised to spaces and
 * answered with a page carrying `fields(title)`, and `continued` when the
 * response was cut short.
 */
const articlesBody = (
  titles: readonly string[],
  fields: (title: string) => PageFields,
  continued = false,
) => ({
  ...(continued && { continue: { excontinue: 1, continue: "||" } }),
  query: {
    normalized: titles
      .filter((title) => title.includes("_"))
      .map((title) => ({ from: title, to: String.replaceAll("_", " ")(title) })),
    pages: Record.fromEntries(
      Array.map(titles, (sent, index) => {
        const title = String.replaceAll("_", " ")(sent);
        return [
          globalThis.String(index + 1),
          { pageid: index + 1, title, ...fields(title) },
        ] as const;
      }),
    ),
  },
});

describe("Action.getWikibaseItem, concurrently", () => {
  it.effect("sends one request and maps each title to its own page", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=pageprops": {
          body: {
            query: {
              normalized: [
                { from: "foo", to: "Foo" },
                { from: "Douglas_Adams", to: "Douglas Adams" },
              ],
              redirects: [{ from: "UK", to: "United Kingdom" }],
              pages: {
                "-1": { ns: 0, title: "Nowhere", missing: "" },
                "8091": {
                  pageid: 8091,
                  title: "Douglas Adams",
                  pageprops: { wikibase_item: "Q42" },
                },
                "31717": {
                  pageid: 31717,
                  title: "United Kingdom",
                  pageprops: { wikibase_item: "Q145" },
                },
                "5": { pageid: 5, title: "Foo" },
              },
            },
          },
        },
      });
      const links = yield* Effect.forEach(
        ["foo", "UK", "Nowhere", "Douglas Adams", "UK"],
        (title) => Action.getWikibaseItem("en.wikipedia.org", title),
        { concurrency: "unbounded" },
      ).pipe(provideClient);

      const uk = Option.some({
        pageId: Option.some(31717),
        title: "United Kingdom",
        itemId: "Q145",
      });
      expect(links).toEqual([
        Option.none(),
        uk,
        Option.none(),
        Option.some({ pageId: Option.some(8091), title: "Douglas Adams", itemId: "Q42" }),
        uk,
      ]);
      expect(urls).toHaveLength(1);
      expect(requestedTitles(urls[0] ?? "")).toEqual(["foo", "UK", "Nowhere", "Douglas_Adams"]);
    }),
  );
});

describe("Action.getLeadExtract, concurrently", () => {
  it.effect("sends at most 20 titles per request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient((request) => ({
        body: articlesBody(requestedTitles(request.url), (title) => ({
          extract: `About ${title}.`,
        })),
      }));
      const titles = Array.makeBy(21, (index) => `Page ${index}`);
      const leads = yield* Effect.forEach(
        titles,
        (title) => Action.getLeadExtract("en.wikipedia.org", title),
        { concurrency: "unbounded" },
      ).pipe(provideClient);

      expect(leads.map((lead) => Option.map(lead, ({ text }) => text))).toEqual(
        titles.map((title) => Option.some(`About ${title}.`)),
      );
      expect(urls.map((url) => requestedTitles(url).length)).toEqual([20, 1]);
    }),
  );

  it.effect("fetches again the pages a continued response left without an extract", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient((request) => {
        const titles = requestedTitles(request.url);
        return titles.length === 3
          ? {
              body: articlesBody(
                titles,
                (title) => (title === "A" ? { extract: "About A." } : {}),
                true,
              ),
            }
          : { body: articlesBody(titles, (title) => ({ extract: `About ${title}.` })) };
      });
      const leads = yield* Effect.forEach(
        ["A", "B", "C"],
        (title) => Action.getLeadExtract("en.wikipedia.org", title),
        { concurrency: "unbounded" },
      ).pipe(provideClient);

      expect(leads.map((lead) => Option.map(lead, ({ text }) => text))).toEqual([
        Option.some("About A."),
        Option.some("About B."),
        Option.some("About C."),
      ]);
      expect(urls.map(requestedTitles)).toEqual([
        ["A", "B", "C"],
        ["B", "C"],
      ]);
    }),
  );
});

describe("Action.getLeadExtract", () => {
  it.effect("returns the trimmed plain-text lead with its URL, revision and item", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=extracts": {
          status: 200,
          body: {
            query: {
              pages: {
                "8091": {
                  pageid: 8091,
                  title: "Douglas Adams",
                  lastrevid: 1234567,
                  fullurl: "https://en.wikipedia.org/wiki/Douglas_Adams",
                  extract: "  Douglas Noel Adams was an English author.\n",
                },
              },
            },
          },
        },
      });
      const lead = yield* Action.getLeadExtract("en.wikipedia.org", "Douglas Adams").pipe(
        provideClient,
      );
      expect(lead).toEqual(
        Option.some({
          pageId: Option.some(8091),
          title: "Douglas Adams",
          text: "Douglas Noel Adams was an English author.",
          revisionId: Option.some(1234567),
          url: Option.some("https://en.wikipedia.org/wiki/Douglas_Adams"),
          itemId: Option.none(),
        }),
      );
      expect(urls[0]).toContain("exintro=1");
      expect(urls[0]).toContain("explaintext=1");
    }),
  );

  it("is None for a blank extract, and caps a long one", () => {
    expect(Action.normaliseLeadExtract(page({ extract: " \n " }), "X")).toEqual(Option.none());
    const long = Action.normaliseLeadExtract(
      page({ extract: "a".repeat(Action.MAX_EXTRACT_LENGTH + 5) }),
      "X",
    );
    expect(Option.map(long, (lead) => lead.text.length)).toEqual(
      Option.some(Action.MAX_EXTRACT_LENGTH),
    );
  });
});
