import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  ItemId,
  LexemeId,
  parseEntityId,
  parseEntityValueId,
  parseFormId,
  parseItemId,
  parseLexemeId,
  parsePropertyId,
  parseSenseId,
} from "./ids.ts";
import {
  type DataValue,
  type LanguageMap,
  type LexemeForm,
  type LexemeSense,
  MAX_LIST_ENTRIES,
  MAX_SITELINKS,
  type Reference,
  sanitiseText,
  type Sitelink,
  type Snak,
  type Statement,
  type StatementRank,
  toBoundedString,
  toFiniteNumber,
  type UnknownValue,
  type WikidataItem,
  type WikidataLexeme,
} from "./model.ts";

/**
 * Lenient schema for the `wbgetentities` response envelope: the decode step
 * {@link getEntities} runs before {@link normaliseEntities}. Each entity is
 * kept as parsed JSON and read by the same defensive reader as a dump line
 * ({@link decodeEntity}), so a partial, extended or future-shaped entity,
 * or one with a container of the wrong kind inside it, yields a best-effort
 * item rather than a failure. Only a body or `entities` of the wrong kind
 * fails the decode, which {@link getEntities} reports as a `RequestFailed`.
 * Read the typed {@link WikidataItem}s that {@link normaliseEntities} builds
 * from it, not these fields.
 */
export const WbGetEntitiesResponse = Schema.Struct({
  /**
   * The entities, keyed by id, as parsed JSON; a requested id that does not
   * exist still has an entry, flagged `missing`.
   */
  entities: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
});
export type WbGetEntitiesResponse = typeof WbGetEntitiesResponse.Type;

/** The fields of a value that is not a JSON object: none. */
const NO_FIELDS: Schema.JsonObject = {};

/** Whether a JSON value is an object (not an array or `null`). */
export const isJsonObject = (value?: Schema.Json): value is Schema.JsonObject =>
  Predicate.isObject(value) && !globalThis.Array.isArray(value);

/** A JSON value's fields: none unless it is an object. */
function fieldsOf(value?: Schema.Json): Schema.JsonObject {
  return isJsonObject(value) ? value : NO_FIELDS;
}

/** A JSON value as a string, or `None` when it is not one. */
export function stringOf(value?: Schema.Json): Option.Option<string> {
  return Predicate.isString(value) ? Option.some(value) : Option.none();
}

/**
 * The objects in a JSON list; none when `raw` is not an array. A dump line
 * is unvalidated, so a statement list can be a number and an entry `null`.
 */
function objectsIn(raw?: Schema.Json): readonly Schema.JsonObject[] {
  return globalThis.Array.isArray(raw) ? Array.filter(raw, isJsonObject) : [];
}

/**
 * The own entries of a JSON object; none when `raw` is not an object.
 * A `__proto__` key is dropped: assigning it to the plain object a
 * normaliser builds would replace that object's prototype rather than add an
 * entry, and no language code, site id, property id or entity id is spelled
 * so.
 */
function entriesOf(raw?: Schema.Json): ReadonlyArray<readonly [string, Schema.Json]> {
  if (!isJsonObject(raw)) return [];
  return Array.filter(Record.toEntries(raw), ([key]) => key !== "__proto__");
}

/** What {@link normaliseDataValue} dispatches on: the datavalue's own `type`, plus its payload. */
interface DataValueInput {
  /**
   * The raw `type`, or `""` when it is absent or not a string: the matcher
   * compares it to literals, and `""` is no Wikibase type, so it falls through
   * to {@link UnknownValue}.
   */
  readonly type: string;
  /** The datavalue object itself, whose `value` is the payload. */
  readonly raw: Schema.JsonObject;
  /** The payload's fields, when it is an object. */
  readonly fields: Schema.JsonObject;
  readonly datatype: Option.Option<string>;
  readonly unknown: UnknownValue;
}

/**
 * The per-`type` normalisers behind {@link normaliseDataValue}, built once at
 * module load: the dump pipeline calls it for every datavalue it reads.
 */
