/**
 * Performance floors for the wikitext parser, run by `vp run test:perf`
 * outside the coverage-instrumented unit suite. Each case parses the same
 * generator at `n / 2` and `4n` and requires the time to grow about linearly
 * (≈ 8×; quadratic would be ≈ 64×), so a slow or contended runner, which
 * slows both runs alike, cannot fail it. Absolute timings are logged, not
 * asserted.
 *
 * @module tests/parse.perf
 */

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Array from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { it, layer } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { parse, serialize } from "../src/wikitext/index.ts";
import { readFixture } from "./helpers/fixtures.ts";

/** One parse of `src`, in ms. */
const parseTime = (src: string): number => {
  const t0 = performance.now();
  parse(src);
  return performance.now() - t0;
};

/**
 * The best of `runs` timed parses of each of `small` and `large`, in ms, after
 * a JIT warm-up. The runs alternate, so a runner that slows down part-way
 * slows both alike.
 */
function bestParseTimes(small: string, large: string, runs = 12): readonly [number, number] {
  Array.makeBy(3, () => [parse(small), parse(large)]);
  const pairs = Array.makeBy(runs, () => [parseTime(small), parseTime(large)] as const);
  return [
    Math.min(...Array.map(pairs, ([amount]) => amount)),
    Math.min(...Array.map(pairs, ([, bound]) => bound)),
  ];
}

/** How much larger the large input is than the small one. */
const SCALE = 8;

/**
 * Linear growth makes the ratio about 8 and quadratic about 64. The parser
 * itself grows a little faster than linear (about n^1.25, from allocating the
 * larger tree), so typical ratios are 10 to 14; 28 leaves room for a noisy
 * runner while a quadratic regression still fails by more than twice over.
 */
const MAX_GROWTH = 28;

/**
 * Parses `generate(n / 2)` and `generate(4 * n)`, logs both timings, and fails
 * when the larger took more than {@link MAX_GROWTH} times as long. Both
 * inputs must also round-trip.
 */
const expectLinear = (name: string, generate: (n: number) => string, count: number) =>
  Effect.gen(function* () {
    const small = generate(Math.round((4 * count) / SCALE));
    const large = generate(4 * count);
    const [smallTime, largeTime] = bestParseTimes(small, large);
    const ratio = largeTime / smallTime;
    yield* Console.log(
      `[perf] parse ${name}: ${small.length} chars ${smallTime.toFixed(2)} ms, ` +
        `${large.length} chars ${largeTime.toFixed(2)} ms (×${ratio.toFixed(1)})`,
    );
    expect(ratio).toBeLessThan(MAX_GROWTH);
    expect(serialize(parse(large))).toBe(large);
  });

layer(NodeServices.layer)("performance floor", (it) => {
  it.effect("parses a large article in linear time", () =>
    Effect.gen(function* () {
      const ada = yield* readFixture("ada-lovelace.txt");
      yield* expectLinear("a large article", (count) => `${ada}\n`.repeat(count), 60);
    }),
  );
});

/** A one-cell wikitable holding `content`. */
const tableCell = (content: string): string => `{|\n| ${content}\n|}\n`;

