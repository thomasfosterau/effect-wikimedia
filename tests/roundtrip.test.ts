/**
 * The headline acceptance criteria for the wikitext parser:
 *
 * - **Corpus round-trip**: recorded real-article fixtures (including
 *   pathological nesting) parse without error and `serialize(parse(x)) === x`
 *   byte-for-byte.
 * - **Span fidelity**: every node in a freshly-parsed tree serializes to
 *   exactly its own source slice — the local invariant that composes to the
 *   whole-document guarantee and underpins splice edits.
 * - **Fuzz never-throws / always round-trips**: arbitrary byte strings parse
 *   without throwing and round-trip exactly.
 *
 * @module tests/roundtrip
 */

import { it, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Struct from "effect/Struct";
import * as Arbitrary from "effect/Arbitrary";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { type Node, parse, serialize, serializeNode, walk } from "../src/wikitext/index.ts";
import { readFixture, readFixtureNames } from "./helpers/fixtures.ts";

/**
 * The recorded wikitext fixtures, named here so each gets its own tests; the
 * first test below fails if `tests/fixtures/` holds a `.txt` this list lacks.
 */
const FIXTURES = ["ada-lovelace.txt", "pathological.txt", "tables-and-autolinks.txt"] as const;

/** Asserts `serialize(node) === source.slice(span)` for every node, recursively. */
function assertSpanFidelity(source: string, doc: ReturnType<typeof parse>): void {
  walk(doc, (node: Node) => {
    const slice = source.slice(node.span.start, node.span.end);
    expect(serializeNode(node), `node ${Struct.get(node, "_tag")} @ ${node.span.start}`).toBe(
      slice,
    );
  });
}

layer(NodeServices.layer)("corpus round-trip", (it) => {
  it.effect("tests every .txt fixture", () =>
    Effect.gen(function* () {
      expect(Array.sort(yield* readFixtureNames(".txt"), Order.String)).toEqual([...FIXTURES]);
    }),
  );

  Array.forEach(FIXTURES, (name) => {
    it.effect(`round-trips ${name} byte-identically`, () =>
      Effect.gen(function* () {
        const text = yield* readFixture(name);
        const doc = parse(text);
        expect(serialize(doc)).toBe(text);
      }),
    );

    it.effect(`preserves span fidelity for every node in ${name}`, () =>
      Effect.gen(function* () {
        const text = yield* readFixture(name);
        const doc = parse(text);
        assertSpanFidelity(text, doc);
      }),
    );

    it.effect(`tiles ${name} contiguously with no gaps`, () =>
      Effect.gen(function* () {
        const text = yield* readFixture(name);
        const doc = parse(text);
        const cursor = Array.reduce(doc.children, 0, (start, node) => {
          expect(node.span.start).toBe(start);
          return node.span.end;
        });
        expect(cursor).toBe(text.length);
      }),
    );
  });
});

// ── property-based fuzz ────────────────────────────────────────────────

// An alphabet skewed toward the structural delimiters that stress the
// parser, plus a little prose and whitespace.
const FUZZ_ALPHABET = "{}[]<>|='\"&#;-!/*abcde 12\nö".split("");

/** Strings of up to 200 characters from {@link FUZZ_ALPHABET}, shrinking toward shorter ones. */
const Wikiish = Arbitrary.array(Arbitrary.schema(Schema.Literals(FUZZ_ALPHABET)), {
  maxLength: 200,
}).pipe(Arbitrary.map(Array.join("")));

describe("fuzz: never throws, always round-trips", () => {
  it.prop(
    "round-trips random structural strings",
    [Wikiish],
    ([input]) => {
      expect(serialize(parse(input))).toBe(input);
    },
    { arbitrary: { runs: 5000 } },
  );

  it("survives adversarial delimiter storms", () => {
    const cases = [
      "{".repeat(500),
      "{{".repeat(300),
      "[".repeat(500),
      "'".repeat(400),
      "<".repeat(300),
      "=".repeat(200),
      "{{{{{{{{{{a}}}}}}}}}}".repeat(50),
      "[[".repeat(200) + "]]".repeat(200),
      "<!--".repeat(100),
      "&#".repeat(200),
      "|=".repeat(300),
    ];
    Array.forEach(cases, (input) => {
      let out = "";
      expect(
        () => {
          out = serialize(parse(input));
        },
        `input: ${input.slice(0, 20)}…`,
      ).not.toThrow();
      expect(out).toBe(input);
    });
  });

  it("round-trips deeply nested input past the recursion bound without throwing", () => {
    const input = "{{".repeat(400) + "x" + "}}".repeat(400);
    let out = "";
    expect(() => {
      out = serialize(parse(input));
    }).not.toThrow();
    expect(out).toBe(input);
  });
});

// Table-heavy fuzz: the table scans step over nested constructs, so
// mix table markers with their openers and closers, balanced or not.
const TABLE_ATOMS = [
  "|}",
  "\n|+",
  "\n|",
  "\n!",
  "\n|-",
  "||",
  "!!",
  "|",
  "!",
  "{|",
  "{{",
  "}}",
  "{{{",
  "}}}",
  "[[",
  "]]",
  "<!--",
  "-->",
  "<ref>",
  "</ref>",
  "<nowiki>",
  "</nowiki>",
  "<ref name=a/>",
  "\n",
  "a",
  " ",
  "=",
  "{",
  "}",
  "[",
  "]",
  "<",
  ">",
];

/**
 * Tables of up to 60 {@link TABLE_ATOMS}, with or without a caption line and
 * the closing `|}`.
 */
const RandomTable = Arbitrary.all({
  caption: Arbitrary.schema(Schema.Boolean),
  atoms: Arbitrary.array(Arbitrary.schema(Schema.Literals(TABLE_ATOMS)), { maxLength: 60 }),
  closed: Arbitrary.schema(Schema.Boolean),
}).pipe(
  Arbitrary.map(({ caption, atoms, closed }) => {
    const out = (caption ? "{|\n|+" : "{|\n") + atoms.join("");
    return closed ? `${out}\n|}` : out;
  }),
);

describe("fuzz: tables with nested constructs", () => {
  it.prop(
    "round-trips random tables with every span its own source slice",
    [RandomTable],
    ([input]) => {
      const doc = parse(input);
      expect(serialize(doc)).toBe(input);
      assertSpanFidelity(input, doc);
    },
    { arbitrary: { runs: 3000 } },
  );
});
