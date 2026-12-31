/**
 * Unit tests for Wikidata lexemes (`src/wikidata.ts`, `src/dumps/entities.ts`):
 * form and sense ids, the recorded `L7` lexeme decoded with its forms and
 * senses, `getLexemes` requests, and the lexeme-dump line decoder. The
 * network is stubbed; no live request.
 *
 * @module tests/lexemes
 */

import { it, layer } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { Core, Dumps, Wikidata } from "../src/index.ts";
import { stubClient } from "./helpers/client.ts";
import { readFixtureJson } from "./helpers/fixtures.ts";
import { expectDefined } from "./helpers/narrow.ts";

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

/** Decodes a raw lexeme, failing the test when `decodeLexeme` rejects it. */
const decoded = (raw: Schema.Json): Wikidata.WikidataLexeme =>
  Option.getOrElse(Wikidata.decodeLexeme(raw), () => expect.unreachable("lexeme rejected"));

/** The entity id a statement's main snak points at, or fails the test. */
const pointsAt = (statement?: Wikidata.Statement): string => {
  const snak = statement?.mainsnak;
  if (!Predicate.isTagged(snak, "value") || !Predicate.isTagged(snak.value, "wikibase-entityid"))
    return expect.unreachable("expected an entity-valued statement");
  return snak.value.id;
};

/** The record `decodeLexemeLine` yields for a line; fails the test when it yields none. */
const lineRecord = (line: string, lineNumber: number): Dumps.LexemeRecord =>
  Option.getOrElse(Dumps.decodeLexemeLine(line, lineNumber), () =>
    expect.unreachable("expected a record"),
  );

describe("Wikidata form and sense ids", () => {
  it("validates and upper-cases form and sense ids", () => {
    expect(Wikidata.parseFormId(" l7-f4 ")).toEqual(Option.some("L7-F4"));
    expect(Wikidata.parseSenseId("L7-S1")).toEqual(Option.some("L7-S1"));
    expect(Wikidata.parseEntityValueId("L7-S1")).toEqual(Option.some("L7-S1"));
    expect(Wikidata.parseEntityValueId("Q42")).toEqual(Option.some("Q42"));
  });

  it("rejects cross-kind and malformed ids", () => {
    expect(Wikidata.parseFormId("L7-S1")).toEqual(Option.none());
    expect(Wikidata.parseSenseId("L7-F1")).toEqual(Option.none());
    expect(Wikidata.parseSenseId("L0-S1")).toEqual(Option.none());
    expect(Wikidata.parseSenseId("L7-S1/x")).toEqual(Option.none());
    expect(Wikidata.parseEntityValueId("E10")).toEqual(Option.none());
    // A form or sense is still not an entity for `getEntities`.
    expect(Wikidata.parseEntityId("L7-F4")).toEqual(Option.none());
  });
});

layer(NodeServices.layer)("Wikidata lexeme L7 (recorded)", (it) => {
  const loadLexeme = Effect.fn("loadLexeme")(function* () {
    const fixture = yield* readFixtureJson("wikidata-l7.json");
    const entities = yield* Schema.decodeUnknownEffect(Wikidata.WbGetEntitiesResponse)(fixture);

    return expectDefined(Wikidata.normaliseLexemes(entities).L7, "L7");
  });

  it.effect("reads its lemma, language, lexical category and statements", () =>
    Effect.gen(function* () {
      const lexeme = yield* loadLexeme();
      expect(lexeme.lemmas).toEqual({ en: "cat" });
      expect(lexeme.language).toEqual(Option.some("Q1860"));
      expect(lexeme.lexicalCategory).toEqual(Option.some("Q1084"));
      expect(lexeme.claims.P5831?.length).toBeGreaterThan(0);
    }),
  );

  it.effect("reads its forms with grammatical features", () =>
    Effect.gen(function* () {
      const lexeme = yield* loadLexeme();
      expect(
        lexeme.forms.map((form) => [form.id, form.representations.en, form.grammaticalFeatures]),
      ).toEqual([
        ["L7-F4", "cat", ["Q110786"]],
        ["L7-F5", "cats", ["Q146786"]],
      ]);
    }),
  );

  it.effect("reads its senses with glosses, and statements pointing at items and senses", () =>
    Effect.gen(function* () {
      const lexeme = yield* loadLexeme();
      expect(lexeme.senses.map((sense) => sense.id)).toEqual(["L7-S1", "L7-S2", "L7-S4", "L7-S5"]);
      const first = expectDefined(lexeme.senses[0], "L7-S1");
      expect(first.glosses.de).toBe("Hauskatze");
      expect(pointsAt(first.claims.P5137?.[0])).toBe("Q146");
      // P5972 (translation) points at another lexeme's sense.
      expect(pointsAt(first.claims.P5972?.[0])).toBe("L1338026-S1");
    }),
  );
});

