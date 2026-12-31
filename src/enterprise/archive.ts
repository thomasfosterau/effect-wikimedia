import * as Array from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import { DecodeFailure, RequestFailed, type WikimediaError } from "../core/index.ts";

const BLOCK = 512;
const NEWLINE = new Uint8Array([0x0a]);

/** Where the tar reader is: in a header, an entry's data, or the padding after it. */
interface TarState {
  readonly mode: "header" | "data" | "padding" | "end";
  /** The bytes of a header split across chunks. */
  readonly pending: Uint8Array;
  /** Bytes left in the current entry's data, or its padding. */
  readonly left: number;
  /** Bytes of padding after the current entry's data. */
  readonly padding: number;
  /** Whether the current entry is a regular file, whose data is passed on. */
  readonly keep: boolean;
}

const initial: TarState = {
  mode: "header",
  pending: new Uint8Array(0),
  left: 0,
  padding: 0,
  keep: false,
};

/** A tar size field: octal text, or GNU's base-256 form when its first byte has the high bit set. */
const entrySize = (header: Uint8Array): number => {
  const field = header.subarray(124, 136);
  if (((field[0] ?? 0) & 0x80) !== 0) {
    return Array.reduce(
      Array.fromIterable(field.subarray(1)),
      0,
      (size, byte) => size * 256 + byte,
    );
  }
  const text = new TextDecoder()
    .decode(field)
    .replace(/[\0 ]+$/g, "")
    .trim();
  return text === "" ? 0 : Number.parseInt(text, 8);
};

/** A regular file: type `0`, NUL (pre-POSIX) or `7` (contiguous). */
const isRegularFile = (header: Uint8Array): boolean => {
  const type = header[156];
  return type === 0x30 || type === 0 || type === 0x37;
};

const concat = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left);
  joined.set(right, left.length);
  return joined;
};

/** One step of the reader: its next state, the bytes it read, and what it passes on. */
type Step = readonly [TarState, number, ReadonlyArray<Uint8Array>];

/** The state a whole header block leads to: an entry's data, the next header, or the end. */
const afterHeader = (header: Uint8Array): TarState => {
  if (header.every((byte) => byte === 0)) return { ...initial, mode: "end" };
  const size = entrySize(header);
  if (size === 0) return initial;
  const padding = (BLOCK - (size % BLOCK)) % BLOCK;
  return {
    mode: "data",
    pending: initial.pending,
    left: size,
    padding,
    keep: isRegularFile(header),
  };
};

/** Reads (the rest of) a header block, keeping a block split across chunks until it is whole. */
const readHeader = (state: TarState, rest: Uint8Array): Step => {
  const needed = BLOCK - state.pending.length;
  const piece = rest.subarray(0, needed);
  if (piece.length < needed) {
    return [{ ...state, pending: concat(state.pending, piece) }, piece.length, []];
  }
  const header = state.pending.length === 0 ? piece : concat(state.pending, piece);
  return [afterHeader(header), piece.length, []];
};

/** Reads an entry's data or padding, passing a regular file's data on and a newline after it. */
const readBody = (state: TarState, rest: Uint8Array): Step => {
  const piece = rest.subarray(0, state.left);
  const kept = state.mode === "data" && state.keep;
  const left = state.left - piece.length;
  if (left > 0) return [{ ...state, left }, piece.length, kept ? [piece] : []];
  const next: TarState =
    state.mode === "data" && state.padding > 0
      ? { ...state, mode: "padding", left: state.padding }
      : initial;
  return [next, piece.length, kept ? [piece, NEWLINE] : []];
};

/**
 * Reads one chunk of a tar archive: the data of each regular file in it,
 * with a newline after each file, so NDJSON files never run together. Only
 * a header split across chunks is copied; file data is passed on as views
 * of the chunk.
 */
const readTarChunk = (
  start: TarState,
  chunk: Uint8Array,
): readonly [TarState, Array<Uint8Array>] => {
  const out: Array<Uint8Array> = [];
  let state = start;
  let offset = 0;
  while (offset < chunk.length && state.mode !== "end") {
    const rest = chunk.subarray(offset);
    const [next, read, pieces] =
      state.mode === "header" ? readHeader(state, rest) : readBody(state, rest);
    state = next;
    offset += read;
    out.push(...pieces);
  }
  return [state, out];
};

/** The data of every regular file in a tar archive's bytes, each followed by a newline. */
export const untar = <E>(bytes: Stream.Stream<Uint8Array, E>): Stream.Stream<Uint8Array, E> =>
  Stream.mapAccum(bytes, () => initial, readTarChunk);

/** `bytes` as a view of an `ArrayBuffer`, as `DecompressionStream` takes; copied only when shared. */
const overArrayBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
    : new Uint8Array(bytes);

const isWikimediaError = (error: unknown): error is WikimediaError =>
  Predicate.isTagged(error, "RequestFailed") ||
  Predicate.isTagged(error, "RateLimited") ||
  Predicate.isTagged(error, "AuthFailed") ||
  Predicate.isTagged(error, "InvalidRequest");

/**
 * Gunzips `bytes` incrementally with the platform's `DecompressionStream`
 * (Node 18+, browsers and Workers). A failure of `bytes` passes through; a
 * corrupt archive is a {@link Core.RequestFailed} with a
 * {@link Core.DecodeFailure}.
 */
export const gunzip = (
  bytes: Stream.Stream<Uint8Array, WikimediaError>,
): Stream.Stream<Uint8Array, WikimediaError> =>
  Stream.fromReadableStream({
    evaluate: () =>
      Stream.toReadableStream(Stream.map(bytes, overArrayBuffer)).pipeThrough(
        new DecompressionStream("gzip"),
      ),
    onError: (error) =>
      isWikimediaError(error)
        ? error
        : new RequestFailed({ reason: new DecodeFailure({ cause: error }) }),
  });
