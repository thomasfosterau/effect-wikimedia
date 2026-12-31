/// <reference types="node" />
/**
 * **Dump sources & decompression** — the only Node-only exports in
 * `@thomasfosterau/effect-wikimedia`. A dump is ultimately a
 * `Stream<Uint8Array>`; this module supplies that byte stream from a local
 * file or a resumable HTTP range download, and the pluggable decompression
 * stages that sit in front of the `Dumps` entity / XML pipelines.
 *
 * **Why Node-only, and why it is quarantined here.** Streaming a
 * multi-gigabyte compressed dump wants `node:fs` / `node:zlib` / `node:stream`
 * — capabilities a Worker / browser build does not have. Node imports are
 * confined to this module; the rest of the package (including the
 * `dumps/entities` and `dumps/xml` pipelines themselves) stays
 * runtime-agnostic, so a consumer that brings its **own** `Stream<Uint8Array>`
 * never pulls these Node imports.
 *
 * **bz2 decompression is a pluggable stage, not a dependency.** Node's `zlib`
 * ships gzip ({@link gunzipTransform}) but no bzip2, and pure-JS bzip2
 * decoders are heavy and slow — against the package's lean-dependency
 * posture. So decompression is modelled as an injectable Node stream
 * factory ({@link Decompressor}): gzip is built in, and a caller who needs the
 * `.json.bz2` variant supplies their own bzip2 decoder, such as
 * `unbzip2-stream`, to {@link fromFile} or {@link decompressWith} (the
 * {@link Decompressor} docs show how). No bzip2 code, and no bzip2
 * dependency, ships here.
 *
 * **Node at runtime, not in the declarations.** The stream parameters are
 * typed structurally ({@link NodeReadableLike}, {@link NodeDuplexLike}), so
 * the published `.d.ts` imports nothing from `node:*`. A browser or Worker
 * consumer that type-checks the package's declarations needs no
 * `@types/node`, and real Node streams still fit the parameters.
 *
 * @copyright Thomas Foster
 * @module dumps/sources
 */

