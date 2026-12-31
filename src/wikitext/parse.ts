/**
 * The wikitext parser: raw wikitext in, a typed {@link Document}
 * out. Fail-soft by construction — every construct either matches whole or
 * fails without consuming input, so its opening delimiter degrades to
 * {@link Text}. The parser therefore *never throws* and *always tiles* its
 * input (see the invariants in `./ast.ts`), which is what makes the
 * round-trip and fuzz guarantees hold.
 *
 * ## Design notes
 *
 * - **Parser combinators.** The grammar is written with
 *   `@thomasfosterau/effect-parse`: each construct (template, argument,
 *   wikilink, external link, autolink, comment, tag, entity, apostrophe run,
 *   heading, table) is a `Parser` over the source string, composed from
 *   literals, token sets, `alt`, `seq`, `repeat` and `dispatch`. Its cursor
 *   is the scanner: there is no pre-tokenization pass, so every byte is
 *   accounted for (essential for exact round-trip). The few steps that need
 *   per-parse state or move the cursor non-locally (the fragment loop, the
 *   table line scans) are `Parser.make` steps over the same cursor.
 * - **Per-parse state** lives in the `Session` service in the parse
 *   `State`'s context: the failed-open memo, the nesting depth and the
 *   table scans' bracket map. A bounded region (a heading title, a table
 *   cell) narrows `State.end`, so nested constructs cannot consume past it.
 * - **Brace disambiguation.** At a run of braces, a run of three or more is
 *   tried as an argument `{{{…}}}` first, then a template `{{…}}`; leftover
 *   braces fall through to text. This matches the common real cases; the
 *   round-trip guarantee holds for *any* disambiguation because the
 *   serializer is the exact inverse of whatever the parser chose.
 * - **Bold/italic.** Apostrophe runs become flat {@link Formatting} marker
 *   nodes carrying their literal apostrophes; the bold/italic *role* is
 *   resolved per line by `./quotes.ts` (MediaWiki's
 *   apostrophe-jungle algorithm). Marker nodes — rather than balanced
 *   open/close subtrees — keep round-trip trivial on the pathological input
 *   that apostrophes routinely produce.
 * - **HTML tags.** Extension tags (`nowiki`, `ref`, …) capture their body
 *   raw; presentational tags (`div`, `b`, …) are flat markers whose content
 *   is ordinary wikitext. See {@link Tag}.
 * - **Recursion is depth-bounded** ({@link MAX_DEPTH}) so adversarial deep
 *   nesting degrades to text instead of overflowing the stack.
 *
 * @copyright Thomas Foster
 * @module wikitext/parse
 */

import { Ascii, Input, Parser, Token } from "@thomasfosterau/effect-parse";
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import {
  type Argument,
  type AutoLink,
  type Comment,
  type Document,
  EXTENSION_TAGS,
  type ExternalLink,
  type Formatting,
  type Heading,
  type HtmlEntity,
  type Node,
  type Span,
  type Param,
  type Table,
  type TableCaption,
  type TableCell,
  type TableRow,
  type Tag,
  type Template,
  type Text,
  type Wikilink,
} from "./ast.ts";
import { type BracketEnds, matchBrackets } from "./brackets.ts";
import { repeatWhile, seek } from "./cursor.ts";
import { resolveQuotes } from "./quotes.ts";

/** Recursion ceiling; deeper nesting degrades to text (fail-soft, no throw). */
const MAX_DEPTH = 100;

/**
 * Whether a tag name is one of {@link EXTENSION_TAGS}, tested as one
 * anchored alternation: the parser asks at every `<`, and a `HashSet` lookup
 * (hashing the name, then walking the trie) made a tag-heavy article parse
 * about a tenth slower. The names are lowercase ASCII letters, so
 * none needs escaping.
 */
const EXTENSION_TAG_NAME = new RegExp(
  `^(?:${Array.join(Array.fromIterable(EXTENSION_TAGS), "|")})$`,
);

const NEWLINE = 0x0a;
const PIPE = 0x7c;
const BANG = 0x21;
const SLASH = 0x2f;
const SEMICOLON = 0x3b;
const APOSTROPHE = 0x27;

/** The cursor every parser here reads: the source string. */
type State = Input.State<string>;

/** The per-parse state the grammar shares (see {@link Session}). */
interface SessionState {
  /**
   * Opens (template / argument / wikilink / external link / table) that
   * already failed, keyed by offset, region end and kind (see
   * `memoFailure`), so a later attempt at the same spot
   * returns at once. Without this, adversarial delimiter storms (`{{{{{{…`)
   * backtrack exponentially — argument-then-template at every position, each
   * recursing. The memo collapses the work to O(n²) worst case. The key
   * includes the region end, since the same spot can be scanned under a
   * narrowed heading-title or table-cell bound.
   */
  readonly failed: MutableHashSet.MutableHashSet<number>;
  /**
   * For each offset, a bit per kind (`1 << kind`) set once anything of that
   * kind failed there, under any region end: a check that rules out most
   * lookups in `failed` without hashing.
   */
  readonly failedKinds: Uint8Array;
  /** How many fragments enclose the cursor; constructs stop at {@link MAX_DEPTH}. */
  depth: number;
  /**
   * Where each bracketed construct in the source ends (`matchBrackets`),
   * built on the first table scan that needs it.
   */
  nestedEnds: Option.Option<BracketEnds>;
  /** The last search for each closing delimiter (see {@link nextClose}), keyed by delimiter. */
  readonly closes: MutableHashMap.MutableHashMap<string, CloseSearch>;
  /**
   * Where a stopped fragment ran to the region end (see `fragment`): for
   * each {@link Stop} (by `id`), the region end plus one at each offset a
   * fragment with that stop started from and ran to that end without
   * meeting it, or `0`. Built for a stop when the first such fragment ends.
   */
  readonly doomed: Int32Array[];
  /**
   * Where each nested table a table's filler steps over ends (see
   * `nestedTableEnd`), keyed by its `{|` line's offset and the region end.
   */
  readonly tableEnds: MutableHashMap.MutableHashMap<number, number>;
}

/** A result one parser remembers for the rest of a parse (see `perSession`), and where it ended. */
interface Remembered<V> {
  readonly value: V;
  readonly end: number;
}

/**
 * A cache that one parser keeps for each parse, keyed as `failed` is:
 * created on the parse's first use, and dropped with the parse's session.
 * Each memoised parser makes its own, so a cache holds one parser's results,
 * of one type.
 */
function perSession<V>(): (s: SessionState) => MutableHashMap.MutableHashMap<number, V> {
  const caches = new WeakMap<SessionState, MutableHashMap.MutableHashMap<number, V>>();
  return (sessionState) => {
    const known = caches.get(sessionState);
    if (known !== undefined) return known;
    const created = MutableHashMap.empty<number, V>();
    caches.set(sessionState, created);
    return created;
  };
}

/** A match of a closing delimiter in the source: where it starts, and its length. */
interface CloseMatch {
  readonly index: number;
  readonly length: number;
}

/** One {@link nextClose} search: the offset it ran from, and its first match (if any). */
interface CloseSearch {
  readonly from: number;
  readonly match: Option.Option<CloseMatch>;
}

/** The per-parse state, provided to the grammar through the parse context. */
class Session extends Context.Service<Session, SessionState>()(
  "effect-wikimedia/WikitextSession",
) {}

/** A parser over wikitext source that reads the parse's {@link Session}. */
type WikiParser<A> = Parser.Parser<A, never, Session>;

/**
 * The parse's {@link Session}: every `WikiParser` runs only on the cursor
 * `parse` builds, whose context is `Context.make(Session, …)`. The cursor
 * types its context as empty, so this reads it as effect-parse's own
 * `Parser.service` does.
 */
const session = (state: State): SessionState => Context.getUnsafe(state.context, Session);

const literal = Token.literal;
const pipe = literal("|");

// ── custom combinators ────────────────────────────────────────────────

/**
 * The kinds of open the failure memo distinguishes, and the `|`-separated
 * tails of templates and wikilinks (see {@link segmentsThenClose}).
 */
