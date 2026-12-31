/**
 * The **Sparql** surface: a typed client for the Wikidata Query Service
 * (WDQS) SPARQL endpoint (`query.wikidata.org/sparql`).
 *
 * WDQS answers a SPARQL query with the [SPARQL 1.1 Query Results JSON
 * format](https://www.w3.org/TR/sparql11-results-json/): a `head.vars`
 * variable list and a `results.bindings` array of `{ var → term }` rows,
 * where each term is a typed RDF node — an IRI (`uri`), a plain / language-
 * tagged / datatyped literal, or a blank node (`bnode`). This module decodes
 * those into the discriminated {@link SparqlTerm} union, mapping an
 * `xsd:*`-datatyped literal back toward the Wikibase datavalue vocabulary
 * ({@link literalKind}) so a caller reads a WDQS answer in the same terms as
 * a `wbgetentities` claim.
 *
 * **LIMIT discipline.** An unbounded WDQS query is the fastest way to hit the
 * service's 60-second timeout and earn a rate-limit; {@link query} therefore
 * requires the SPARQL text to carry a `LIMIT` clause (or an explicit opt-out
 * for a query that is intrinsically bounded) and fails
 * {@link InvalidRequest} before any request when it does not.
 *
 * Etiquette is inherited from {@link Core}: the polite `User-Agent` and
 * `Api-User-Agent` on every request, and WDQS's `429` / `503` +
 * `Retry-After` backoff handled by the shared retry loop. `maxlag` — an
 * Action-API parameter WDQS does not accept — is omitted.
 *
 * Imports only {@link Core} — never `Action`, `Rest`, `Commons`, or
 * `Wikidata` — so a consumer that imports only `Sparql` from the package
 * barrel never pulls those modules' code into a bundle.
 *
 * @copyright Thomas Foster
 * @module
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as String from "effect/String";
import {
  InvalidRequest,
  lenientField,
  type RetryOptions,
  WikimediaClient,
  type WikimediaError,
} from "./core/index.ts";

/** The default WDQS host — the public Wikidata Query Service SPARQL endpoint. */
export const WDQS_HOST = "query.wikidata.org";

/** The fixed WDQS SPARQL path. */
export const WDQS_PATH = "/sparql";

// ── LIMIT discipline ─────────────────────────────────────────────────────

/**
 * Detects a `LIMIT <n>` clause in a SPARQL query, ignoring case and
 * SPARQL's `#`-to-end-of-line comments (so a commented-out `LIMIT` doesn't
 * count). This is a deliberately simple lexical check, not a SPARQL parser:
 * its job is to stop an *accidentally* unbounded query, not to defeat a
 * caller determined to write one.
 */
