/**
 * `Edit`: CSRF tokens, page edits and Wikidata entity edits over a stubbed
 * authenticated client.
 *
 * @module tests/edit
 */

import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Core, Edit, Wikidata } from "../src/index.ts";
import { provideLayer } from "./helpers/client.ts";
import { PromiseRejected } from "./helpers/fixtures.ts";
import { expectDefined } from "./helpers/narrow.ts";

const WIKI = "en.wikipedia.org";
const WIKIDATA = "www.wikidata.org";
const TOKEN = "csrf-token-123+\\";
const noRetry: Core.RetryOptions = { maxRetries: 0, maxDelaySeconds: 0 };

/** A request the stub saw, with its form body. */
interface Seen {
  readonly url: URL;
  readonly method: string;
  readonly body: Promise<string>;
}

type Answer = Core.WikimediaTestResponse;

/**
 * A stub wiki: token requests get `tokens` in turn (the last repeating),
 * and writes get `writes` in turn.
 */
const wiki = (writes: ReadonlyArray<Answer>, tokens: ReadonlyArray<string> = [TOKEN]) => {
  const seen: Seen[] = [];
  const count = { tokens: 0, writes: 0 };
  const routes: Core.WikimediaTestRoutes = (request) => {
    const url = new URL(request.url);
    if (url.searchParams.get("meta") === "tokens") {
      const csrftoken = tokens[Math.min(count.tokens, tokens.length - 1)];
      count.tokens += 1;
      return { body: { query: { tokens: { csrftoken } } } };
    }
    const answer = writes[Math.min(count.writes, writes.length - 1)] ?? { status: 500 };
    count.writes += 1;
    return answer;
  };
  const layer = Layer.merge(
    Core.WikimediaClient.layerTest(routes, {
      onRequest: (request) =>
        void seen.push({
          url: new URL(request.url),
          method: request.method,
          body: request.clone().text(),
        }),
    }),
    Core.WikimediaAuth.layerStatic(Redacted.make("access-token"), { crossorigin: false }),
  );
  return { seen, provide: provideLayer(layer) };
};

const writesOf = (seen: ReadonlyArray<Seen>) =>
  Array.filter(seen, (state) => state.method === "POST");

const formOf = (seen: Seen) =>
  Effect.map(
    Effect.tryPromise({ try: () => seen.body, catch: (cause) => new PromiseRejected({ cause }) }),
    (text) => new URLSearchParams(text),
  );

const apiError = (code: string): Answer => ({ body: { error: { code, info: `${code} info` } } });

const saved: Answer = {
  body: {
    edit: {
      result: "Success",
      pageid: 42,
      title: "Sandbox",
      oldrevid: 100,
      newrevid: 101,
      newtimestamp: "2026-12-17T00:00:00Z",
    },
  },
};

const change: Edit.PageChange = {
  text: "Hello",
  summary: "test",
  baseRevisionId: 100,
  retry: noRetry,
};