const Open = {
  Argument: 0,
  Template: 1,
  Wikilink: 2,
  ExternalLink: 3,
  Table: 4,
  TemplateTail: 5,
  WikilinkTail: 6,
} as const;
const OPEN_KINDS = 7;

type OpenKind = (typeof Open)[keyof typeof Open];

/** The memo key for `kind` at `pos` under the current region end. */
const memoKey = (state: State, pos: number, kind: OpenKind): number =>
  (pos * (state.input.length + 1) + state.end) * OPEN_KINDS + kind;

/** Whether `kind` already failed at `pos` under the current region end. */
function hasFailed(state: State, sessionState: SessionState, pos: number, kind: OpenKind): boolean {
  return (
    ((sessionState.failedKinds[pos] ?? 0) & (1 << kind)) !== 0 &&
    MutableHashSet.has(sessionState.failed, memoKey(state, pos, kind))
  );
}

/** Records that `kind` failed at `pos` under the current region end. */
function addFailed(state: State, sessionState: SessionState, pos: number, kind: OpenKind): void {
  sessionState.failedKinds[pos] = (sessionState.failedKinds[pos] ?? 0) | (1 << kind);
  MutableHashSet.add(sessionState.failed, memoKey(state, pos, kind));
}

/**
 * Fails at once where `self` already failed at this offset under this region
 * end (see {@link SessionState.failed}), and records each new failure.
 *
 * One level short of {@link MAX_DEPTH}, `self`'s fragments open nothing, so
 * what it parses depends only on the offset and the region end: there its
 * successes are remembered too (in a cache of its own, `perSession`). Openers
 * that close only at the page end reach that level over and over, and a
 * template there with a parameter on every later line would otherwise
 * parse the rest of the page each time.
 */
function memoFailure<A>(kind: OpenKind, self: WikiParser<A>): WikiParser<A> {
  const deepest = perSession<Remembered<A>>();
  return Parser.make((state) => {
    const sessionState = session(state);
    const pos = state.pos;
    if (hasFailed(state, sessionState, pos, kind)) return state.backtrack("Fail");
    if (sessionState.depth < MAX_DEPTH - 1) {
      const value = self.step(state);
      if (value === Input.Fail) addFailed(state, sessionState, pos, kind);
      return value;
    }
    const key = memoKey(state, pos, kind);
    const cache = deepest(sessionState);
    const known = MutableHashMap.get(cache, key);
    if (Option.isSome(known)) {
      state.pos = known.value.end;
      return known.value.value;
    }
    const stepResult = self.step(state);
    if (stepResult === Input.Fail) addFailed(state, sessionState, pos, kind);
    else MutableHashMap.set(cache, key, { value: stepResult, end: state.pos });
    return stepResult;
  });
}

/**
 * `segment`s each after a `|`, then `close`: the tail of a template (its
 * parameters, then `}}`) or of a wikilink (its segments, then `]]`). When
 * it fails, it fails from every `|` it passed, so those are remembered
 * (under `kind`, as in {@link memoFailure}) and a later tail that reaches
 * one fails at once. One level short of {@link MAX_DEPTH}, where its
 * segments open nothing, a tail that succeeds is remembered from every `|`
 * it passed too (in a cache of its own, `perSession`), and a later one there
 * that reaches one of them ends as it did.
 *
 * Openers that close only at the page end each nest the next, so they share
 * their tails: without this, a page of lines each opening a template, with
 * a `|` between them, would have every template up to {@link MAX_DEPTH}
 * deep parse each later line as one of its parameters.
 */
function segmentsThenClose<A>(
  kind: OpenKind,
  segment: WikiParser<A>,
  close: string,
): WikiParser<A[]> {
  const closing = literal(close);
  const next = Parser.preceded(pipe, segment);
  const tails = perSession<Remembered<TailFrom<A>>>();
  return Parser.make((state) => {
    const sessionState = session(state);
    const deep = sessionState.depth >= MAX_DEPTH - 1;
    const cache = deep ? Option.some(tails(sessionState)) : Option.none();
    const passed: number[] = [];
    const segments: A[] = [];
    let tail: Option.Option<A[]> = Option.none();
    repeatWhile(undefined, () => {
      if (hasFailed(state, sessionState, state.pos, kind)) return false;
      const known = Option.flatMap(cache, (remembered) => knownTail(state, remembered, kind));
      if (Option.isSome(known)) {
        tail = Option.some(rememberTail(state, cache, kind, passed, [...segments, ...known.value]));
        return false;
      }
      passed.push(state.pos);
      if (closing.step(state) !== Input.Fail) {
        tail = Option.some(rememberTail(state, cache, kind, passed, segments));
        return false;
      }
      const at = state.pos;
      const stepResult = next.step(state);
      if (stepResult === Input.Fail) {
        state.pos = at;
        return false;
      }
      segments.push(stepResult);
      return true;
    });
    if (Option.isSome(tail)) return tail.value;
    Array.forEach(passed, (pos) => addFailed(state, sessionState, pos, kind));
    return state.backtrack("Fail");
  });
}

/** The tail from one `|` of a remembered one (see `segmentsThenClose`): its segments from there on. */
interface TailFrom<A> {
  readonly segments: readonly A[];
  readonly from: number;
}

/**
 * The segments of the remembered tail of `kind` that passed the cursor (see
 * `segmentsThenClose`), from the cursor on, with the cursor moved to where
 * it ended; `None` when none did.
 */
function knownTail<A>(
  state: State,
  cache: MutableHashMap.MutableHashMap<number, Remembered<TailFrom<A>>>,
  kind: OpenKind,
): Option.Option<A[]> {
  return Option.map(MutableHashMap.get(cache, memoKey(state, state.pos, kind)), (known) => {
    state.pos = known.end;
    return known.value.segments.slice(known.value.from);
  });
}

/**
 * Remembers the tail ending at the cursor from each `|` it `passed` (see
 * `segmentsThenClose`), when the tail is one level short of
 * {@link MAX_DEPTH} (`cache` is `Some`); tails are not remembered elsewhere.
 */
function rememberTail<A>(
  state: State,
  cache: Option.Option<MutableHashMap.MutableHashMap<number, Remembered<TailFrom<A>>>>,
  kind: OpenKind,
  passed: readonly number[],
  segments: A[],
): A[] {
  Option.map(cache, (remembered) =>
    Array.forEach(passed, (pos, from) => {
      MutableHashMap.set(remembered, memoKey(state, pos, kind), {
        value: { segments, from },
        end: state.pos,
      });
    }),
  );
  return segments;
}

/**
 * The first match of a closing delimiter at or after `from` anywhere in the
 * source (not only the current region), found by `search`, which must
 * return the leftmost match at or after the offset it is given. The last
 * search per `key` is remembered: its match is also the first one for any
 * later offset up to that match (or, with no match, any later offset at
 * all), so a run of unclosed openers (`<!--`, `<ref>`, `{|`) costs one scan
 * of the source rather than one per opener.
 */
function nextClose(
  state: State,
  key: string,
  from: number,
  search: (from: number) => Option.Option<CloseMatch>,
): Option.Option<CloseMatch> {
  const closes = session(state).closes;
  const last = Option.getOrUndefined(MutableHashMap.get(closes, key));
  // `last.match` is returned as stored, so a repeat search allocates nothing.
  if (
    last !== undefined &&
    last.from <= from &&
    (Option.isNone(last.match) || from <= last.match.value.index)
  ) {
    return last.match;
  }
  const match = search(from);
  MutableHashMap.set(closes, key, { from, match });
  return match;
}

/** {@link nextClose} for a fixed string. */
function nextLiteral(state: State, needle: string, from: number): Option.Option<CloseMatch> {
  return nextClose(state, needle, from, (at) => {
    const index = state.input.indexOf(needle, at);
    return index < 0 ? Option.none() : Option.some({ index, length: needle.length });
  });
}

/**
 * `match` when it lies wholly within the current region, else `None`. It
 * returns its argument rather than a new `Option`, so the check allocates
 * nothing.
 */