export function hasLimitClause(sparql: string): boolean {
  if (!Predicate.isString(sparql)) return false;
  // Strip line comments (`#...` to end of line) before scanning.
  const withoutComments = sparql.replace(/#[^\n\r]*/g, "");
  return /\blimit\s+\d+/i.test(withoutComments);
}

// ── SPARQL JSON result terms ─────────────────────────────────────────────

/** An IRI node (`{ "type": "uri" }`). */
export interface UriTerm {
  /** The discriminant: always `"uri"`, for a raw term whose `type` is exactly `"uri"`. */
  readonly _tag: "uri";
  /**
   * The IRI as the server sent it, such as
   * `"http://www.wikidata.org/entity/Q42"` for a Wikidata item. It is cut at
   * 10,000 UTF-16 code units but not trimmed, parsed or validated as an IRI;
   * `""` when the raw `value` is absent or not a string.
   */
  readonly value: string;
}

/**
 * A literal node (`{ "type": "literal" | "typed-literal" }`): a plain,
 * language-tagged or datatyped value, with `kind` mapping its datatype toward
 * the Wikibase datavalue vocabulary for convenience (see {@link literalKind}).
 */
export interface LiteralTerm {
  /**
   * The discriminant: always `"literal"`, for a raw term whose `type` is
   * exactly `"literal"` or `"typed-literal"` (both are read the same way).
   */
  readonly _tag: "literal";
  /**
   * The literal's lexical form as the server sent it, such as `"1.96"` for an
   * `xsd:decimal` or `"1952-03-11T00:00:00Z"` for an `xsd:dateTime`: a string
   * whatever the datatype, never parsed into a number or a date. It is cut at
   * 10,000 UTF-16 code units but not trimmed; `""` when the raw `value` is
   * absent or not a string.
   */
  readonly value: string;
  /**
   * The literal's datatype IRI as the server sent it, such as
   * `"http://www.w3.org/2001/XMLSchema#dateTime"`, cut at 2,000 UTF-16 code
   * units but not trimmed or validated. `None` when the raw term has no string
   * `datatype`. The SPARQL 1.1 JSON results format writes no `datatype` key for
   * a simple or a language-tagged literal, though RDF 1.1 types them
   * `xsd:string` and `rdf:langString`.
   */
  readonly datatype: Option.Option<string>;
  /**
   * The literal's language tag (the raw term's `xml:lang`), such as `"en"`, as
   * the server sent it: cut at 40 UTF-16 code units but not trimmed,
   * case-normalised or validated. `None` when the raw term has no string
   * `xml:lang`; an empty `xml:lang` gives `Some("")`, not `None`.
   */
  readonly language: Option.Option<string>;
  /**
   * The {@link literalKind} of this term's `datatype` and `language`: any
   * `Some` `language` (`""` included) makes it `"monolingualtext"`,
   * whatever the datatype; {@link LiteralKind} lists the rest of the mapping.
   */
  readonly kind: LiteralKind;
}

/** A blank node (`{ "type": "bnode" }`). */
export interface BlankNodeTerm {
  /** The discriminant: always `"bnode"`, for a raw term whose `type` is exactly `"bnode"`. */
  readonly _tag: "bnode";
  /**
   * The blank node's label as the server sent it, such as `"t42"`. The SPARQL
   * 1.1 JSON results format scopes a label to one response: the same label
   * twice in a response is the same node, but the label identifies nothing
   * outside it. Cut at 10,000 UTF-16 code units but not trimmed; `""` when the
   * raw `value` is absent or not a string.
   */
  readonly value: string;
}

/**
 * A term whose `type` this module does not recognise — the lenient degrade.
 * `type` matching is exact, so a differently cased `"URI"` lands here too.
 */
export interface UnknownTerm {
  /**
   * The discriminant: always `"unknown"`, for a raw term whose `type` is
   * absent, not a string, or a string other than `"uri"`, `"literal"`,
   * `"typed-literal"` and `"bnode"`.
   */
  readonly _tag: "unknown";
  /**
   * The raw term's `type`, cut at 200 UTF-16 code units but not trimmed;
   * `None` when it is absent or not a string.
   */
  readonly type: Option.Option<string>;
  /**
   * The raw term's `value`, cut at 10,000 UTF-16 code units but not trimmed;
   * `None` when it is absent or not a string (an object or array included).
   */
  readonly value: Option.Option<string>;
}

/** A single RDF term in a SPARQL result binding. */
export type SparqlTerm = UriTerm | LiteralTerm | BlankNodeTerm | UnknownTerm;

/**
 * A coarse classification of a typed literal, mapped back toward the
 * Wikibase datavalue vocabulary so a WDQS answer reads in the same terms as
 * a claim: `"time"` for `xsd:dateTime` or `xsd:date`, `"quantity"` for the
 * `xsd:` numeric datatypes, `"string"` for `xsd:string` / an untyped literal,
 * `"monolingualtext"` for a language-tagged literal, `"other"` for any other
 * datatype IRI.
 */
export type LiteralKind = "time" | "quantity" | "string" | "monolingualtext" | "other";

const XSD = "http://www.w3.org/2001/XMLSchema#";
const XSD_NUMERIC = HashSet.fromIterable(
  [
    "decimal",
    "integer",
    "double",
    "float",
    "long",
    "int",
    "short",
    "byte",
    "nonNegativeInteger",
    "positiveInteger",
    "nonPositiveInteger",
    "negativeInteger",
    "unsignedLong",
    "unsignedInt",
    "unsignedShort",
    "unsignedByte",
  ].map((text) => XSD + text),
);

/**
 * Maps a literal's datatype IRI (and whether it is language-tagged) to a
 * {@link LiteralKind}. A language-tagged literal is `"monolingualtext"`
 * regardless of datatype; `xsd:dateTime` and `xsd:date` are `"time"`; the
 * `xsd:` numeric family is `"quantity"`; `xsd:string` or no datatype is
 * `"string"`; anything else is `"other"`.
 */
export function literalKind(
  datatype: Option.Option<string>,
  language: Option.Option<string>,
): LiteralKind {
  if (Option.isSome(language)) return "monolingualtext";
  return Option.match(datatype, {
    onNone: () => "string",
    onSome: (iri): LiteralKind => {
      if (iri === `${XSD}string`) return "string";
      if (iri === `${XSD}dateTime` || iri === `${XSD}date`) return "time";
      return HashSet.has(XSD_NUMERIC, iri) ? "quantity" : "other";
    },
  });
}

// ── Lenient wire schema (Unknown-heavy) ──────────────────────────────────

const RawTerm = Schema.Struct({
  /**
   * The term's kind: `"uri"`, `"literal"` (or `"typed-literal"`, read the same
   * way) or `"bnode"`.
   */
  type: lenientField(Schema.String),
  /** The term's value: the IRI, the literal's lexical form or the blank node's label. */
  value: lenientField(Schema.String),
  /** A datatyped literal's datatype IRI. */
  datatype: lenientField(Schema.String),
  /** A language-tagged literal's language tag. */
  "xml:lang": lenientField(Schema.String),
});
type RawTerm = typeof RawTerm.Type;

/**
 * Lenient schema for the SPARQL 1.1 JSON results envelope: the decode step
 * {@link query} runs before {@link normaliseResults}. Every field is optional
 * and every leaf `Unknown`, so a partial, extended or future-shaped response
 * decodes, but a container of the wrong kind fails the decode, which
 * {@link query} reports as a `RequestFailed`: a body, `head`, `results`, row or
 * term that is not a JSON object (an array or `null` included), or a `vars` or
 * `bindings` that is not an array. Read the typed {@link SparqlResults} that
 * {@link normaliseResults} builds from it, not these fields.
 */
export const SparqlResultsResponse = Schema.Struct({
  /** The result header. */
  head: Schema.optional(
    Schema.Struct({
      /**
       * The query's variable names, in the order the server sent them (the
       * `SELECT` clause's order, except under `SELECT *`).
       */
      vars: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
  /** A `SELECT` query's result set. */
  results: Schema.optional(
    Schema.Struct({
      /**
       * The result rows, each mapping a variable name to its term; a variable
       * a row leaves unbound is absent from it.
       */
      bindings: Schema.optional(Schema.Array(Schema.Record(Schema.String, RawTerm))),
    }),
  ),
  /**
   * An `ASK` query's answer, `true` or `false`, which the response carries in
   * place of `results`; {@link normaliseResults} reads it into
   * {@link SparqlResults.boolean}.
   */
  boolean: Schema.optional(Schema.Unknown),
});
export type SparqlResultsResponse = typeof SparqlResultsResponse.Type;

/** One decoded result row — variable name → typed term. */
export type SparqlBinding = Readonly<Record<string, SparqlTerm>>;

/** A decoded SPARQL result: a `SELECT` query's rows, or an `ASK` query's answer. */
export interface SparqlResults {
  /**
   * The `SELECT` variable names as the server sent them, in its order (the
   * `SELECT` clause's order, except under `SELECT *`): entries that are not
   * strings are dropped, and each is cut at 200 UTF-16 code units. Empty when
   * the response has no `head.vars`.
   */
  readonly vars: readonly string[];
  /**
   * The result rows; each maps a (possibly-partial) subset of `vars` to a
   * term. Empty for an `ASK` query.
   */
  readonly bindings: readonly SparqlBinding[];
  /**
   * An `ASK` query's answer; `None` for any other query, that is, when the
   * response's top-level `boolean` is absent or not a boolean.
   */
  readonly boolean: Option.Option<boolean>;
}

// ── Normalisers ──────────────────────────────────────────────────────────

const MAX_TERM_LENGTH = 10_000;

/** Upper bound on an unrecognised term's `type` ({@link UnknownTerm.type}). */
const MAX_UNKNOWN_TYPE_LENGTH = 200;

/** The raw `value` cut at `MAX_TERM_LENGTH`, or `None` when it is absent. */
const boundedValue = (value?: string): Option.Option<string> =>
  Option.map(Option.fromUndefinedOr(value), (text) => text.slice(0, MAX_TERM_LENGTH));

/** Normalises one raw term into the typed {@link SparqlTerm} union; never throws. */
export function normaliseTerm(raw: RawTerm): SparqlTerm {
  const type = raw.type;
  const value = boundedValue(raw.value);
  const lexical = Option.getOrElse(value, () => "");
  if (type === "uri") return { _tag: "uri", value: lexical };
  if (type === "bnode") return { _tag: "bnode", value: lexical };
  if (type === "literal" || type === "typed-literal") {
    const datatype = Option.map(Option.fromUndefinedOr(raw.datatype), (iri) => iri.slice(0, 2000));
    const language = Option.map(Option.fromUndefinedOr(raw["xml:lang"]), (tag) => tag.slice(0, 40));
    return {
      _tag: "literal",
      value: lexical,
      datatype,
      language,
      kind: literalKind(datatype, language),
    };
  }
  return {
    _tag: "unknown",
    type: Option.map(Option.fromUndefinedOr(type), (text) =>
      text.slice(0, MAX_UNKNOWN_TYPE_LENGTH),
    ),
    value,
  };
}

/** Normalises a SPARQL JSON results envelope into typed {@link SparqlResults}. */
export function normaliseResults(response: SparqlResultsResponse): SparqlResults {
  const vars = Array.getSomes(
    Array.map(response.head?.vars ?? [], (value) =>
      Predicate.isString(value) ? Option.some(value.slice(0, 200)) : Option.none(),
    ),
  );
  const bindings = Array.map(response.results?.bindings ?? [], (row): SparqlBinding =>
    Record.map(row, normaliseTerm),
  );
  const answer = Predicate.isBoolean(response.boolean)
    ? Option.some(response.boolean)
    : Option.none();
  return { vars, bindings, boolean: answer };
}

// ── Query ────────────────────────────────────────────────────────────────

/** Upper bound on a SPARQL query string before it is even considered. */
export const MAX_QUERY_LENGTH = 50_000;

/** Options for {@link query}. */
export interface QueryOptions {
  /**
   * Allow a query with no `LIMIT` clause. Off by default — the whole point of
   * the helper is to make an unbounded query a deliberate, visible choice (set
   * this only for a query that is intrinsically bounded, e.g. a single `VALUES`
   * block or an `ASK`, whose answer is {@link SparqlResults.boolean}). See
   * {@link hasLimitClause}.
   */
  readonly allowUnbounded?: boolean;
  /**
   * The SPARQL endpoint's host. Defaults to {@link WDQS_HOST}. Set it to reach
   * another graph or a mirror that serves the same protocol at
   * {@link WDQS_PATH}.
   */
  readonly host?: string;
  /**
   * How the query reaches the endpoint. `"auto"` (the default) sends it in
   * the URL, as a GET, until its percent-encoded form is longer than
   * {@link MAX_GET_QUERY_LENGTH}, and as a URL-encoded POST body after that.
   * `"get"` and `"post"` force one. Both are the SPARQL 1.1 Protocol's query
   * operation and give the same results; a POST is never cached by WDQS.
   */
  readonly method?: "auto" | "get" | "post";
}

/**
 * The longest percent-encoded query {@link query} sends in a URL by default.
 * Above it, `method: "auto"` sends a POST, since proxies and servers may
 * refuse a URL of more than a few kilobytes.
 */
export const MAX_GET_QUERY_LENGTH = 2000;

/** Whether `options` send `sparql` as a POST. */
const usesPost = (sparql: string, options?: QueryOptions): boolean => {
  const method = options?.method ?? "auto";
  return (
    method === "post" ||
    (method === "auto" && encodeURIComponent(sparql).length > MAX_GET_QUERY_LENGTH)
  );
};

/**
 * Runs a SPARQL query against WDQS and decodes the JSON results into typed
 * terms, or, for an `ASK`, its answer ({@link SparqlResults.boolean}). Enforces the LIMIT discipline: unless `allowUnbounded` is set, a
 * query with no `LIMIT` clause fails {@link InvalidRequest} before
 * any request is made. The query text is sent as a percent-encoded query
 * parameter, or for a long query as a URL-encoded POST body (see
 * {@link QueryOptions.method}), never interpolated into the path, over the
 * shared client's UA and retry etiquette; `format=json` is forced.
 */
export const query = Effect.fn("Sparql.query")(function* (
  sparql: string,
  options?: QueryOptions,
  retry?: RetryOptions,
) {
  // A JavaScript caller can pass a non-string, which the error reports as given.
  if (!Predicate.isString(sparql)) {
    return yield* new InvalidRequest({ kind: "query", value: globalThis.String(sparql) });
  }
  if (String.isEmpty(sparql.trim())) {
    return yield* new InvalidRequest({ kind: "query", value: sparql });
  }
  if (sparql.length > MAX_QUERY_LENGTH) {
    return yield* new InvalidRequest({
      kind: "queryLength",
      value: globalThis.String(sparql.length),
    });
  }
  if (options?.allowUnbounded !== true && !hasLimitClause(sparql)) {
    return yield* new InvalidRequest({ kind: "missingLimit", value: sparql.slice(0, 120) });
  }
  const client = yield* WikimediaClient;
  const host = options?.host ?? WDQS_HOST;
  const params = { query: sparql, format: "json" };
  // WDQS does not accept the Action API's `maxlag` parameter.
  const maxlagSeconds = Option.none<number>();
  const response = yield* usesPost(sparql, options)
    ? client.postForm(
        { host, path: WDQS_PATH, maxlagSeconds },
        params,
        SparqlResultsResponse,
        retry,
      )
    : client.getJson(
        { host, path: WDQS_PATH, params, maxlagSeconds },
        SparqlResultsResponse,
        retry,
      );

  return normaliseResults(response);
});

// ── Typed rows ───────────────────────────────────────────────────────────

/** The IRI prefix of a Wikidata entity in WDQS results, as in `wd:Q42`. */
export const WIKIDATA_ENTITY_PREFIX = "http://www.wikidata.org/entity/";

const UriFields = Schema.TaggedStruct("uri", {
  /** The IRI. */
  value: Schema.String,
});

const LiteralFields = Schema.TaggedStruct("literal", {
  /** The literal's lexical form. */
  value: Schema.String,
});

/**
 * A term schema for {@link queryAs}: an IRI ({@link UriTerm}), decoded to
 * the IRI string. Any other term fails.
 */
export const Iri = UriFields.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (term) => term.value,
      encode: (value) => ({ _tag: "uri" as const, value }),
    }),
  ),
);

