/**
 * Unit tests for the entity JSON dump pipeline (`src/dumps/entities.ts`):
 * per-line framing / decode (table-driven, lenient degrade), the pure
 * predicates, and the full `Stream` pipeline over a gzipped truncated-dump
 * fixture — correct counts plus a **constant-memory** assertion (memory
 * retained after a full GC stays flat while streaming a dump larger than the
 * ceiling).
 *
 * @module tests/dumps/entities
 */

import { setFlagsFromString } from "node:v8";
import { createContext, runInContext } from "node:vm";
import { it, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Iterable from "effect/Iterable";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Dumps, Wikidata } from "../../src/index.ts";
import { expectTagged } from "../helpers/narrow.ts";
import { gzip, readFixtureBytes, TempDir, tempPath, writeTestFile } from "../helpers/fixtures.ts";

const BIG_ITEM_COUNT = 300_000;

/** JSON text for a test label or an inline fixture, through the Schema JSON codec. */
const Json = Schema.fromJsonString(Schema.Json);
const toJson = Schema.encodeSync(Json);
const parseJson = Schema.decodeSync(Json);

/** Refines an entity-dump record to its per-line error member. */
const isLineError = (record: Dumps.EntityRecord): record is Dumps.DumpLineError =>
  Predicate.isTagged(record, "error");

/** The record `decodeEntityLine` yields for a line; fails the test when it yields none. */
const decodedRecord = (line: string, lineNumber: number): Dumps.EntityRecord =>
  Option.match(Dumps.decodeEntityLine(line, lineNumber), {
    onNone: () => expect.unreachable("expected a record"),
    onSome: (record) => record,
  });

/** The gzipped entity slice, written to the suite's temporary directory. */
class SliceDump extends Context.Service<SliceDump, { readonly path: string }>()(
  "effect-wikimedia/tests/SliceDump",
) {
  static readonly layer = Layer.effect(SliceDump)(
    Effect.gen(function* () {
      const path = yield* tempPath("slice.json.gz");
      const ndjson = yield* readFixtureBytes("dumps/entities-slice.ndjson");
      yield* writeTestFile(path, yield* gzip(ndjson));

      return { path };
    }),
  );
}

/** The large gzipped dump and its uncompressed size, generated before the timed test. */
class BigDump extends Context.Service<
  BigDump,
  { readonly path: string; readonly uncompressedBytes: number }
>()("effect-wikimedia/tests/BigDump") {
  static readonly layer = Layer.effect(BigDump)(
    Effect.gen(function* () {
      // Generated here (not inside the timed test) so the constant-memory
      // assertion window covers only the streaming.
      const path = yield* tempPath("big.json.gz");

      return { path, uncompressedBytes: yield* writeBigDump(path, BIG_ITEM_COUNT) };
    }),
  );
}

const platform = Layer.provideMerge(TempDir.layer("dumps-entities-"), NodeServices.layer);

/** Collects a stream to an array under the test runtime. */
const collect = <A, E>(stream: Stream.Stream<A, E>): Effect.Effect<ReadonlyArray<A>, E> =>
  Stream.runCollect(stream);

/** Counts a stream under the test runtime. */
const count = <A, E>(stream: Stream.Stream<A, E>): Effect.Effect<number, E> =>
  Stream.runCount(stream);

// ── stripFraming (table-driven) ──────────────────────────────────────────

describe("stripFraming", () => {
  const cases: ReadonlyArray<readonly [string, Option.Option<string>]> = [
    ["[", Option.none()],
    ["]", Option.none()],
    ["", Option.none()],
    ["   ", Option.none()],
    ['{"id":"Q1"},', Option.some('{"id":"Q1"}')],
    ['{"id":"Q1"}', Option.some('{"id":"Q1"}')],
    ['  {"id":"Q1"} , ', Option.some('{"id":"Q1"}')],
  ];
  Array.forEach(cases, ([input, expected]) => {
    const shown = Option.match(expected, { onNone: () => "none", onSome: toJson });
    it(`${toJson(input)} → ${shown}`, () => {
      expect(Dumps.stripFraming(input)).toEqual(expected);
    });
  });
});

// ── decodeEntityLine (table-driven) ──────────────────────────────────────