const inRegion = (state: State, match: Option.Option<CloseMatch>): Option.Option<CloseMatch> =>
  Option.isSome(match) && match.value.index + match.value.length <= state.end
    ? match
    : Option.none();

/**
 * Succeeds, consuming nothing, when `close` occurs in the rest of the
 * region, and fails otherwise. A construct that can only end at `close`
 * checks this first, so a run of unclosed openers fails each at once
 * instead of scanning the rest of the input each.
 */
const canClose = (close: string): WikiParser<void> =>
  Parser.make((state) =>
    Option.isSome(inRegion(state, nextLiteral(state, close, state.pos)))
      ? undefined
      : state.backtrack("Verify"),
  );

/** Runs `self` one nesting level deeper (see {@link MAX_DEPTH}). */
function nested<A>(self: WikiParser<A>): WikiParser<A> {
  return Parser.make((state) => {
    const sessionState = session(state);
    sessionState.depth++;
    const stepResult = self.step(state);
    sessionState.depth--;
    return stepResult;
  });
}

/**
 * Parses `[start, end)` alone with `parser` (narrowing the region so
 * nothing nested can reach past `end`), then leaves the cursor at `end`.
 */
function fragmentWithin(
  state: State,
  start: number,
  end: number,
  parser: WikiParser<Node[]>,
): Node[] {
  const savedEnd = state.end;
  state.pos = start;
  state.end = end;
  const nodes = parser.step(state);
  state.end = savedEnd;
  state.pos = end;
  return nodes === Input.Fail ? [] : nodes;
}

const atLineStart = (state: State, pos: number): boolean =>
  pos === 0 || state.input.charCodeAt(pos - 1) === NEWLINE;

/** Succeeds, consuming nothing, at the start of a line. */
const lineStart: WikiParser<void> = Parser.make((state) =>
  atLineStart(state, state.pos) ? undefined : state.backtrack("Verify"),
);

// ── fragments ────────────────────────────────────────────────────────

/**
 * Characters that may start a construct or a stop delimiter. Text between
 * them is taken in one run; at one of them the constructs are tried first.
 */
const SPECIAL = "{[<&'=hH|]}";
const PLAIN_TEXT = Token.takeTill(SPECIAL, { min: 1 });

/**
 * A membership table for a set of ASCII characters, indexed by char code: a
 * lookup the fragment loop makes at every special character, so cheaper
 * than a `Set` (anything at or above 0x80 reads `undefined`, i.e. absent).
 */
function asciiTable(chars: Iterable<string>): Uint8Array {
  const table = new Uint8Array(0x80);
  Array.forEach(Array.fromIterable(chars), (char) => {
    table[char.charCodeAt(0)] = 1;
  });
  return table;
}

const SPECIAL_CODES = asciiTable(SPECIAL);

const text = (src: string, start: number, end: number): Text => ({
  _tag: "Text",
  span: { start, end },
  text: src.slice(start, end),
});

/**
 * The delimiters that end a fragment, such as `}}` and `|` inside a
 * template. `first` holds their first characters, so the fragment tries
 * `parser` only where one of them can start.
 */
interface Stop {
  /** Tells stops apart: an index into {@link SessionState.doomed}. */
  readonly id: number;
  /**
   * Whether running to the region end without meeting the stop dooms the
   * construct the fragment sits in (see `markDoomed`): every stop but
   * {@link NO_STOP}.
   */
  readonly dooms: boolean;
  readonly delimiters: readonly string[];
  readonly first: Uint8Array;
  readonly parser: WikiParser<unknown>;
}

// Plain module state: every stop is built once, while this module loads, and
// its id indexes a per-parse array on the hot path, so no `Ref` is needed.
let stops = 0;

const stopAt = (...delimiters: readonly string[]): Stop => ({
  id: stops++,
  dooms: true,
  delimiters,
  first: asciiTable(delimiters.map((delimiter) => delimiter.charAt(0))),
  parser: Parser.alt(...delimiters.map((delimiter) => literal(delimiter))),
});
/** No stop: the fragment runs to the region end (a document, a heading title, a table cell). */
const NO_STOP: Stop = { ...stopAt(), dooms: false };

/** Whether a {@link Stop} delimiter starts at the cursor (consuming nothing). */
function atStop(state: State, stop: Stop): boolean {
  if (stop.first[state.input.charCodeAt(state.pos)] !== 1) return false;
  const start = state.pos;
  const matched = stop.parser.step(state) !== Input.Fail;
  state.pos = start;
  return matched;
}

/**
 * Where the first `stop` delimiter at or after the cursor starts, when one
 * ends within the region; otherwise the region end. Every delimiter starts
 * with a {@link SPECIAL} character, so this is where a fragment that opens
 * no construct stops. The searches are {@link nextClose}'s, so a run of
 * such fragments over the same text scans it once.
 */
function firstStop(state: State, stop: Stop): number {
  return Array.reduce(stop.delimiters, state.end, (first, delimiter) => {
    const match = inRegion(state, nextLiteral(state, delimiter, state.pos));
    return Option.isSome(match) ? Math.min(first, match.value.index) : first;
  });
}

/**
 * Records that a fragment with `stop` that started at `from` ran to the
 * region end (where the cursor is) without meeting it, if it did, so a later one with the same stop and region end
 * that reaches `from` jumps to that end (see `fragment`).
 *
 * A fragment's walk from an offset depends only on that offset, its stop
 * and the region end, so the later walk would run to the end as well. Every
 * construct a stopped fragment sits in needs its closing delimiter after
 * the fragment, so a fragment that runs to the region end dooms it: the
 * nodes the jump skips are never used. Without this, a page of openers
 * closed only at its end (`{{` repeated) costs time quadratic in its length,
 * or nearly so: each opener nests the next, up to {@link MAX_DEPTH}, and
 * once the innermost has failed each enclosing fragment walks on over the
 * rest of the page, resuming one character past the opener that failed and
 * so reaching where that opener's own fragment started. Like the failure
 * memo (`memoFailure`), this ignores the nesting depth, which can change a
 * walk only once {@link MAX_DEPTH} cuts it short.
 */
function markDoomed(state: State, stop: Stop, from: number): void {
  if (!stop.dooms || state.pos < state.end) return;
  const doomed = session(state).doomed;
  const marks = doomed[stop.id] ?? new Int32Array(state.input.length + 1);
  doomed[stop.id] = marks;
  marks[from] = state.end + 1;
}

/** Whether a fragment with `stop` already ran from `pos` to the region end (see `markDoomed`). */
function isDoomed(state: State, stop: Stop, pos: number): boolean {
  return stop.dooms && session(state).doomed[stop.id]?.[pos] === state.end + 1;
}

/**
 * The fragment at the cursor when it is too deep to open a construct (see
 * {@link MAX_DEPTH}): one text run up to its stop, found by search rather
 * than by walking it, since every opener tried one level up walks it again:
 * a page of openers closed only at its end would cost time quadratic in its
 * length.
 */
function textToStop(state: State, stop: Stop): Node[] {
  const from = state.pos;
  state.pos = firstStop(state, stop);
  const nodes: Node[] = [];
  pushText(nodes, state.input, from, state.pos);
  return nodes;
}

/**
 * A run of nodes up to `stop` (left unconsumed), the region end, or the end
 * of input; never fails. `block` enables the line-level constructs
 * (headings, tables). Text between constructs is coalesced into one
 * {@link Text} node, and the run's apostrophe markers are resolved by
 * `resolveQuotes`.
 */