/** Escapes `text` for use as a literal in a `RegExp`. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A term schema for {@link queryAs}: an entity IRI, decoded through `id`
 * after `prefix` (by default {@link WIKIDATA_ENTITY_PREFIX}) is removed. With
 * `Wikidata.ItemId`, `http://www.wikidata.org/entity/Q42` decodes to the
 * branded `"Q42"`, and a property, a lexeme or another site's IRI fails.
 */
export const EntityIri = <S extends Schema.Codec<unknown, string, unknown, unknown>>(
  id: S,
  prefix: string = WIKIDATA_ENTITY_PREFIX,
) =>
  Schema.TaggedStruct("uri", {
    /** The IRI, which must start with `prefix`. */
    value: Schema.String.check(Schema.isPattern(new RegExp(`^${escapeRegExp(prefix)}`))),
  }).pipe(
    Schema.decodeTo(
      id,
      SchemaTransformation.transform({
        decode: (term) => term.value.slice(prefix.length),
        encode: (local: string) => ({ _tag: "uri" as const, value: `${prefix}${local}` }),
      }),
    ),
  );

/**
 * A term schema for {@link queryAs}: a literal whose lexical form decodes
 * through `value`, a schema from a string. `Literal(Schema.String)` takes the
 * text as it is, and `Literal(Schema.FiniteFromString)` reads an
 * `xsd:decimal` or `xsd:integer` as a number. The datatype is not checked.
 */