// The table scans step over nested constructs using one linear
// bracket-matching pass. These guard against that turning quadratic, which
// recursive descent does on unclosed braces: each failed `{{` rescans the rest
// of the input (a first attempt that skipped with the parser's own `try*`
// methods took 84 ms on a fifth of `strayTable`, growing as the square of its
// length).
describe("performance floor: wikitables", () => {
  const row =
    '|-\n| {{flagicon|FRA}} [[France]] || style="x" | 1<ref>{{cite web|url=http://x|title=y}}</ref>' +
    ' || {{Infobox\n|a=b\n}}\n! scope="row" | {{abbr|A|B}} !! [[a|b]] <!-- c -->\n';
  // Long closing runs: matching must consume a run of `}` or `]` in one pass,
  // not rescan the rest of the run after each 2- or 3-character match.
  Array.forEach(
    [
      [
        "a table of templates and citations",
        (count: number) => `{|\n${row.repeat(count)}|}\n`,
        250,
      ],
      [
        "a table with an unclosed {{ in every row",
        (count: number) => `{|\n${"|-\n| {{stray a || b\n| c\n".repeat(count)}|}\n`,
        2000,
      ],
      [
        "a cell holding one long run of { then of }",
        (count: number) => tableCell(`${"{".repeat(count)}${"}".repeat(count)}`),
        40_000,
      ],
      [
        "a cell holding one long run of [[ then of ]]",
        (count: number) => tableCell(`${"[[".repeat(count)}${"]]".repeat(count)}`),
        20_000,
      ],
      [
        "a cell holding [[{{ runs closed only by }}",
        (count: number) => tableCell(`${"[[{{".repeat(count)}${"}}".repeat(count)}`),
        10_000,
      ],
    ] as const,
    ([name, generate, count]) =>
      it.effect(`parses ${name} in linear time`, () => expectLinear(name, generate, count)),
  );
});

/** A wikitable of `rows` rows, each opening its first cell with `cell`. */
const repeatedCellRows = (cell: string, rows: number): string =>
  `{|\n${`|-\n| ${cell} || b\n| c\n`.repeat(rows)}|}\n`;

// An unclosed opener whose close is searched for past the region it sits in,
// or a construct that rescans the rest of the input before failing,
// costs time quadratic in the number of openers. Each close search is
// now remembered, and a table, template, argument or wikilink that cannot
// close fails at once. Before the fix these took 0.4 s to 14 s each; with
// it, a few tens of ms at most.
describe("performance floor: unclosed openers", () => {
  Array.forEach(
    [
      [
        "a table with an unclosed <!-- in every row",
        (count: number) => repeatedCellRows("<!-- x", count),
        8000,
      ],
      [
        "a table with an unclosed <ref> in every row",
        (count: number) => repeatedCellRows("<ref>x", count),
        12_000,
      ],
      ["a page of unclosed <ref> lines", (count: number) => "<ref>x\n".repeat(count), 20_000],
      ["a page of unclosed {| lines", (count: number) => "{|\n".repeat(count), 13_334],
      ["a page of unclosed {| and {{ lines", (count: number) => "{|\n| {{\n".repeat(count), 5000],
      ["a page of unclosed [[ lines", (count: number) => "[[\n".repeat(count), 13_334],
    ] as const,
    ([name, generate, count]) =>
      it.effect(`parses ${name} in linear time`, () => expectLinear(name, generate, count)),
  );
});

// Openers that do close, but only at the very end of the page: each
// opener nests the next, up to the parser's depth limit, and once the
// innermost has failed every enclosing one walked the rest of the page again,
// so the openers failed in time quadratic in their number. Before the fix
// these took 0.5 s to 8 s each on a developer machine (the last over a
// minute on a loaded one); with it, a few ms each.
describe("performance floor: openers closed only at the page end", () => {
  Array.forEach(
    [
      [
        "a page of {| lines closed by one |}",
        (count: number) => `${"{|\n".repeat(count)}|}\n`,
        8000,
      ],
      ["a page of {{ lines closed by one }}", (count: number) => `${"{{\n".repeat(count)}}}`, 4000],
      [
        "a page of {{{ lines closed by one }}}",
        (count: number) => `${"{{{\n".repeat(count)}}}}`,
        4000,
      ],
      ["a page of [[ lines closed by one ]]", (count: number) => `${"[[\n".repeat(count)}]]`, 4000],
      [
        "a page of {| and {{ lines closed at its end",
        (count: number) => `${"{|\n| {{\n".repeat(count)}|}\n}}`,
        2000,
      ],
    ] as const,
    ([name, generate, count]) =>
      it.effect(`parses ${name} in linear time`, () => expectLinear(name, generate, count)),
  );
});