function fragment(stop: Stop, block: boolean): WikiParser<Node[]> {
  return Parser.make((state) => {
    const { construct, opens } = block ? blockConstructs : inlineConstructs;
    const src = state.input;
    // Constant for this run: every construct restores the region end
    // before it returns.
    const end = state.end;
    if (session(state).depth >= MAX_DEPTH) return textToStop(state, stop);
    const nodes: Node[] = [];
    const from = state.pos;
    let textStart = from;
    // Whether an apostrophe run (a `Formatting` marker, the only construct
    // opening at `'`) was taken, so `resolveQuotes` has anything to do.
    let quotes = false;
    // One step: a run of plain text, a construct, or a character that opens
    // none; `false` at the stop, the region end, or a doomed offset.
    repeatWhile(undefined, () => {
      const start = state.pos;
      if (start >= end) return false;
      if (isDoomed(state, stop, start)) {
        state.pos = end;
        return false;
      }
      const code = src.charCodeAt(start);
      if (SPECIAL_CODES[code] !== 1) {
        PLAIN_TEXT.step(state);
        return true;
      }
      if (atStop(state, stop)) return false;
      const node = opens[code] !== 1 ? Input.Fail : construct.step(state);
      if (node === Input.Fail) {
        // Not the start of a construct (or one that failed to close): the
        // character belongs to the surrounding text run.
        state.pos = start + 1;
        return true;
      }
      pushText(nodes, src, textStart, start);
      nodes.push(node);
      textStart = state.pos;
      quotes ||= code === APOSTROPHE;
      return true;
    });
    markDoomed(state, stop, from);
    pushText(nodes, src, textStart, state.pos);
    return quotes ? resolveQuotes(nodes, src) : nodes;
  });
}

/** Appends the text run `src[from, to)` to `nodes`, unless it is empty. */
function pushText(nodes: Node[], src: string, from: number, to: number): void {
  if (to > from) nodes.push(text(src, from, to));
}

/** A fragment nested in a construct, one level deeper. */
const inner = (stop: Stop, block = false): WikiParser<Node[]> => nested(fragment(stop, block));

const argumentName = inner(stopAt("}}}", "|"));
const argumentDefault = inner(stopAt("}}}"));
const templatePart = inner(stopAt("}}", "|"));
const paramName = inner(stopAt("}}", "|", "="));
const linkPart = inner(stopAt("]]", "|"));
const externalLabel = inner(stopAt("]"));
const headingTitle = inner(NO_STOP);
const cellContent = inner(NO_STOP, true);

// ── braces: templates and arguments ───────────────────────────────────

const argument: WikiParser<Argument> = memoFailure(
  Open.Argument,
  Parser.map(
    Parser.withSpan(
      Parser.seq(
        literal("{{{"),
        canClose("}}}"),
        argumentName,
        Parser.optional(Parser.preceded(pipe, argumentDefault)),
        literal("}}}"),
      ),
    ),
    ([[, , name, def], span]): Argument => ({
      _tag: "Argument",
      span,
      name,
      default: Option.fromUndefinedOr(def),
    }),
  ),
);

const param: WikiParser<Param> = Parser.map(
  Parser.seq(paramName, Parser.optional(Parser.preceded(literal("="), templatePart))),
  ([first, value]): Param =>
    value === undefined
      ? { name: Option.none(), value: first }
      : { name: Option.some(first), value },
);

const template: WikiParser<Template> = memoFailure(
  Open.Template,
  Parser.map(
    Parser.withSpan(
      Parser.seq(
        literal("{{"),
        canClose("}}"),
        templatePart,
        segmentsThenClose(Open.TemplateTail, param, "}}"),
      ),
    ),
    ([[, , name, params], span]): Template => ({ _tag: "Template", span, name, params }),
  ),
);

// ── tables ────────────────────────────────────────────────────────────
//
// A table is line-oriented: `{|` and its attribute line, then caption
// (`|+`), row (`|-`) and cell (`|` / `!`) marker lines up to `|}`. Each
// marker's attribute text runs to the end of its *logical* line, and a
// cell's content runs on across the non-marker lines that follow it. Cell
// and caption *content* is ordinary wikitext, parsed by a fragment bounded
// to the cell (see `fragmentWithin`), so nested constructs — including a
// nested table — parse normally.
//
// The scans that find a table's structure (where a line ends, the `||`/`!!`
// cell separators, a cell's attribute `|`) step over every nested construct
// whose `|`, `!` or line break belongs to it rather than to the table: a
// template, argument, wikilink, closed comment or extension tag (see
// `findTopLevel`). MediaWiki gets the same effect, wikilinks aside, by
// building tables only after its preprocessor has expanded templates and
// hidden comments and extension tags. Line-start markers are therefore read
// per *logical* line, one whose breaks inside such constructs don't count;
// the filler scan also tracks `{|`/`|}` nesting so a nested table's own
// row/cell lines aren't mistaken for this table's structure.

/**
 * The index just past the nested construct opening at `at` whose `|`, `!`
 * and line breaks belong to it rather than to a table: a template or
 * argument, a wikilink, a closed comment, or an extension tag (body
 * included), as `matchBrackets` matched them. Otherwise `at + 1`, so an
 * opener that never closes is literal text, as MediaWiki's preprocessor
 * reads it. One that closes past the region end is literal too, so a nested
 * table's scan stays inside its cell even where the matcher and the
 * grammar disagree about a construct.
 */
function skipNested(state: State, at: number): number {
  const code = state.input.charCodeAt(at);
  if (code !== 0x7b && code !== 0x5b && code !== 0x3c) return at + 1; // only `{`, `[` and `<` open one
  const sessionState = session(state);
  const ends = Option.isSome(sessionState.nestedEnds)
    ? sessionState.nestedEnds.value
    : buildNestedEnds(state, sessionState);
  const end = ends[at] ?? at;
  return end > at && end <= state.end ? end : at + 1;
}

/** Builds, and stores in `sessionState`, where each bracketed construct in the source ends. */
function buildNestedEnds(state: State, sessionState: SessionState): BracketEnds {
  const ends = matchBrackets(state.input, (index) => extensionTagEnd(state, index));
  sessionState.nestedEnds = Option.some(ends);
  return ends;
}

/**
 * The first index in `[from, to)` at which `test` holds, stepping over each
 * nested construct (see `skipNested`); `to` when there is none.
 */
function findTopLevel(
  state: State,
  from: number,
  to: number,
  test: (state: State, i: number) => boolean,
): number {
  return seek(state, from, to, test, skipNested);
}

/** Whether a line break is at `index`. */
const isNewline = (state: State, index: number): boolean =>
  state.input.charCodeAt(index) === NEWLINE;

/**
 * End of the logical line containing `pos`: the first `\n` outside a nested
 * construct (see `findTopLevel`), exclusive, or the region end. A
 * multi-line template in a cell is therefore part of the line that opens it.
 */
const tableLineEnd = (state: State, pos: number): number =>
  findTopLevel(state, pos, state.end, isNewline);

/** The rest of the logical line, and the newline that ends it. */
const logicalLine: WikiParser<void> = Parser.make((state) => {
  const end = tableLineEnd(state, state.pos);
  state.pos = end < state.end ? end + 1 : end;
});

const isTableMarker = (code: number): boolean => code === BANG || code === PIPE;

/**
 * From a line start, whole logical lines that are not one of this table's
 * own marker lines (`|}`, `|-`, `|+`, `!`, `|`), tracking `{|`/`|}` nesting
 * so a nested table's interior is skipped rather than mistaken for this
 * table's structure. Stops exactly at the next marker line, or the region end.
 */
const tableFiller: WikiParser<void> = Parser.make((state) => {
  repeatWhile(state, fillerLine);
});

/** Steps over one line of {@link tableFiller}'s filler; `false` at a marker line or the region end. */
function fillerLine(state: State): boolean {
  const src = state.input;
  if (state.pos >= state.end || isTableMarker(src.charCodeAt(state.pos))) return false;
  if (src.startsWith("{|", state.pos)) state.pos = nestedTableEnd(state, state.pos);
  else logicalLine.step(state);
  return true;
}

/**
 * Where the nested table whose `{|` line starts at `at` ends: just past the
 * logical line of the `|}` that brings the `{|`/`|}` nesting back to where
 * it was at `at`, or the region end when none does. Each answer is
 * remembered per region end, with those for the tables nested inside it, so
 * a page of `{|` lines closed only at its end, or not at all, scans each
 * line once rather than once per enclosing `{|`.
 */
