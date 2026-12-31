import { it } from "@effect/vitest";
import type * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";
import * as Wikitext from "../src/wikitext/index.ts";
import { failingSeeds } from "./helpers/fuzz.ts";

const PAGES: Array.NonEmptyReadonlyArray<string> = [
  `{{Infobox person|name=[[Ada|A]]|born={{birth date|1815|12|10}}|x={{{1|d}}}}}\n'''Ada''' was ''a'' [[File:x.jpg|thumb|c [[l]]]] <ref name="a">{{cite web|url=http://x.y|title=T}}</ref><ref name="a"/>\n== H ==\n* a\n** b\n#: c\n;t:d\n{| class="w"\n|+ cap\n! h1 !! h2\n|-\n| a || b\n| colspan=2 | c\n|}\n<!-- c --><nowiki>[[x]]</nowiki>&nbsp;&amp;[http://a b] __TOC__\n`,
  `#REDIRECT [[Foo#Bar|z]]\n<math>a<b</math>'''''x''' y''\n----\n{{#if:a|b|c}} -{zh-hans:a;zh-hant:b}-`,
];

describe("mutated wikitext", () => {
  it.effect("serializes back to the same text", () =>
    Effect.gen(function* () {
      expect(
        yield* failingSeeds(PAGES, (text: string) =>
          Effect.sync(() => Wikitext.serialize(Wikitext.parse(text)) === text),
        ),
      ).toEqual([]);
    }),
  );

  it.effect("has views of its sections, infoboxes, citations, lists and paragraphs", () =>
    Effect.gen(function* () {
      expect(
        yield* failingSeeds(PAGES, (text: string) =>
          Effect.sync(() => {
            const page = Wikitext.parse(text);
            Wikitext.sections(page);
            Wikitext.infoboxes(page);
            Wikitext.citations(page);
            Wikitext.lists(page);
            Wikitext.paragraphs(page);
            Wikitext.redirectTarget(page);
            return true;
          }),
        ),
      ).toEqual([]);
    }),
  );
});
