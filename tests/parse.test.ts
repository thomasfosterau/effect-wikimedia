import { atLeast } from "./helpers/narrow.ts";
import { nth } from "./helpers/narrow.ts";
/**
 * Structural parsing unit tests — that the parser produces the *right* tree,
 * not merely a round-trippable one. Round-trip is proven separately
 * (`roundtrip.test.ts`); here we assert node shapes, nesting, and the
 * documented fail-soft degradations.
 *
 * @module tests/parse
 */

import * as Struct from "effect/Struct";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import { firstNode, isNode } from "./helpers/nodes.ts";
import {
  filter,
  findTemplates,
  getParam,
  type Node,
  parse,
  serialize,
  serializeNode,
  stripToText,
  type Table,
  walk,
} from "../src/wikitext/index.ts";
import { serializeNodes } from "../src/wikitext/index.ts";
import { readFixture } from "./helpers/fixtures.ts";

/** The single top-level node of `src`, asserted to be tag `T`. */
function only<T extends Node["_tag"]>(src: string, tag: T): Extract<Node, { _tag: T }> {
  const doc = parse(src);
  const structural = doc.children.filter(Predicate.not(Predicate.isTagged("Text")));
  expect(structural.length, `expected one ${tag}`).toBe(1);
  expect(structural[0]).toMatchObject({ _tag: tag });
  return firstNode(structural, tag);
}

const text = (nodes: readonly Node[]): string => serializeNodes(nodes);

describe("templates", () => {
  it("parses name and positional + named params", () => {
    const template = only("{{Infobox|a|b|key=value}}", "Template");
    expect(text(template.name)).toBe("Infobox");
    expect(template.params).toHaveLength(3);
    expect(nth(template.params, 0).name).toEqual(Option.none());
    expect(text(nth(template.params, 0).value)).toBe("a");
    expect(text(nth(template.params, 1).value)).toBe("b");
    expect(Option.map(nth(template.params, 2).name, text)).toEqual(Option.some("key"));
    expect(text(nth(template.params, 2).value)).toBe("value");
  });

  it("splits a param on the first equals only", () => {
    const template = only("{{t|k=a=b}}", "Template");
    expect(Option.map(nth(template.params, 0).name, text)).toEqual(Option.some("k"));
    expect(text(nth(template.params, 0).value)).toBe("a=b");
  });

  it("keeps whitespace inside name/value (not on the separators)", () => {
    const template = only("{{ t | k = v }}", "Template");
    expect(text(template.name)).toBe(" t ");
    expect(Option.map(nth(template.params, 0).name, text)).toEqual(Option.some(" k "));
    expect(text(nth(template.params, 0).value)).toBe(" v ");
  });

  it("nests templates in a parameter value", () => {
    const template = only("{{outer|x={{inner|y}}}}", "Template");
    const inner = firstNode(nth(template.params, 0).value, "Template");
    expect(inner).toBeDefined();
    expect(text(inner.name)).toBe("inner");
  });

  it("parses parser functions structurally without evaluating", () => {
    const template = only("{{#if:{{{x|}}}|yes|no}}", "Template");
    expect(text(template.name)).toBe("#if:{{{x|}}}");
    expect(text(nth(template.params, 0).value)).toBe("yes");
    expect(text(nth(template.params, 1).value)).toBe("no");
  });

  it("degrades an unclosed template to text", () => {
    const doc = parse("{{foo|bar");
    expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
  });
});

describe("arguments (triple brace)", () => {
  it("parses name and default", () => {
    const argument = only("{{{name|fallback}}}", "Argument");
    expect(text(argument.name)).toBe("name");
    expect(Option.map(argument.default, text)).toEqual(Option.some("fallback"));
  });

  it("has no default when the pipe is absent", () => {
    const argument = only("{{{1}}}", "Argument");
    expect(text(argument.name)).toBe("1");
    expect(argument.default).toEqual(Option.none());
  });
});

describe("wikilinks", () => {
  it("parses a bare target", () => {
    const wikilink = only("[[London]]", "Wikilink");
    expect(text(wikilink.target)).toBe("London");
    expect(wikilink.segments).toHaveLength(0);
  });

  it("parses target and label", () => {
    const wikilink = only("[[London|the capital]]", "Wikilink");
    expect(text(wikilink.target)).toBe("London");
    expect(wikilink.segments.map(text)).toEqual(["the capital"]);
  });

  it("keeps every pipe segment for file links", () => {
    const wikilink = only("[[File:X.png|thumb|right|caption]]", "Wikilink");
    expect(text(wikilink.target)).toBe("File:X.png");
    expect(wikilink.segments.map(text)).toEqual(["thumb", "right", "caption"]);
  });

  it("degrades an unclosed wikilink to text", () => {
    const doc = parse("[[London");
    expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
  });
});

