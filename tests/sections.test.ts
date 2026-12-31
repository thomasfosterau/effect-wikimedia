import { atLeast } from "./helpers/narrow.ts";
import { nth } from "./helpers/narrow.ts";
/**
 * The section view: the heading tree over a parsed document, its
 * MediaWiki nesting and numbering (in-table headings included), and the
 * lossless partition back to the AST.
 *
 * @module tests/sections
 */

import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import {
  type Document,
  filter,
  type Node,
  parse,
  type Section,
  sections,
  serialize,
  serializeNodes,
} from "../src/wikitext/index.ts";
import { readFixture } from "./helpers/fixtures.ts";

/** A section's heading (when it has one) followed by its own nodes. */
const ownNodes = (section: Section): readonly Node[] =>
  Option.match(section.heading, {
    onNone: () => section.nodes,
    onSome: (h) => [h, ...section.nodes],
  });

const slice = (doc: Document, span: { start: number; end: number }): string =>
  doc.source.slice(span.start, span.end);

/** The invariants every section list holds against its document. */
function expectLossless(doc: Document): readonly Section[] {
  const all = sections(doc);
  const topLevel = all.filter((section) => Option.isNone(section.table));
  expect(topLevel.flatMap(ownNodes)).toEqual(doc.children);
  expect(topLevel.map((section) => serializeNodes(ownNodes(section))).join("")).toBe(
    serialize(doc),
  );
  Array.forEach(all, (section) => {
    expect(slice(doc, section.span)).toBe(serializeNodes(ownNodes(section)));
    expect(section.fullSpan.start).toBe(section.span.start);
    Array.forEach(section.children, (child) => {
      expect(nth(all, child).parent).toEqual(Option.some(section.index));
      expect(nth(all, child).fullSpan.end).toBeLessThanOrEqual(section.fullSpan.end);
    });
  });
  // The numbering counts every heading the parser built, at any depth.
  const headings = filter(doc, (node) => Predicate.isTagged(node, "Heading"));
  expect(all.slice(1).map((section) => Option.getOrUndefined(section.heading))).toEqual(headings);
  expect(nth(all, 0).span.start).toBe(0);
  expect(nth(topLevel, topLevel.length - 1).span.end).toBe(doc.source.length);
  return all;
}

const outline = (all: readonly Section[]) =>
  all.map(({ index, level, title, parent, children, table }) => ({
    index,
    level,
    title: Option.getOrUndefined(title),
    parent: Option.getOrUndefined(parent),
    children,
    inTable: Option.isSome(table),
  }));

