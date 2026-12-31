/**
 * Unit tests for the Sparql surface (`src/sparql.ts`): SPARQL JSON result
 * decoding with correct term typing (uri / literal / typed-literal / bnode),
 * the datatype → Wikibase-vocabulary mapping, the LIMIT-enforcing query
 * helper, and WDQS etiquette (host, UA, no `maxlag`). The network is stubbed with
 * `Core.WikimediaClient.layerTest` — no live network anywhere in this suite.
 *
 * @module tests/sparql
 */

import * as Struct from "effect/Struct";
import * as Predicate from "effect/Predicate";
import { it, layer } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Core, Sparql, Wikidata } from "../src/index.ts";
import { PromiseRejected, readFixtureJson } from "./helpers/fixtures.ts";
import { stubClient } from "./helpers/client.ts";

const fixture = readFixtureJson("wdqs-results.json");

/** The Node platform services the fixture is read through. */
const servicesLayer = NodeServices.layer;

/** A stub client that answers every request with `body`. */
const stubWdqs = (body: Schema.Json) => stubClient(() => ({ body }));

const SELECT = "SELECT ?item WHERE { ?item wdt:P31 wd:Q5 } LIMIT 10";

/** Narrows a term to a literal, or fails the test. */
const asLiteral = (term?: Sparql.SparqlTerm): Extract<Sparql.SparqlTerm, { _tag: "literal" }> => {
  if (!Predicate.isTagged(term, "literal"))
    return expect.unreachable(
      `expected a literal, got ${term === undefined ? "nothing" : Struct.get(term, "_tag")}`,
    );
  return term;
};

/** Decodes the recorded WDQS fixture into typed results (row 0, row 1). */
const decodeFixture = () =>
  Effect.gen(function* () {
    const { provideClient } = stubWdqs(yield* fixture);
    const results = yield* Sparql.query(SELECT).pipe(provideClient);

    return { results, first: results.bindings[0], second: results.bindings[1] };
  });

// ── LIMIT discipline ─────────────────────────────────────────────────────

describe("Sparql.hasLimitClause", () => {
  it("detects a LIMIT clause case-insensitively", () => {
    expect(Sparql.hasLimitClause("SELECT ?x WHERE {} LIMIT 5")).toBe(true);
    expect(Sparql.hasLimitClause("select ?x where {} limit 100")).toBe(true);
  });

  it("returns false when there is no LIMIT, or it is only in a comment", () => {
    expect(Sparql.hasLimitClause("SELECT ?x WHERE { ?x ?y ?z }")).toBe(false);
    expect(Sparql.hasLimitClause("SELECT ?x WHERE {} # LIMIT 5")).toBe(false);
    expect(Sparql.hasLimitClause("LIMIT")).toBe(false);
  });
});