describe("external links", () => {
  it("parses url and label", () => {
    const externalLink = only("[https://example.org Example]", "ExternalLink");
    expect(externalLink.url).toBe("https://example.org");
    expect(Option.map(externalLink.label, text)).toEqual(Option.some(" Example"));
  });

  it("parses a bare bracketed url", () => {
    const externalLink = only("[https://example.org]", "ExternalLink");
    expect(externalLink.url).toBe("https://example.org");
    expect(externalLink.label).toEqual(Option.none());
  });

  it("leaves a non-url bracket as text", () => {
    const doc = parse("[not a link]");
    expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
  });
});

describe("headings", () => {
  it("parses level and title", () => {
    const heading = only("== Biography ==\n", "Heading");
    expect(heading.level).toBe(2);
    expect(text(heading.title)).toBe(" Biography ");
  });

  it("takes level from the shorter equals run and keeps the surplus raw", () => {
    const heading = only("=== Title ==\n", "Heading");
    expect(heading.level).toBe(2);
    expect(heading.leftEquals).toBe("===");
    expect(heading.rightEquals).toBe("==");
  });

  it("is not a heading when text follows the closing run on the line", () => {
    const doc = parse("== x == trailing\n");
    expect(doc.children.some(Predicate.isTagged("Heading"))).toBe(false);
  });

  it("parses links inside a title", () => {
    const heading = only("== See [[also]] ==\n", "Heading");
    expect(heading.title.some(Predicate.isTagged("Wikilink"))).toBe(true);
  });
});

describe("comments", () => {
  it("parses a closed comment", () => {
    const doc = parse("a<!-- hi -->b");
    const node = doc.children.find(Predicate.isTagged("Comment"));
    expect(node).toMatchObject({ _tag: "Comment", text: " hi ", closed: true });
  });

  it("absorbs an unclosed comment to end of input", () => {
    const doc = parse("a<!-- no end");
    const node = doc.children.find(Predicate.isTagged("Comment"));
    expect(node).toMatchObject({ _tag: "Comment", text: " no end", closed: false });
  });
});

describe("tags", () => {
  it("captures an extension tag body raw", () => {
    const tag = only("<ref>{{cite|x}} '''kept'''</ref>", "Tag");
    expect(tag.name).toBe("ref");
    expect(tag.rawContent).toEqual(Option.some("{{cite|x}} '''kept'''"));
    expect(tag.closeRaw).toEqual(Option.some("</ref>"));
  });

  it("does not parse the raw body of an extension tag as wikitext", () => {
    const doc = parse("<nowiki>[[not a link]]</nowiki>");
    expect(doc.children.filter(Predicate.isTagged("Wikilink"))).toHaveLength(0);
  });

  it("treats presentational tags as flat markers", () => {
    const doc = parse("<div>content</div>");
    const tags = doc.children.filter(Predicate.isTagged("Tag"));
    expect(tags).toHaveLength(2);
    expect(tags[0]).toMatchObject({ name: "div", closing: false });
    expect(tags[1]).toMatchObject({ name: "div", closing: true });
    expect(
      doc.children.some((child) => Predicate.isTagged(child, "Text") && child.text === "content"),
    ).toBe(true);
  });

  it("parses a self-closing tag", () => {
    const tag = only("<br/>", "Tag");
    expect(tag).toMatchObject({ name: "br", selfClosing: true });
  });

  it("keeps a quoted attribute containing '>' inside the tag", () => {
    const tag = only('<span title="a>b">', "Tag");
    expect(tag.raw).toBe('<span title="a>b">');
  });

  it("degrades an unclosed extension tag to an open-only marker", () => {
    const tag = only("<ref>citation with no close", "Tag");
    expect(tag).toMatchObject({ name: "ref", rawContent: Option.none(), closeRaw: Option.none() });
  });
});

describe("html entities", () => {
  it("parses named, decimal, and hex entities", () => {
    const doc = parse("&nbsp;&#160;&#x1F600;");
    const entities = doc.children.filter(isNode("HtmlEntity"));
    expect(entities.map((entity) => entity.raw)).toEqual(["&nbsp;", "&#160;", "&#x1F600;"]);
  });

  // MediaWiki's `CHAR_REFS_REGEX` reads a name as ASCII letters and digits or
  // any non-ASCII character, so its Hebrew and Arabic aliases for `&rlm;`
  // are entities.
  it("parses a named entity whose name has non-ASCII letters", () => {
    const doc = parse("a&רלמ;b&café;c");
    expect(
      doc.children.map((child) => [Struct.get(child, "_tag"), serializeNodes([child])]),
    ).toEqual([
      ["Text", "a"],
      ["HtmlEntity", "&רלמ;"],
      ["Text", "b"],
      ["HtmlEntity", "&café;"],
      ["Text", "c"],
    ]);
  });

  it.each(["&é b", "&café", "&_x;", "&a-b;"])(
    "leaves %s, which is no well-formed named entity, as text",
    (src) => {
      const doc = parse(src);
      expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
    },
  );

  it("leaves a bare ampersand as text", () => {
    const doc = parse("a & b");
    expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
  });
});