layer(NodeServices.layer)("sections", (it) => {
  it("always has a lead, even for an empty page", () => {
    const all = sections(parse(""));
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({
      index: 0,
      heading: Option.none(),
      level: 0,
      title: Option.none(),
      parent: Option.none(),
      children: [],
      table: Option.none(),
      nodes: [],
      span: { start: 0, end: 0 },
      fullSpan: { start: 0, end: 0 },
    });
  });

  it("gives a heading-free page one lead section holding every node", () => {
    const doc = parse("Just '''prose''' and a [[link]].\n");
    const all = expectLossless(doc);
    expect(all).toHaveLength(1);
    expect(nth(all, 0).nodes).toEqual(doc.children);
    expect(nth(all, 0).span).toEqual({ start: 0, end: doc.source.length });
    expect(nth(all, 0).fullSpan).toEqual(nth(all, 0).span);
  });

  it("gives an empty lead to a page that opens on a heading", () => {
    const doc = parse("== A ==\nbody\n");
    const [lead, section] = atLeast(sections(doc), 2);
    expect(lead.nodes).toEqual([]);
    expect(lead.span).toEqual({ start: 0, end: 0 });
    expect(Option.getOrUndefined(section.heading)).toBe(doc.children[0]);
    expect(serializeNodes(section.nodes)).toBe("\nbody\n");
  });

  it("nests by MediaWiki's rule, level jumps and shallower restarts included", () => {
    const doc = parse(
      [
        "lead",
        "== A ==",
        "a",
        "==== A.1 ====",
        "x",
        "=== A.2 ===",
        "== B ==",
        "= C =",
        "== C.1 ==",
      ].join("\n"),
    );
    expect(outline(expectLossless(doc))).toEqual([
      { index: 0, level: 0, title: undefined, parent: undefined, children: [], inTable: false },
      { index: 1, level: 2, title: "A", parent: undefined, children: [2, 3], inTable: false },
      { index: 2, level: 4, title: "A.1", parent: 1, children: [], inTable: false },
      { index: 3, level: 3, title: "A.2", parent: 1, children: [], inTable: false },
      { index: 4, level: 2, title: "B", parent: undefined, children: [], inTable: false },
      { index: 5, level: 1, title: "C", parent: undefined, children: [6], inTable: false },
      { index: 6, level: 2, title: "C.1", parent: 5, children: [], inTable: false },
    ]);
  });

  it("gives fullSpan the text action=edit&section=N replaces", () => {
    const doc = parse("== A ==\na\n=== A.1 ===\nx\n== B ==\nb");
    const [lead, firstSection, a1, secondSection] = atLeast(expectLossless(doc), 4);
    expect(slice(doc, lead.fullSpan)).toBe("");
    expect(slice(doc, firstSection.span)).toBe("== A ==\na\n");
    expect(slice(doc, firstSection.fullSpan)).toBe("== A ==\na\n=== A.1 ===\nx\n");
    expect(slice(doc, a1.fullSpan)).toBe("=== A.1 ===\nx\n");
    expect(slice(doc, secondSection.fullSpan)).toBe("== B ==\nb");
  });

  it("reads the title as trimmed plain text and keeps the heading node", () => {
    const doc = parse("== [[Ada Lovelace|Ada]] &amp; {{lang|fr|x}} '''life''' ==\n");
    const [, section] = atLeast(sections(doc), 2);
    expect(section.title).toEqual(Option.some("Ada &  life"));
    expect(Option.getOrUndefined(section.heading)).toBe(doc.children[0]);
    expect(section.level).toBe(2);
  });

  it("passes its options to stripToText for the title", () => {
    const doc = parse("== {{lang|fr|Bonjour}} ==\n");
    const [, section] = atLeast(sections(doc, { templates: { lang: () => "Bonjour" } }), 2);
    expect(section.title).toEqual(Option.some("Bonjour"));
  });

  it("keeps the surplus equals of an unbalanced heading in the title", () => {
    const [, section] = atLeast(sections(parse("=== Surplus ==\n")), 2);
    expect(section.level).toBe(2);
    expect(section.title).toEqual(Option.some("= Surplus"));
  });

  it("does not see a heading inside a template parameter", () => {
    const all = sections(parse("{{Box|\n== Not a heading ==\n}}\n"));
    expect(all).toHaveLength(1);
  });

  it("holds the document's own node objects", () => {
    const doc = parse("lead\n== A ==\nbody [[x]]\n");
    const [lead, section] = atLeast(sections(doc), 2);
    expect(lead.nodes[0]).toBe(doc.children[0]);
    expect(section.nodes.at(-1)).toBe(doc.children.at(-1));
  });

  describe("headings inside table cells", () => {
    const source = [
      "== A ==",
      "{|",
      "|",
      "=== In a cell ===",
      "x",
      "|-",
      "|",
      "== Also in a cell ==",
      "y",
      "|}",
      "== B ==",
      "b",
    ].join("\n");
    const doc = parse(source);
    const table = doc.children.find((node) => Predicate.isTagged(node, "Table"));

    it("counts them in MediaWiki's numbering and nesting", () => {
      expect(outline(expectLossless(doc))).toEqual([
        { index: 0, level: 0, title: undefined, parent: undefined, children: [], inTable: false },
        { index: 1, level: 2, title: "A", parent: undefined, children: [2], inTable: false },
        { index: 2, level: 3, title: "In a cell", parent: 1, children: [], inTable: true },
        {
          index: 3,
          level: 2,
          title: "Also in a cell",
          parent: undefined,
          children: [],
          inTable: true,
        },
        { index: 4, level: 2, title: "B", parent: undefined, children: [], inTable: false },
      ]);
    });

    it("leaves the table whole in its section and points the in-table sections at it", () => {
      const [, firstSection, inCell, alsoInCell, secondSection] = atLeast(sections(doc), 5);
      expect(firstSection.nodes).toContain(table);
      expect(inCell.table).toEqual(Option.some(table));
      expect(Option.getOrUndefined(inCell.table)).toBe(table);
      expect(inCell.nodes).toEqual([]);
      expect(slice(doc, inCell.span)).toBe("=== In a cell ===");
      expect(slice(doc, alsoInCell.span)).toBe("== Also in a cell ==");
      expect(slice(doc, firstSection.span)).toBe(source.slice(0, source.indexOf("== B ==")));
      expect(slice(doc, secondSection.span)).toBe("== B ==\nb");
    });

    it("gives fullSpan MediaWiki's text-level edit range, cutting into the table", () => {
      const [lead, firstSection, inCell, alsoInCell, secondSection] = atLeast(sections(doc), 5);
      expect(slice(doc, lead.fullSpan)).toBe("");
      expect(slice(doc, firstSection.fullSpan)).toBe(source.slice(0, source.indexOf("== Also")));
      expect(slice(doc, inCell.fullSpan)).toBe("=== In a cell ===\nx\n|-\n|\n");
      expect(slice(doc, alsoInCell.fullSpan)).toBe("== Also in a cell ==\ny\n|}\n");
      expect(slice(doc, secondSection.fullSpan)).toBe("== B ==\nb");
    });

    it("finds them in nested tables and ends the lead's edit range at the first", () => {
      const nested = parse("lead\n{|\n|\n{|\n|\n== Deep ==\n|}\n|}\n");
      const [lead, deep] = atLeast(expectLossless(nested), 2);
      expect(deep.title).toEqual(Option.some("Deep"));
      expect(Option.getOrUndefined(deep.table)).toBe(nested.children[1]);
      expect(slice(nested, lead.span)).toBe(nested.source);
      expect(slice(nested, lead.fullSpan)).toBe("lead\n{|\n|\n{|\n|\n");
    });
  });

  it.effect.each(["ada-lovelace.txt", "pathological.txt", "tables-and-autolinks.txt"])(
    "partitions the %s fixture losslessly",
    (name) =>
      Effect.gen(function* () {
        expectLossless(parse(yield* readFixture(name)));
      }),
  );

  it.effect("outlines the Ada Lovelace fixture", () =>
    Effect.gen(function* () {
      expect(outline(sections(parse(yield* readFixture("ada-lovelace.txt"))))).toEqual([
        { index: 0, level: 0, title: undefined, parent: undefined, children: [], inTable: false },
        {
          index: 1,
          level: 2,
          title: "Biography",
          parent: undefined,
          children: [2],
          inTable: false,
        },
        { index: 2, level: 3, title: "Early life", parent: 1, children: [], inTable: false },
        { index: 3, level: 2, title: "See also", parent: undefined, children: [], inTable: false },
      ]);
    }),
  );
});
