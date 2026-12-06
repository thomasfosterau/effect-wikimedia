/**
 * Integration-style acceptance test: fetches wikitext
 * (Action), parsed HTML (Rest), and a Commons file URL for a real title —
 * "Douglas Adams" — end to end through the package barrel, against
 * responses recorded from the real Wikimedia APIs
 * (`tests/fixtures/douglas-adams.json`). The network is stubbed with
 * `Core.WikimediaClient.layerTest`; there is no live network anywhere in this suite
 * or in CI.
 *
 * @module tests/wikitext-html-commons
 */

import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Action, Commons, Core, Rest } from "../src/index.ts";
import { readFixture } from "./helpers/fixtures.ts";

/** The recorded responses, keyed by the API they came from. */
const Fixtures = Schema.fromJsonString(
  Schema.Struct({
    wikitext: Schema.Unknown,
    restPageMetadata: Schema.Unknown,
    restParsedHtml: Schema.String,
    commonsFileInfo: Schema.Unknown,
  }),
);

/** The real client answering from the recorded fixtures, shared by every test in this file. */
const clientLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fixtures = yield* Schema.decodeEffect(Fixtures)(yield* readFixture("douglas-adams.json"));

    /** Routes each call by a distinguishing substring of its request URL. */
    return Core.WikimediaClient.layerTest({
      "prop=revisions": { body: fixtures.wikitext },
      "prop=imageinfo": { body: fixtures.commonsFileInfo },
      "/w/rest.php/v1/page/Douglas_Adams/html": { text: fixtures.restParsedHtml },
      "/w/rest.php/v1/page/Douglas_Adams/bare": { body: fixtures.restPageMetadata },
    });
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

layer(clientLayer)("wikitext + parsed HTML + Commons file URL for a real title", (it) => {
  it.effect("fetches Douglas Adams's wikitext via Action", () =>
    Effect.gen(function* () {
      const result = Option.getOrElse(
        yield* Action.getWikitext("en.wikipedia.org", "Douglas Adams"),
        () => expect.unreachable("no wikitext"),
      );
      expect(result.title).toBe("Douglas Adams");
      expect(result.revisionId).toEqual(Option.some(1198166957));
      expect(result.wikitext).toContain("Douglas Noel Adams");
      expect(result.wikitext).toContain("[[Category:English novelists]]");
    }),
  );

  it.effect("fetches Douglas Adams's parsed HTML via Rest, matching the wikitext's revision", () =>
    Effect.gen(function* () {
      const [wikitext, metadata, html] = yield* Effect.all(
        [
          Action.getWikitext("en.wikipedia.org", "Douglas Adams"),
          Rest.getPageMetadata("en.wikipedia.org", "Douglas Adams"),
          Rest.getParsedHtml("en.wikipedia.org", "Douglas Adams"),
        ],
        { concurrency: 1 },
      );
      expect(html).toContain("<b>Douglas Noel Adams</b>");
      expect(html).toContain('<h2 id="Life">Life</h2>');
      // The REST metadata's latest revision matches the Action wikitext's revision — one consistent page.
      expect(Option.isSome(metadata.latestRevisionId)).toBe(true);
      expect(metadata.latestRevisionId).toEqual(
        Option.flatMap(wikitext, (page) => page.revisionId),
      );
    }),
  );

  it.effect("builds Douglas Adams's Commons portrait file URL and fetches its file info", () =>
    Effect.gen(function* () {
      const filename = "Douglas adams portrait cropped.jpg";
      const url = Commons.filePathUrl(filename);
      expect(Option.getOrNull(url)).toBe(
        "https://commons.wikimedia.org/wiki/Special:FilePath/Douglas_adams_portrait_cropped.jpg",
      );

      const info = Option.getOrNull(yield* Commons.getFileInfo("commons.wikimedia.org", filename));
      expect(info === null ? null : Option.getOrNull(info.url)).toBe(
        "https://upload.wikimedia.org/wikipedia/commons/d/d1/Douglas_adams_portrait_cropped.jpg",
      );
      expect(info?.width).toEqual(Option.some(1200));
      expect(info?.mime).toEqual(Option.some("image/jpeg"));
    }),
  );
});