export const Literal = <S extends Schema.Codec<unknown, string, unknown, unknown>>(value: S) =>
  LiteralFields.pipe(
    Schema.decodeTo(
      value,
      SchemaTransformation.transform({
        decode: (term) => term.value,
        encode: (lexical: string) => ({ _tag: "literal" as const, value: lexical }),
      }),
    ),
  );

/**
 * A term schema for {@link queryAs}: a language-tagged literal, such as an
 * `rdfs:label`, decoded to its text and language tag. A literal without a
 * language tag fails.
 */
export const LangString = Schema.TaggedStruct("literal", {
  /** The text. */
  value: Schema.String,
  /** The language tag, which must be present. */
  language: Schema.Option(Schema.String).check(
    Schema.makeFilter(Option.isSome, {
      identifier: "LanguageTagged",
      title: "language-tagged",
      description: "a language-tagged literal",
      expected: "a language-tagged literal",
    }),
  ),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({
      /** The text. */
      value: Schema.String,
      /** The language tag as the server sent it, such as `"en"`. */
      language: Schema.String,
    }),
    SchemaTransformation.transform({
      decode: (term) => ({
        value: term.value,
        language: Option.getOrUndefined(term.language) ?? "",
      }),
      encode: ({ value, language }) => ({
        _tag: "literal" as const,
        value,
        language: Option.some(language),
      }),
    }),
  ),
);

