/**
 * `parse(source, { offset })`: spans in a larger text, for a fragment
 * parsed out of a page such as a `<ref>` body.
 *
 * @module tests/parse-offset
 */

import * as Struct from "effect/Struct";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import {
  type Document,
  filter,
  type Node,
  parse,
  serializeNodes,
  type Tag,
} from "../src/wikitext/index.ts";
import { readFixture } from "./helpers/fixtures.ts";

/** Every node at any depth, in document order. */
const allNodes = (doc: Document): readonly Node[] => filter(doc, () => true);

layer(NodeServices.layer)("parse with an offset", (it) => {
  it.effect.each(["ada-lovelace.txt", "tables-and-autolinks.txt", "pathological.txt"])(
    "shifts every span in %s by the offset and changes nothing else",
    (name) =>
      Effect.gen(function* () {
        const source = yield* readFixture(name);
        const plain = parse(source);
        const shifted = parse(source, { offset: 1000 });
        expect(shifted.source).toBe(source);
        expect(shifted.span).toEqual({ start: 1000, end: 1000 + source.length });
        const before = allNodes(plain);
        const after = allNodes(shifted);
        expect(after).toHaveLength(before.length);
        Array.forEach(Array.zip(before, after), ([firstNode, secondNode]) => {
          expect(Struct.get(secondNode, "_tag")).toBe(Struct.get(firstNode, "_tag"));
          expect(secondNode.span).toEqual({
            start: firstNode.span.start + 1000,
            end: firstNode.span.end + 1000,
          });
          expect(serializeNodes([secondNode])).toBe(serializeNodes([firstNode]));
        });
      }),
  );

  it("gives a <ref> body spans in its page, so the page's text slices to each node", () => {
    const page =
      "Ada wrote notes.<ref>See [[Charles Babbage]] and {{cite book|title=Notes}}.</ref> End.";
    const ref = filter(parse(page), Predicate.isTagged("Tag")).find(
      (node): node is Tag => Predicate.isTagged(node, "Tag") && node.name === "ref",
    );
    expect(ref).toBeDefined();
    if (ref === undefined || Option.isNone(ref.rawContent)) return;
    const offset = page.indexOf(ref.rawContent.value);
    const body = parse(ref.rawContent.value, { offset });
    const link = filter(body, Predicate.isTagged("Wikilink"))[0];
    expect(link).toBeDefined();
    if (link === undefined) return;
    expect(page.slice(link.span.start, link.span.end)).toBe("[[Charles Babbage]]");
    Array.forEach(allNodes(body), (node) => {
      expect(page.slice(node.span.start, node.span.end)).toBe(serializeNodes([node]));
    });
  });

  it("is the plain parse for offset 0 or no options", () => {
    expect(parse("a [[b]] {{c}}", { offset: 0 })).toEqual(parse("a [[b]] {{c}}"));
    expect(parse("a [[b]]", {})).toEqual(parse("a [[b]]"));
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2])(
    "throws a RangeError for the offset %s",
    (offset) => {
      expect(() => parse("x", { offset })).toThrow(RangeError);
    },
  );
});