describe("bare url autolinking", () => {
  it("recognises a bare http(s) url in running text", () => {
    const autoLink = only("See http://example.org for details.", "AutoLink");
    expect(autoLink.url).toBe("http://example.org");
  });

  it("is case-insensitive on the protocol", () => {
    expect(only("HTTPS://Example.org", "AutoLink").url).toBe("HTTPS://Example.org");
  });

  it("does not link a lone protocol with nothing after it", () => {
    const doc = parse("http:// nope");
    expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
  });

  it.each([
    [".", "."],
    [",", ","],
    [";", ";"],
    [":", ":"],
    ["!", "!"],
    ["?", "?"],
    ["!?!.", "!?!."],
  ])("trims trailing terminal punctuation %s off the link", (trail, expected) => {
    const doc = parse(`See http://example.org${trail} end`);
    const link = firstNode(filter(doc, isNode("AutoLink")), "AutoLink");
    expect(link.url).toBe("http://example.org");
    expect(serialize(doc)).toBe(`See http://example.org${expected} end`);
  });

  it("trims a trailing ) when the url contains no (", () => {
    const doc = parse("(http://example.org)");
    const link = firstNode(filter(doc, isNode("AutoLink")), "AutoLink");
    expect(link.url).toBe("http://example.org");
  });

  it("keeps a trailing ) when the url itself contains a (", () => {
    // MediaWiki checks for presence of `(` anywhere in the match, not paren
    // balance — both closing parens stay part of the link.
    const doc = parse("(http://en.wikipedia.org/wiki/Foo_(bar))");
    const link = firstNode(filter(doc, isNode("AutoLink")), "AutoLink");
    expect(link.url).toBe("http://en.wikipedia.org/wiki/Foo_(bar))");
  });

  it("keeps a trailing entity reference whole instead of splitting off its ;", () => {
    const doc = parse("http://example.org?x=1&amp;");
    const link = firstNode(filter(doc, isNode("AutoLink")), "AutoLink");
    expect(link.url).toBe("http://example.org?x=1&amp;");
  });

  it('stops the url body at whitespace, ], <, > and "', () => {
    expect(only("http://example.org/a b", "AutoLink").url).toBe("http://example.org/a");
    const doc = parse("http://example.org]after");
    const link = firstNode(filter(doc, isNode("AutoLink")), "AutoLink");
    expect(link.url).toBe("http://example.org");
  });

  it("does not double-link a url already inside bracketed external link syntax", () => {
    const doc = parse("[http://example.org label]");
    expect(filter(doc, Predicate.isTagged("AutoLink"))).toHaveLength(0);
    const ext = doc.children.find(isNode("ExternalLink"));
    expect(ext?.url).toBe("http://example.org");
  });

  it("autolinks a bare url immediately following a bracketed link, unaffected by it", () => {
    const doc = parse("[http://a.org A] http://b.org");
    const links = filter(doc, isNode("AutoLink")).filter(isNode("AutoLink"));
    expect(links.map((link) => link.url)).toEqual(["http://b.org"]);
  });

  it("round-trips byte-identically with the link included", () => {
    const src = "Prose http://example.org/path?q=1 more prose.";
    expect(serialize(parse(src))).toBe(src);
  });
});