const matchDataValue = Match.type<DataValueInput>().pipe(
  Match.when({ type: "wikibase-entityid" }, ({ fields, unknown }): DataValue => {
    const entityType = sanitiseText(fields["entity-type"]);
    return Option.match(Option.flatMap(stringOf(fields["id"]), parseEntityValueId), {
      onNone: () => unknown,
      onSome: (id): DataValue => ({ _tag: "wikibase-entityid", id, entityType }),
    });
  }),
  Match.when({ type: "time" }, ({ fields, unknown }): DataValue =>
    Option.match(toBoundedString(fields["time"], 64), {
      onNone: () => unknown,
      onSome: (time): DataValue => ({
        _tag: "time",
        time,
        precision: toFiniteNumber(fields["precision"]),
        calendarModel: toBoundedString(fields["calendarmodel"]),
        timezone: toFiniteNumber(fields["timezone"]),
        before: toFiniteNumber(fields["before"]),
        after: toFiniteNumber(fields["after"]),
      }),
    }),
  ),
  Match.when({ type: "globecoordinate" }, ({ fields }): DataValue => ({
    _tag: "globecoordinate",
    latitude: toFiniteNumber(fields["latitude"]),
    longitude: toFiniteNumber(fields["longitude"]),
    altitude: toFiniteNumber(fields["altitude"]),
    precision: toFiniteNumber(fields["precision"]),
    globe: toBoundedString(fields["globe"]),
  })),
  Match.when({ type: "quantity" }, ({ fields, unknown }): DataValue =>
    Option.match(toBoundedString(fields["amount"], 64), {
      onNone: () => unknown,
      onSome: (amount): DataValue => ({
        _tag: "quantity",
        amount,
        unit: toBoundedString(fields["unit"]),
        upperBound: toBoundedString(fields["upperBound"], 64),
        lowerBound: toBoundedString(fields["lowerBound"], 64),
      }),
    }),
  ),
  Match.when({ type: "monolingualtext" }, ({ fields, unknown }): DataValue =>
    Option.match(sanitiseText(fields["text"]), {
      onNone: () => unknown,
      onSome: (text): DataValue => ({
        _tag: "monolingualtext",
        text,
        language: sanitiseText(fields["language"]),
      }),
    }),
  ),
  Match.when({ type: "string" }, ({ raw, datatype, unknown }): DataValue =>
    Option.match(sanitiseText(raw["value"]), {
      onNone: () => unknown,
      onSome: (str): DataValue =>
        Option.contains(datatype, "external-id")
          ? { _tag: "external-id", value: str }
          : { _tag: "string", value: str },
    }),
  ),
  Match.orElse(({ unknown }): DataValue => unknown),
);

/**
 * Normalises a parsed `{ type, value }` datavalue into the typed
 * {@link DataValue} union. `datatype` (the *property's* datatype, from the
 * enclosing snak) is only consulted to split a `string` datavalue into
 * {@link ExternalIdValue} vs {@link StringValue}. Any `type` this function
 * doesn't recognise — or a recognised `type` whose payload is unusable —
 * degrades to {@link UnknownValue}; this function always returns a value and
 * never throws.
 */
export function normaliseDataValue(
  raw: Schema.JsonObject,
  datatype: Option.Option<string>,
): DataValue {
  const type = stringOf(raw["type"]);
  const value = raw["value"];
  return matchDataValue({
    type: Option.getOrElse(type, () => ""),
    raw,
    fields: fieldsOf(value),
    datatype,
    unknown: { _tag: "unknown", type, value },
  });
}

/** Normalises one parsed snak into the typed {@link Snak}; `None` when it carries no valid property. */
export function normaliseSnak(raw: Schema.JsonObject): Option.Option<Snak> {
  return Option.map(
    Option.flatMap(stringOf(raw["property"]), parsePropertyId),
    (property): Snak => {
      const datatype = sanitiseText(raw["datatype"]);
      const snaktype = raw["snaktype"];
      if (snaktype === "novalue") return { _tag: "novalue", property, datatype };
      if (snaktype === "somevalue") return { _tag: "somevalue", property, datatype };
      // Otherwise it is a value snak. Wikibase always sends snaktype "value"
      // explicitly, but if a datavalue is somehow absent (or, in an unvalidated
      // dump line, not an object) we fall back to "somevalue" rather than
      // inventing an empty value.
      const datavalue = raw["datavalue"];
      if (!isJsonObject(datavalue)) return { _tag: "somevalue", property, datatype };
      const value = normaliseDataValue(datavalue, datatype);
      return { _tag: "value", property, datatype, value };
    },
  );
}

