import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import { InvalidRequest } from "../core/index.ts";
import type {
  DataValue,
  EntityValueId,
  LanguageMap,
  Snak,
  StatementRank,
} from "../wikidata/index.ts";

/** Snaks keyed by property id, as qualifiers and references hold them. */
export type SnaksByProperty = Readonly<Record<string, ReadonlyArray<Snak>>>;

/** A statement to add to an entity, or the new content of one to change. */
export interface StatementChange {
  /** The statement's main assertion. */
  readonly mainsnak: Snak;
  /** The statement's rank. Defaults to `"normal"`. */
  readonly rank?: StatementRank;
  /** Qualifier snaks, keyed by property id. */
  readonly qualifiers?: SnaksByProperty;
  /** Reference blocks, each its snaks keyed by property id. */
  readonly references?: ReadonlyArray<SnaksByProperty>;
}

/** An existing statement's new content, named by its GUID (`Q42$…`). */
export interface ChangedStatement extends StatementChange {
  /** The statement's GUID. */
  readonly id: string;
}

/** Aliases to add to and remove from one entity, keyed by language code. */
export interface AliasChange {
  /** Aliases to add, per language. */
  readonly add?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Aliases to remove, per language. */
  readonly remove?: Readonly<Record<string, ReadonlyArray<string>>>;
}

/**
 * A change to a Wikidata entity, sent as `wbeditentity`'s `data`: only the
 * parts given change, and every other part of the entity stays as it is.
 */
export interface EntityChange {
  /** Labels to set, keyed by language code. */
  readonly labels?: LanguageMap;
  /** Languages whose label to remove. */
  readonly removeLabels?: ReadonlyArray<string>;
  /** Descriptions to set, keyed by language code. */
  readonly descriptions?: LanguageMap;
  /** Languages whose description to remove. */
  readonly removeDescriptions?: ReadonlyArray<string>;
  /** Aliases to add and remove. */
  readonly aliases?: AliasChange;
  /** Statements to add. */
  readonly addStatements?: ReadonlyArray<StatementChange>;
  /** Statements to replace, by GUID. */
  readonly changeStatements?: ReadonlyArray<ChangedStatement>;
  /** GUIDs of statements to remove. */
  readonly removeStatements?: ReadonlyArray<string>;
}

type Json = Schema.Json;
type JsonObject = Record<string, Json>;

const WIKIDATA_ENTITY = "http://www.wikidata.org/entity/";
const GREGORIAN = `${WIKIDATA_ENTITY}Q1985727`;
const EARTH = `${WIKIDATA_ENTITY}Q2`;

/** Wikibase's `entity-type` for an id, from its shape. */
const entityTypeOf = (id: EntityValueId): string =>
  /-F\d+$/.test(id)
    ? "form"
    : /-S\d+$/.test(id)
      ? "sense"
      : id.startsWith("P")
        ? "property"
        : id.startsWith("L")
          ? "lexeme"
          : "item";

/** A value this module can't write, as {@link InvalidRequest} `"statementValue"`. */
const unwritable = (detail: string) =>
  new InvalidRequest({ kind: "statementValue", value: detail });

/** `fields` without the entries whose value is `None`. */
const present = (fields: Readonly<Record<string, Option.Option<Json>>>): JsonObject =>
  Record.getSomes(fields);

/** A {@link DataValue} as Wikibase's `datavalue` JSON. */
const encodeDataValue: (value: DataValue) => Effect.Effect<Json, InvalidRequest> =
  Match.type<DataValue>().pipe(
    Match.tagsExhaustive({
      "wikibase-entityid": ({ id }) =>
        Effect.succeed({
          type: "wikibase-entityid",
          value: { "entity-type": entityTypeOf(id), id },
        }),
      time: (value) =>
        Option.match(value.precision, {
          onNone: () => Effect.fail(unwritable("time without a precision")),
          onSome: (precision) =>
            Effect.succeed({
              type: "time",
              value: {
                time: value.time,
                precision,
                timezone: Option.getOrElse(value.timezone, () => 0),
                before: Option.getOrElse(value.before, () => 0),
                after: Option.getOrElse(value.after, () => 0),
                calendarmodel: Option.getOrElse(value.calendarModel, () => GREGORIAN),
              },
            }),
        }),
      globecoordinate: (value) =>
        Option.match(Option.all([value.latitude, value.longitude]), {
          onNone: () => Effect.fail(unwritable("coordinate without a latitude and longitude")),
          onSome: ([latitude, longitude]) =>
            Effect.succeed({
              type: "globecoordinate",
              value: {
                latitude,
                longitude,
                precision: Option.getOrElse(value.precision, () => 0.000_277_777_777_777_78),
                globe: Option.getOrElse(value.globe, () => EARTH),
              },
            }),
        }),
      quantity: (value) =>
        Effect.succeed({
          type: "quantity",
          value: present({
            amount: Option.some(value.amount),
            unit: Option.some(Option.getOrElse(value.unit, () => "1")),
            upperBound: value.upperBound,
            lowerBound: value.lowerBound,
          }),
        }),
      monolingualtext: (value) =>
        Option.match(value.language, {
          onNone: () => Effect.fail(unwritable("monolingual text without a language")),
          onSome: (language) =>
            Effect.succeed({ type: "monolingualtext", value: { text: value.text, language } }),
        }),
      string: ({ value }) => Effect.succeed({ type: "string", value }),
      "external-id": ({ value }) => Effect.succeed({ type: "string", value }),
      unknown: () => Effect.fail(unwritable("a value of unknown type")),
    }),
  );