import { createReadStream } from "node:fs";
import { compose, Duplex, isReadable, isWritable, Readable } from "node:stream";
import { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";
import { UserAgent } from "../core/index.ts";
import type { MultistreamRange } from "./multistream.ts";

// ── Error & etiquette ────────────────────────────────────────────────────

/** A failure reading or decompressing a dump source. */
export class SourceError extends Schema.TaggedError<
  SourceError,
  { readonly brand: unique symbol }
>()("SourceError", {
  /**
   * A short account of the failure, for logs rather than parsing: a reason
   * code, a colon, then the underlying error's message (or, for a value that
   * isn't an `Error`, its string form). The code is
   * `dumps/source-read-failed` for a file read, a decompression stage
   * (including one the stage check rejects) or any other Node stream, and
   * `dumps/http-range-failed` for a {@link fromHttpRange} download.
   */
  description: Schema.String,
}) {}

const describe = (reason: Error | string): string =>
  Predicate.isString(reason) ? reason : reason.message;

/**
 * Turns an effect-produced web stream back into a Node `Readable`, for a Node
 * `Transform` stage. `@types/node` and the `dom` lib each declare their own
 * `ReadableStream`, and the `effect` `Stream` combinators are typed against
 * the DOM one; in Node they are one class, so the `instanceof` test always
 * passes, and it narrows the value to the type `Readable.fromWeb` takes. A
 * runtime where they differ fails the stream with a {@link SourceError}.
 */
type WebByteStream = ReadableStream<Uint8Array>;
const webToNode = (web: WebByteStream): Readable => {
  if (!(web instanceof NodeWebReadableStream)) {
    throw new TypeError("the runtime's ReadableStream is not Node's `stream/web` ReadableStream");
  }
  return Readable.fromWeb(web);
};

const sourceError = (reason: Error | string): SourceError =>
  new SourceError({ description: `dumps/source-read-failed: ${describe(reason)}` });

/** Runs a synchronous Node call, failing with a {@link SourceError} if it throws. */
const tryNode = <A>(step: () => A): Effect.Effect<A, SourceError> =>
  Effect.try({
    try: step,
    catch: (thrown) => sourceError(Predicate.isError(thrown) ? thrown : String(thrown)),
  });

// ── Structural stream types ──────────────────────────────────────────────

/**
 * The part of a Node `Readable` that {@link fromNodeReadable} uses: async
 * iteration over byte chunks, plus `destroyed` / `destroy()` for teardown.
 * Every Node `Readable` fits it (`fs.createReadStream`, `Readable.from`, a
 * `zlib` stream); it is declared structurally so the package's declarations
 * need no `node:stream` types. The stream should yield `Uint8Array` chunks
 * (a `Buffer` is one); one in object mode or with an encoding set yields
 * other values, which the byte pipelines can't decode.
 */
export interface NodeReadableLike extends AsyncIterable<Uint8Array> {
  /** Whether the stream has been destroyed; teardown skips `destroy()` when it is. */
  readonly destroyed: boolean;
  /** Destroys the stream and releases what it holds (a file descriptor, a decompressor). */
  destroy(): void;
}

/**
 * The part of a Node `Duplex` that a {@link Decompressor} returns: writable
 * (compressed bytes in) and readable (decompressed bytes out). Declared
 * structurally so the package's declarations need no `node:stream` types.
 * At runtime the value must be a fresh Node `Duplex` or `Transform` (such as
 * `zlib.createGunzip()`), or a fresh classic duplex stream (such as the one
 * `unbzip2-stream` returns), which this type can't express: it is passed to
 * Node's `stream.compose`, a classic stream after it has been adapted into a
 * `Duplex`. A value that `node:stream` doesn't recognise as a stream, or a
 * stream already destroyed or ended, fails the stream with a
 * {@link SourceError}; pass a new Node stream each time. That check can't
 * see a stream another dump stream is still using: one stage returned to
 * two streams passes it, and their bytes interleave in it.
 */
export interface NodeDuplexLike extends NodeReadableLike {
  /** Writes a chunk of compressed input. */
  write(chunk: Uint8Array): void;
  /** Signals the end of the compressed input. */
  end(): void;
}

/**
 * Recovers the Node `Duplex` a {@link Decompressor} returns from its
 * structural type, for `compose`, and fails unless it is a Node stream that
 * is neither destroyed nor ended; a
 * classic stream is adapted into a `Duplex` once it has passed the check. The
 * contract on {@link NodeDuplexLike} is that the value is a real Node stream,
 * but the type admits a plain object, and `compose` doesn't reject one: the
 * composed stream never settles. Nor is a used stream safe: `compose` throws
 * on one destroyed or whose input has ended, but only once the upstream has
 * been opened, which then leaks, and accepts one whose output has
 * ended, which yields nothing or never settles. So this checks first, before
 * anything is opened, and fails with a {@link SourceError}. `isReadable` / `isWritable` return `true`
 * only for a Node stream that is neither destroyed nor ended on that side (a
 * new `zlib.createGunzip()` gives `true` for both), `false` for a used one or
 * an object without a stream's `pipe` / `write` / `on`, and `null` for a
 * value whose `readable` / `writable` aren't booleans. `compose` checks the
 * stage with the same `isWritable`, so a stage that passes here passes there.
 * The check is a heuristic, not a proof: a plain object with
 * `readable: true`, `writable: true` and `pipe` / `write` / `on` functions
 * still passes it, is adapted as a classic stream, and hangs in `compose`.
 * Nor does it see a stage that another stream is still using (one shared
 * `createGunzip()` returned twice): that is neither destroyed nor ended.
 * A composed streams2 stage has a non-`null` `readableFlowing`, but a classic
 * stream has no such field, and a check on it was not verified against the
 * stream libraries a stage may come from, so none is made.
 */
const asNodeDuplex = (stream: NodeDuplexLike): Effect.Effect<Duplex, SourceError> => {
  // SAFETY: only `isReadable` / `isWritable` read the value as a `Duplex`
  // before the check below; they test any value at runtime, and the value
  // is returned as one only once both have passed.
  const duplex = stream as Duplex;
  if (isReadable(duplex) !== true || isWritable(duplex) !== true) {
    return Effect.fail(
      sourceError(
        "the decompressor must return a Node stream (a Duplex, a Transform or a classic duplex stream) that is neither destroyed nor ended, not a plain object",
      ),
    );
  }
  return Effect.succeed(hasStreamState(duplex) ? duplex : adaptClassicDuplex(duplex));
};

/** Calls a {@link Decompressor} and checks the stage it returns ({@link asNodeDuplex}). */
const openStage = (decompressor: Decompressor): Effect.Effect<Duplex, SourceError> =>
  Effect.flatMap(tryNode(decompressor), asNodeDuplex);

/**
 * Whether `stream` is a streams2 `Duplex` (a `Transform`, a `zlib` stream, a
 * `readable-stream` one), which keeps its state in `_readableState` and
 * `_writableState`, rather than a classic stream, which has neither. Node's
 * stream utilities tell the two apart by the same fields; `compose` needs
 * both sides, as it reads the stage with `read()` and waits for its `finish`.
 */
const hasStreamState = (stream: Duplex): boolean =>
  Array.every(
    ["_readableState", "_writableState"],
    (key) => Predicate.hasProperty(stream, key) && Predicate.isObjectOrArray(stream[key]),
  );

/**
 * A failure inside a classic-stream adapter, raised in Node land where an
 * `Error` is what a stream is destroyed with. Its `message` becomes the
 * {@link SourceError} description the stream fails with.
 */
class StageError extends Schema.TaggedError<StageError, { readonly brand: unique symbol }>()(
  "StageError",
  {
    message: Schema.String,
  },
) {}

/**
 * Returns what `step` returns as `Some`, or passes what it throws to
 * `callback` and returns `None`: a classic stream's `write()` may throw, and a
 * throw from a Duplex's `_write` would escape the stream.
 */
const attempt = <A>(step: () => A, callback: (error: Error) => void): Option.Option<A> => {
  try {
    return Option.some(step());
  } catch (error) {
    callback(Predicate.isError(error) ? error : new StageError({ message: String(error) }));
    return Option.none();
  }
};

/**
 * Adapts a classic (pre-streams2) duplex, such as the `through` stream that
 * `unbzip2-stream` returns, into a streams2 `Duplex` for `compose`. A
 * classic stream has no `read()` and emits `data`, `end` and `close` but never
 * `finish`, so `compose` fails it with "Premature close"; Node's
 * `Duplex.from` doesn't help, as it treats one as readable only. Compressed
 * bytes go in through the classic stream's `write()`, waiting for its `drain`
 * when it returns `false`, and `end()`. Its `data` is pushed out, pausing it
 * while the adapter's buffer is full and resuming it on the next read, and
 * its `end` ends the output. Its `error` destroys the adapter with that
 * error, as does a throwing `write()` or `end()` (Node reports the latter
 * itself), and a `close` before its
 * `end` fails the adapter rather than leaving it waiting. Destroying the
 * adapter destroys the classic stream. Its own `error` listener means an
 * error the classic stream emits after teardown is dropped, not thrown.
 */
/**
 * A classic stream's `write()`, typed as it behaves: Node's `Duplex` type says
 * `boolean`, but a classic `through` stream (unbzip2-stream) can return
 * `undefined`, which is `None` here and means "keep writing", like `true`.
 */
const writeClassic = (classic: Duplex, chunk: Uint8Array): Option.Option<boolean> =>
  Option.fromUndefinedOr(classic.write(chunk));

const adaptClassicDuplex = (classic: Duplex): Duplex => {
  let ended = false;
  const adapter = new Duplex({
    write: (chunk: Uint8Array, _encoding, callback) => {
      const written = attempt(
        () => Option.getOrElse(writeClassic(classic, chunk), () => true),
        callback,
      );
      if (Option.isSome(written)) {
        if (written.value) callback();
        else classic.once("drain", () => callback());
      }
    },
    // Node turns a synchronous throw from `_final` into an `error` event, so
    // a throwing `end()` needs no guard here.
    final: (callback) => {
      classic.end();
      callback();
    },
    read: () => void classic.resume(),
    destroy: (error, callback) => {
      classic.destroy();
      callback(error);
    },
  });
  classic.on("data", (chunk: Uint8Array) => {
    if (!adapter.push(chunk)) classic.pause();
  });
  classic.on("end", () => {
    ended = true;
    adapter.push(null);
  });
  classic.on("error", (error: Error) => adapter.destroy(error));
  classic.on("close", () => {
    if (!ended)
      adapter.destroy(
        new StageError({ message: "the decompressor closed before its output ended" }),
      );
  });
  return adapter;
};

/**
 * Composes `head` into `stage`, destroying both if `compose` throws (the
 * failure is a {@link SourceError}): nothing else owns them yet, so a throw
 * would otherwise leave `head` (an open file, a source behind a web stream)
 * open. {@link asNodeDuplex} already rejects
 * the stages `compose` throws on, so this is a second line of defence. Both
 * go through `destroyReadable`, which adds a no-op `error` listener first:
 * destroying a fresh `fs.ReadStream` still runs its pending open, and if that
 * open fails (a missing file) the `error` it emits would otherwise crash the
 * process as an uncaught exception.
 */
const composeOrDestroy = (head: Readable, stage: Duplex): Effect.Effect<Duplex, SourceError> =>
  tryNode(() => compose(head, stage)).pipe(
    Effect.tap((composed) =>
      Effect.sync(() => {
        ignoreLateErrors(stage);
        ignoreLateErrors(composed);
      }),
    ),
    Effect.tapError(() =>
      Effect.sync(() => {
        destroyReadable(head);
        destroyReadable(stage);
      }),
    ),
  );

/**
 * Gives `stream` an `error` listener that drops the error, so one emitted
 * once nothing else listens cannot crash the process as an uncaught
 * exception. A stage can emit `error` after its output has ended, when
 * `compose` has removed its listeners and the stream has already completed.
 * It costs no error the stream should report: while the stream is
 * read, `compose` and the async iterator (which also reads the errored state
 * a stream keeps) still see every error.
 */
const ignoreLateErrors = (stream: Duplex): void => {
  stream.on("error", () => undefined);
};

// ── Node Readable → Stream<Uint8Array> ───────────────────────────────────

/**
 * Destroys `readable` for teardown, unless it already is. Teardown passes no
 * error, but a `stream.compose` chain (what {@link fromFile} opens with a
 * decompressor, and what {@link decompressWith} opens) emits an `AbortError`
 * when it is destroyed before it finishes. Before the stream is first pulled
 * nothing listens for it, and Node throws an `error` event nobody listens for
 * as an uncaught exception, which crashes the process. The stream's
 * outcome is already settled, so a listener that drops the error goes on
 * first.
 */
const destroyReadable = (readable: NodeReadableLike): void => {
  if (readable.destroyed) return;
  if (Predicate.hasProperty(readable, "on") && Predicate.isFunction(readable.on)) {
    readable.on("error", () => undefined);
  }
  readable.destroy();
};

/**
 * How long, in milliseconds, stream teardown waits for a destroyed Readable to
 * finish closing before it gives up. A well-behaved Readable (a file
 * read, a gunzip, an HTTP body) closes within milliseconds of `destroy()`,
 * far inside this bound, so it is released before the interruption returns;
 * the bound only stops the interruption hanging on a Readable that never
 * emits `close`, while staying short enough that an `Effect.timeout` over
 * such a source still returns promptly. Internal, so it can be retuned in a
 * patch; `fromNodeReadable` documents it.
 */
const CLOSE_WAIT_MS = 1000;

/**
 * Destroys `readable` and waits for it to emit `close`, for at most
 * `CLOSE_WAIT_MS`: the release of {@link fromNodeReadable}'s scope, so
 * teardown waits for a well-behaved Readable to finish releasing what it
 * holds, and carries on without it once the bound passes. It listens for
 * `close` before destroying, so no `close` is missed, and doesn't wait for a
 * Readable that has already closed, or for a hand-built
 * {@link NodeReadableLike} with no `once` to listen on.
 */
const destroyAndAwaitClose = (readable: NodeReadableLike): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const closed = Predicate.hasProperty(readable, "closed") && readable.closed === true;
    if (
      closed ||
      !Predicate.hasProperty(readable, "once") ||
      !Predicate.isFunction(readable.once)
    ) {
      destroyReadable(readable);
      return resume(Effect.void);
    }
    const onClose = (): void => resume(Effect.void);
    readable.once("close", onClose);
    destroyReadable(readable);
    return Effect.sync(() => {
      if (Predicate.hasProperty(readable, "off") && Predicate.isFunction(readable.off)) {
        readable.off("close", onClose);
      }
    });
  }).pipe(Effect.timeoutOption(CLOSE_WAIT_MS), Effect.asVoid);