/**
 * Keeps, in order, the first `max` items that `transform` maps to a `Some`, unwrapped.
 * `transform` is not called once `max` are kept, so a hostile list costs one
 * comparison per surplus entry.
 */
export function keepUsable<A, B>(
  items: Iterable<A>,
  max: number,
  transform: (item: A) => Option.Option<B>,
): B[] {
  return Array.reduce(items, Array.empty<B>(), (kept, item) => {
    if (kept.length < max) {
      const usable = transform(item);
      if (Option.isSome(usable)) kept.push(usable.value);
    }
    return kept;
  });
}

/**
 * Builds a record from the entries of `raw` (see `entriesOf`: none unless it
 * is an object, and never a `__proto__` key) that `transform` maps to a `Some`
 * `[key, value]`, keeping at most `max` of them, in order; `transform` is not called
 * once `max` are kept. The record is built with `R.fromEntries`, so every
 * key is an own property.
 */
function keepUsableEntries<B>(
  max: number,
  transform: (key: string, value: Schema.Json) => Option.Option<readonly [string, B]>,
  raw?: Schema.Json,
) {
  const kept: (readonly [string, B])[] = [];
  Array.forEach(entriesOf(raw), ([key, value]) => {
    if (kept.length >= max) return;
    const entry = transform(key, value);
    if (Option.isSome(entry)) kept.push(entry.value);
  });
  return Record.fromEntries(kept);
}

/** Normalises a `{ property: snak[] }` block (qualifiers / reference snaks), dropping unusable snaks. */
function normaliseSnakList(raw?: Schema.Json): Record<string, readonly Snak[]> {
  return keepUsableEntries(
    Number.POSITIVE_INFINITY,
    (property, snaks) =>
      Option.flatMap(parsePropertyId(property), (validProperty) => {
        const list = keepUsable(objectsIn(snaks), MAX_LIST_ENTRIES, normaliseSnak);
        return Array.isReadonlyArrayNonEmpty(list)
          ? Option.some([validProperty, list] as const)
          : Option.none();
      }),
    raw,
  );
}

function normaliseRank(raw?: Schema.Json): StatementRank {
  return raw === "preferred" || raw === "deprecated" ? raw : "normal";
}

/** Normalises one parsed statement; `None` when its main snak carries no valid property. */
export function normaliseStatement(raw: Schema.JsonObject): Option.Option<Statement> {
  const mainsnak = raw["mainsnak"];
  if (!isJsonObject(mainsnak)) return Option.none();
  return Option.map(normaliseSnak(mainsnak), (snak): Statement => ({
    id: sanitiseText(raw["id"]),
    rank: normaliseRank(raw["rank"]),
    mainsnak: snak,
    qualifiers: normaliseSnakList(raw["qualifiers"]),
    references: keepUsable(objectsIn(raw["references"]), MAX_LIST_ENTRIES, (reference) =>
      Option.some<Reference>({
        hash: sanitiseText(reference["hash"]),
        snaks: normaliseSnakList(reference["snaks"]),
      }),
    ),
  }));
}

/** Normalises a `{ lang: { value } }` term map into a flat `lang → value` map. */
export function normaliseTermMap(raw?: Schema.Json): LanguageMap {
  return keepUsableEntries(
    Number.POSITIVE_INFINITY,
    (language, term) =>
      Option.map(sanitiseText(fieldsOf(term)["value"]), (value) => [language, value] as const),
    raw,
  );
}

function normaliseAliases(raw?: Schema.Json): Record<string, readonly string[]> {
  return keepUsableEntries(
    Number.POSITIVE_INFINITY,
    (language, terms) => {
      const values = keepUsable(objectsIn(terms), MAX_LIST_ENTRIES, (term) =>
        sanitiseText(term["value"]),
      );
      return Array.isReadonlyArrayNonEmpty(values)
        ? Option.some([language, values] as const)
        : Option.none();
    },
    raw,
  );
}

