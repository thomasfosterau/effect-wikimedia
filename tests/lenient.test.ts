/**
 * `Core.lenient`, `Core.lenientField` and `Core.lenientArray`: a
 * malformed leaf in a response degrades to absent instead of failing the
 * whole decode.
 *
 * @module tests/lenient
 */

import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";
import { Core } from "../src/index.ts";

const Response = Schema.Struct({
  title: Core.lenientField(Schema.String),
  id: Core.lenientField(Schema.Int),
  aliases: Core.lenientField(Core.lenientArray(Schema.String)),
});
const decode = Schema.decodeUnknownSync(Response);

describe("lenient response fields", () => {
  it("keeps the leaves that decode", () => {
    expect(decode({ title: "Berlin", id: 6, aliases: ["a", "b"] })).toEqual({
      title: "Berlin",
      id: 6,
      aliases: ["a", "b"],
    });
  });

  it("drops a leaf of the wrong kind instead of failing the decode", () => {
    expect(decode({ title: 7, id: "six", aliases: "not a list" })).toEqual({});
  });

  it("drops a fractional or non-finite integer leaf", () => {
    expect(decode({ id: 6.5 })).toEqual({});
    expect(decode({ id: Number.NaN })).toEqual({});
    expect(decode({ id: Number.POSITIVE_INFINITY })).toEqual({});
  });

  it("leaves an array element of the wrong kind undefined, in place", () => {
    expect(decode({ aliases: ["a", 7, "b"] })).toEqual({ aliases: ["a", undefined, "b"] });
  });

  it.effect("counts each dropped leaf in lenientDrops", () =>
    Effect.gen(function* () {
      const before = yield* Metric.value(Core.lenientDrops);
      yield* Schema.decodeUnknownEffect(Response)({ title: 7, id: 6, aliases: ["a", 7] });
      const after = yield* Metric.value(Core.lenientDrops);
      expect(after.count - before.count).toBe(2);
    }),
  );

  it("still fails when the container itself isn't an object", () => {
    expect(() => decode("not an object")).toThrow("Expected object");
  });
});