function nestedTableEnd(state: State, at: number): number {
  const ends = session(state).tableEnds;
  // The `{|` lines open since `at`, innermost last.
  const open: number[] = [];
  const scan: TableScan = { state, open };
  seek(scan, nextTableLine(scan, at), state.end, allClosed, nextTableLine);
  // The `{|` lines still open close only at the region end.
  Array.forEach(open, (line) => MutableHashMap.set(ends, tableKey(state, line), state.end));
  return Option.getOrElse(MutableHashMap.get(ends, tableKey(state, at)), () => state.end);
}

/** The scan in {@link nestedTableEnd}: the cursor, and the `{|` lines open since it began. */
interface TableScan {
  readonly state: State;
  readonly open: number[];
}

/** Whether every `{|` line the scan opened has closed. */
const allClosed = ({ open }: TableScan): boolean => !Array.isReadonlyArrayNonEmpty(open);

/** Steps over the logical line at `line` for the scan, returning where the next starts. */
const nextTableLine = ({ state, open }: TableScan, line: number): number =>
  Option.getOrElse(knownTableEnd(state, line), () => tableLineStep(state, line, open));

/** The key of the `{|` line at `pos` in {@link SessionState.tableEnds}, under the current region end. */
const tableKey = (state: State, pos: number): number => pos * (state.input.length + 1) + state.end;

/** Where the nested table opening at `line` ends, when it is a `{|` line already matched. */
const knownTableEnd = (state: State, line: number): Option.Option<number> =>
  state.input.startsWith("{|", line)
    ? MutableHashMap.get(session(state).tableEnds, tableKey(state, line))
    : Option.none();

/**
 * Steps over the logical line at `line` for `nestedTableEnd`, opening a
 * table at a `{|` line and closing the innermost `open` one at a `|}` line,
 * and returns where the next line starts.
 */
function tableLineStep(state: State, line: number, open: number[]): number {
  const src = state.input;
  if (src.startsWith("{|", line)) open.push(line);
  state.pos = line;
  logicalLine.step(state);
  const closed = src.startsWith("|}", line) ? open.pop() : undefined;
  if (closed !== undefined) {
    MutableHashMap.set(session(state).tableEnds, tableKey(state, closed), state.pos);
  }
  return state.pos;
}

/** A marker's attribute text: the rest of its logical line, then any filler. */
const markerLine: WikiParser<string> = Parser.taken(Parser.seq(logicalLine, tableFiller));

const trailingNewline = Parser.optional(literal("\n"));

/**
 * MediaWiki's single-pipe cell/caption attribute rule (`Parser::doTableStuff`):
 * the first `|` in `[from, to)` outside a nested construct (see
 * `findTopLevel`) splits attributes from content, *unless* a `[[` or a
 * `-{` comes before it (MediaWiki's guard, `/\[\[|-\{/`, against reading a
 * wikilink's or a LanguageConverter rule's surroundings as attributes).
 */
interface CellSplit {
  /** The attribute text, or `None` when no attribute `|` splits the cell. */
  readonly attrs: Option.Option<string>;
  /** Where the cell's content starts. */
  readonly contentStart: number;
}

/** Whether `|`, `[[` or `-{` is at `index` (see {@link splitCellAttrs}). */
function isAttrSplit(state: State, index: number): boolean {
  const code = state.input.charCodeAt(index);
  const next = state.input.charCodeAt(index + 1);
  return code === PIPE || (code === 0x5b && next === 0x5b) || (code === 0x2d && next === 0x7b);
}

function splitCellAttrs(state: State, from: number, to: number): CellSplit {
  const src = state.input;
  const at = findTopLevel(state, from, to, isAttrSplit);
  if (at >= to || src.charCodeAt(at) !== PIPE) return { attrs: Option.none(), contentStart: from };
  return { attrs: Option.some(src.slice(from, at)), contentStart: at + 1 };
}

/** One `||`-separated piece of a cell or caption line (see `linePieces`). */
interface LinePiece {
  readonly span: Span;
  readonly marker: string;
  readonly attrs: Option.Option<string>;
  readonly content: Node[];
}

/**
 * Splits the cell or caption line whose `markerLength`-character marker
 * starts at the cursor into pieces at each separator `isSep` finds outside
 * a nested construct (see `findTopLevel`), as MediaWiki's `handleTables`
 * explodes a line on `||`. Each piece is split into attributes and content
 * by the single-pipe rule; the last runs on through any following
 * non-marker lines. Leaves the cursor at the next marker line.
 *
 * Returns `None` when the last piece runs on to the region end: no
 * `|}` line follows, so the table cannot close, and its cells' content is
 * not parsed. Parsing it first would make a page of `{|` lines, each
 * opening a cell, cost time quadratic in its length, since each table's
 * cell would hold the rest of the page.
 */
function linePieces(
  state: State,
  markerLength: number,
  isSep: (state: State, i: number) => boolean,
): Option.Option<LinePiece[]> {
  const lineEnd = tableLineEnd(state, state.pos);
  const pieces: LinePiece[] = [];
  let closes = false;
  let openStart = state.pos;
  let segStart = state.pos + markerLength;
  // One step: the piece from `segStart`; `false` after the line's last.
  repeatWhile(undefined, () => {
    const sepIdx = findTopLevel(state, segStart, lineEnd, isSep);
    const hasMore = sepIdx < lineEnd;
    const { attrs, contentStart } = splitCellAttrs(state, segStart, sepIdx);
    let contentEnd = sepIdx;
    if (!hasMore) {
      state.pos = lineEnd;
      trailingNewline.step(state);
      tableFiller.step(state);
      contentEnd = state.pos;
      if (contentEnd >= state.end) return false;
    }
    const content = fragmentWithin(state, contentStart, contentEnd, cellContent);
    const marker = state.input.slice(openStart, segStart);
    pieces.push({ span: { start: openStart, end: contentEnd }, marker, attrs, content });
    closes = !hasMore;
    openStart = sepIdx;
    segStart = sepIdx + 2;
    return hasMore;
  });
  return closes ? Option.some(pieces) : Option.none();
}

/** Whether `||` starts at `i`. */
const isDoublePipe = (state: State, index: number): boolean =>
  state.input.charCodeAt(index) === PIPE && state.input.charCodeAt(index + 1) === PIPE;

/** Whether `||` or `!!` starts at `i`: a header line's cell separators. */
const isHeaderSeparator = (state: State, index: number): boolean =>
  isDoublePipe(state, index) ||
  (state.input.charCodeAt(index) === BANG && state.input.charCodeAt(index + 1) === BANG);

/** Rewinds the cursor to `start` and fails, so the caller can try something else there. */
function backtrackTo(state: State, start: number): Input.Fail {
  state.pos = start;
  return state.backtrack("Verify");
}

/**
 * A `|+` caption line, split on `||` into one caption per piece, as
 * MediaWiki emits a `<caption>` per piece.
 */
const tableCaptions: WikiParser<Omit<TableCaption, "row">[]> = Parser.make((state) => {
  const start = state.pos;
  if (literal("|+").step(state) === Input.Fail) return Input.Fail;
  state.pos = start;
  return Option.match(linePieces(state, 2, isDoublePipe), {
    onNone: () => backtrackTo(state, start),
    onSome: (pieces) =>
      pieces.map(({ span, attrs, content }, index): Omit<TableCaption, "row"> => ({
        span,
        inline: index > 0,
        attrs,
        content,
      })),
  });
});

/**
 * Every cell opened on a `!`/`|` marker line, the last one extended across
 * any following non-marker lines. A data line splits on `||`; a header line
 * on `!!` and `||` alike, since MediaWiki rewrites `!!` to `||` there before
 * splitting. Leaves the cursor at the next marker line (or the
 * region end).
 */
const tableCells: WikiParser<TableCell[]> = Parser.make((state) => {
  const src = state.input;
  const first = src.charCodeAt(state.pos);
  if (state.pos >= state.end || !isTableMarker(first)) return state.backtrack("OneOf");
  const header = first === BANG;
  const start = state.pos;
  return Option.match(linePieces(state, 1, header ? isHeaderSeparator : isDoublePipe), {
    onNone: () => backtrackTo(state, start),
    onSome: (pieces) =>
      pieces.map(({ span, marker, attrs, content }, index): TableCell => ({
        span,
        header,
        inline: index > 0,
        marker: cellMarker(header, index, marker),
        attrs,
        content,
      })),
  });
});