describe("wikitables", () => {
  it("parses a minimal table with an implicit first row", () => {
    const onlyResult = only("{|\n| a\n|}", "Table");
    expect(onlyResult.open).toBe("\n");
    expect(onlyResult.rows).toHaveLength(1);
    expect(nth(onlyResult.rows, 0).open).toEqual(Option.none());
    expect(nth(onlyResult.rows, 0).cells).toHaveLength(1);
    expect(nth(onlyResult.rows, 0).cells[0]).toMatchObject({ header: false, inline: false });
    expect(text(nth(nth(onlyResult.rows, 0).cells, 0).content)).toBe(" a\n");
  });

  it("distinguishes an explicit |- row (open defined) from the implicit first row", () => {
    const onlyResult = only('{|\n| a\n|- style="x"\n| b\n|}', "Table");
    expect(onlyResult.rows).toHaveLength(2);
    expect(nth(onlyResult.rows, 0).open).toEqual(Option.none());
    expect(nth(onlyResult.rows, 1).open).toEqual(Option.some(' style="x"\n'));
  });

  it("parses header cells and keeps table attributes verbatim", () => {
    const onlyResult = only('{| class="wikitable"\n! Name\n! Age\n|}', "Table");
    expect(onlyResult.open).toBe(' class="wikitable"\n');
    expect(onlyResult.rows).toHaveLength(1);
    expect(nth(onlyResult.rows, 0).cells.map((cell) => cell.header)).toEqual([true, true]);
    expect(nth(onlyResult.rows, 0).cells.map((cell) => text(cell.content))).toEqual([
      " Name\n",
      " Age\n",
    ]);
  });

  it("splits inline cells on || / !! and marks them inline", () => {
    const onlyResult = only("{|\n! A !! B\n|-\n| 1 || 2\n|}", "Table");
    const [headerRow, dataRow] = atLeast(onlyResult.rows, 2);
    expect(headerRow.cells.map((cell) => cell.inline)).toEqual([false, true]);
    expect(headerRow.cells.map((cell) => text(cell.content))).toEqual([" A ", " B\n"]);
    expect(dataRow.cells.map((cell) => cell.inline)).toEqual([false, true]);
    expect(dataRow.cells.map((cell) => text(cell.content))).toEqual([" 1 ", " 2\n"]);
  });

  it("splits a cell's leading attributes from its content on the single pipe", () => {
    const onlyResult = only('{|\n| style="color:red" | content\n|}', "Table");
    const cell = nth(nth(onlyResult.rows, 0).cells, 0);
    expect(cell.attrs).toEqual(Option.some(' style="color:red" '));
    expect(text(cell.content)).toBe(" content\n");
  });

  it("does not split attrs when there is no pipe at all", () => {
    const onlyResult = only("{|\n| just content\n|}", "Table");
    expect(nth(nth(onlyResult.rows, 0).cells, 0).attrs).toEqual(Option.none());
  });

  it("does not misread a wikilink's own pipe as the attrs separator", () => {
    // The documented `Parser::doTableStuff` guard: reject the attrs split
    // when the text before the pipe contains `[[`.
    const onlyResult = only("{|\n| [[Foo|Bar]]\n|}", "Table");
    const cell = nth(nth(onlyResult.rows, 0).cells, 0);
    expect(cell.attrs).toEqual(Option.none());
    const link = firstNode(cell.content, "Wikilink");
    expect(text(link.target)).toBe("Foo");
    expect(link.segments.map(text)).toEqual(["Bar"]);
  });

  it("parses nested formatting and links inside a cell", () => {
    const onlyResult = only("{|\n| '''bold''' and [[Link]] and ''italic''\n|}", "Table");
    const content = nth(nth(onlyResult.rows, 0).cells, 0).content;
    expect(content.some(Predicate.isTagged("Formatting"))).toBe(true);
    expect(content.some(Predicate.isTagged("Wikilink"))).toBe(true);
  });

  it("parses a caption with attributes, split the same way as cells", () => {
    const onlyResult = only('{|\n|+ style="text-align:left" | The caption\n| a\n|}', "Table");
    expect(onlyResult.captions).toHaveLength(1);
    expect(nth(onlyResult.captions, 0).attrs).toEqual(Option.some(' style="text-align:left" '));
    expect(text(nth(onlyResult.captions, 0).content)).toBe(" The caption\n");
  });

  it("extends a cell's content across continuation lines up to the next marker", () => {
    const onlyResult = only("{|\n| line one\nline two\n|-\n| next\n|}", "Table");
    expect(text(nth(nth(onlyResult.rows, 0).cells, 0).content)).toBe(" line one\nline two\n");
  });

  it("parses a nested table inside a cell without confusing its markers for the outer table's", () => {
    const src = "{|\n| outer\n{|\n| inner\n|}\nmore\n|}";
    const onlyResult = only(src, "Table");
    expect(onlyResult.rows).toHaveLength(1);
    const inner = firstNode(nth(nth(onlyResult.rows, 0).cells, 0).content, "Table");
    expect(inner).toBeDefined();
    expect(text(nth(nth(inner.rows, 0).cells, 0).content)).toBe(" inner\n");
  });

  it("treats a |- line as a row marker even where it looks like a negative number", () => {
    const onlyResult = only("{|\n| a\n|-5\n|}", "Table");
    expect(onlyResult.rows).toHaveLength(2);
    expect(nth(onlyResult.rows, 1).open).toEqual(Option.some("5\n"));
    expect(nth(onlyResult.rows, 1).cells).toHaveLength(0);
  });

  it("degrades an unclosed table to text", () => {
    const doc = parse("{|\nrow without a close");
    expect(doc.children.every(Predicate.isTagged("Text"))).toBe(true);
  });

  it("does not recognise {| outside block level (e.g. inside a template parameter)", () => {
    const src = "{{t|{|\nnot a table\n|end}}";
    const doc = parse(src);
    expect(filter(doc, Predicate.isTagged("Table"))).toHaveLength(0);
    expect(serialize(doc)).toBe(src);
  });

  it("round-trips byte-identically with rows, inline cells, and a caption", () => {
    const src =
      '{| class="wikitable"\n|+ Caption\n! A !! B\n|-\n| 1 || style="x" | 2\n|-\n| 3\n| 4\n|}';
    expect(serialize(parse(src))).toBe(src);
  });
});

/** The table `src` parses to, after checking it round-trips and every node's span is its own slice. */
function table(src: string): Table {
  const doc = parse(src);
  expect(serialize(doc)).toBe(src);
  walk(doc, (node) => {
    expect(serializeNode(node), `${Struct.get(node, "_tag")} @ ${node.span.start}`).toBe(
      src.slice(node.span.start, node.span.end),
    );
  });
  return only(src, "Table");
}