layer(servicesLayer)("Sparql.query — LIMIT enforcement", (it) => {
  it.effect("rejects an unbounded query before any request", () =>
    Effect.gen(function* () {
      const { requests, provideClient } = stubWdqs(yield* fixture);
      assertInstanceOf(
        yield* Effect.flip(
          Sparql.query("SELECT ?item WHERE { ?item wdt:P31 wd:Q5 }").pipe(provideClient),
        ),
        Core.InvalidRequest,
      );
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("allows an unbounded query when explicitly opted out", () =>
    Effect.gen(function* () {
      const { requests, provideClient } = stubWdqs(yield* fixture);
      yield* Sparql.query("SELECT ?item WHERE { VALUES ?item { wd:Q42 } }", {
        allowUnbounded: true,
      }).pipe(provideClient);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("rejects a query over the length limit", () =>
    Effect.gen(function* () {
      const { requests, provideClient } = stubWdqs(yield* fixture);
      const error = yield* Effect.flip(
        Sparql.query(`SELECT ?x WHERE { } LIMIT 1 #${"x".repeat(Sparql.MAX_QUERY_LENGTH)}`).pipe(
          provideClient,
        ),
      );
      assertInstanceOf(error, Core.InvalidRequest);
      expect(error.kind).toBe("queryLength");
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("rejects a blank query", () =>
    Effect.gen(function* () {
      const { requests, provideClient } = stubWdqs(yield* fixture);
      assertInstanceOf(
        yield* Effect.flip(Sparql.query("   ").pipe(provideClient)),
        Core.InvalidRequest,
      );
      expect(requests).toHaveLength(0);
    }),
  );
});

// ── Term typing ──────────────────────────────────────────────────────────

layer(servicesLayer)("Sparql.query — recorded fixture, term typing", (it) => {
  it.effect("targets the WDQS endpoint with the polite UA and no maxlag", () =>
    Effect.gen(function* () {
      const { requests, provideClient } = stubWdqs(yield* fixture);
      yield* Sparql.query(SELECT).pipe(provideClient);
      const request = requests[0];
      expect(request).toBeDefined();
      const url = new URL(request?.url ?? "");
      expect(url.host).toBe(Sparql.WDQS_HOST);
      expect(url.pathname).toBe(Sparql.WDQS_PATH);
      expect(url.searchParams.get("format")).toBe("json");
      expect(url.searchParams.get("query")).toBe(SELECT);
      expect(url.searchParams.has("maxlag")).toBe(false);
      expect(request?.headers.get("user-agent")).toBe(Core.USER_AGENT);
    }),
  );

  it.effect("decodes the head vars in projection order", () =>
    Effect.gen(function* () {
      const { results } = yield* decodeFixture();
      expect(results.vars).toEqual([
        "item",
        "itemLabel",
        "dob",
        "height",
        "coord",
        "article",
        "anon",
      ]);
    }),
  );

  it.effect("decodes uri and bnode terms", () =>
    Effect.gen(function* () {
      const { first } = yield* decodeFixture();
      expect(first?.item).toEqual({ _tag: "uri", value: "http://www.wikidata.org/entity/Q42" });
      expect(first?.anon).toMatchObject({ _tag: "bnode" });
    }),
  );

  it.effect("decodes a language-tagged literal as monolingualtext", () =>
    Effect.gen(function* () {
      const { first } = yield* decodeFixture();
      expect(first?.itemLabel).toEqual({
        _tag: "literal",
        value: "Douglas Adams",
        datatype: Option.none(),
        language: Option.some("en"),
        kind: "monolingualtext",
      });
    }),
  );

  it.effect("maps xsd-typed literals back to the datavalue vocabulary", () =>
    Effect.gen(function* () {
      const { first } = yield* decodeFixture();
      const dob = asLiteral(first?.dob);
      expect(dob.kind).toBe("time");
      expect(dob.datatype).toEqual(Option.some("http://www.w3.org/2001/XMLSchema#dateTime"));
      expect(asLiteral(first?.height).kind).toBe("quantity");
      // A non-xsd datatype → "other".
      expect(asLiteral(first?.coord).kind).toBe("other");
    }),
  );

  it.effect("decodes a partial binding (untyped literal, missing var)", () =>
    Effect.gen(function* () {
      const { second } = yield* decodeFixture();
      const label = asLiteral(second?.itemLabel);
      expect(label.kind).toBe("string");
      expect(label.language).toEqual(Option.none());
      expect(second?.dob).toBeUndefined();
    }),
  );
});

// ── literalKind mapping ──────────────────────────────────────────────────

describe("Sparql.literalKind", () => {
  const xsd = "http://www.w3.org/2001/XMLSchema#";
  it("maps datatype IRIs back toward the Wikibase datavalue vocabulary", () => {
    expect(Sparql.literalKind(Option.none(), Option.some("en"))).toBe("monolingualtext");
    expect(Sparql.literalKind(Option.some(`${xsd}string`), Option.some("en"))).toBe(
      "monolingualtext",
    );
    expect(Sparql.literalKind(Option.some(`${xsd}dateTime`), Option.none())).toBe("time");
    expect(Sparql.literalKind(Option.some(`${xsd}date`), Option.none())).toBe("time");
    expect(Sparql.literalKind(Option.some(`${xsd}decimal`), Option.none())).toBe("quantity");
    expect(Sparql.literalKind(Option.some(`${xsd}integer`), Option.none())).toBe("quantity");
    expect(Sparql.literalKind(Option.some(`${xsd}string`), Option.none())).toBe("string");
    expect(Sparql.literalKind(Option.none(), Option.none())).toBe("string");
    expect(Sparql.literalKind(Option.some("http://example.com/custom"), Option.none())).toBe(
      "other",
    );
  });
});

// ── Unknown term degrade ─────────────────────────────────────────────────

describe("Sparql.normaliseTerm", () => {
  it("degrades an unrecognised term type to a typed Unknown member", () => {
    const term = Sparql.normaliseTerm({ type: "triple", value: "<< s p o >>" });
    expect(term).toMatchObject({ _tag: "unknown" });
    expect(term).toMatchObject({ _tag: "unknown", type: Option.some("triple") });
  });

  it("cuts an unrecognised type at 200 UTF-16 code units", () => {
    const term = Sparql.normaliseTerm({ type: "z".repeat(20_000) });
    expect(term).toEqual({
      _tag: "unknown",
      type: Option.some("z".repeat(200)),
      value: Option.none(),
    });
    // A non-string `type` is dropped by the response schema's lenient leaf.
    const response = Schema.decodeUnknownSync(Sparql.SparqlResultsResponse)({
      results: { bindings: [{ x: { type: 5, value: 6 } }] },
    });
    expect(Sparql.normaliseResults(response).bindings[0]?.["x"]).toEqual({
      _tag: "unknown",
      type: Option.none(),
      value: Option.none(),
    });
  });
});

// ── ASK ──────────────────────────────────────────────────────────────────

layer(servicesLayer)("Sparql.query — ASK", (it) => {
  // The SPARQL 1.1 Query Results JSON Format's ASK form.
  it.effect.each([true, false])("carries an ASK answer of %s through", (answer) =>
    Effect.gen(function* () {
      const { provideClient } = stubWdqs({ head: {}, boolean: answer });
      const results = yield* Sparql.query("ASK { wd:Q42 wdt:P31 wd:Q5 }", {
        allowUnbounded: true,
      }).pipe(provideClient);
      expect(results).toEqual({ vars: [], bindings: [], boolean: Option.some(answer) });
    }),
  );

  it.effect("reports no answer for a SELECT, or a boolean that is not one", () =>
    Effect.gen(function* () {
      const { results } = yield* decodeFixture();
      expect(results.boolean).toEqual(Option.none());
      expect(Sparql.normaliseResults({ head: {}, boolean: "true" }).boolean).toEqual(Option.none());
    }),
  );
});

/** A query of `length` characters, padded with a trailing comment, that carries a LIMIT. */
const queryOfLength = (length: number): string => {
  const base = `${SELECT}\n#`;
  return `${base}${"x".repeat(length - base.length)}`;
};

/** A recorded request's body, as text. */
const bodyOf = (request: Request) =>
  Effect.tryPromise({
    try: () => request.clone().text(),
    catch: (cause) => new PromiseRejected({ cause }),
  });

layer(servicesLayer)("Sparql.query — GET or POST", (it) => {
  it.effect("sends a long query as a URL-encoded POST, with the same results as a GET", () =>
    Effect.gen(function* () {
      const long = queryOfLength(Sparql.MAX_GET_QUERY_LENGTH + 1);
      const post = stubWdqs(yield* fixture);
      const posted = yield* Sparql.query(long).pipe(post.provideClient);
      const get = stubWdqs(yield* fixture);
      const got = yield* Sparql.query(long, { method: "get" }).pipe(get.provideClient);
      expect(posted).toEqual(got);

      const [request] = post.requests;
      expect(request?.method).toBe("POST");
      const url = new URL(request?.url ?? expect.unreachable());
      expect(url.pathname).toBe(Sparql.WDQS_PATH);
      expect(url.searchParams.has("query")).toBe(false);
      expect(url.searchParams.has("maxlag")).toBe(false);
      const form = new URLSearchParams(yield* bodyOf(request ?? expect.unreachable()));
      expect(form.get("query")).toBe(long);
      expect(form.get("format")).toBe("json");

      const [getRequest] = get.requests;
      expect(getRequest?.method).toBe("GET");
      expect(new URL(getRequest?.url ?? "").searchParams.get("query")).toBe(long);
    }),
  );

  it.effect("sends a query that fits in a URL as a GET, unless told to POST", () =>
    Effect.gen(function* () {
      const fits = queryOfLength(Sparql.MAX_GET_QUERY_LENGTH - 200);
      const auto = stubWdqs(yield* fixture);
      yield* Sparql.query(fits).pipe(auto.provideClient);
      const forced = stubWdqs(yield* fixture);
      yield* Sparql.query(SELECT, { method: "post" }).pipe(forced.provideClient);
      expect([auto.requests[0]?.method, forced.requests[0]?.method]).toEqual(["GET", "POST"]);
    }),
  );

  it.effect("measures the percent-encoded query, not its characters", () =>
    Effect.gen(function* () {
      // Each "é" is six characters once percent-encoded.
      const accented = `${SELECT}\n#${"é".repeat(Sparql.MAX_GET_QUERY_LENGTH / 4)}`;
      expect(accented.length).toBeLessThan(Sparql.MAX_GET_QUERY_LENGTH);
      const { requests, provideClient } = stubWdqs(yield* fixture);
      yield* Sparql.query(accented).pipe(provideClient);
      expect(requests[0]?.method).toBe("POST");
    }),
  );
});

layer(servicesLayer)("Sparql.queryAs", (it) => {
  it.effect("decodes entity IRIs, literals and unbound variables through the row schema", () =>
    Effect.gen(function* () {
      const { provideClient } = stubWdqs(yield* fixture);
      const rows = yield* Sparql.queryAs(
        SELECT,
        Schema.Struct({
          item: Sparql.EntityIri(Wikidata.ItemId),
          itemLabel: Sparql.Literal(Schema.String),
          height: Schema.optionalKey(Sparql.Literal(Schema.FiniteFromString)),
          article: Schema.optionalKey(Sparql.Iri),
        }),
      ).pipe(provideClient);
      expect(rows).toEqual([
        {
          item: "Q42",
          itemLabel: "Douglas Adams",
          height: 1.96,
          article: "https://en.wikipedia.org/wiki/Douglas_Adams",
        },
        { item: "Q28421831", itemLabel: "Q28421831" },
      ]);
    }),
  );

  it.effect("decodes a language-tagged literal to its text and tag", () =>
    Effect.gen(function* () {
      const { provideClient } = stubWdqs(yield* fixture);
      const error = yield* Effect.flip(
        Sparql.queryAs(SELECT, Schema.Struct({ itemLabel: Sparql.LangString })).pipe(provideClient),
      );
      // Row 0's label is tagged "en"; row 1's has no tag, so the query fails there.
      assertInstanceOf(error, Sparql.RowDecodeError);
      expect([error.index, error.variable]).toEqual([1, Option.some("itemLabel")]);
      const tagged = yield* Schema.decodeUnknownEffect(Sparql.LangString)(
        Sparql.normaliseTerm({ type: "literal", value: "Douglas Adams", "xml:lang": "en" }),
      );
      expect(tagged).toEqual({ value: "Douglas Adams", language: "en" });
    }),
  );

  it.effect.each([
    ["a non-Wikidata IRI", "article", Sparql.EntityIri(Wikidata.ItemId), 0],
    ["an item where a property is expected", "item", Sparql.EntityIri(Wikidata.PropertyId), 0],
    ["a blank node where an IRI is expected", "anon", Sparql.Iri, 0],
    ["a literal that is not a number", "itemLabel", Sparql.Literal(Schema.FiniteFromString), 0],
  ] as const)("reports the row and variable of %s", ([, variable, term, index]) =>
    Effect.gen(function* () {
      const { provideClient } = stubWdqs(yield* fixture);
      const error = yield* Effect.flip(
        Sparql.queryAs(SELECT, Schema.Struct({ [variable]: term })).pipe(provideClient),
      );
      assertInstanceOf(error, Sparql.RowDecodeError);
      expect(error.index).toBe(index);
      expect(error.variable).toEqual(Option.some(variable));
    }),
  );

  it("encodes each term schema back to the term it decodes", () => {
    const iri = "http://www.wikidata.org/entity/Q42";
    expect(Schema.encodeSync(Sparql.Iri)(iri)).toEqual({ _tag: "uri", value: iri });
    expect(
      Schema.encodeSync(Sparql.EntityIri(Wikidata.ItemId))(Wikidata.ItemId.make("Q42")),
    ).toEqual({ _tag: "uri", value: iri });
    expect(Schema.encodeSync(Sparql.Literal(Schema.FiniteFromString))(1.5)).toMatchObject({
      _tag: "literal",
      value: "1.5",
    });
    expect(
      Schema.encodeSync(Sparql.LangString)({ value: "Douglas Adams", language: "en" }),
    ).toMatchObject({ _tag: "literal", value: "Douglas Adams", language: Option.some("en") });
  });

  it.effect("passes the query's own failures through", () =>
    Effect.gen(function* () {
      const { provideClient } = stubWdqs(yield* fixture);
      const error = yield* Effect.flip(
        Sparql.queryAs("SELECT ?item WHERE { }", Schema.Struct({})).pipe(provideClient),
      );
      assertInstanceOf(error, Core.InvalidRequest);
    }),
  );
});