/**
 * A cell piece's marker, by position: the first is the line's own `!` or `|`
 * (`isTableMarker`), and every later one is the `!!` or `||` the separator
 * matched (`marker`, its source text).
 */
const cellMarker = (header: boolean, index: number, marker: string): TableCell["marker"] => {
  if (index === 0) return header ? "!" : "|";
  return marker === "!!" ? "!!" : "||";
};

/** One item between a table's `{|` line and its `|}`. */
type TableItem =
  | { readonly _tag: "Row"; readonly start: number; readonly open: string }
  | { readonly _tag: "Captions"; readonly captions: Omit<TableCaption, "row">[] }
  | { readonly _tag: "Cells"; readonly cells: TableCell[] };

const tableItem: WikiParser<TableItem> = Parser.preceded(
  Parser.not(literal("|}")),
  Parser.alt(
    Parser.map(
      Parser.withSpan(Parser.preceded(literal("|-"), markerLine)),
      ([open, span]): TableItem => ({ _tag: "Row", start: span.start, open }),
    ),
    Parser.map(tableCaptions, (captions): TableItem => ({ _tag: "Captions", captions })),
    Parser.map(tableCells, (cells): TableItem => ({ _tag: "Cells", cells })),
  ),
);

/** A table's captions and rows (see {@link tableRows}). */
interface TableBody {
  readonly captions: TableCaption[];
  readonly rows: TableRow[];
}

/** {@link tableRows}' running state: the body so far and the row still open. */
interface TableBodyBuilder extends TableBody {
  row: Option.Option<{ start: number; open: Option.Option<string>; cells: TableCell[] }>;
}

/** Closes the open row (if any) at `end`. */
function flushRow(body: TableBodyBuilder, end: number): void {
  if (Option.isSome(body.row)) {
    const { start, open, cells } = body.row.value;
    body.rows.push({ span: { start, end }, open, cells });
  }
  body.row = Option.none();
}

/** Adds one item to the table body being built (see {@link tableRows}). */
const addTableItem: (item: TableItem) => (body: TableBodyBuilder) => void =
  Match.type<TableItem>().pipe(
    Match.tagsExhaustive({
      Row:
        ({ start, open }) =>
        (body: TableBodyBuilder) => {
          flushRow(body, start);
          body.row = Option.some({ start, open: Option.some(open), cells: [] });
        },
      Captions:
        ({ captions }) =>
        (body: TableBodyBuilder) => {
          // A caption line ends the row it interrupts; its pieces
          // all precede the next row.
          flushRow(body, Array.getUnsafe(captions, 0).span.start);
          const row = body.rows.length;
          body.captions.push(...captions.map((caption) => ({ ...caption, row })));
        },
      Cells:
        ({ cells }) =>
        (body: TableBodyBuilder) => {
          const row = Option.isSome(body.row)
            ? body.row.value
            : {
                start: Array.getUnsafe(cells, 0).span.start,
                open: Option.none<string>(),
                cells: [],
              };
          body.row = Option.some(row);
          row.cells.push(...cells);
        },
    }),
  );

/**
 * Groups a table's items into captions and rows. Cells before any `|-`, or
 * after a caption, open an implicit row (`open` `None`); each row runs to
 * the next `|-`, the next caption or the closing `|}` at `closeStart`. A
 * caption ends the row it interrupts, as an HTML parser closes the row at
 * the `<caption>` MediaWiki emits there and opens a new one for the next
 * cell; each caption records the index of the row it precedes.
 */
function tableRows(items: readonly TableItem[], closeStart: number): TableBody {
  const body: TableBodyBuilder = { captions: [], rows: [], row: Option.none() };
  Array.forEach(items, (item) => addTableItem(item)(body));
  flushRow(body, closeStart);
  return { captions: body.captions, rows: body.rows };
}

/** `{|` at the start of a line, at block level, opens a table — see {@link Table}. */
const table: WikiParser<Table> = memoFailure(
  Open.Table,
  Parser.map(
    Parser.withSpan(
      Parser.seq(
        lineStart,
        literal("{|"),
        // A table closes only on a line starting `|}`.
        canClose("\n|}"),
        markerLine,
        Parser.repeat(tableItem),
        literal("|}"),
      ),
    ),
    ([[, , , open, items], span]): Table => ({
      _tag: "Table",
      span,
      open,
      ...tableRows(items, span.end - 2),
    }),
  ),
);

// ── brackets: wikilinks and external links ────────────────────────────

const wikilink: WikiParser<Wikilink> = memoFailure(
  Open.Wikilink,
  Parser.map(
    Parser.withSpan(
      Parser.seq(
        literal("[["),
        canClose("]]"),
        linkPart,
        segmentsThenClose(Open.WikilinkTail, linkPart, "]]"),
      ),
    ),
    ([[, , target, segments], span]): Wikilink => ({ _tag: "Wikilink", span, target, segments }),
  ),
);

/**
 * Recognised URL protocols for bracketed external links. Mirrors the common
 * subset of MediaWiki's `$wgUrlProtocols`. A `[` not followed by one of
 * these (then `:`), or by `//`, stays literal text.
 */
const PROTOCOLS = HashSet.make(
  "bitcoin",
  "ftp",
  "ftps",
  "geo",
  "git",
  "gopher",
  "http",
  "https",
  "irc",
  "ircs",
  "magnet",
  "mailto",
  "news",
  "nntp",
  "redis",
  "sftp",
  "sip",
  "sips",
  "sms",
  "ssh",
  "svn",
  "tel",
  "telnet",
  "urn",
  "worldwind",
  "xmpp",
);

const protocol = Parser.alt(
  Parser.terminated(
    Parser.filter(Ascii.alpha1, (name) => HashSet.has(PROTOCOLS, name.toLowerCase())),
    literal(":"),
  ),
  literal("//"),
);

const externalLink: WikiParser<ExternalLink> = memoFailure(
  Open.ExternalLink,
  Parser.map(
    Parser.withSpan(
      Parser.seq(
        literal("["),
        Parser.peek(protocol),
        // The URL ends at whitespace, a closing `]`, or an angle bracket.
        Token.takeTill(" \t\n\r]<>", { min: 1 }),
        Parser.optional(Parser.preceded(Parser.not(literal("]")), externalLabel)),
        literal("]"),
      ),
    ),
    ([[, , url, label], span]): ExternalLink => ({
      _tag: "ExternalLink",
      span,
      url,
      label: Option.fromUndefinedOr(label),
    }),
  ),
);

// `[[` is only ever a wikilink; a single `[` may open an external link.
const bracketed: WikiParser<Wikilink | ExternalLink> = Parser.alt(
  wikilink,
  Parser.preceded(Parser.not(literal("[[")), externalLink),
);

// ── bare url autolinking ───────────────────────────────────────────────

/**
 * Common Unicode `\p{Zs}` space separators beyond ASCII space — folded into
 * the autolink URL-body stop set alongside MediaWiki's `EXT_LINK_URL_CLASS`
 * ASCII/control exclusions. Not the full Unicode `Zs` category (a handful of
 * rarely-used code points are omitted); a deliberate, narrow scope cut.
 */
const AUTOLINK_EXTRA_SPACES = String.fromCharCode(
  0x00a0,
  0x1680,
  0x2000,
  0x2001,
  0x2002,
  0x2003,
  0x2004,
  0x2005,
  0x2006,
  0x2007,
  0x2008,
  0x2009,
  0x200a,
  0x202f,
  0x205f,
  0x3000,
);

/**
 * Protocols recognised for bare (unbracketed) URL autolinking — see
 * {@link AutoLink}. Deliberately narrower than {@link PROTOCOLS}: only
 * `http`/`https`. The body runs to one of MediaWiki's `EXT_LINK_URL_CLASS` stops.
 */