/** A {@link Snak} as Wikibase's snak JSON. */
const encodeSnak = (snak: Snak): Effect.Effect<Json, InvalidRequest> => {
  const head = (snaktype: string) =>
    present({
      snaktype: Option.some(snaktype),
      property: Option.some(snak.property),
      datatype: snak.datatype,
    });
  return Match.value(snak).pipe(
    Match.tagsExhaustive({
      value: (valueSnak) =>
        Effect.map(encodeDataValue(valueSnak.value), (datavalue): Json => ({
          ...head("value"),
          datavalue,
        })),
      somevalue: () => Effect.succeed<Json>(head("somevalue")),
      novalue: () => Effect.succeed<Json>(head("novalue")),
    }),
  );
};

/** Snaks keyed by property as Wikibase JSON, in the same order. */
const encodeSnaks = (snaks: SnaksByProperty) =>
  Effect.map(
    Effect.forEach(
      Record.toEntries(snaks),
      ([property, list]) =>
        Effect.map(
          Effect.forEach(list, encodeSnak, { concurrency: 1 }),
          (encoded) => [property, encoded] as const,
        ),
      { concurrency: 1 },
    ),
    (entries): Json => Record.fromEntries(entries),
  );

/** A statement as Wikibase's claim JSON, with its `id` when it has one. */
const encodeStatement = (statement: StatementChange, id: Option.Option<string>) =>
  Effect.gen(function* () {
    const mainsnak = yield* encodeSnak(statement.mainsnak);
    const qualifiers = yield* encodeSnaks(statement.qualifiers ?? {});
    const references = yield* Effect.forEach(
      statement.references ?? [],
      (snaks) => Effect.map(encodeSnaks(snaks), (encoded): Json => ({ snaks: encoded })),
      { concurrency: 1 },
    );

    const encoded: Json = {
      ...present({ id }),
      type: "statement",
      rank: statement.rank ?? "normal",
      mainsnak,
      qualifiers,
      references,
    };
    return encoded;
  });

/** Language-keyed terms as Wikibase JSON: each set, and each removed one with `remove`. */
const encodeTerms = (set: LanguageMap, removed: ReadonlyArray<string>) => ({
  ...Record.map(set, (value, language): Json => ({ language, value })),
  ...Record.fromEntries(
    Array.map(removed, (language) => [language, { language, remove: "" }] as const),
  ),
});

/** One flag's alias entries, each tagged `add` or `remove`. */
const aliasEntries = (
  byLanguage: Readonly<Record<string, ReadonlyArray<string>>>,
  flag: "add" | "remove",
) =>
  Array.flatMap(Record.toEntries(byLanguage), ([language, values]) =>
    Array.map(values, (value) => ({ language, value, [flag]: "" })),
  );

/** Aliases to add and remove as Wikibase JSON, one list per language. */
const encodeAliases = (change: AliasChange): JsonObject =>
  Record.map(
    Array.groupBy(
      [...aliasEntries(change.add ?? {}, "add"), ...aliasEntries(change.remove ?? {}, "remove")],
      (alias) => alias.language,
    ),
    (aliases): Json => aliases,
  );

/**
 * `change` as `wbeditentity`'s `data` object. Fails with
 * {@link InvalidRequest} `"statementValue"` for a value Wikibase can't take
 * as given: an unknown value, a time without a precision, a coordinate
 * without a latitude and longitude, or monolingual text without a language.
 */
export const encodeEntityChange = Effect.fn("Edit.encodeEntityChange")(function* (
  change: EntityChange,
) {
  const added = yield* Effect.forEach(
    change.addStatements ?? [],
    (statement) => encodeStatement(statement, Option.none()),
    { concurrency: 1 },
  );
  const changed = yield* Effect.forEach(
    change.changeStatements ?? [],
    (statement) => encodeStatement(statement, Option.some(statement.id)),
    { concurrency: 1 },
  );

  const removed = Array.map(change.removeStatements ?? [], (id): Json => ({ id, remove: "" }));
  const claims = [...added, ...changed, ...removed];
  const labels = encodeTerms(change.labels ?? {}, change.removeLabels ?? []);
  const descriptions = encodeTerms(change.descriptions ?? {}, change.removeDescriptions ?? []);
  const aliases = encodeAliases(change.aliases ?? {});
  const data: Json = present({
    labels: Record.isEmptyRecord(labels) ? Option.none() : Option.some(labels),
    descriptions: Record.isEmptyRecord(descriptions) ? Option.none() : Option.some(descriptions),
    aliases: Record.isEmptyRecord(aliases) ? Option.none() : Option.some(aliases),
    claims: Array.isArrayNonEmpty(claims) ? Option.some(claims) : Option.none(),
  });
  return data;
});