/** Keeps the first {@link MAX_LIST_ENTRIES} badges that are valid item ids. */
function normaliseBadges(raw?: Schema.Json): ItemId[] {
  return keepUsable(
    globalThis.Array.isArray(raw) ? raw : [],
    MAX_LIST_ENTRIES,
    (badge: Schema.Json) => Option.flatMap(stringOf(badge), parseItemId),
  );
}

/** Keeps the first {@link MAX_SITELINKS} sitelinks that carry a title. */
function normaliseSitelinks(raw?: Schema.Json): Record<string, Sitelink> {
  return keepUsableEntries(
    MAX_SITELINKS,
    (site, link) => {
      const fields = fieldsOf(link);
      return Option.map(sanitiseText(fields["title"]), (title) => {
        const sitelink: Sitelink = {
          site: Option.getOrElse(sanitiseText(fields["site"]), () => site),
          title,
          badges: normaliseBadges(fields["badges"]),
        };
        return [site, sitelink] as const;
      });
    },
    raw,
  );
}

/**
 * Normalises one parsed entity object into a typed {@link WikidataItem};
 * `None` when the entity carries no valid id or Wikibase flagged it
 * `missing` (the item does not exist upstream).
 */
export function normaliseItem(raw: Schema.JsonObject): Option.Option<WikidataItem> {
  if (raw["missing"] !== undefined) return Option.none();
  return Option.map(Option.flatMap(stringOf(raw["id"]), parseEntityId), (id): WikidataItem => ({
    id,
    type: sanitiseText(raw["type"]),
    labels: normaliseTermMap(raw["labels"]),
    descriptions: normaliseTermMap(raw["descriptions"]),
    aliases: normaliseAliases(raw["aliases"]),
    sitelinks: normaliseSitelinks(raw["sitelinks"]),
    claims: normaliseClaims(raw["claims"]),
  }));
}

/** Normalises the `{ property: statement[] }` claims map, dropping invalid property keys. */
export function normaliseClaims(raw?: Schema.Json): Record<string, readonly Statement[]> {
  return keepUsableEntries(
    Number.POSITIVE_INFINITY,
    (property, statements) =>
      Option.map(
        parsePropertyId(property),
        (validProperty) =>
          [
            validProperty,
            keepUsable(objectsIn(statements), MAX_LIST_ENTRIES, normaliseStatement),
          ] as const,
      ),
    raw,
  );
}

/**
 * Decodes one parsed JSON entity — a `wbgetentities` entity, or a single
 * line from a Wikidata JSON **dump** — into the typed {@link WikidataItem}
 * model. Returns `None` when the value is not a JSON object, carries no
 * valid id, or Wikibase flagged it `missing`. Pure, total, and lenient: it
 * never throws on any JSON value. A partial or future-shaped object yields a
 * best-effort item, and so does one whose nested containers are the wrong
 * kind: a map or list that is not an object or array reads as empty, a
 * statement, snak, reference, term or sitelink that is not an object is
 * dropped, and a `datavalue` that is not an object makes its snak
 * `somevalue`. A `__proto__` key in any keyed map is dropped. This is the
 * entry point the {@link Dumps} entity-dump pipeline runs each dump line
 * through; it reads the parsed JSON by hand rather than through a schema,
 * which would roughly double the per-line cost of a dump.
 */
export function decodeEntity(raw: Schema.Json): Option.Option<WikidataItem> {
  return isJsonObject(raw) ? normaliseItem(raw) : Option.none();
}

/**
 * Normalises a whole `wbgetentities` response into typed items keyed by
 * their id. Entities Wikibase flagged `missing`, or that carry no valid id,
 * are omitted — a caller reads "present" as "key exists". Pure and total: a
 * hostile or unexpected payload yields fewer items or fewer entries in an
 * item, never a throw; each entity is normalised as {@link decodeEntity}
 * does, `__proto__` keys dropped included.
 */
