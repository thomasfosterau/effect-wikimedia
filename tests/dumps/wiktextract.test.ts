/**
 * Unit tests for the Wiktextract reader (`src/dumps/wiktextract.ts`): an
 * entry in kaikki.org's shape decodes with its etymology templates, senses,
 * examples, sounds, forms, related terms and translations; malformed fields
 * read as absent; and a JSONL stream yields per-line errors, not failures.
 * The entry is written for the test in Wiktextract's field layout.
 *
 * @module tests/dumps/wiktextract
 */

import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { describe, expect } from "vite-plus/test";
import { Dumps } from "../../src/index.ts";
import { expectDefined } from "../helpers/narrow.ts";

const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const quotation = "The cat sat on the mat, and the cat purred.";

const entryJson: Schema.Json = {
  word: "cat",
  lang: "English",
  lang_code: "en",
  pos: "noun",
  etymology_number: 1,
  etymology_text: "From Middle English cat, from Old English catt.",
  etymology_templates: [
    {
      name: "inh",
      args: { "1": "en", "2": "enm", "3": "cat", "4": 5 },
      expansion: "Middle English cat",
    },
    { args: { "1": "en" } },
  ],
  senses: [
    {
      glosses: ["A domesticated species of feline animal."],
      raw_glosses: ["(countable) A domesticated species of feline animal."],
      tags: ["countable"],
      topics: ["zoology"],
      examples: [
        {
          text: quotation,
          ref: "2026, A. Writer, A Book, page 1:",
          type: "quotation",
          bold_text_offsets: [
            [4, 7],
            [32, 35],
            [40, 99],
            [3, 2],
          ],
        },
        { text: "   ", type: "example" },
      ],
      synonyms: [{ word: "puss" }, { sense: "no word" }],
    },
    { glosses: ["(slang) A person."], tags: "not a list" },
    { alt_of: [{ word: "kat" }] },
  ],
  sounds: [
    { ipa: "/kæt/", tags: ["Received-Pronunciation"] },
    {
      audio: "En-uk-a cat.ogg",
      ogg_url: "https://upload.wikimedia.org/a.ogg",
      mp3_url: "http://x/a.mp3",
    },
  ],
  forms: [{ form: "cats", tags: ["plural"] }, { tags: ["plural"] }],
  synonyms: [{ word: "moggy", tags: ["British"], source: "Thesaurus:cat" }],
  derived: [{ word: "catlike" }],
  translations: [
    { lang: "German", code: "de", word: "Katze", sense: "domestic species", tags: ["feminine"] },
  ],
  head_templates: [{ name: "en-noun" }],
};

const decoded = (raw: Schema.Json): Dumps.WiktextractEntry =>
  Option.getOrElse(Dumps.decodeWiktextractEntry(raw), () => expect.unreachable("entry rejected"));

describe("Dumps.decodeWiktextractEntry", () => {
  it("reads the headword, language, part of speech and etymology", () => {
    const entry = decoded(entryJson);
    expect([entry.word, entry.lang, entry.langCode, entry.pos, entry.etymologyNumber]).toEqual([
      "cat",
      Option.some("English"),
      Option.some("en"),
      Option.some("noun"),
      Option.some(1),
    ]);
    expect(entry.etymologyTemplates).toEqual([
      {
        name: "inh",
        args: { "1": "en", "2": "enm", "3": "cat" },
        expansion: Option.some("Middle English cat"),
      },
    ]);
  });

  it("reads senses with their examples, keeping only bold offsets inside the text", () => {
    const entry = decoded(entryJson);
    expect(entry.senses).toHaveLength(3);
    const first = expectDefined(entry.senses[0], "first sense");
    expect(first.tags).toEqual(["countable"]);
    expect(first.topics).toEqual(["zoology"]);
    expect(first.synonyms.map((synonym) => synonym.word)).toEqual(["puss"]);
    const example = expectDefined(first.examples[0], "quotation");
    expect(first.examples).toHaveLength(1);
    expect(example.type).toEqual(Option.some("quotation"));
    expect(example.boldTextOffsets).toEqual([
      [4, 7],
      [32, 35],
    ]);
    expect(quotation.slice(4, 7)).toBe("cat");
    expect(entry.senses[1]?.tags).toEqual([]);
    expect(entry.senses[2]?.formOf).toEqual(["kat"]);
  });

  it("reads sounds, forms, related terms and translations", () => {
    const entry = decoded(entryJson);
    expect(entry.sounds[0]?.ipa).toEqual(Option.some("/kæt/"));
    expect(entry.sounds[1]?.oggUrl).toEqual(Option.some("https://upload.wikimedia.org/a.ogg"));
    expect(entry.sounds[1]?.mp3Url).toEqual(Option.none());
    expect(entry.forms).toEqual([{ form: "cats", tags: ["plural"] }]);
    expect(entry.synonyms[0]?.source).toEqual(Option.some("Thesaurus:cat"));
    expect(entry.derived.map((wiktextractRelated) => wiktextractRelated.word)).toEqual(["catlike"]);
    expect(entry.antonyms).toEqual([]);
    expect(entry.translations[0]).toMatchObject({ word: "Katze", code: Option.some("de") });
  });

  it("rejects values with no word", () => {
    expect(Dumps.decodeWiktextractEntry({ lang: "English" })).toEqual(Option.none());
    expect(Dumps.decodeWiktextractEntry([entryJson])).toEqual(Option.none());
    expect(Dumps.decodeWiktextractEntry(null)).toEqual(Option.none());
  });
});

describe("Dumps.wiktextractRecords", () => {
  it.effect("streams entries and reports bad lines with their numbers", () =>
    Effect.gen(function* () {
      const text = `${toJson(entryJson)}\n\nnot json\n${toJson({ pos: "noun" })}\n${toJson({ word: "dog" })}`;
      const records = yield* Stream.make(new TextEncoder().encode(text)).pipe(
        Dumps.wiktextractRecords,
        Stream.runCollect,
      );
      expect(records.map((record) => [Struct.get(record, "_tag"), record.line])).toEqual([
        ["wiktextract", 1],
        ["error", 3],
        ["error", 4],
        ["wiktextract", 5],
      ]);
      const words = yield* Stream.fromIterable(records).pipe(
        Dumps.onlyWiktextractEntries,
        Stream.map((entry) => entry.word),
        Stream.runCollect,
      );
      expect(words).toEqual(["cat", "dog"]);
    }),
  );
});