/**
 * Iterates `readable` through an iterator whose `return()` destroys the
 * Readable, delegates to its own `return()` without waiting for it, and
 * settles at once. A Node Readable's iterator queues `return()` behind a
 * pending `next()`, which a stalled Readable never settles, so awaiting it
 * would hang teardown; and whether `Stream.fromAsyncIterable` awaits
 * `return()` at all differs by Effect version (4.1 stopped awaiting it while
 * a `next()` is pending). So the wait for the Readable to close lives
 * in {@link fromNodeReadable}'s scope finalizer instead, bounded there. A
 * rejection of the delegated `return()` is swallowed: teardown has already
 * moved on, and it would otherwise escape as an unhandled rejection.
 */
const destroyOnReturn = (readable: NodeReadableLike): AsyncIterable<Uint8Array> => ({
  [Symbol.asyncIterator]: () => {
    const iterator = readable[Symbol.asyncIterator]();
    return {
      next: () => iterator.next(),
      return: () => {
        destroyReadable(readable);
        iterator.return?.().catch(() => undefined);
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  },
});

/**
 * Wraps any Node `Readable` ({@link NodeReadableLike}) as a
 * `Stream<Uint8Array>`; a read failure, or `evaluate` throwing, fails the
 * stream with a {@link SourceError}. The bytes are pulled through the Readable's **async
 * iterator**, one chunk at a time — that is the constant-memory guarantee:
 * async iteration applies native backpressure, so a fast producer (a gunzip
 * decompressing a tiny `.gz` into hundreds of MB) is paused between pulls and
 * the whole file is never buffered.
 *
 * Stream teardown destroys the Readable, which is the interruption
 * guarantee: cancelling the consuming Effect destroys the Readable and
 * anything composed into it — an open file descriptor, an in-flight gunzip —
 * so no decompression work is orphaned. Two mechanisms make it hold: the
 * wrapping iterator's `return()` destroys it once the stream has been pulled,
 * and a scope finalizer, registered in the same uninterruptible step that
 * opens it, destroys it if teardown comes before that and then waits for it
 * to close. It holds while the
 * Readable is stalled waiting for data, too: the interruption completes once
 * the Readable's own `destroy()` does (it emits `close`), without waiting for
 * that data. That wait is bounded at one second: if the Readable hasn't
 * emitted `close` by then, the interruption completes anyway, and the
 * Readable, already destroyed, may not have released what it holds yet. A
 * well-behaved Readable closes within milliseconds; the bound is for one
 * whose `destroy()` never finishes, such as one built with `emitClose: false`,
 * or a {@link fromFile} read of a FIFO whose writer is open but idle, which
 * keeps its file descriptor until the writer writes or closes.
 */
export const fromNodeReadable = (
  evaluate: () => NodeReadableLike,
): Stream.Stream<Uint8Array, SourceError> => openNodeReadable(tryNode(evaluate));

/**
 * {@link fromNodeReadable} over an `open` effect: the stream of the Readable
 * it succeeds with, or its failure. `open` runs uninterruptibly, so it must
 * be short and synchronous in effect, as opening a Node stream is.
 */
const openNodeReadable = (
  open: Effect.Effect<NodeReadableLike, SourceError>,
): Stream.Stream<Uint8Array, SourceError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      // Opening the Readable and registering its `destroy()` as a scope
      // finalizer are one uninterruptible step, so no interruption can land
      // between them and leave it open; opening is synchronous, so
      // that costs nothing. The finalizer covers teardown that lands before
      // `Stream.fromAsyncIterable` has created the iterator and registered its
      // `return()` as a finalizer (an interruption the fiber observes between
      // this step and that one), and it is where teardown waits, bounded, for
      // the Readable to close.
      const readable = yield* Effect.acquireRelease(open, (opened) => destroyAndAwaitClose(opened));

      return Stream.fromAsyncIterable(destroyOnReturn(readable), (thrown) =>
        sourceError(Predicate.isError(thrown) ? thrown : String(thrown)),
      );
    }),
  );