describe("decodeEntityLine", () => {
  it("frames-only lines yield null", () => {
    expect(Dumps.decodeEntityLine("[", 1)).toEqual(Option.none());
    expect(Dumps.decodeEntityLine("]", 9)).toEqual(Option.none());
  });

  it("a valid entity line decodes to an entity record with its line number", () => {
    const record = decodedRecord('{"type":"item","id":"Q1"},', 5);
    expect(record).toMatchObject({ _tag: "entity" });
    const entity = expectTagged(record, "entity");
    expect(entity.line).toBe(5);
    expect(entity.item.id).toBe("Q1");
  });

  it("invalid JSON degrades to an invalid-json error element", () => {
    const record = decodedRecord("{ not json },", 3);
    expect(record).toMatchObject({ _tag: "error" });
    const error = expectTagged(record, "error");
    expect(error.reason).toBe("dumps/invalid-json");
    expect(error.line).toBe(3);
  });

  it("valid JSON that is not an entity degrades to a not-an-entity error element", () => {
    const record = decodedRecord('{"foo":"bar"},', 4);
    expect(record).toMatchObject({ _tag: "error" });
    const error = expectTagged(record, "error");
    expect(error.reason).toBe("dumps/not-an-entity");
  });

  // `null` is valid JSON, so it is not an invalid-json line: it parses, and
  // what it parses to is not an entity, the same as `42` or `"x"`.
  Array.forEach(["null", "42", '"x"', "[]"], (body) => {
    it(`a JSON ${body} line degrades to a not-an-entity error element`, () => {
      const record = decodedRecord(`${body},`, 3);
      expect(record).toMatchObject({ _tag: "error" });
      const error = expectTagged(record, "error");
      expect(error.reason).toBe("dumps/not-an-entity");
      expect(error.raw).toBe(body);
    });
  });

  // Wikibase marks an entity that does not exist with `missing`; such an
  // object has a valid id but is still not an entity.
  it("an object Wikibase flagged missing degrades to a not-an-entity error element", () => {
    const record = decodedRecord('{"id":"Q42","missing":""},', 5);
    expect(record).toMatchObject({ _tag: "error" });
    const error = expectTagged(record, "error");
    expect(error.reason).toBe("dumps/not-an-entity");
    expect(error.raw).toBe('{"id":"Q42","missing":""}');
  });
});

// ── Pure predicates ──────────────────────────────────────────────────────

const q42 = Option.getOrElse(
  Wikidata.decodeEntity(
    parseJson(
      '{"type":"item","id":"Q42","claims":{"P569":[{"mainsnak":{"snaktype":"value","property":"P569","datatype":"time","datavalue":{"type":"string","value":"x"}},"type":"statement","rank":"normal"}]},"sitelinks":{"enwiki":{"site":"enwiki","title":"Douglas Adams"}}}',
    ),
  ),
  () => expect.unreachable("fixture decode failed"),
);

describe("predicates", () => {
  it("hasType", () => {
    expect(Dumps.hasType(q42, "item")).toBe(true);
    expect(Dumps.hasType(q42, "property")).toBe(false);
  });

  it("hasClaim (valid + missing + malformed property)", () => {
    expect(Dumps.hasClaim(q42, "P569")).toBe(true);
    expect(Dumps.hasClaim(q42, "P31")).toBe(false);
    expect(Dumps.hasClaim(q42, "not-a-property")).toBe(false);
  });

  it("hasSitelink", () => {
    expect(Dumps.hasSitelink(q42, "enwiki")).toBe(true);
    expect(Dumps.hasSitelink(q42, "dewiki")).toBe(false);
    // Inherited names are never sitelinks.
    expect(Dumps.hasSitelink(q42, "toString")).toBe(false);
    expect(Dumps.hasSitelink(q42, "constructor")).toBe(false);
    expect(Dumps.hasSitelink(q42, "__proto__")).toBe(false);
  });
});

// ── The pipeline over the fixture ────────────────────────────────────────