describe("Edit.page", () => {
  it.effect("sends the token in the body, with baserevid, assert and maxlag", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([saved]);
      const result = yield* Edit.page(WIKI, "Sandbox", {
        ...change,
        minor: true,
        bot: true,
        tags: ["a", "b"],
      }).pipe(provide);
      expect(result).toEqual({
        pageId: Option.some(42),
        title: Option.some("Sandbox"),
        oldRevisionId: Option.some(100),
        newRevisionId: Option.some(101),
        timestamp: Option.some("2026-12-17T00:00:00Z"),
        noChange: false,
      });
      const [write] = writesOf(seen);
      expect(write).toBeDefined();
      if (write === undefined) return;
      expect(write.url.searchParams.get("action")).toBe("edit");
      expect(write.url.searchParams.get("assert")).toBe("user");
      expect(write.url.searchParams.has("maxlag")).toBe(true);
      expect(write.url.searchParams.has("token")).toBe(false);
      expect(write.url.href).not.toContain("csrf-token");
      const form = yield* formOf(write);
      expect(form.get("token")).toBe(TOKEN);
      expect(form.get("baserevid")).toBe("100");
      expect(form.get("title")).toBe("Sandbox");
      expect(form.get("text")).toBe("Hello");
      expect(form.get("minor")).toBe("1");
      expect(form.get("bot")).toBe("1");
      expect(form.get("tags")).toBe("a|b");
    }),
  );

  it.effect("reports nochange", () =>
    Effect.gen(function* () {
      const { provide } = wiki([
        { body: { edit: { result: "Success", pageid: 42, title: "Sandbox", nochange: true } } },
      ]);
      const result = yield* Edit.page(WIKI, "Sandbox", change).pipe(provide);
      expect(result.noChange).toBe(true);
      expect(result.newRevisionId).toEqual(Option.none());
    }),
  );

  it.effect("fails with EditConflict on an edit conflict", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([apiError("editconflict")]);
      const error = yield* Edit.page(WIKI, "Sandbox", change).pipe(provide, Effect.flip);
      assertInstanceOf(error, Edit.EditConflict);
      expect(error.target).toBe("Sandbox");
      expect(error.baseRevisionId).toBe(100);
      expect(writesOf(seen)).toHaveLength(1);
    }),
  );

  it.effect("refetches the token once on badtoken", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([apiError("badtoken"), saved], ["stale", "fresh"]);
      yield* Edit.page(WIKI, "Sandbox", change).pipe(provide);
      const writes = writesOf(seen);
      expect(writes).toHaveLength(2);
      const forms = yield* Effect.forEach(writes, formOf, { concurrency: 1 });
      expect(Array.map(forms, (form) => form.get("token"))).toEqual(["stale", "fresh"]);
    }),
  );

  it.effect("gives up after a second badtoken", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([apiError("badtoken")]);
      const error = yield* Edit.page(WIKI, "Sandbox", change).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.RequestFailed);
      expect(writesOf(seen)).toHaveLength(2);
    }),
  );

  it.effect("fails with AuthFailed when the session is lost", () =>
    Effect.gen(function* () {
      const { provide } = wiki([apiError("assertuserfailed")]);
      const error = yield* Edit.page(WIKI, "Sandbox", change).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.AuthFailed);
    }),
  );

  it.effect("fails with RateLimited on maxlag without retries", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([apiError("maxlag")]);
      const error = yield* Edit.page(WIKI, "Sandbox", change).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.RateLimited);
      expect(writesOf(seen)).toHaveLength(1);
    }),
  );

  it.effect("retries a maxlag answer, which the wiki sent without saving", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([
        { ...apiError("maxlag"), headers: { "retry-after": "0" } },
        saved,
      ]);
      const result = yield* Edit.page(WIKI, "Sandbox", {
        ...change,
        retry: { maxRetries: 1, maxDelaySeconds: 0 },
      }).pipe(provide);
      expect(result.newRevisionId).toEqual(Option.some(101));
      expect(writesOf(seen)).toHaveLength(2);
    }),
  );

  it.effect("never repeats an edit after a server error", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([{ status: 500 }]);
      const error = yield* Edit.page(WIKI, "Sandbox", {
        ...change,
        retry: { maxRetries: 3, maxDelaySeconds: 0 },
      }).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.RequestFailed);
      expect(writesOf(seen)).toHaveLength(1);
    }),
  );

  it.effect("fails with RequestFailed when the wiki answers Failure", () =>
    Effect.gen(function* () {
      const { provide } = wiki([{ body: { edit: { result: "Failure", captcha: {} } } }]);
      const error = yield* Edit.page(WIKI, "Sandbox", change).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.RequestFailed);
      expect(error.reason).toMatchObject({ code: "editfailed" });
    }),
  );

  it.effect("refuses a bad title or revision id before sending anything", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([saved]);
      const badTitle = yield* Edit.page(WIKI, " ", change).pipe(provide, Effect.flip);
      assertInstanceOf(badTitle, Core.InvalidRequest);
      const badRevision = yield* Edit.page(WIKI, "Sandbox", { ...change, baseRevisionId: 0 }).pipe(
        provide,
        Effect.flip,
      );
      assertInstanceOf(badRevision, Core.InvalidRequest);
      expect(seen).toHaveLength(0);
    }),
  );
});

describe("Edit.csrfToken", () => {
  it.effect("refuses the anonymous token", () =>
    Effect.gen(function* () {
      const { provide } = wiki([saved], ["+\\"]);
      const error = yield* Edit.csrfToken(WIKI).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.RequestFailed);
      expect(error.reason).toMatchObject({ code: "notoken" });
    }),
  );

  it.effect("returns the token redacted", () =>
    Effect.gen(function* () {
      const { provide } = wiki([saved]);
      const token = yield* Edit.csrfToken(WIKI).pipe(provide);
      expect(Redacted.value(token)).toBe(TOKEN);
      expect(Redacted.isRedacted(token)).toBe(true);
    }),
  );
});

const property = (id: string) =>
  expectDefined(Option.getOrUndefined(Wikidata.parsePropertyId(id)), id);
const item = (id: string) => expectDefined(Option.getOrUndefined(Wikidata.parseItemId(id)), id);

const entityValue = (id: string): Wikidata.DataValue => ({
  _tag: "wikibase-entityid",
  id: item(id),
  entityType: Option.none(),
});