// ── Decompression stages ─────────────────────────────────────────────────

/**
 * A decompression stage: a factory for a fresh Node stream that turns
 * compressed bytes into bytes, called once per stream. Typed as {@link NodeDuplexLike}, so any
 * Node `Duplex` or `Transform` fits, and so does a classic (pre-streams2)
 * duplex stream, which is adapted for Node's `stream.compose`. Return a new
 * Node stream on each call: a value that `node:stream` doesn't recognise as a
 * stream, or a stream already destroyed or ended, fails the stream it feeds
 * with a {@link SourceError}. A stream returned to two dump streams at once
 * isn't detected, so they would write into and read from the same stage,
 * interleaving their bytes.
 *
 * For bzip2 (Wikidata's `.json.bz2` entity dumps), which Node's `zlib` lacks,
 * pass a bzip2 decoder from a library. `unbzip2-stream` works, though its
 * stream is a classic one rather than the `Transform` that
 * `@types/unbzip2-stream` declares:
 *
 * ```ts
 * import unbzip2 from "unbzip2-stream";
 *
 * const items = Dumps.fromFile("latest-all.json.bz2", {
 *   decompressor: () => unbzip2(),
 * }).pipe(Dumps.entityRecords, Dumps.onlyEntities);
 *
 * // Or over a download, or any other byte stream:
 * const remote = Dumps.fromHttpRange(
 *   "https://dumps.wikimedia.org/wikidatawiki/entities/latest-all.json.bz2",
 * ).pipe(Dumps.decompressWith(() => unbzip2()));
 * ```
 *
 * A decoding failure (corrupt or truncated input) fails the stream with a
 * {@link SourceError}. `unbzip2-stream` is pure JavaScript and decodes on the
 * event loop, so where a dump is also published as `.json.gz` the built-in
 * {@link gunzipTransform} avoids that cost.
 */