/** The trimmed name of every template in `nodes`. */
const names = (nodes: readonly Node[]): string[] =>
  findTemplates(nodes).map((template) => text(template.name).trim());

/** The cells of the first row of the table `src` parses to. */
const firstRowCells = (src: string) => nth(table(src).rows, 0).cells;

describe("wikitables: nested constructs in cells and captions", () => {
  it("keeps a template's own pipe out of the attribute split (the issue's example)", () => {
    const doc = parse("{|\n| {{flag|France}}\n|}");
    const cell = nth(nth(only("{|\n| {{flag|France}}\n|}", "Table").rows, 0).cells, 0);
    expect(cell.attrs).toEqual(Option.none());
    expect(text(cell.content)).toBe(" {{flag|France}}\n");
    expect(names(cell.content)).toEqual(["flag"]);
    expect(findTemplates(doc)).toHaveLength(1);
    expect(stripToText(doc)).toBe(" \n");
  });

  it("(A) keeps a citation in a cell whole, with and without attributes", () => {
    const bare = nth(
      nth(table("{|\n| Paris<ref>{{cite web|url=x}}</ref> {{efn|a=b}}\n|}").rows, 0).cells,
      0,
    );
    expect(bare.attrs).toEqual(Option.none());
    const ref = firstNode(bare.content, "Tag");
    expect(ref).toMatchObject({ name: "ref", rawContent: Option.some("{{cite web|url=x}}") });
    expect(names(bare.content)).toEqual(["efn"]);
    expect(stripToText(bare.content)).toBe(" Paris \n");

    const withAttrs = nth(
      nth(table('{|\n| style="x" | Paris<ref>{{cite web|url=x}}</ref>\n|}').rows, 0).cells,
      0,
    );
    expect(withAttrs.attrs).toEqual(Option.some(' style="x" '));
    expect(text(withAttrs.content)).toBe(" Paris<ref>{{cite web|url=x}}</ref>\n");
  });

  it("(B) keeps a template in an inline cell whole", () => {
    const cells = nth(table("{|\n| a || {{flagicon|FRA}} b\n|}").rows, 0).cells;
    expect(cells).toHaveLength(2);
    expect(cells[1]).toMatchObject({ inline: true, attrs: Option.none() });
    const [flag] = atLeast(findTemplates(nth(cells, 1).content, "flagicon"), 1);
    expect(getParam(flag, 1)).toEqual(Option.some("FRA"));
    expect(stripToText(nth(cells, 1).content)).toBe("  b\n");
  });

  it("(C) doesn't read a template's empty parameter as a cell separator", () => {
    const cells = nth(table("{|\n| {{x||y}} || z\n|}").rows, 0).cells;
    expect(cells.map((cell) => text(cell.content))).toEqual([" {{x||y}} ", " z\n"]);
    const [template] = atLeast(findTemplates(nth(cells, 0).content, "x"), 1);
    expect(template.params.map((param) => text(param.value))).toEqual(["", "y"]);
  });

  it("(D) doesn't read a line inside a multi-line template as a new cell", () => {
    const tableResult = table("{|\n| {{Infobox\n|a=b\n|c=d\n}}\n| next\n|}");
    expect(tableResult.rows).toHaveLength(1);
    const [first, second] = atLeast(nth(tableResult.rows, 0).cells, 2);
    expect(nth(tableResult.rows, 0).cells).toHaveLength(2);
    expect(first.attrs).toEqual(Option.none());
    const [infobox] = atLeast(findTemplates(first.content, "Infobox"), 1);
    expect(getParam(infobox, "a")).toEqual(Option.some("b"));
    expect(getParam(infobox, "c")).toEqual(Option.some("d"));
    expect(text(second.content)).toBe(" next\n");
  });

  it("(D) doesn't read a |- or |} line inside a multi-line template as table structure", () => {
    const tableResult = table("{|\n| {{a\n|-\n|}}\n|}");
    expect(tableResult.rows).toHaveLength(1);
    expect(nth(tableResult.rows, 0).cells).toHaveLength(1);
    expect(names(nth(nth(tableResult.rows, 0).cells, 0).content)).toEqual(["a"]);
  });

  it("splits header cells on !! and attributes on | outside templates", () => {
    const cells = nth(
      table('{|\n! scope="col" | {{abbr|A|Alpha}} !! {{abbr|B|Beta}}\n|}').rows,
      0,
    ).cells;
    expect(
      cells.map((cell) => [cell.header, cell.inline, Option.getOrUndefined(cell.attrs)]),
    ).toEqual([
      [true, false, ' scope="col" '],
      [true, true, undefined],
    ]);
    expect(names(nth(cells, 0).content)).toEqual(["abbr"]);
    expect(names(nth(cells, 1).content)).toEqual(["abbr"]);
  });

  it("doesn't split a header cell on a template parameter that starts with !", () => {
    const cells = nth(table("{|\n! {{x|!!y}}\n|}").rows, 0).cells;
    expect(cells).toHaveLength(1);
    expect(names(nth(cells, 0).content)).toEqual(["x"]);
  });

  it("keeps a template in a caption whole, with and without attributes", () => {
    const bare = nth(table("{|\n|+ {{flag|France}} results\n| a\n|}").captions, 0);
    expect(bare.attrs).toEqual(Option.none());
    expect(names(bare.content)).toEqual(["flag"]);
    const withAttrs = nth(table('{|\n|+ style="x" | {{a|b}}\n| a\n|}').captions, 0);
    expect(withAttrs.attrs).toEqual(Option.some(' style="x" '));
    expect(names(withAttrs.content)).toEqual(["a"]);
  });

  it("steps over arguments, wikilinks, comments and extension tags in every scan", () => {
    const cells = nth(
      table(
        "{|\n| {{{1|a||b}}} [[A||B]] <!-- x || y\n| z --> <nowiki>||\n|</nowiki> <ref name=a/> || w\n|}",
      ).rows,
      0,
    ).cells;
    expect(cells).toHaveLength(2);
    expect(nth(cells, 0).attrs).toEqual(Option.none());
    expect(nth(cells, 0).content.map((node) => Struct.get(node, "_tag"))).toEqual(
      expect.arrayContaining(["Argument", "Wikilink", "Comment", "Tag"]),
    );
    expect(text(nth(cells, 1).content)).toBe(" w\n");
  });

  it("keeps the [[ guard: a wikilink before the first pipe means there are no attributes", () => {
    const cell = nth(nth(table("{|\n| [[A]] | b\n|}").rows, 0).cells, 0);
    expect(cell.attrs).toEqual(Option.none());
    expect(text(cell.content)).toBe(" [[A]] | b\n");
  });

  it("puts a template written in the attributes into attrs", () => {
    const cell = nth(nth(table('{|\n| style="{{x|y}}" | b\n|}').rows, 0).cells, 0);
    expect(cell.attrs).toEqual(Option.some(' style="{{x|y}}" '));
    expect(text(cell.content)).toBe(" b\n");
  });

  it("finds every template across a table's cells and captions", () => {
    const doc = parse(
      "{|\n|+ {{cap|1}}\n! {{h|a}} !! {{h|b}}\n|-\n| {{x||y}} || {{flagicon|FRA}}\n| {{Infobox\n|a=b\n}}\n|}",
    );
    expect(findTemplates(doc).map((template) => text(template.name).trim())).toEqual([
      "cap",
      "h",
      "h",
      "x",
      "flagicon",
      "Infobox",
    ]);
    expect(stripToText(doc)).not.toMatch(/[|}=]/);
  });

  it("matches unbalanced brackets as the rest of the parser does", () => {
    // A closer matches the nearest opener of its kind; an opener of the other
    // kind left open inside it stays literal, as recursive descent leaves it.
    const [braces] = atLeast(firstRowCells("{|\n| {{a|[[b}} || c\n|}"), 1);
    expect(braces.attrs).toEqual(Option.none());
    expect(names(braces.content)).toEqual(["a"]);
    const [link] = atLeast(firstRowCells("{|\n| [[a|{{b]] || c\n|}"), 1);
    expect(link.attrs).toEqual(Option.none());
    expect(link.content.some(Predicate.isTagged("Wikilink"))).toBe(true);
    // Three braces closed by two: the first is literal, the rest a template.
    const [three] = atLeast(firstRowCells("{|\n| {{{a|b}} || c\n|}"), 1);
    expect(three.attrs).toEqual(Option.none());
    expect(text(three.content)).toBe(" {{{a|b}} ");
    // A single `}` or `]` closes nothing.
    expect(
      firstRowCells("{|\n| {{a|b} || c\n|}").map((firstRowCell) =>
        Option.getOrUndefined(firstRowCell.attrs),
      ),
    ).toEqual([" {{a", undefined]);
    // Five braces closed by five: an argument inside a template.
    const [five] = atLeast(firstRowCells("{|\n| {{{{{a|b}}}}} || c\n|}"), 1);
    expect(five.attrs).toEqual(Option.none());
    expect(text(five.content)).toBe(" {{{{{a|b}}}}} ");
  });

  it("treats an unclosed {{, [[, <!-- or <ref> as literal text without swallowing the table", () => {
    Array.forEach(["{{", "{{{", "[[", "<!--", "<ref>"], (open) => {
      const src = `{|\n| ${open}stray\n| b || {{t|c}}\n|-\n| d\n|}\nafter`;
      const tableResult = table(src);
      expect(
        tableResult.rows.map((row) => row.cells.length),
        open,
      ).toEqual([3, 1]);
      expect(nth(nth(tableResult.rows, 0).cells, 2).attrs, open).toEqual(Option.none());
      expect(names(nth(nth(tableResult.rows, 0).cells, 2).content), open).toEqual(["t"]);
      expect(text(nth(nth(tableResult.rows, 1).cells, 0).content), open).toBe(" d\n");
    });
  });
});

