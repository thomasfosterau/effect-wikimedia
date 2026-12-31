/**
 * `Action.query` and the listings on it: continuation, its bounds, and what
 * an untrusted `continue` object may carry into the next request.
 *
 * @module tests/action-query
 */

import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Action, Core } from "../src/index.ts";
import { stubClient } from "./helpers/client.ts";

const HOST = "en.wikipedia.org";

const member = (pageid: number, title: string, ns = 0) => ({ pageid, ns, title });

/** Three pages of category members, joined by `cmcontinue`. */
const threePages: Core.WikimediaTestRoutes = (request) => {
  const from = new URL(request.url).searchParams.get("cmcontinue");
  if (from === null) {
    return {
      body: {
        continue: { cmcontinue: "page|2", continue: "-||" },
        query: { categorymembers: [member(1, "Alpha"), member(2, "Beta")] },
      },
    };
  }
  if (from === "page|2") {
    return {
      body: {
        continue: { cmcontinue: "page|3", continue: "-||" },
        query: { categorymembers: [member(3, "Gamma")] },
      },
    };
  }
  return { body: { query: { categorymembers: [member(4, "Category:Delta", 14)] } } };
};

const paramsOf = (url: string) => new URL(url).searchParams;

const titlesOf = (pages: ReadonlyArray<Action.ListedPage>) =>
  Array.map(pages, (page) => page.title);

describe("Action.query", () => {
  it.effect("follows continue until an answer has none", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(threePages);
      const pages = yield* Stream.runCollect(Action.categoryMembers(HOST, "Physics")).pipe(
        provideClient,
      );
      expect(titlesOf(pages)).toEqual(["Alpha", "Beta", "Gamma", "Category:Delta"]);
      expect(pages[3]?.namespace).toEqual(Option.some(14));
      expect(urls).toHaveLength(3);
      const [first, second, third] = Array.map(urls, paramsOf);
      expect(first?.get("continue")).toBe("");
      expect(first?.get("cmtitle")).toBe("Category:Physics");
      expect(first?.get("formatversion")).toBe("2");
      expect(second?.get("cmcontinue")).toBe("page|2");
      expect(second?.get("continue")).toBe("-||");
      expect(third?.get("cmcontinue")).toBe("page|3");
    }),
  );

  it.effect("stops after maxRequests", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(threePages);
      const pages = yield* Stream.runCollect(
        Action.categoryMembers(HOST, "Category:Physics", { maxRequests: 2 }),
      ).pipe(provideClient);
      expect(titlesOf(pages)).toEqual(["Alpha", "Beta", "Gamma"]);
      expect(urls).toHaveLength(2);
    }),
  );

  it.effect("sends no further request once the stream is interrupted", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(threePages);
      const pages = yield* Stream.runCollect(
        Stream.take(Action.categoryMembers(HOST, "Physics"), 1),
      ).pipe(provideClient);
      expect(titlesOf(pages)).toEqual(["Alpha"]);
      expect(urls).toHaveLength(1);
    }),
  );

  it.effect("carries only continuation keys from an answer into the next request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "list=allpages": [
          {
            body: {
              continue: {
                apcontinue: "Next",
                continue: "-||",
                action: "edit",
                origin: "https://evil.example",
                list: "users",
                token: "+\\",
                sroffset: 20,
                apcontinue2: "x",
                longcontinue: "y".repeat(5000),
                nested: { a: 1 },
              },
              query: { allpages: [member(1, "A")] },
            },
          },
          { body: { query: { allpages: [member(2, "B")] } } },
        ],
      });
      yield* Stream.runDrain(Action.allPages(HOST)).pipe(provideClient);
      const second = paramsOf(urls[1] ?? "");
      expect(second.get("action")).toBe("query");
      expect(second.get("list")).toBe("allpages");
      expect(second.get("origin")).not.toBe("https://evil.example");
      expect(second.has("token")).toBe(false);
      expect(second.has("apcontinue2")).toBe(false);
      expect(second.has("longcontinue")).toBe(false);
      expect(second.get("apcontinue")).toBe("Next");
      expect(second.get("sroffset")).toBe("20");
    }),
  );

  it.effect("passes a numeric continuation value as text", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "list=search": [
          { body: { continue: { sroffset: 20, continue: "-||" }, query: { search: [] } } },
          { body: { query: { search: [] } } },
        ],
      });
      yield* Stream.runDrain(
        Action.query(HOST, { list: "search", srsearch: "x" }, Schema.Unknown),
      ).pipe(provideClient);
      expect(paramsOf(urls[1] ?? "").get("sroffset")).toBe("20");
    }),
  );

  it.effect("refuses a reserved parameter before sending anything", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(threePages);
      const error = yield* Stream.runDrain(
        Action.query(HOST, { list: "allpages", origin: "*" }, Schema.Unknown),
      ).pipe(provideClient, Effect.flip);
      assertInstanceOf(error, Core.InvalidRequest);
      expect(urls).toHaveLength(0);
    }),
  );

  it.effect("skips an answer without a query object", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient({ "action=query": { body: { batchcomplete: true } } });
      const pages = yield* Stream.runCollect(
        Action.query(HOST, { meta: "siteinfo" }, Schema.Unknown),
      ).pipe(provideClient);
      expect(pages).toHaveLength(0);
    }),
  );
});