layer(Layer.provideMerge(SliceDump.layer, platform))("entityRecords pipeline", (it) => {
  it.effect("keeps streaming past a line whose nested containers are the wrong kind", () =>
    Effect.gen(function* () {
      const lines = [
        "[",
        `${toJson({ type: "item", id: "Q1", claims: { P31: [null] } })},`,
        `${toJson({ type: "item", id: "Q2", sitelinks: { enwiki: null } })},`,
        toJson({ type: "item", id: "Q3" }),
        "]",
      ];
      const bytes = Stream.make(new TextEncoder().encode(lines.join("\n")));
      const records = yield* collect(Dumps.entityRecords(bytes));
      expect(records.filter(isLineError)).toEqual([]);
      const hits = records.filter((record): record is Dumps.EntityHit => !isLineError(record));
      expect(hits.map((hit) => [hit.line, hit.item.id])).toEqual([
        [2, "Q1"],
        [3, "Q2"],
        [4, "Q3"],
      ]);
    }),
  );

  it.effect("decodes the fixture: 5 entities + 2 error elements, in line order", () =>
    Effect.gen(function* () {
      const slice = yield* SliceDump;
      const records = yield* collect(Dumps.entityRecords(Dumps.fromFile(slice.path)));
      const entities = records.filter(Predicate.isTagged("entity"));
      const errors = records.filter(isLineError);
      expect(entities.length).toBe(5);
      expect(errors.length).toBe(2);
      expect(errors.map((error) => error.reason)).toEqual([
        "dumps/invalid-json",
        "dumps/not-an-entity",
      ]);
    }),
  );

  it.effect("byType keeps only items (4)", () =>
    Effect.gen(function* () {
      const slice = yield* SliceDump;
      const total = yield* count(
        Dumps.fromFile(slice.path).pipe(
          Dumps.entityRecords,
          Dumps.onlyEntities,
          Dumps.byType("item"),
        ),
      );
      expect(total).toBe(4);
    }),
  );

  it.effect("withClaim P569 keeps the 2 items with a date-of-birth claim", () =>
    Effect.gen(function* () {
      const slice = yield* SliceDump;
      const total = yield* count(
        Dumps.fromFile(slice.path).pipe(
          Dumps.entityRecords,
          Dumps.onlyEntities,
          Dumps.withClaim("P569"),
        ),
      );
      expect(total).toBe(2);
    }),
  );

  it.effect("withSitelink enwiki keeps the 1 item with an enwiki sitelink", () =>
    Effect.gen(function* () {
      const slice = yield* SliceDump;
      const total = yield* count(
        Dumps.fromFile(slice.path).pipe(
          Dumps.entityRecords,
          Dumps.onlyEntities,
          Dumps.withSitelink("enwiki"),
        ),
      );
      expect(total).toBe(1);
    }),
  );
});

// ── Constant-memory (heap ceiling) ───────────────────────────────────────

const BIG_ITEM_LINE =
  '{"type":"item","id":"Q42","claims":{"P569":[{"mainsnak":{"snaktype":"value","property":"P569","datatype":"time","datavalue":{"type":"string","value":"x"}},"type":"statement","rank":"normal"}]}}';

/**
 * Streams a gzipped entity dump of `n` item lines to `path` (generated line by
 * line so the *fixture build* never buffers the whole dump either). Returns the
 * uncompressed byte size.
 */
const writeBigDump = Effect.fn("writeBigDump")(function* (path: string, total: number) {
  // Written in ~256 KB blocks (not per line) — keeps the fixture build fast
  // and low-memory, ~200x faster than yielding 300k tiny strings. Every line
  // but the last carries the array's trailing comma.
  const BLOCK_BYTES = 262_144;
  const linesPerBlock = Math.ceil(BLOCK_BYTES / (BIG_ITEM_LINE.length + 2));
  const blockCount = Math.ceil(total / linesPerBlock);
  let bytes = 0;
  const block = (index: number): string => {
    const lines = Math.min(linesPerBlock, total - index * linesPerBlock);
    const body =
      index === blockCount - 1
        ? `${BIG_ITEM_LINE},\n`.repeat(lines - 1) + `${BIG_ITEM_LINE}\n]\n`
        : `${BIG_ITEM_LINE},\n`.repeat(lines);
    const text = index === 0 ? `[\n${body}` : body;
    bytes += Buffer.byteLength(text);
    return text;
  };
  const fs = yield* FileSystem.FileSystem;
  const gzipped = Stream.toReadableStream(
    Stream.fromIterable(Iterable.makeBy(block, { length: blockCount })).pipe(
      Stream.encodeText,
      Stream.map((chunk) => new Uint8Array(chunk)),
    ),
  ).pipeThrough(new CompressionStream("gzip"));
  yield* Stream.fromReadableStream({ evaluate: () => gzipped, onError: String }).pipe(
    Stream.run(fs.sink(path)),
  );

  return bytes;
});

/**
 * A full, synchronous garbage collection, for measuring *retained* memory.
 * The suite runs without `--expose-gc`, so this file turns the flag on,
 * creates a context, which then has `gc` as a global, and turns the flag off
 * again (the technique `jest-leak-detector` uses); each collection runs
 * `gc()` in that context. No other file sees it.
 */
const collectGarbage = (() => {
  setFlagsFromString("--expose-gc");
  // A context created while the flag is on has `gc` as a global, and keeps it
  // with the flag off; running `gc()` inside it collects the whole heap.
  const context = createContext();
  // A context created later (another file sharing this worker, under
  // `isolate: false` or threads) gets no `gc` global.
  setFlagsFromString("--no-expose-gc");
  return (): void => void runInContext("gc()", context);
})();