const autoLinkCandidate = Parser.seq(
  Parser.alt(Ascii.caseless("https://"), Ascii.caseless("http://")),
  Token.takeTill([Token.range("\u0000", " "), `\u007f[]<>"${AUTOLINK_EXTRA_SPACES}`], {
    min: 1,
  }),
);

/**
 * A trailing run of these characters is trimmed off an autolinked URL back
 * into the surrounding text — MediaWiki's `makeFreeExternalLink`. `)` joins
 * the set only when the URL contains no `(` at all (see {@link AutoLink}).
 */
const AUTOLINK_TRAIL = ",;.:!?)";
const AUTOLINK_TRAIL_IF_PAREN = ",;.:!?";

/**
 * Matches a truncated HTML-entity reference at the end of a string
 * (`&amp`, `&#39`, `&#x27`) — used to avoid splitting a trailing entity when
 * trimming autolink punctuation lands on its `;`.
 */
const ENTITY_TAIL_RE = /&(?:[a-z]+|#x[\da-f]+|#\d+)$/i;

/** The length of `body` left once trailing punctuation is trimmed off. */
function trimmedAutoLinkBody(body: string): number {
  const trail = body.includes("(") ? AUTOLINK_TRAIL_IF_PAREN : AUTOLINK_TRAIL;
  // Scans UTF-16 units (`split("")`), the units `end` counts in.
  let end = Option.match(
    Array.findLastIndex(body.split(""), (unit) => !trail.includes(unit)),
    { onNone: () => 0, onSome: (last) => last + 1 },
  );
  // Don't split a trailing HTML-entity-looking reference by moving its `;`
  // into the trimmed trail.
  if (end < body.length && body.charCodeAt(end) === SEMICOLON) {
    if (ENTITY_TAIL_RE.test(body.slice(0, end))) end++;
  }
  return end;
}

const autoLink: WikiParser<AutoLink> = Parser.make((state) => {
  const start = state.pos;
  const candidate = autoLinkCandidate.step(state);
  if (candidate === Input.Fail) return Input.Fail;
  const [scheme, body] = candidate;
  const length = trimmedAutoLinkBody(body);
  // A lone protocol with nothing real left after trimming isn't a link.
  if (length === 0) return state.backtrack("Verify", [], start);
  state.pos = start + scheme.length + length;
  return { _tag: "AutoLink", span: { start, end: state.pos }, url: state.slice(start, state.pos) };
});

// ── angle brackets: comments and tags ─────────────────────────────────

/**
 * A comment's body and its `-->`, when the first `-->` after the cursor ends
 * within the region; fails otherwise. The search is {@link nextClose}'s, so
 * a run of unclosed `<!--` in table cells scans the rest of the source once.
 */
const commentBody: WikiParser<string> = Parser.make((state) => {
  const found = inRegion(state, nextLiteral(state, "-->", state.pos));
  if (Option.isNone(found)) return state.backtrack("TakeUntil");
  const close = found.value;
  const body = state.slice(state.pos, close.index);
  state.pos = close.index + close.length;
  return body;
});

const comment: WikiParser<Comment> = Parser.map(
  Parser.withSpan(
    Parser.preceded(
      literal("<!--"),
      Parser.alt(
        Parser.map(commentBody, (body) => ({ body, closed: true })),
        // Unclosed within the current region: absorb the rest (MediaWiki).
        Parser.map(Token.rest, (body) => ({ body, closed: false })),
      ),
    ),
  ),
  ([{ body, closed }, span]): Comment => ({ _tag: "Comment", span, text: body, closed }),
);

const ALNUM = [Token.range("a", "z"), Token.range("A", "Z"), Token.range("0", "9")];

/** Tag-name characters: letters and digits. */
const tagName = Token.takeWhile(ALNUM, { min: 1 });

const quoted = (quote: string) =>
  Parser.delimited(literal(quote), Token.takeTill(quote), literal(quote));

/**
 * `<name …>` or `</name …>`, with its raw text. The attributes run to the
 * first `>` outside a quoted value; a `<` before it, or no `>` at all,
 * means this is no tag.
 */
const tagOpen = Parser.withTaken(
  Parser.seq(
    literal("<"),
    Parser.optional(literal("/")),
    tagName,
    Parser.repeat(Parser.alt(Token.takeTill(`"'<>`, { min: 1 }), quoted('"'), quoted("'"))),
    literal(">"),
  ),
);

const closeTags = MutableHashMap.empty<
  string,
  WikiParser<readonly [rawContent: string, closeRaw: string]>
>();

/**
 * An extension tag's raw body and its close tag (`</name>`, any case,
 * optional whitespace before the `>`), memoised per tag name. Fails when no
 * close tag ends within the region. The search is {@link nextClose}'s, so a
 * run of unclosed `<ref>` scans the rest of the source once.
 */
function extensionBody(name: string): WikiParser<readonly [string, string]> {
  return Option.getOrElse(MutableHashMap.get(closeTags, name), () => {
    const parser = closeTagParser(name);
    MutableHashMap.set(closeTags, name, parser);
    return parser;
  });
}

function closeTagParser(name: string): WikiParser<readonly [string, string]> {
  const re = new RegExp(`</${name}\\s*>`, "ig");
  const search = (input: string, from: number): Option.Option<CloseMatch> => {
    re.lastIndex = from;
    const match = re.exec(input);
    return match === null
      ? Option.none()
      : Option.some({ index: match.index, length: match[0].length });
  };
  return Parser.make((state) => {
    const found = inRegion(
      state,
      nextClose(state, `</${name}`, state.pos, (from) => search(state.input, from)),
    );
    if (Option.isNone(found)) return state.backtrack("TakeUntil");
    const close = found.value;
    const rawContent = state.slice(state.pos, close.index);
    state.pos = close.index + close.length;
    return [rawContent, state.slice(close.index, state.pos)] as const;
  });
}

const tag: WikiParser<Tag> = Parser.make((state) => {
  const start = state.pos;
  const open = tagOpen.step(state);
  if (open === Input.Fail) return Input.Fail;
  const [[, slash, rawName], raw] = open;
  const name = rawName.toLowerCase();
  const closing = slash !== undefined;
  const selfClosing = raw.charCodeAt(raw.length - 2) === SLASH;
  const marker = (): Tag => ({
    _tag: "Tag",
    span: { start, end: state.pos },
    name,
    closing,
    selfClosing,
    raw,
    rawContent: Option.none(),
    closeRaw: Option.none(),
  });
  if (closing || selfClosing || !EXTENSION_TAG_NAME.test(name)) return marker();
  // Extension tag: capture the body raw up to a matching close tag.
  const afterOpen = state.pos;
  const body = extensionBody(name).step(state);
  if (body === Input.Fail) {
    // Open-only: leave the following content to ordinary parsing.
    state.pos = afterOpen;
    return marker();
  }
  const [rawContent, closeRaw] = body;
  return { ...marker(), rawContent: Option.some(rawContent), closeRaw: Option.some(closeRaw) };
});

/** The lower-cased tag name (see `tagName`) starting at `index`; `""` when there is none. */
function tagNameAt(src: string, index: number): string {
  TAG_NAME_AT.lastIndex = index;
  return (TAG_NAME_AT.exec(src)?.[0] ?? "").toLowerCase();
}

/** A run of tag-name characters (see `tagName`), matched in place. */
const TAG_NAME_AT = /[A-Za-z0-9]*/y;

/**
 * End of the extension tag opening at `at`, its body and close tag included
 * when it has them (see `tag`), or `-1` when no extension tag opens there.
 * A closing tag never counts: `tagNameAt` finds no name after its `</`.
 * Runs over the whole source, whatever the region end is now.
 */
function extensionTagEnd(state: State, at: number): number {
  if (!EXTENSION_TAG_NAME.test(tagNameAt(state.input, at + 1))) return -1;
  const savedPos = state.pos;
  const savedEnd = state.end;
  state.pos = at;
  state.end = state.input.length;
  const end = tag.step(state) === Input.Fail ? -1 : state.pos;
  state.pos = savedPos;
  state.end = savedEnd;
  return end;
}

const angled: WikiParser<Comment | Tag> = Parser.alt(comment, tag);

// ── entities ──────────────────────────────────────────────────────────

/**
 * Named-entity characters, as MediaWiki's `Sanitizer::CHAR_REFS_REGEX` reads
 * them (`[A-Za-z0-9\x80-\xff]` over UTF-8 bytes): an ASCII letter or digit,
 * or any non-ASCII character. Every HTML5 name is ASCII, but MediaWiki's
 * aliases for `&rlm;` are spelt in Hebrew and in Arabic letters.
 */
const ENTITY_NAME = [...ALNUM, Token.range("\u0080", "\u{10ffff}")];

/** `&name;`, `&#123;` or `&#x7b;`. */
const entity: WikiParser<HtmlEntity> = Parser.map(
  Parser.withSpan(
    Parser.taken(
      Parser.seq(
        literal("&"),
        Parser.alt(
          Parser.preceded(
            literal("#"),
            Parser.alt(Parser.preceded(Token.oneOf("xX"), Ascii.hexDigit1), Ascii.digit1),
          ),
          Token.takeWhile(ENTITY_NAME, { min: 1 }),
        ),
        literal(";"),
      ),
    ),
  ),
  ([raw, span]): HtmlEntity => ({ _tag: "HtmlEntity", span, raw }),
);

// ── apostrophe formatting (roles resolved later, see quotes.ts) ────────

const formatting: WikiParser<Formatting> = Parser.map(
  Parser.withSpan(Token.takeWhile("'", { min: 2 })),
  ([marks, span]): Formatting => ({
    _tag: "Formatting",
    span,
    marks,
    mode: "italic",
    leadingLiterals: 0,
  }),
);

// ── headings (block level, whole line) ────────────────────────────────

const HEADING_LINE = /^(={1,6})([\s\S]*?)(={1,6})([ \t]*)$/;

const restOfLine = Token.takeTill("\n");

const heading: WikiParser<Heading> = Parser.preceded(
  lineStart,
  Parser.make((state) => {
    const start = state.pos;
    const line = restOfLine.step(state);
    const match = line === Input.Fail ? null : HEADING_LINE.exec(line);
    if (match === null) return state.backtrack("Verify", [], start);
    // Every group takes part in a match, so the defaults never apply.
    const [, left = "", titleText = "", right = "", trailing = ""] = match;
    const titleTextStart = start + left.length;
    // The title is parsed over its bounded region, so nested constructs
    // cannot reach past the closing equals run.
    const title = fragmentWithin(
      state,
      titleTextStart,
      titleTextStart + titleText.length,
      headingTitle,
    );
    state.pos = start + match[0].length;
    return {
      _tag: "Heading",
      span: { start, end: state.pos },
      level: Math.min(left.length, right.length),
      leftEquals: left,
      rightEquals: right,
      title,
      trailing,
    };
  }),
);

// ── construct dispatch ────────────────────────────────────────────────

/** The constructs a fragment may open, by their first character. */
interface Constructs {
  readonly construct: WikiParser<Node>;
  /** The characters `construct` has a case for (see {@link asciiTable}). */
  readonly opens: Uint8Array;
}

const nextChar = Parser.peek(Token.any);

const constructs = (cases: Readonly<Record<string, WikiParser<Node>>>): Constructs => ({
  construct: Parser.dispatch(nextChar, cases),
  opens: asciiTable(Record.keys(cases)),
});

/** The constructs that may open inside any fragment. */
const inlineCases = {
  "[": bracketed,
  "<": angled,
  "&": entity,
  "'": formatting,
  h: autoLink,
  H: autoLink,
};

const inlineConstructs = constructs({ ...inlineCases, "{": Parser.alt(argument, template) });

/** Block level adds the line-level constructs: tables and headings. */
const blockConstructs = constructs({
  ...inlineCases,
  "{": Parser.alt(table, argument, template),
  "=": heading,
});

const document = fragment(NO_STOP, true);

/** Options for {@link parse}. */
export interface ParseOptions {
  /**
   * Where `source` starts in a larger text, such as a `<ref>` body's offset
   * in its page: every span, the document's own included, is shifted by it,
   * so spans index the larger text and a splice edit there needs no
   * arithmetic. `Document.source` is still `source` itself, so slice it at
   * `span.start - offset`. A non-negative safe integer; defaults to `0`.
   */
  readonly offset?: number;
}

/** A copy of every span in a parsed tree, moved by a fixed number of code units (see {@link ParseOptions.offset}). */
function spanShifter(by: number): (doc: Document) => Document {
  const span = (at: Span): Span => ({ start: at.start + by, end: at.end + by });
  const nodes = (children: readonly Node[]): Node[] => Array.map(children, node);
  const node: (input: Node) => Node = Match.type<Node>().pipe(
    Match.tagsExhaustive({
      Text: (value): Node => ({ ...value, span: span(value.span) }),
      Comment: (value): Node => ({ ...value, span: span(value.span) }),
      HtmlEntity: (htmlEntity): Node => ({ ...htmlEntity, span: span(htmlEntity.span) }),
      Formatting: (value): Node => ({ ...value, span: span(value.span) }),
      AutoLink: (value): Node => ({ ...value, span: span(value.span) }),
      Tag: (value): Node => ({ ...value, span: span(value.span) }),
      Heading: (value): Node => ({ ...value, span: span(value.span), title: nodes(value.title) }),
      Template: (value): Node => ({
        ...value,
        span: span(value.span),
        name: nodes(value.name),
        params: Array.map(value.params, (part): Param => ({
          name: Option.map(part.name, nodes),
          value: nodes(part.value),
        })),
      }),
      Argument: (value): Node => ({
        ...value,
        span: span(value.span),
        name: nodes(value.name),
        default: Option.map(value.default, nodes),
      }),
      Wikilink: (value): Node => ({
        ...value,
        span: span(value.span),
        target: nodes(value.target),
        segments: Array.map(value.segments, nodes),
      }),
      ExternalLink: (value): Node => ({
        ...value,
        span: span(value.span),
        label: Option.map(value.label, nodes),
      }),
      Table: (value): Node => ({
        ...value,
        span: span(value.span),
        captions: Array.map(value.captions, (caption): TableCaption => ({
          ...caption,
          span: span(caption.span),
          content: nodes(caption.content),
        })),
        rows: Array.map(value.rows, (row): TableRow => ({
          ...row,
          span: span(row.span),
          cells: Array.map(row.cells, (cell): TableCell => ({
            ...cell,
            span: span(cell.span),
            content: nodes(cell.content),
          })),
        })),
      }),
    }),
  );
  return (doc) => ({
    ...doc,
    span: span(doc.span),
    children: nodes(doc.children),
  });
}

/**
 * Parses wikitext into a {@link Document}. Total and fail-soft: any string
 * parses. With `options.offset`, spans are positions in a larger text (see
 * {@link ParseOptions.offset}); an offset that is not a non-negative safe
 * integer throws a `RangeError`, the one way `parse` throws.
 */
export function parse(source: string, options?: ParseOptions): Document {
  const offset = options?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`parse: offset must be a non-negative safe integer, got ${offset}`);
  }
  const doc = parseAt0(source);
  return offset === 0 ? doc : spanShifter(offset)(doc);
}

/** {@link parse} with spans from `0`. */
function parseAt0(source: string): Document {
  // The grammar runs on a cursor of its own rather than through
  // `Parser.parse`, which would first look for a compiled form of it: there
  // is none, since its `Parser.make` steps run interpreted.
  const state = new Input.State(source, {
    context: Context.make(Session, {
      failed: MutableHashSet.empty<number>(),
      failedKinds: new Uint8Array(source.length + 1),
      depth: 0,
      nestedEnds: Option.none(),
      closes: MutableHashMap.empty<string, CloseSearch>(),
      doomed: [],
      tableEnds: MutableHashMap.empty<number, number>(),
    }),
  });
  const children = document.step(state);
  return {
    _tag: "Document",
    span: { start: 0, end: source.length },
    // The top-level fragment reads to the end of input and never fails.
    children: children === Input.Fail ? [text(source, 0, source.length)] : children,
    source,
  };
}