describe("Action listings", () => {
  it.effect("categoryMembers sends its namespace and type filters", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(threePages);
      yield* Stream.runDrain(
        Action.categoryMembers(HOST, "Physics", {
          namespace: [0, 14],
          type: ["page", "subcat"],
          maxRequests: 1,
        }),
      ).pipe(provideClient);
      const sent = paramsOf(urls[0] ?? "");
      expect(sent.get("cmnamespace")).toBe("0|14");
      expect(sent.get("cmtype")).toBe("page|subcat");
      expect(sent.get("cmlimit")).toBe("max");
    }),
  );

  it.effect("categoryMembers refuses an empty category", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(threePages);
      const error = yield* Stream.runDrain(Action.categoryMembers(HOST, " ")).pipe(
        provideClient,
        Effect.flip,
      );
      assertInstanceOf(error, Core.InvalidRequest);
      expect(urls).toHaveLength(0);
    }),
  );

  it.effect("backlinks lists the linking pages and drops entries without a title", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "list=backlinks": {
          body: { query: { backlinks: [member(5, "Linker"), { pageid: 6 }, "junk"] } },
        },
      });
      const pages = yield* Stream.runCollect(
        Action.backlinks(HOST, "Douglas Adams", { namespace: 0 }),
      ).pipe(provideClient);
      expect(pages).toEqual([
        { pageId: Option.some(5), title: "Linker", namespace: Option.some(0) },
      ]);
      const sent = paramsOf(urls[0] ?? "");
      expect(sent.get("bltitle")).toBe("Douglas_Adams");
      expect(sent.get("blnamespace")).toBe("0");
    }),
  );

  it.effect("allPages sends its namespace and prefix", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "list=allpages": { body: { query: { allpages: [member(7, "Talk:Doug", 1)] } } },
      });
      const pages = yield* Stream.runCollect(
        Action.allPages(HOST, { namespace: 1, prefix: "Doug" }),
      ).pipe(provideClient);
      expect(titlesOf(pages)).toEqual(["Talk:Doug"]);
      const sent = paramsOf(urls[0] ?? "");
      expect(sent.get("apnamespace")).toBe("1");
      expect(sent.get("apprefix")).toBe("Doug");
    }),
  );

  it.effect("revisions reads each revision and sends the time bounds", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "prop=revisions": {
          body: {
            query: {
              pages: [
                {
                  pageid: 42,
                  title: "Douglas Adams",
                  revisions: [
                    {
                      revid: 11,
                      parentid: 10,
                      timestamp: "2024-01-02T00:00:00Z",
                      user: "Ada",
                      comment: "fix",
                      size: 1234,
                      minor: true,
                    },
                    { revid: 10 },
                  ],
                },
              ],
            },
          },
        },
      });
      const found = yield* Stream.runCollect(
        Action.revisions(HOST, "Douglas Adams", {
          start: DateTime.makeUnsafe("2024-02-01T00:00:00Z"),
          end: DateTime.makeUnsafe("2023-01-01T00:00:00Z"),
        }),
      ).pipe(provideClient);
      expect(found).toEqual([
        {
          revisionId: Option.some(11),
          parentId: Option.some(10),
          timestamp: Option.some("2024-01-02T00:00:00Z"),
          user: Option.some("Ada"),
          comment: Option.some("fix"),
          size: Option.some(1234),
          minor: true,
        },
        {
          revisionId: Option.some(10),
          parentId: Option.none(),
          timestamp: Option.none(),
          user: Option.none(),
          comment: Option.none(),
          size: Option.none(),
          minor: false,
        },
      ]);
      const sent = paramsOf(urls[0] ?? "");
      expect(sent.get("rvstart")).toBe("2024-02-01T00:00:00.000Z");
      expect(sent.get("rvend")).toBe("2023-01-01T00:00:00.000Z");
    }),
  );

  it.effect("recentChanges reads each change and sends its filters", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient({
        "list=recentchanges": {
          body: {
            query: {
              recentchanges: [
                {
                  type: "edit",
                  title: "Douglas Adams",
                  ns: 0,
                  pageid: 42,
                  revid: 11,
                  old_revid: 10,
                  timestamp: "2024-01-02T00:00:00Z",
                  user: "Ada",
                  comment: "fix",
                  bot: true,
                },
                { type: "edit" },
              ],
            },
          },
        },
      });
      const changes = yield* Stream.runCollect(
        Action.recentChanges(HOST, { namespace: 0, type: ["edit", "new"] }),
      ).pipe(provideClient);
      expect(changes).toEqual([
        {
          type: Option.some("edit"),
          title: "Douglas Adams",
          namespace: Option.some(0),
          pageId: Option.some(42),
          revisionId: Option.some(11),
          oldRevisionId: Option.some(10),
          timestamp: Option.some("2024-01-02T00:00:00Z"),
          user: Option.some("Ada"),
          comment: Option.some("fix"),
          bot: true,
          minor: false,
        },
      ]);
      const sent = paramsOf(urls[0] ?? "");
      expect(sent.get("rcnamespace")).toBe("0");
      expect(sent.get("rctype")).toBe("edit|new");
    }),
  );
});