export type Decompressor = () => NodeDuplexLike;

/** The built-in gzip decompressor — `zlib.createGunzip()`. Covers `.json.gz`. */
export const gunzipTransform: Decompressor = () => createGunzip();

/**
 * Lifts a {@link Decompressor} into a `Stream` stage: `Stream<Uint8Array>` →
 * `Stream<Uint8Array>`, pushing the bytes through a fresh Node transform. A
 * decompressor that returns a value `node:stream` doesn't recognise as a
 * stream, or a stream already destroyed or ended, fails the stage with a
 * {@link SourceError} and cancels the source. Use
 * it to decompress a source that is *not* a local file — e.g. an
 * {@link fromHttpRange} download — or to inject a bzip2 decoder the package
 * does not ship (see {@link Decompressor}). Composes with any byte source.
 */
export const decompressWith =
  (transform: Decompressor) =>
  <E, R>(source: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array, SourceError, R> =>
    Stream.unwrap(
      // `compose` (not `.pipe`) so tearing the output down destroys the whole
      // chain — the web-source reader and the transform — leaving no orphaned
      // decompression work behind.
      Effect.map(Effect.context<R>(), (context) =>
        openNodeReadable(
          Effect.gen(function* () {
            // Check the stage before starting the source, as `fromFile` does
            // before opening its file, so a rejected one opens nothing.
            // Building `web` starts the source on a fiber of its own that only
            // `web.cancel()` stops, so build it here, inside the uninterruptible
            // open: an interruption can't then land between starting the
            // source and registering the teardown that cancels it.
            const stage = yield* openStage(transform);
            const web = yield* tryNode(() => Stream.toReadableStreamWith(source, context)).pipe(
              Effect.tapError(() => Effect.sync(() => destroyReadable(stage))),
            );
            // Once `webToNode` has run, `web` is locked, and destroying the
            // Node Readable it returns is what cancels it; if it throws, cancel
            // `web` here, or the upstream (an HTTP body, a file) stays open.
            // If the source has already failed, `web` is errored and `cancel()`
            // rejects with that error; swallow it, since the failure to open
            // is what this stream reports, and an unhandled rejection would
            // crash the process.
            const head = yield* tryNode(() => webToNode(web)).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  web.cancel().catch(() => undefined);
                  destroyReadable(stage);
                }),
              ),
            );
            return yield* composeOrDestroy(head, stage);
          }),
        ),
      ),
    );