describe("wikitables: separators on header and caption lines", () => {
  it("splits a header line on || as well as !!, every piece a header cell", () => {
    const cells = nth(table("{|\n! a || b !! c\n|}").rows, 0).cells;
    expect(
      cells.map((cell) => [
        cell.marker,
        cell.header,
        cell.inline,
        Option.getOrUndefined(cell.attrs),
        text(cell.content),
      ]),
    ).toEqual([
      ["!", true, false, undefined, " a "],
      ["||", true, true, undefined, " b "],
      ["!!", true, true, undefined, " c\n"],
    ]);
    expect(cells.map((cell) => cell.span)).toEqual([
      { start: 3, end: 7 },
      { start: 7, end: 12 },
      { start: 12, end: 17 },
    ]);
  });

  it("splits a header cell's attributes after the || split, not on its first pipe", () => {
    const cells = nth(table('{|\n! scope="col" | a || b\n|}').rows, 0).cells;
    expect(cells.map((cell) => [Option.getOrUndefined(cell.attrs), text(cell.content)])).toEqual([
      [' scope="col" ', " a "],
      [undefined, " b\n"],
    ]);
  });

  it("still splits a data line on || only", () => {
    const cells = nth(table("{|\n| a !! b || c\n|}").rows, 0).cells;
    expect(cells.map((cell) => [cell.marker, cell.header, text(cell.content)])).toEqual([
      ["|", false, " a !! b "],
      ["||", false, " c\n"],
    ]);
  });

  it("doesn't split a header line on a || or !! inside a nested construct", () => {
    const cells = nth(table("{|\n! {{x||y}} [[a|b!!c]] <!-- || --> || d\n|}").rows, 0).cells;
    expect(cells.map((cell) => text(cell.content))).toEqual([
      " {{x||y}} [[a|b!!c]] <!-- || --> ",
      " d\n",
    ]);
  });

  it("splits a |+ line on || into one caption per piece, keeping every character", () => {
    const tableResult = table('{|\n|+ a || style="x" | b !! c\nmore\n|-\n| d\n|}');
    expect(
      tableResult.captions.map((caption) => [
        caption.inline,
        Option.getOrUndefined(caption.attrs),
        text(caption.content),
        caption.span,
      ]),
    ).toEqual([
      [false, undefined, " a ", { start: 3, end: 8 }],
      [true, ' style="x" ', " b !! c\nmore\n", { start: 8, end: 35 }],
    ]);
    expect(tableResult.rows).toHaveLength(1);
  });
});