describe("Wikidata.decodeLexeme", () => {
  it("rejects items, missing lexemes and non-objects", () => {
    expect(Wikidata.decodeLexeme({ id: "Q42", type: "item" })).toEqual(Option.none());
    expect(Wikidata.decodeLexeme({ id: "L7", missing: "" })).toEqual(Option.none());
    expect(Wikidata.decodeLexeme(null)).toEqual(Option.none());
  });

  it("drops forms and senses that are malformed or belong to another lexeme", () => {
    const lexeme = decoded({
      id: "L7",
      lemmas: "not a map",
      language: 5,
      forms: [
        { id: "L8-F1", representations: { en: { value: "dog" } } },
        { id: "L7-F1", representations: { en: { value: "cat" } }, grammaticalFeatures: [1, "Q1"] },
        null,
      ],
      senses: [{ id: "L71-S1" }, { id: "L7-S1", glosses: { en: { value: "feline" } } }],
    });
    expect(lexeme.lemmas).toEqual({});
    expect(lexeme.language).toEqual(Option.none());
    expect(lexeme.forms.map((form) => [form.id, form.grammaticalFeatures])).toEqual([
      ["L7-F1", ["Q1"]],
    ]);
    expect(lexeme.senses.map((sense) => sense.id)).toEqual(["L7-S1"]);
  });
});

describe("Wikidata.getLexemes", () => {
  it.effect("rejects a non-lexeme id before any request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(() => ({ body: { entities: {} } }));
      const error = yield* Effect.flip(
        Wikidata.getLexemes("www.wikidata.org", ["L7", "L7-S1"]).pipe(provideClient),
      );
      assertInstanceOf(error, Core.InvalidRequest);
      expect(error.kind).toBe("lexemeId");
      expect(urls).toEqual([]);
    }),
  );

  it.effect("asks only for claims, dedupes ids and keeps only lexemes", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(() => ({
        body: {
          entities: {
            L7: { id: "L7", type: "lexeme", lemmas: { en: { value: "cat" } } },
            L9: { id: "L9", missing: "" },
          },
        },
      }));
      const lexemes = yield* Wikidata.getLexemes("www.wikidata.org", ["l7", "L7", "L9"]).pipe(
        provideClient,
      );
      expect(Record.keys(lexemes)).toEqual(["L7"]);
      const url = new URL(expectDefined(urls[0], "request"));
      expect(urls).toHaveLength(1);
      expect(url.searchParams.get("ids")).toBe("L7|L9");
      expect(url.searchParams.get("props")).toBe("claims");
      expect(url.searchParams.has("languages")).toBe(false);
    }),
  );
});

describe("Dumps lexeme lines", () => {
  it("decodes a lexeme line and reports a non-lexeme line", () => {
    const hit = lineRecord(`${toJson({ id: "L7", lemmas: { en: { value: "cat" } } })},`, 2);
    expect(Predicate.isTagged(hit, "lexeme") && hit.lexeme.lemmas).toEqual({ en: "cat" });
    const miss = lineRecord(toJson({ id: "Q1" }), 3);
    expect(miss).toMatchObject({ _tag: "error", reason: "dumps/not-an-entity", line: 3 });
    expect(Dumps.decodeLexemeLine("[", 1)).toEqual(Option.none());
  });

  it.effect("streams a lexeme dump to its lexemes", () =>
    Effect.gen(function* () {
      const text = `[\n${toJson({ id: "L1" })},\nnot json,\n${toJson({ id: "L2" })}\n]\n`;
      const lexemes = yield* Stream.make(new TextEncoder().encode(text)).pipe(
        Dumps.lexemeRecords,
        Dumps.onlyLexemes,
        Stream.runCollect,
      );
      expect(lexemes.map((lexeme) => lexeme.id)).toEqual(["L1", "L2"]);
    }),
  );
});