/** The built-in gzip {@link Stream} stage — {@link decompressWith} over {@link gunzipTransform}. */
export const gunzip = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
): Stream.Stream<Uint8Array, SourceError, R> => decompressWith(gunzipTransform)(source);

// ── File source ──────────────────────────────────────────────────────────

/** Options for {@link fromFile}. */
export interface FromFileOptions {
  /**
   * Decompression stage to pipe the file through. Omit to auto-detect from
   * the path extension (`.gz` → gzip; anything else → no decompression). Pass
   * an explicit {@link Decompressor} for `.bz2` (supply your own bzip2
   * decoder, as the {@link Decompressor} docs show) or to force a codec.
   */
  readonly decompressor?: Decompressor;
  /**
   * The byte offset to start reading at, inclusive, in the file as stored
   * (before any decompression). Defaults to `0`. A non-negative safe integer,
   * or the stream fails with a {@link SourceError}.
   */
  readonly start?: number;
  /**
   * The byte offset to stop reading at, **exclusive**, in the file as stored,
   * so `{ start, end }` reads `end - start` bytes, as a
   * {@link MultistreamRange} gives them. Defaults to the end of the file. A
   * safe integer above `start`, or the stream fails with a
   * {@link SourceError}. A range past the end of the file reads to the end.
   */
  readonly end?: number;
}

/** A byte range checked for {@link fromFile} and {@link fromHttpRange}: `end` exclusive, `None` for open-ended. */
interface ByteRange {
  readonly start: number;
  readonly end: Option.Option<number>;
}

/**
 * Checks a byte range: `start` a non-negative safe integer, `end` (when
 * given) a safe integer above it. Fails with a {@link SourceError} naming
 * the offending bound otherwise.
 */
const byteRange = (start?: number, end?: number): Effect.Effect<ByteRange, SourceError> => {
  const from = start ?? 0;
  if (!Number.isSafeInteger(from) || from < 0) {
    return Effect.fail(
      new SourceError({ description: `dumps/invalid-byte-range: start ${String(start)}` }),
    );
  }
  if (end !== undefined && (!Number.isSafeInteger(end) || end <= from)) {
    return Effect.fail(
      new SourceError({
        description: `dumps/invalid-byte-range: end ${String(end)} for start ${String(from)}`,
      }),
    );
  }
  return Effect.succeed({ start: from, end: Option.fromUndefinedOr(end) });
};