/** The table's captions and rows in source order, as `caption:<text>` / `row:<cell texts>`. */
const layout = (target: Table): string[] => {
  const last = target.rows.length;
  const captionsAt = (index: number): string[] =>
    target.captions
      .filter((caption) => Math.min(Math.max(caption.row, 0), last) === index)
      .map((caption) => `caption:${text(caption.content).trim()}`);
  return [
    ...target.rows.flatMap((row, index) => [
      ...captionsAt(index),
      `row:${row.cells.map((cell) => text(cell.content).trim()).join(",")}`,
    ]),
    ...captionsAt(last),
  ];
};

describe("wikitables: a caption after a row or cell", () => {
  it("keeps a caption between two cells where it was, ending the first row (the issue's first repro)", () => {
    const tableResult = table("{|\n|a\n|+cap\n|b\n|}");
    expect(layout(tableResult)).toEqual(["row:a", "caption:cap", "row:b"]);
    expect(tableResult.rows.map((row) => [Option.getOrUndefined(row.open), row.span])).toEqual([
      [undefined, { start: 3, end: 6 }],
      [undefined, { start: 12, end: 15 }],
    ]);
    expect(tableResult.captions.map((caption) => [caption.row, caption.span])).toEqual([
      [1, { start: 6, end: 12 }],
    ]);
  });

  it("keeps a caption after a bare |- where it was (the issue's second repro)", () => {
    const tableResult = table("{|\n|-\n|+cap\n|a\n|}");
    expect(layout(tableResult)).toEqual(["row:", "caption:cap", "row:a"]);
    expect(nth(tableResult.rows, 0).open).toEqual(Option.some("\n"));
  });

  it("gives every piece of a mid-table |+ … || … line the same row", () => {
    const tableResult = table("{|\n|a\n|+ c1 || c2\n|b\n|}");
    expect(layout(tableResult)).toEqual(["row:a", "caption:c1", "caption:c2", "row:b"]);
    expect(tableResult.captions.map((caption) => [caption.row, caption.inline])).toEqual([
      [1, false],
      [1, true],
    ]);
  });

  it("places leading, middle and trailing captions in order", () => {
    const tableResult = table("{|\n|+c1\n|-\n|a\n|+c2\n|+c3\n|-\n|b\n|+c4\n|}");
    expect(layout(tableResult)).toEqual([
      "caption:c1",
      "row:a",
      "caption:c2",
      "caption:c3",
      "row:b",
      "caption:c4",
    ]);
    expect(tableResult.captions.map((caption) => caption.row)).toEqual([0, 1, 1, 2]);
  });
});