export type LangString = typeof LangString.Type;

/** A row of a {@link queryAs} result that its schema rejected. */
export class RowDecodeError extends Schema.TaggedError<
  RowDecodeError,
  { readonly brand: unique symbol }
>()("RowDecodeError", {
  /** The row's position in the results, from 0. */
  index: Schema.Int,
  /**
   * The variable whose term failed, when the failure is in one; `None` when it
   * concerns the row as a whole.
   */
  variable: Schema.Option(Schema.String),
  /** The schema's account of the failure, for logs rather than parsing. */
  detail: Schema.String,
}) {}

/** The first variable a decode `issue` points into, if any. */
const failedVariable = (issue: SchemaIssue.Issue): Option.Option<string> =>
  Match.value(issue).pipe(
    Match.tag("Pointer", ({ path }) => Option.liftPredicate(path[0], Predicate.isString)),
    Match.tag("Composite", ({ issues }) => Array.findFirst(issues, failedVariable)),
    Match.tag("Encoding", "Filter", (inner) => failedVariable(inner.issue)),
    Match.orElse(() => Option.none()),
  );

/**
 * Runs a SPARQL query as {@link query} does and decodes each result row
 * through `row`, a schema over the row's variables. Build it from the term
 * schemas ({@link Iri}, {@link EntityIri}, {@link Literal}, {@link LangString})
 * or any schema over a {@link SparqlTerm}; a variable a row may leave unbound
 * is an optional key. The first row that fails ends the query with
 * {@link RowDecodeError}, naming the row and the variable.
 *
 * @example
 * ```ts
 * import * as Schema from "effect/Schema";
 * import { Sparql, Wikidata } from "@thomasfosterau/effect-wikimedia";
 *
 * const Row = Schema.Struct({
 *   item: Sparql.EntityIri(Wikidata.ItemId),
 *   label: Sparql.LangString,
 *   population: Schema.optionalKey(Sparql.Literal(Schema.FiniteFromString)),
 * });
 * const cities = Sparql.queryAs(
 *   "SELECT ?item ?label ?population WHERE { ... } LIMIT 10",
 *   Row,
 * );
 * ```
 */
export const queryAs = <S extends Schema.Top>(
  sparql: string,
  row: S,
  options?: QueryOptions,
  retry?: RetryOptions,
): Effect.Effect<
  ReadonlyArray<S["Type"]>,
  WikimediaError | RowDecodeError,
  WikimediaClient | S["DecodingServices"]
> =>
  Effect.flatMap(query(sparql, options, retry), (results) =>
    Effect.forEach(
      results.bindings,
      (binding, index) =>
        Schema.decodeEffect(row)(binding).pipe(
          Effect.mapError(
            (error) =>
              new RowDecodeError({
                index,
                variable: failedVariable(error.issue),
                detail: error.message,
              }),
          ),
        ),
      { concurrency: 1 },
    ),
  ).pipe(Effect.withSpan("Sparql.queryAs"));
