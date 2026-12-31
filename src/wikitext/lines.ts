/**
 * Line-level reading of a fragment for the views that work by line
 * (`lists`, `paragraphs`): a text node that holds several lines is cut
 * into fresh per-line text nodes with their own spans, and every other node
 * is kept whole on the line it starts on. Internal to `Wikitext`.
 *
 * @copyright Thomas Foster
 * @module wikitext/lines
 */

import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as String from "effect/String";
import type { Node, Text } from "./ast.ts";

/** One line of the input: its pieces, and where it starts and ends (before its newline). */
export interface Line {
  readonly start: number;
  readonly end: number;
  readonly pieces: readonly Node[];
}

/** Whether `node` is a text node. */
export const isText = (node: Node): node is Text => Predicate.isTagged(node, "Text");

/** A fresh text node holding `text`, starting at source offset `start`. */
export const textAt = (start: number, text: string): Text => ({
  _tag: "Text",
  span: { start, end: start + text.length },
  text,
});

/** A node cut at its newlines: one run of pieces per line it touches, and each newline's offset. */
interface Cut {
  readonly runs: readonly (readonly Node[])[];
  readonly breaks: readonly number[];
}

function cut(node: Node): Cut {
  if (!isText(node) || !node.text.includes("\n")) return { runs: [[node]], breaks: [] };
  const parts = node.text.split("\n");
  const [, offsets] = Array.mapAccum(parts, node.span.start, (offset, part) => [
    offset + part.length + 1,
    offset,
  ]);
  return {
    runs: Array.map(Array.zip(parts, offsets), ([part, offset]) =>
      String.isEmpty(part) ? [] : [textAt(offset, part)],
    ),
    // Each line after the first starts just past a newline.
    breaks: Array.map(Array.drop(offsets, 1), (offset) => offset - 1),
  };
}

/** The line being read: where it starts, and its pieces so far. */
interface OpenLine {
  readonly start: number;
  readonly pieces: readonly Node[];
}

/** Splits a fragment into lines, cutting text nodes at their newlines. */
export function linesOf(nodes: readonly Node[]): readonly Line[] {
  const done: Line[] = [];
  const first: OpenLine = {
    start: Option.match(Array.head(nodes), { onNone: () => 0, onSome: (node) => node.span.start }),
    pieces: [],
  };
  const last = Array.reduce(nodes, first, (open, node): OpenLine => {
    const { runs, breaks } = cut(node);
    const joined: OpenLine = { start: open.start, pieces: [...open.pieces, ...(runs[0] ?? [])] };
    return Array.reduce(Array.drop(runs, 1), joined, (line, run, index): OpenLine => {
      const at = breaks[index] ?? line.start;
      done.push({ start: line.start, end: at, pieces: line.pieces });
      return { start: at + 1, pieces: run };
    });
  });
  const end = Option.match(Array.last(last.pieces), {
    onNone: () => last.start,
    onSome: (node) => node.span.end,
  });
  return [...done, { start: last.start, end, pieces: last.pieces }];
}