const valueSnak = (path: string, value: Wikidata.DataValue): Wikidata.Snak => ({
  _tag: "value",
  property: property(path),
  datatype: Option.none(),
  value,
});

const timeValue: Wikidata.TimeValue = {
  _tag: "time",
  time: "+1952-03-11T00:00:00Z",
  precision: Option.some(11),
  calendarModel: Option.none(),
  timezone: Option.none(),
  before: Option.none(),
  after: Option.none(),
};

const encode = (entityChange: Edit.EntityChange) =>
  Edit.encodeEntityChange(entityChange).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))),
  );

describe("Edit.encodeEntityChange", () => {
  it.effect("encodes label, description and alias changes", () =>
    Effect.gen(function* () {
      const data = yield* encode({
        labels: { en: "Douglas Adams" },
        removeLabels: ["fr"],
        descriptions: { en: "writer" },
        aliases: { add: { en: ["DNA"] }, remove: { en: ["Doug"] } },
      });
      expect(data).toEqual({
        labels: {
          en: { language: "en", value: "Douglas Adams" },
          fr: { language: "fr", remove: "" },
        },
        descriptions: { en: { language: "en", value: "writer" } },
        aliases: {
          en: [
            { language: "en", value: "DNA", add: "" },
            { language: "en", value: "Doug", remove: "" },
          ],
        },
      });
    }),
  );

  it.effect("encodes a new statement with a qualifier and a reference", () =>
    Effect.gen(function* () {
      const data = yield* encode({
        addStatements: [
          {
            mainsnak: valueSnak("P69", entityValue("Q691283")),
            rank: "preferred",
            qualifiers: { P580: [valueSnak("P580", timeValue)] },
            references: [
              {
                P854: [valueSnak("P854", { _tag: "string", value: "https://example.org" })],
              },
            ],
          },
        ],
      });
      expect(data).toEqual({
        claims: [
          {
            type: "statement",
            rank: "preferred",
            mainsnak: {
              snaktype: "value",
              property: "P69",
              datavalue: {
                type: "wikibase-entityid",
                value: { "entity-type": "item", id: "Q691283" },
              },
            },
            qualifiers: {
              P580: [
                {
                  snaktype: "value",
                  property: "P580",
                  datavalue: {
                    type: "time",
                    value: {
                      time: "+1952-03-11T00:00:00Z",
                      precision: 11,
                      timezone: 0,
                      before: 0,
                      after: 0,
                      calendarmodel: "http://www.wikidata.org/entity/Q1985727",
                    },
                  },
                },
              ],
            },
            references: [
              {
                snaks: {
                  P854: [
                    {
                      snaktype: "value",
                      property: "P854",
                      datavalue: { type: "string", value: "https://example.org" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
    }),
  );

  it.effect("encodes changed and removed statements, and every value type", () =>
    Effect.gen(function* () {
      const values: ReadonlyArray<Wikidata.DataValue> = [
        {
          _tag: "globecoordinate",
          latitude: Option.some(1),
          longitude: Option.some(2),
          altitude: Option.none(),
          precision: Option.none(),
          globe: Option.none(),
        },
        {
          _tag: "quantity",
          amount: "+5",
          unit: Option.none(),
          upperBound: Option.some("+6"),
          lowerBound: Option.none(),
        },
        { _tag: "monolingualtext", text: "hi", language: Option.some("en") },
        { _tag: "external-id", value: "123" },
      ];
      const data = yield* encode({
        changeStatements: [
          {
            id: "Q42$abc",
            mainsnak: {
              _tag: "somevalue",
              property: property("P570"),
              datatype: Option.some("time"),
            },
          },
        ],
        addStatements: Array.map(values, (value) => ({ mainsnak: valueSnak("P1", value) })),
        removeStatements: ["Q42$def"],
      });
      expect(data).toMatchObject({
        claims: [
          {
            mainsnak: {
              datavalue: {
                type: "globecoordinate",
                value: { latitude: 1, longitude: 2, globe: "http://www.wikidata.org/entity/Q2" },
              },
            },
          },
          {
            mainsnak: {
              datavalue: { type: "quantity", value: { amount: "+5", unit: "1", upperBound: "+6" } },
            },
          },
          {
            mainsnak: {
              datavalue: { type: "monolingualtext", value: { text: "hi", language: "en" } },
            },
          },
          { mainsnak: { datavalue: { type: "string", value: "123" } } },
          {
            id: "Q42$abc",
            rank: "normal",
            mainsnak: { snaktype: "somevalue", property: "P570", datatype: "time" },
          },
          { id: "Q42$def", remove: "" },
        ],
      });
    }),
  );

  it.effect("refuses values it can't write", () =>
    Effect.gen(function* () {
      const unwritable: ReadonlyArray<Wikidata.DataValue> = [
        { _tag: "unknown", type: Option.some("musical-notation"), value: "x" },
        { ...timeValue, precision: Option.none() },
        {
          _tag: "globecoordinate",
          latitude: Option.none(),
          longitude: Option.some(2),
          altitude: Option.none(),
          precision: Option.none(),
          globe: Option.none(),
        },
        { _tag: "monolingualtext", text: "hi", language: Option.none() },
      ];
      const errors = yield* Effect.forEach(
        unwritable,
        (value) =>
          Effect.flip(
            Edit.encodeEntityChange({ addStatements: [{ mainsnak: valueSnak("P1", value) }] }),
          ),
        { concurrency: 1 },
      );
      expect(Array.map(errors, (error) => error.kind)).toEqual([
        "statementValue",
        "statementValue",
        "statementValue",
        "statementValue",
      ]);
    }),
  );

  it.effect("names a form's, sense's, lexeme's and property's entity type", () =>
    Effect.gen(function* () {
      const ids = ["L7-F4", "L7-S1", "L7", "P31"];
      const data = yield* encode({
        addStatements: Array.map(ids, (id) => ({
          mainsnak: valueSnak("P1", {
            _tag: "wikibase-entityid",
            id: expectDefined(Option.getOrUndefined(Wikidata.parseEntityValueId(id)), id),
            entityType: Option.none(),
          }),
        })),
      });
      expect(data).toMatchObject({
        claims: Array.map(["form", "sense", "lexeme", "property"], (type) => ({
          mainsnak: { datavalue: { value: { "entity-type": type } } },
        })),
      });
    }),
  );
});

describe("Edit.entity", () => {
  const q42 = item("Q42");

  it.effect("sends wbeditentity with the data, baserevid and token in the body", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([
        { body: { success: 1, entity: { id: "Q42", lastrevid: 7 } } },
      ]);
      const result = yield* Edit.entity(
        WIKIDATA,
        q42,
        { labels: { en: "Douglas Adams" } },
        { summary: "label", baseRevisionId: 6, bot: true, tags: ["t"], retry: noRetry },
      ).pipe(provide);
      expect(result).toEqual({
        pageId: Option.none(),
        title: Option.some("Q42"),
        oldRevisionId: Option.some(6),
        newRevisionId: Option.some(7),
        timestamp: Option.none(),
        noChange: false,
      });
      const [write] = writesOf(seen);
      expect(write?.url.searchParams.get("action")).toBe("wbeditentity");
      if (write === undefined) return;
      const form = yield* formOf(write);
      expect(form.get("id")).toBe("Q42");
      expect(form.get("baserevid")).toBe("6");
      expect(form.get("token")).toBe(TOKEN);
      expect(form.get("bot")).toBe("1");
      expect(form.get("tags")).toBe("t");
      expect(form.get("data")).toBe('{"labels":{"en":{"language":"en","value":"Douglas Adams"}}}');
    }),
  );

  it.effect("reports nochange", () =>
    Effect.gen(function* () {
      const { provide } = wiki([
        { body: { success: 1, entity: { id: "Q42", lastrevid: 6, nochange: "" } } },
      ]);
      const result = yield* Edit.entity(
        WIKIDATA,
        q42,
        { descriptions: { en: "writer" } },
        { summary: "same", baseRevisionId: 6, retry: noRetry },
      ).pipe(provide);
      expect(result.noChange).toBe(true);
      expect(result.newRevisionId).toEqual(Option.none());
    }),
  );

  it.effect("fails with EditConflict on Wikibase's edit conflict", () =>
    Effect.gen(function* () {
      const { provide } = wiki([apiError("edit-conflict")]);
      const error = yield* Edit.entity(
        WIKIDATA,
        q42,
        { removeStatements: ["Q42$x"] },
        { summary: "remove", baseRevisionId: 6, retry: noRetry },
      ).pipe(provide, Effect.flip);
      assertInstanceOf(error, Edit.EditConflict);
      expect(error.target).toBe("Q42");
    }),
  );

  it.effect("sends nothing for a value it can't write", () =>
    Effect.gen(function* () {
      const { seen, provide } = wiki([]);
      const error = yield* Edit.entity(
        WIKIDATA,
        q42,
        {
          addStatements: [
            {
              mainsnak: valueSnak("P1", { _tag: "unknown", type: Option.none(), value: 1 }),
            },
          ],
        },
        { summary: "x", baseRevisionId: 6 },
      ).pipe(provide, Effect.flip);
      assertInstanceOf(error, Core.InvalidRequest);
      expect(seen).toHaveLength(0);
    }),
  );
});