/**
 * Opens `path` for reading over `range`. Node's `end` is inclusive, so it is
 * one less; `Infinity`, Node's own default, reads to the end of the file.
 */
const readRange = (path: string, range: ByteRange) =>
  createReadStream(path, {
    start: range.start,
    end: Option.match(range.end, {
      onNone: () => Number.POSITIVE_INFINITY,
      onSome: (end) => end - 1,
    }),
  });

/** Chooses a decompressor for a path when the caller did not pin one. */
function decompressorFor(path: string, override?: Decompressor): Option.Option<Decompressor> {
  if (override !== undefined) return Option.some(override);
  return path.endsWith(".gz") ? Option.some(gunzipTransform) : Option.none();
}

/**
 * Opens a dump file as a `Stream<Uint8Array>`, decompressing inline when a
 * stage is given or auto-detected from the extension. The read and any
 * decompression are piped in Node land and wrapped once, so interruption
 * tears the whole chain down (see {@link fromNodeReadable}). A `.json.gz`
 * dump needs no options; a `.json.bz2` dump needs an injected bzip2
 * {@link Decompressor} (its docs show one).
 *
 * `start` / `end` read one byte range of the file as stored, before
 * decompression, which is how one stream of a multistream dump is read
 * (see {@link fromMultistreamRange}): the decompressor then sees only those
 * bytes, so they must form whole compressed streams. An invalid range fails
 * the stream with a {@link SourceError} before the file is opened.
 */
export const fromFile = (
  path: string,
  options?: FromFileOptions,
): Stream.Stream<Uint8Array, SourceError> => {
  const decompressor = decompressorFor(path, options?.decompressor);
  const open = (range: ByteRange): Effect.Effect<NodeReadableLike, SourceError> =>
    Option.match(decompressor, {
      onNone: () => tryNode(() => readRange(path, range)),
      onSome: (stageFactory) =>
        Effect.gen(function* () {
          // Check the stage before opening the file, so a rejected one leaks no fd.
          const stage = yield* openStage(stageFactory);
          // `compose` so destroying the decompressor also destroys the file
          // read — the fd is closed on interruption, not orphaned. If opening
          // the file throws, destroy the stage, which nothing else owns yet.
          const file = yield* tryNode(() => readRange(path, range)).pipe(
            Effect.tapError(() => Effect.sync(() => stage.destroy())),
          );
          return yield* composeOrDestroy(file, stage);
        }),
    });
  return openNodeReadable(Effect.flatMap(byteRange(options?.start, options?.end), open));
};

/**
 * Reads one stream of a `pages-articles-multistream.xml.bz2` dump: the bytes
 * of `range` (a {@link MultistreamRange} from {@link multistreamRanges}) in
 * the file at `path`, through a fresh stage from `decompressor`. Each range
 * is a whole bzip2 stream, so it decodes on its own, and its pages feed
 * {@link pageRecords} as they are, with no `<mediawiki>` wrapper needed. A
 * last range with `end: None` reads to the end of the file. The package
 * ships no bzip2 decoder, so pass one, as the {@link Decompressor} docs show:
 *
 * ```ts
 * const pages = Dumps.fromMultistreamRange(path, range, () => unbzip2()).pipe(
 *   Stream.decodeText(),
 *   Dumps.pageRecords,
 * );
 * ```
 *
 * {@link fromFile} with `start`, `end` and `decompressor`, so it fails, and
 * tears down, as that does.
 */
export const fromMultistreamRange = (
  path: string,
  range: MultistreamRange,
  decompressor: Decompressor,
): Stream.Stream<Uint8Array, SourceError> =>
  fromFile(path, {
    start: range.start,
    decompressor,
    // `end` is left out for an open-ended range (`exactOptionalPropertyTypes`).
    ...Option.match(range.end, { onNone: () => ({}), onSome: (end) => ({ end }) }),
  });

// ── HTTP range source (resumable) ────────────────────────────────────────