export function normaliseEntities(response: WbGetEntitiesResponse): Record<string, WikidataItem> {
  return keepUsableEntries(
    Number.POSITIVE_INFINITY,
    (_, raw) => Option.map(decodeEntity(raw), (item) => [item.id, item] as const),
    response.entities,
  );
}

/** The item id in a JSON value; `None` when it is not a string holding one. */
function itemIdOf(raw?: Schema.Json): Option.Option<ItemId> {
  return Option.flatMap(stringOf(raw), parseItemId);
}

/** Whether a form or sense id belongs to `lexeme` (`L7-F4` to `L7`). */
const belongsTo = (lexeme: LexemeId, id: string): boolean => id.startsWith(`${lexeme}-`);

/** Normalises one form of `lexeme`; `None` when its id is invalid or another lexeme's. */
function normaliseForm(lexeme: LexemeId, raw: Schema.JsonObject): Option.Option<LexemeForm> {
  return Option.map(
    Option.filter(Option.flatMap(stringOf(raw["id"]), parseFormId), (id) => belongsTo(lexeme, id)),
    (id): LexemeForm => ({
      id,
      representations: normaliseTermMap(raw["representations"]),
      grammaticalFeatures: keepUsable(
        globalThis.Array.isArray(raw["grammaticalFeatures"]) ? raw["grammaticalFeatures"] : [],
        MAX_LIST_ENTRIES,
        itemIdOf,
      ),
      claims: normaliseClaims(raw["claims"]),
    }),
  );
}

/** Normalises one sense of `lexeme`; `None` when its id is invalid or another lexeme's. */
function normaliseSense(lexeme: LexemeId, raw: Schema.JsonObject): Option.Option<LexemeSense> {
  return Option.map(
    Option.filter(Option.flatMap(stringOf(raw["id"]), parseSenseId), (id) => belongsTo(lexeme, id)),
    (id): LexemeSense => ({
      id,
      glosses: normaliseTermMap(raw["glosses"]),
      claims: normaliseClaims(raw["claims"]),
    }),
  );
}

/**
 * Normalises one parsed lexeme object into a typed {@link WikidataLexeme};
 * `None` when it carries no valid lexeme id or Wikibase flagged it
 * `missing`. Lenient in the way {@link normaliseItem} is.
 */
export function normaliseLexeme(raw: Schema.JsonObject): Option.Option<WikidataLexeme> {
  if (raw["missing"] !== undefined) return Option.none();
  return Option.map(Option.flatMap(stringOf(raw["id"]), parseLexemeId), (id): WikidataLexeme => ({
    id,
    lemmas: normaliseTermMap(raw["lemmas"]),
    language: itemIdOf(raw["language"]),
    lexicalCategory: itemIdOf(raw["lexicalCategory"]),
    claims: normaliseClaims(raw["claims"]),
    forms: keepUsable(objectsIn(raw["forms"]), MAX_LIST_ENTRIES, (form) => normaliseForm(id, form)),
    senses: keepUsable(objectsIn(raw["senses"]), MAX_LIST_ENTRIES, (sense) =>
      normaliseSense(id, sense),
    ),
  }));
}

/**
 * Decodes one parsed JSON lexeme — a `wbgetentities` entity, or a line of
 * the Wikidata **lexeme dump** — into the typed {@link WikidataLexeme}
 * model, as {@link decodeEntity} does for items. Returns `None` when the
 * value is not a JSON object, carries no valid lexeme id, or Wikibase
 * flagged it `missing`. Pure, total and lenient: it never throws.
 */
export function decodeLexeme(raw: Schema.Json): Option.Option<WikidataLexeme> {
  return isJsonObject(raw) ? normaliseLexeme(raw) : Option.none();
}

/**
 * Normalises a whole `wbgetentities` response into typed lexemes keyed by
 * id, as {@link normaliseEntities} does for items. An entity that is not a
 * lexeme, is `missing`, or carries no valid lexeme id is omitted.
 */
export function normaliseLexemes(response: WbGetEntitiesResponse): Record<string, WikidataLexeme> {
  return keepUsableEntries(
    Number.POSITIVE_INFINITY,
    (_, raw) => Option.map(decodeLexeme(raw), (lexeme) => [lexeme.id, lexeme] as const),
    response.entities,
  );
}