describe("wikitables: the -{ attribute guard", () => {
  it("reads a cell with -{ before its first | as all content (the issue's example)", () => {
    const cells = nth(table("{|\n| -{ a|b }- || c\n|}").rows, 0).cells;
    expect(cells.map((cell) => [Option.getOrUndefined(cell.attrs), text(cell.content)])).toEqual([
      [undefined, " -{ a|b }- "],
      [undefined, " c\n"],
    ]);
  });

  it("applies the guard to a caption", () => {
    const [caption] = atLeast(table("{|\n|+ -{zh-hans:简;zh-hant:繁}- | x\n|}").captions, 1);
    expect(caption.attrs).toEqual(Option.none());
    expect(text(caption.content)).toBe(" -{zh-hans:简;zh-hant:繁}- | x\n");
  });

  it("keeps attributes when -{ comes only after the first |, or inside a template", () => {
    expect(nth(nth(table('{|\n| style="x" | -{ a }-\n|}').rows, 0).cells, 0).attrs).toEqual(
      Option.some(' style="x" '),
    );
    expect(nth(nth(table('{|\n| {{t|-{}} style="x" | a\n|}').rows, 0).cells, 0).attrs).toEqual(
      Option.some(' {{t|-{}} style="x" '),
    );
  });

  it("doesn't step over -{ … }- when splitting cells, as MediaWiki doesn't", () => {
    const cells = nth(table("{|\n| -{ a || b }-\n|}").rows, 0).cells;
    expect(cells.map((cell) => text(cell.content))).toEqual([" -{ a ", " b }-\n"]);
  });
});

/** The one construct `src` parses to, as `[tag, start, end]`, after checking it round-trips. */
function sole(src: string): readonly [string, number, number] {
  const doc = parse(src);
  expect(serialize(doc)).toBe(src);
  const structural = doc.children.filter(Predicate.not(Predicate.isTagged("Text")));
  expect(structural.length).toBe(1);
  return [
    Struct.get(nth(structural, 0), "_tag"),
    nth(structural, 0).span.start,
    nth(structural, 0).span.end,
  ];
}

describe("openers closed only at the page end", () => {
  // Past the nesting limit (100), so the memos that make these linear are
  // all exercised; only the last opener closes, as before they were added.
  it.each([
    ["{{", `${"{{\n".repeat(150)}}}`, "Template", 447],
    ["{{{", `${"{{{\n".repeat(150)}}}}`, "Argument", 596],
    ["[[", `${"[[\n".repeat(150)}]]`, "Wikilink", 447],
    ["{|", `${"{|\n".repeat(150)}|}\n`, "Table", 447],
  ] as const)("closes only the last of a page of %s lines", (_, src, tag, start) => {
    expect(sole(src)).toEqual([tag, start, src.length - (tag === "Table" ? 1 : 0)]);
  });

  it("closes only the last {{ of a page of {| and {{ lines, in a template not a table", () => {
    const src = `${"{|\n| {{\n".repeat(150)}|}\n}}`;
    expect(sole(src)).toEqual(["Template", src.length - 8, src.length]);
  });

  it("keeps a template that closes inside one whose parameters never do", () => {
    expect(sole("{{a|{{b|c}}")).toEqual(["Template", 4, 11]);
  });
});

const ada = readFixture("ada-lovelace.txt");

layer(NodeServices.layer)(
  "regression: existing vocabulary is unaffected by tables/autolink",
  (it) => {
    it.effect(
      "still round-trips a real article with no tables or bare urls, byte-identically",
      () =>
        Effect.gen(function* () {
          const source = yield* ada;
          expect(serialize(parse(source))).toBe(source);
        }),
    );

    it.effect("introduces no Table or AutoLink nodes into content that has neither", () =>
      Effect.gen(function* () {
        const doc = parse(yield* ada);
        expect(
          filter(doc, Predicate.or(Predicate.isTagged("Table"), Predicate.isTagged("AutoLink"))),
        ).toHaveLength(0);
      }),
    );

    it("does not mistake ordinary prose words starting with h/H for a url", () => {
      const src = "History, Hello, high hopes, and Http (no protocol) stay ordinary text.";
      const doc = parse(src);
      expect(filter(doc, Predicate.isTagged("AutoLink"))).toHaveLength(0);
      expect(serialize(doc)).toBe(src);
    });

    it("does not mistake a template/argument/link kitchen sink for table syntax", () => {
      const src =
        "{{Infobox|a|b=c}} {{{arg|def}}} [[Wikilink|label]] [https://example.org ext] " +
        "== Heading ==\n'''bold''' ''italic'' <ref>cite</ref> &nbsp; <!-- c -->";
      const doc = parse(src);
      expect(
        filter(doc, Predicate.or(Predicate.isTagged("Table"), Predicate.isTagged("AutoLink"))),
      ).toHaveLength(0);
      expect(serialize(doc)).toBe(src);
    });
  },
);