/** Options for {@link fromHttpRange}. */
export interface FromHttpRangeOptions {
  /**
   * Byte offset to start from, inclusive (for an explicit resume, or one
   * range of a file). Defaults to `0`. A non-negative safe integer, or the
   * stream fails with a {@link SourceError} before any request is sent.
   */
  readonly startByte?: number;
  /**
   * Byte offset to stop at, **exclusive**, for one range of a file, such as
   * a {@link MultistreamRange}'s `end`; each request then asks for
   * `bytes=<from>-<endByte - 1>`, and a resume stays inside the range.
   * Defaults to the end of the file. A safe integer above `startByte`, or
   * the stream fails with a {@link SourceError} before any request is sent.
   */
  readonly endByte?: number;
  /** Extra attempts after a mid-stream transport failure, each resuming from the last received byte. Defaults to `3`. */
  readonly maxResumes?: number;
  /**
   * The `User-Agent` header to send on every range request, verbatim.
   * Defaults to the `Core.UserAgent` reference in context when the stream
   * runs, which itself defaults to `Core.USER_AGENT`. Set it, or that
   * reference, to your own UA with your contact details, as Wikimedia's
   * User-Agent policy asks (https://meta.wikimedia.org/wiki/User-Agent_policy).
   * No `Api-User-Agent` is sent, unlike `Core.WikimediaClient` requests: that
   * header is for browser clients of Wikimedia's APIs, and this is a Node
   * download from the dump host, where `User-Agent` arrives as given.
   */
  readonly userAgent?: string;
}

const DEFAULT_MAX_RESUMES = 3;

/** The `Range` header value for bytes `offset` up to `end` (exclusive), or to the end of the file. */
const rangeHeader = (offset: number, end: Option.Option<number>): string =>
  Option.match(end, {
    onNone: () => `bytes=${offset}-`,
    onSome: (last) => `bytes=${offset}-${last - 1}`,
  });

/** Issues a ranged GET from `offset` (up to `end`, exclusive) and returns its body byte stream. */
const rangeRequest = (
  url: string,
  offset: number,
  end: Option.Option<number>,
  userAgent?: string,
): Stream.Stream<Uint8Array, SourceError, HttpClient.HttpClient> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const ua = userAgent ?? (yield* UserAgent);
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeaders({ range: rangeHeader(offset, end), "user-agent": ua }),
      );
      const response = yield* client
        .execute(request)
        .pipe(
          Effect.mapError(
            (error) =>
              new SourceError({ description: `dumps/http-range-failed: ${describe(error)}` }),
          ),
        );

      return response.stream.pipe(
        Stream.mapError(
          (error) =>
            new SourceError({ description: `dumps/http-range-failed: ${describe(error)}` }),
        ),
      );
    }),
  );

/**
 * A **resumable** HTTP range download as a `Stream<Uint8Array>`. Streams the
 * body of a ranged GET; on a mid-stream transport failure it re-requests
 * `bytes=<bytes-received>-` and continues, up to `maxResumes` times, so a
 * dropped connection part-way through a multi-gigabyte dump does not restart
 * from zero. The server must honour `Range` (Wikimedia's dump host does); a
 * server that ignores it would re-send from the start on resume.
 *
 * Compose {@link gunzip} (or an injected bzip2 stage via {@link decompressWith})
 * downstream to decompress. Requires an {@link HttpClient.HttpClient} in
 * context. Sends the `userAgent` option, else the `Core.UserAgent` reference
 * (see {@link FromHttpRangeOptions.userAgent}).
 *
 * `startByte` / `endByte` download one range of the file, such as one
 * stream of a multistream dump ({@link MultistreamRange}): a page is then a
 * ranged GET of a few hundred kilobytes rather than the whole dump. A
 * failure after the range's last byte has arrived needs no resume, so the
 * stream just ends.
 */
export const fromHttpRange = (
  url: string,
  options?: FromHttpRangeOptions,
): Stream.Stream<Uint8Array, SourceError, HttpClient.HttpClient> => {
  const maxResumes = options?.maxResumes ?? DEFAULT_MAX_RESUMES;
  const download = (
    offset: number,
    end: Option.Option<number>,
    resumesLeft: number,
  ): Stream.Stream<Uint8Array, SourceError, HttpClient.HttpClient> => {
    if (Option.exists(end, (last) => offset >= last)) return Stream.empty;
    let received = offset;
    return rangeRequest(url, offset, end, options?.userAgent).pipe(
      Stream.tap((chunk) => Effect.sync(() => (received += chunk.length))),
      // Resume only on a transport SourceError — never on interruption, which
      // must propagate and tear the download down (see the interruption test).
      Stream.catchTag("SourceError", (error) =>
        resumesLeft > 0 ? download(received, end, resumesLeft - 1) : Stream.fail(error),
      ),
    );
  };
  return Stream.unwrap(
    Effect.map(byteRange(options?.startByte, options?.endByte), (range) =>
      download(range.start, range.end, maxResumes),
    ),
  );
};
