/**
 * Narrowing lookups for the tests: each returns the narrowed value or fails
 * the test, so a test body reads the result without a conditional, an early
 * return or a type assertion.
 *
 * @module tests/helpers/narrow
 */

import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import { expect } from "vite-plus/test";

/**
 * `value` narrowed to the member tagged `tag`, failing the test when it is
 * absent or tagged otherwise. `A` may include `undefined` (an array index, an
 * optional chain), which the narrowing removes.
 */
export const expectTagged = <A, const T extends string>(
  value: A,
  tag: T,
): NonNullable<A> & { readonly _tag: T } =>
  P.isTagged(value, tag) ? value : expect.unreachable(`expected ${tag}`);

/**
 * `value` with `null` and `undefined` removed from its type, failing the test
 * (naming `what`) when it is either.
 */
export const expectDefined = <A>(value: A, what: string): NonNullable<A> =>
  P.isNotNullish(value) ? value : expect.unreachable(`${what} missing`);

/** The element at `index` of `xs`, failing the test (naming the index) when it is out of range. */
export const nth = <A>(xs: ReadonlyArray<A>, index: number): A =>
  Option.getOrElse(Arr.get(xs, index), () =>
    expect.unreachable(`no element at index ${index} (length ${xs.length})`),
  );

/**
 * `xs`, failing the test when it has fewer than `n` elements, typed so its
 * first `n` elements are present (for `const [first, second] = atLeast(xs, 2)`).
 */
export function atLeast<A>(xs: ReadonlyArray<A>, n: 1): readonly [A, ...Array<A>];
export function atLeast<A>(xs: ReadonlyArray<A>, n: 2): readonly [A, A, ...Array<A>];
export function atLeast<A>(xs: ReadonlyArray<A>, n: 3): readonly [A, A, A, ...Array<A>];
export function atLeast<A>(xs: ReadonlyArray<A>, n: 4): readonly [A, A, A, A, ...Array<A>];
export function atLeast<A>(xs: ReadonlyArray<A>, n: 5): readonly [A, A, A, A, A, ...Array<A>];
export function atLeast<A>(xs: ReadonlyArray<A>, n: number): ReadonlyArray<A> {
  return xs.length >= n
    ? xs
    : expect.unreachable(`expected at least ${n} elements, got ${xs.length}`);
}