/** Retained heap and off-heap bytes, as {@link retained} reads them. */
interface Retained {
  readonly heap: number;
  readonly offHeap: number;
}

/**
 * Heap and off-heap bytes still reachable after full collections. Two, because
 * some native memory is only released on the second: after one, `external`
 * still counts 10-17 MB left over from the gzip stream the layer wrote the
 * dump through, which the next collection frees. `external` includes
 * `arrayBuffers` (every `Buffer` and `Uint8Array`), so it alone is the
 * off-heap figure.
 */
function retained(): Retained {
  collectGarbage();
  collectGarbage();
  const memoryUsage = process.memoryUsage();
  return { heap: memoryUsage.heapUsed, offHeap: memoryUsage.external };
}

/** How many streamed items pass between retained-memory samples. */
const SAMPLE_EVERY = 10_000;

/** Converts a byte count to megabytes. */
const toMegabytes = (bytes: number) => bytes / 1_000_000;

layer(Layer.provideMerge(BigDump.layer, platform), { timeout: "120 seconds" })(
  "constant memory",
  (it) => {
    // `heapUsed` read without a collection counts garbage V8 hasn't collected
    // yet, so a peak of raw samples measures V8's GC heuristics (how far it has
    // grown the young generation, when its next full collection is due), not
    // the pipeline. With a 64 MB semi-space the old raw-peak version of
    // this test read 43 MB while the pipeline retained under 1 MB. Instead,
    // sample memory retained after a full collection, from inside the stream,
    // every `SAMPLE_EVERY` items: whatever the pipeline holds at that point
    // (buffered lines, chunks, decoded items) is reachable, and nothing else
    // is counted.
    it.effect(
      "streams a dump larger than the heap ceiling without buffering it",
      () =>
        Effect.gen(function* () {
          const big = yield* BigDump;
          // The ~300k-item dump (~57 MB uncompressed) was generated when the layer was built,
          // so only the streaming is measured here.
          expect(big.uncompressedBytes).toBeGreaterThan(45_000_000);

          const base = retained();
          const samples: Array<Retained> = [];
          let seen = 0;

          const total = yield* count(
            Dumps.fromFile(big.path).pipe(
              Dumps.entityRecords,
              Dumps.onlyEntities,
              Dumps.withClaim("P569"),
              Stream.tap(() =>
                Effect.sync(() => {
                  seen += 1;
                  if (seen % SAMPLE_EVERY === 0) {
                    const retainedResult = retained();
                    samples.push({
                      heap: retainedResult.heap - base.heap,
                      offHeap: retainedResult.offHeap - base.offHeap,
                    });
                  }
                }),
              ),
            ),
          );

          expect(total).toBe(BIG_ITEM_COUNT);
          expect(samples).toHaveLength(BIG_ITEM_COUNT / SAMPLE_EVERY);
          const peakHeapMb = toMegabytes(Math.max(...samples.map((sample) => sample.heap)));
          const peakOffHeapMb = toMegabytes(Math.max(...samples.map((sample) => sample.offHeap)));
          // Growth, on- and off-heap, from the first sample (pipeline warmed up,
          // 10k items in) to the last (the whole dump read): a pipeline that holds
          // one line at a time retains the same at both, while one that keeps
          // something per line grows with the number of lines read in between.
          const [first] = samples;
          const last = samples.at(-1);
          const growthMb =
            first && last
              ? toMegabytes(last.heap + last.offHeap - first.heap - first.offHeap)
              : Number.NaN;

          // Retained working set is one line at a time (observed: heap and off-heap
          // each under 1 MB, growth within about 0.1 MB, with or without coverage).
          // The 40 MB ceiling sits below the ~57 MB uncompressed dump, so a
          // regression that kept the file, on- or off-heap, would blow it; the growth
          // bound catches a leak too small to reach the ceiling. Observed growth is
          // about -0.1 to -0.02 MB (Node 20-26), so the 2 MB bound is ~20x the
          // largest drift, and still fails a pipeline that keeps one number per line
          // (~2.9 MB over the 290k lines between the first and last samples). (The
          // stronger proof, a 600 MB dump completing under a hard
          // `--max-old-space-size=250` cap, is documented in the PR, not run in CI,
          // to keep this suite fast.)
          expect(peakHeapMb).toBeLessThan(40);
          expect(peakOffHeapMb).toBeLessThan(40);
          expect(growthMb).toBeLessThan(2);
        }),
      120_000,
    );
  },
);
