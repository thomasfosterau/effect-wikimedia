/**
 * Mutation fuzzing: runs a check on seeded mutations of valid input. The same
 * seed always gives the same input, so a failure replays.
 */
import * as Array from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/** A draw below `below`, from a seeded Lehmer generator. */
type Draw = (below: number) => number;

const drawFrom = (seed: number): Draw => {
  let state = (seed % 2147483646) + 1;
  return (below) => {
    state = (state * 48271) % 2147483647;
    return state % Math.max(1, below);
  };
};

/** Text that parsers tend to mishandle, whatever their format. */
const AWKWARD = [
  "\0",
  "\uFEFF",
  "\uD800",
  "\u{1D4B3}",
  "\r",
  "\n",
  "\t",
  " ",
  '"',
  "'",
  "\\",
  "%",
  "-1",
  "1e999",
  "99999999999999999999",
  "__proto__",
  "toString",
] as const;

const pick = <A>(values: Array.NonEmptyReadonlyArray<A>, draw: Draw): A =>
  values[draw(values.length)] ?? values[0];

/** One edit of `text` between `from` and `to`, taking spliced text from `other`. */
type Edit = (text: string, from: number, to: number, other: string, draw: Draw) => string;

const EDITS: Array.NonEmptyReadonlyArray<Edit> = [
  // Delete, truncate.
  (text, from, to) => text.slice(0, from) + text.slice(to),
  (text, from) => text.slice(0, from),
  // Repeat a slice up to 32 times: what shows superlinear time and deep recursion.
  (text, from, to, _, draw) =>
    text.slice(0, from) + text.slice(from, to).repeat(2 ** draw(6)) + text.slice(from),
  // Insert awkward text, or replace a slice with one from another seed.
  (text, from, _to, _other, draw) => text.slice(0, from) + pick(AWKWARD, draw) + text.slice(from),
  (text, from, to, other, draw) => {
    const at = draw(other.length);
    return text.slice(0, from) + other.slice(at, at + draw(200)) + text.slice(to);
  },
  // Overwrite one character.
  (text, from, _to, _other, draw) =>
    text.slice(0, from) + String.fromCharCode(draw(128)) + text.slice(from + 1),
];

/** `seed`'s input: one of `samples` with one to five edits, at most 20,000 characters. */
const mutate = (samples: Array.NonEmptyReadonlyArray<string>, seed: number): string => {
  const draw = drawFrom(seed);
  return Array.reduce(Array.range(0, draw(5)), pick(samples, draw), (text) => {
    const from = draw(text.length + 1);
    const to = Math.min(text.length, from + 1 + draw(120));
    return pick(EDITS, draw)(text, from, to, pick(samples, draw), draw).slice(0, 20_000);
  });
};

/** Inputs per check; set `FUZZ_RUNS` for a longer run. */
const fuzzRuns = Config.Int("FUZZ_RUNS").pipe(Config.withDefault(400));

/** Far above what 20,000 characters take, far below exponential time. */
const SLOW_MS = 3000;

/**
 * The seeds of the mutations of `samples` that `check` returns `false` for or
 * takes too long on. A typed failure is a right answer to broken input; a
 * defect fails the test by itself.
 */
export const failingSeeds = <E>(
  samples: Array.NonEmptyReadonlyArray<string>,
  check: (text: string) => Effect.Effect<boolean, E>,
) =>
  Effect.gen(function* () {
    const seeds = Array.range(1, yield* fuzzRuns);
    return yield* Effect.filter(seeds, (seed) =>
      Effect.suspend(() => {
        const start = performance.now();
        return Effect.orElseSucceed(check(mutate(samples, seed)), () => true).pipe(
          Effect.map((ok) => !ok || performance.now() - start > SLOW_MS),
        );
      }),
    );
  });
