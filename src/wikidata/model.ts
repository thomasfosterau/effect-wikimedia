import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import {
  type EntityId,
  type EntityValueId,
  FormId,
  ItemId,
  LexemeId,
  PropertyId,
  SenseId,
} from "./ids.ts";

/** Upper bound on any single free-text field copied from an untrusted response. */
const MAX_TEXT_FIELD_LENGTH = 4000;

/**
 * Cap on how many entries of each list built from a response are kept: aliases
 * per language, badges per sitelink, statements per property, references per
 * statement, and snaks per property in a qualifier or reference block.
 * Sitelinks have their own, higher cap, {@link MAX_SITELINKS}. Each list keeps
 * its first usable entries, in Wikibase's order; an entry that is dropped as
 * unusable does not count towards the cap.
 */
export const MAX_LIST_ENTRIES = 500;

/**
 * Cap on how many sitelinks an entity keeps, counted and chosen as for
 * {@link MAX_LIST_ENTRIES}. Wikibase allows one sitelink per wiki, and
 * Wikimedia has fewer linkable wikis than this, so no real item is cut; the
 * cap only bounds a hostile or malformed response.
 */
export const MAX_SITELINKS = 2000;

/** The most ids `wbgetentities` accepts per request (Wikibase's documented limit). */
export const MAX_IDS_PER_REQUEST = 50;

/** Trims and length-clamps an untrusted free-text value; `None` for anything unusable. */
export function sanitiseText(value?: Schema.Json): Option.Option<string> {
  return toBoundedString(value, MAX_TEXT_FIELD_LENGTH);
}

/** A finite number passed through untouched, or `None`. */
export function toFiniteNumber(value?: Schema.Json): Option.Option<number> {
  return Predicate.isNumber(value) && Number.isFinite(value) ? Option.some(value) : Option.none();
}

/** A short raw string (calendar / globe / unit IRI, amount), trimmed and bounded, or `None`. */
export function toBoundedString(value?: Schema.Json, max = 2000): Option.Option<string> {
  if (!Predicate.isString(value)) return Option.none();
  const trimmed = value.trim();
  return String.isEmpty(trimmed) ? Option.none() : Option.some(trimmed.slice(0, max));
}

/** A reference to another entity (`wikibase-entityid`) — an item, property, or lexeme. */
export interface WikibaseEntityIdValue {
  /** Discriminates this value in the {@link DataValue} union: Wikibase's datavalue `type`. */
  readonly _tag: "wikibase-entityid";
  /**
   * The referenced entity's branded id, upper-cased: an item, property or
   * lexeme, or a lexeme's form or sense (`L7-F4`, `L7-S1`). A value whose
   * `id` is none of these (an entity schema such as `E10`, or a legacy value
   * with only a `numeric-id`) degrades to {@link UnknownValue} instead.
   */
  readonly id: EntityValueId;
  /**
   * The raw `entity-type` discriminator (`"item"`, `"property"`, `"lexeme"`,
   * …), trimmed; `None` when Wikibase sent none. It is not checked against
   * {@link WikibaseEntityIdValue.id}'s prefix.
   */
  readonly entityType: Option.Option<string>;
}

/**
 * A point in time (`time`) with Wikibase's precision / calendar metadata.
 * `time` is the raw `±YYYY-MM-DDThh:mm:ssZ` string (leading `+` preserved);
 * `precision` is Wikibase's 0–14 precision code; `calendarModel` is the
 * calendar entity IRI (Gregorian `Q1985727`, Julian `Q1985786`).
 */
export interface TimeValue {
  /** Discriminates this value in the {@link DataValue} union: Wikibase's datavalue `type`. */
  readonly _tag: "time";
  /**
   * The timestamp as Wikibase sent it, trimmed and cut at 64 characters: a
   * signed year, then `-MM-DDThh:mm:ssZ`, such as `+1952-03-11T00:00:00Z`.
   * It is not parsed or validated. The year may run past four digits, and
   * the fields finer than {@link TimeValue.precision} are usually zero, so
   * a year-only date reads `+1952-00-00T00:00:00Z`. A value with no usable
   * `time` degrades to {@link UnknownValue}.
   */
  readonly time: string;
  /**
   * Wikibase's precision code, saying how much of {@link TimeValue.time} is
   * meaningful: `9` year, `10` month, `11` day, `12` hour, `13` minute, `14`
   * second; `8` decade, `7` century, `6` millennium, and `5` down to `0` for
   * 10⁴ to 10⁹ years. `None` when absent or not a finite number; it is not
   * range-checked.
   */
  readonly precision: Option.Option<number>;
  /**
   * The calendar model's entity IRI, such as
   * `http://www.wikidata.org/entity/Q1985727` (proleptic Gregorian) or
   * `…/Q1985786` (proleptic Julian), saying which calendar
   * {@link TimeValue.time} is written in. `None` when absent; the IRI is not
   * validated.
   */
  readonly calendarModel: Option.Option<string>;
  /**
   * The time zone offset from UTC, in minutes. Wikibase does not use it yet
   * and normally sends `0`; `None` when absent or not a finite number.
   */
  readonly timezone: Option.Option<number>;
  /**
   * How far the true time may lie before {@link TimeValue.time}, in units
   * of {@link TimeValue.precision}. Wikibase does not use it yet and
   * normally sends `0`; `None` when absent or not a finite number.
   */
  readonly before: Option.Option<number>;
  /**
   * How far the true time may lie after {@link TimeValue.time}, in units
   * of {@link TimeValue.precision}. Wikibase does not use it yet and
   * normally sends `0`; `None` when absent or not a finite number.
   */
  readonly after: Option.Option<number>;
}

/**
 * A geographic coordinate (`globecoordinate`). `globe` is the globe entity
 * IRI (Earth = `Q2`). Every field but `_tag` may be `None`, so a `globecoordinate`
 * datavalue never degrades to {@link UnknownValue}.
 */
export interface GlobeCoordinateValue {
  /** Discriminates this value in the {@link DataValue} union: Wikibase's datavalue `type`. */
  readonly _tag: "globecoordinate";
  /** The latitude in decimal degrees, north positive; `None` when absent or not a finite number. */
  readonly latitude: Option.Option<number>;
  /** The longitude in decimal degrees, east positive; `None` when absent or not a finite number. */
  readonly longitude: Option.Option<number>;
  /**
   * The altitude, which Wikibase has never used and sends as `null`; `None`
   * then and when it is not a finite number.
   */
  readonly altitude: Option.Option<number>;
  /**
   * How precise the coordinate is, in degrees (`0.0002777…` is one
   * arcsecond). `None` when Wikibase sent none, as on some older
   * statements, or it is not a finite number.
   */
  readonly precision: Option.Option<number>;
  /**
   * The entity IRI of the body the coordinate is on, such as
   * `http://www.wikidata.org/entity/Q2` (Earth) or `…/Q405` (the Moon).
   * `None` when absent; the IRI is not validated.
   */
  readonly globe: Option.Option<string>;
}

/**
 * A dimensioned quantity (`quantity`). `amount` / `upperBound` / `lowerBound`
 * are kept as their raw signed decimal strings (Wikibase does not send them
 * as JSON numbers, to preserve precision); `unit` is the unit entity IRI, or
 * the literal `"1"` for a dimensionless quantity.
 */
export interface QuantityValue {
  /** Discriminates this value in the {@link DataValue} union: Wikibase's datavalue `type`. */
  readonly _tag: "quantity";
  /**
   * The amount as Wikibase's signed decimal string (`"+1.5"`, `"-273.15"`),
   * trimmed and cut at 64 characters; parse it yourself if a JavaScript
   * number's precision is enough. A value with no usable `amount` degrades
   * to {@link UnknownValue}.
   */
  readonly amount: string;
  /**
   * The unit's entity IRI, such as `http://www.wikidata.org/entity/Q11573`
   * (metre), or `"1"` for a dimensionless count. `None` when absent; the IRI
   * is not validated.
   */
  readonly unit: Option.Option<string>;
  /**
   * The upper bound of the amount's uncertainty, as a signed decimal string in
   * the same unit; `None` when the statement gives no bounds.
   */
  readonly upperBound: Option.Option<string>;
  /**
   * The lower bound of the amount's uncertainty, as a signed decimal string in
   * the same unit; `None` when the statement gives no bounds.
   */
  readonly lowerBound: Option.Option<string>;
}

/** A language-tagged text (`monolingualtext`). */
export interface MonolingualTextValue {
  /** Discriminates this value in the {@link DataValue} union: Wikibase's datavalue `type`. */
  readonly _tag: "monolingualtext";
  /**
   * The text, trimmed and cut at 4,000 UTF-16 code units; never empty. A
   * value with no usable `text` degrades to {@link UnknownValue}.
   */
  readonly text: string;
  /**
   * The text's language code as Wikibase sent it (`"en"`, `"pt-br"`), trimmed;
   * `None` when absent. It is not validated.
   */
  readonly language: Option.Option<string>;
}

/**
 * A plain string value (`string` datavalue whose property datatype is not
 * `external-id`) — e.g. a `commonsMedia` filename, a `url`, a bare `string`.
 * The property's datatype is carried on the enclosing {@link ValueSnak}.
 */
export interface StringValue {
  /** Discriminates this value in the {@link DataValue} union: Wikibase's datavalue `type`. */
  readonly _tag: "string";
  /**
   * The string, trimmed and cut at 4,000 UTF-16 code units; never empty. A
   * `string` datavalue that is empty or not a string degrades to
   * {@link UnknownValue}.
   */
  readonly value: string;
}

/**
 * An external-identifier value (`string` datavalue whose property datatype
 * is `external-id`) — a VIAF number, ORCID, ISNI, …. Split out from
 * {@link StringValue} because reconciliation keys `sameAs` links off exactly
 * these, and the split lets a consumer match on `_tag` without re-reading
 * the datatype.
 */
export interface ExternalIdValue {
  /**
   * Discriminates this value in the {@link DataValue} union. It names the
   * property's datatype: the datavalue's own `type` is `string`.
   */
  readonly _tag: "external-id";
  /**
   * The identifier as the external database spells it, trimmed and cut at
   * 4,000 UTF-16 code units; never empty. It is not checked against the
   * property's format constraint.
   */
  readonly value: string;
}

/**
 * A datavalue whose `type` this module does not recognise, or whose
 * payload is unusable for a `type` it does — the lenient degrade. Carries
 * the raw `type` string (when present) and the untouched `value` payload so
 * a caller can still inspect it, but the model makes no structural promise
 * about it. A future Wikibase datatype lands here rather
 * than failing the decode.
 */
export interface UnknownValue {
  /**
   * Discriminates this value in the {@link DataValue} union; `"unknown"` is
   * this module's own tag, not a Wikibase `type`.
   */
  readonly _tag: "unknown";
  /**
   * The datavalue's raw `type` string, untrimmed (`"time"` for a time value
   * whose payload was unusable, or a type this module does not know); `None`
   * when `type` was absent or not a string.
   */
  readonly type: Option.Option<string>;
  /**
   * The datavalue's `value` payload exactly as decoded from the response:
   * not trimmed, bounded or checked, and `undefined` when absent. Treat it
   * as untrusted input.
   */
  readonly value: unknown;
}

/** The full Wikibase snak datavalue union. */
export type DataValue =
  | WikibaseEntityIdValue
  | TimeValue
  | GlobeCoordinateValue
  | QuantityValue
  | MonolingualTextValue
  | StringValue
  | ExternalIdValue
  | UnknownValue;

/** A snak asserting a concrete {@link DataValue} for its property. */
export interface ValueSnak {
  /** Discriminates this snak in the {@link Snak} union: Wikibase's `snaktype`. */
  readonly _tag: "value";
  /** The property the snak is about, validated and upper-cased. */
  readonly property: PropertyId;
  /**
   * The property's datatype (`"wikibase-item"`, `"external-id"`, `"time"`,
   * …), trimmed; `None` when the snak carried none. It is what splits a
   * `string` datavalue into {@link ExternalIdValue} or {@link StringValue}.
   */
  readonly datatype: Option.Option<string>;
  /**
   * The asserted value; an unrecognised or unusable datavalue is an
   * {@link UnknownValue}, never absent.
   */
  readonly value: DataValue;
}

/**
 * A snak asserting the property has *some* (unspecified) value: Wikibase's
 * "unknown value", such as a date of death known to have happened but not
 * when. A snak that arrives without a `datavalue` and is not marked
 * `novalue` also becomes one, rather than an invented empty value.
 */
export interface SomeValueSnak {
  /** Discriminates this snak in the {@link Snak} union: Wikibase's `snaktype`. */
  readonly _tag: "somevalue";
  /** The property the snak is about, validated and upper-cased. */
  readonly property: PropertyId;
  /**
   * The property's datatype (`"wikibase-item"`, `"time"`, …), trimmed;
   * `None` when the snak carried none.
   */
  readonly datatype: Option.Option<string>;
}

/**
 * A snak asserting the property has *no* value, such as Elizabeth I's
 * spouse (`P26`). It is a positive claim, unlike a missing statement, which
 * says nothing.
 */
export interface NoValueSnak {
  /** Discriminates this snak in the {@link Snak} union: Wikibase's `snaktype`. */
  readonly _tag: "novalue";
  /** The property the snak is about, validated and upper-cased. */
  readonly property: PropertyId;
  /**
   * The property's datatype (`"wikibase-item"`, `"time"`, …), trimmed;
   * `None` when the snak carried none.
   */
  readonly datatype: Option.Option<string>;
}

/** A single snak — the property + value assertion at the heart of every statement. */
export type Snak = ValueSnak | SomeValueSnak | NoValueSnak;

/**
 * A statement's epistemic rank; `"preferred"` values win when a consumer
 * wants "the" value. Wikibase's "best" statements for a property are the
 * preferred ones, or the normal ones when none is preferred; a
 * `"deprecated"` statement is recorded but known to be wrong (an erroneous
 * or disproven claim; an outdated but once-true value stays `"normal"`).
 */
export type StatementRank = "preferred" | "normal" | "deprecated";

/** A reference block backing a statement — a set of snaks grouped by property. */
export interface Reference {
  /**
   * Wikibase's hash of the reference's snaks, which identifies it within the
   * statement (and is shared by identical references); `None` when absent.
   */
  readonly hash: Option.Option<string>;
  /**
   * The reference's snaks keyed by property id (`"P248"` stated in, `"P854"`
   * reference URL, …), in Wikibase's order. Unusable snaks and invalid
   * property keys are dropped, a property with no snak left is omitted, and
   * each list keeps at most {@link MAX_LIST_ENTRIES}.
   */
  readonly snaks: Readonly<Record<string, readonly Snak[]>>;
}

/** A single claim on an item: a main snak, its rank, and its qualifiers and references. */
export interface Statement {
  /** The statement GUID (`Q42$...`), trimmed; `None` when absent. */
  readonly id: Option.Option<string>;
  /** The statement's rank; a missing or unrecognised rank reads as `"normal"`. */
  readonly rank: StatementRank;
  /** The statement's main assertion: the property and its value, some value or no value. */
  readonly mainsnak: Snak;
  /**
   * Qualifier snaks (`"P580"` start time, `"P582"` end time, …), keyed by
   * property id; they refine the main snak. Normalised as
   * {@link Reference.snaks} is, so empty when the statement has none.
   */
  readonly qualifiers: Readonly<Record<string, readonly Snak[]>>;
  /**
   * The references backing the statement, in Wikibase's order and at most
   * {@link MAX_LIST_ENTRIES}; empty for an unsourced statement.
   */
  readonly references: readonly Reference[];
}

/** One sitelink — the wiki, the linked page title, and any badges. */
export interface Sitelink {
  /**
   * The wiki's global site id (`"enwiki"`, `"frwikisource"`, `"commonswiki"`),
   * trimmed; the sitelink's key in {@link WikidataItem.sitelinks} when the
   * entry carries no `site` of its own.
   */
  readonly site: string;
  /**
   * The linked page's title as Wikibase stores it, with spaces rather than
   * underscores and any namespace prefix (`"Douglas Adams"`), trimmed and
   * cut at 4,000 UTF-16 code units. A sitelink without one is dropped.
   */
  readonly title: string;
  /**
   * The badge items awarded to the page (`Q17437796` featured article,
   * `Q17437798` good article, …), in Wikibase's order and at most
   * {@link MAX_LIST_ENTRIES}; entries that are not item ids are dropped, and
   * the list is empty when there are none.
   */
  readonly badges: readonly ItemId[];
}

/** A per-language string map (labels, descriptions), keyed by language code. */
export type LanguageMap = Readonly<Record<string, string>>;

/** The fully typed Wikidata entity. */
export interface WikidataItem {
  /**
   * The entity's id, validated and upper-cased; the key it is filed under by
   * {@link getEntities}.
   */
  readonly id: EntityId;
  /**
   * The entity kind (`"item"`, `"property"`, `"lexeme"`), as Wikibase
   * reports it; `None` when absent.
   */
  readonly type: Option.Option<string>;
  /**
   * The label in each language, keyed by language code (`"en"`, `"de"`).
   * From {@link getEntities}, only the requested languages are present
   * (it asks for no language fallback). Empty terms are dropped, and the
   * map is empty when labels were not fetched.
   */
  readonly labels: LanguageMap;
  /**
   * The short description in each language, keyed by language code, with
   * the same rules as {@link WikidataItem.labels}.
   */
  readonly descriptions: LanguageMap;
  /**
   * The aliases (other names) in each language, keyed by language code, in
   * Wikibase's order and at most {@link MAX_LIST_ENTRIES} per language.
   * Empty aliases are dropped, a language with none left is omitted, and it
   * is empty when aliases were not fetched.
   */
  readonly aliases: Readonly<Record<string, readonly string[]>>;
  /**
   * The pages linked to the entity on other Wikimedia wikis, keyed by
   * global site id (`"enwiki"`), in Wikibase's order and at most
   * {@link MAX_SITELINKS}. A sitelink without a title is dropped, and the map
   * is empty when sitelinks were not fetched.
   */
  readonly sitelinks: Readonly<Record<string, Sitelink>>;
  /**
   * Statements keyed by property id (`"P31"`, `"P569"`, …), in Wikibase's
   * order and at most {@link MAX_LIST_ENTRIES} per property. Invalid
   * property keys and unusable statements are dropped, but a property whose
   * statements were all dropped keeps an empty list. Empty when claims were
   * not fetched.
   */
  readonly claims: Readonly<Record<string, readonly Statement[]>>;
}

/**
 * One form of a {@link WikidataLexeme} (`ontolex:Form`): a way the lexeme is
 * written, such as a plural or a past tense.
 */
export interface LexemeForm {
  /** The form's id (`L7-F4`), validated and upper-cased. */
  readonly id: FormId;
  /**
   * The form's written representations, keyed by spelling-variant language
   * code (`"en"`, `"en-gb"`), with the rules of {@link WikidataItem.labels}.
   */
  readonly representations: LanguageMap;
  /**
   * The items naming its grammatical features (`Q110786` singular,
   * `Q146786` plural, …), in Wikibase's order and at most
   * {@link MAX_LIST_ENTRIES}; entries that are not item ids are dropped.
   */
  readonly grammaticalFeatures: readonly ItemId[];
  /** The form's statements (`P898` IPA, `P443` pronunciation audio, …), as {@link WikidataItem.claims}. */
  readonly claims: Readonly<Record<string, readonly Statement[]>>;
}

/** One sense of a {@link WikidataLexeme} (`ontolex:LexicalSense`): one meaning of the lexeme. */
export interface LexemeSense {
  /** The sense's id (`L7-S1`), validated and upper-cased. */
  readonly id: SenseId;
  /**
   * The sense's short glosses, keyed by language code, with the rules of
   * {@link WikidataItem.labels}.
   */
  readonly glosses: LanguageMap;
  /**
   * The sense's statements, as {@link WikidataItem.claims}. `P5137` (item for
   * this sense) names the concept the sense means; `P5972` its translations.
   */
  readonly claims: Readonly<Record<string, readonly Statement[]>>;
}

/**
 * A typed Wikidata **lexeme** (`L…`): a word or phrase of one language, with
 * its forms and senses. Read with {@link getLexemes} or {@link decodeLexeme};
 * {@link getEntities} reads a lexeme as a {@link WikidataItem}, which keeps
 * only its id, type and statements. Lexeme data is CC0.
 */
export interface WikidataLexeme {
  /** The lexeme's id, validated and upper-cased. */
  readonly id: LexemeId;
  /**
   * The lemma (citation form) in each spelling variant, keyed by language
   * code, with the rules of {@link WikidataItem.labels}.
   */
  readonly lemmas: LanguageMap;
  /** The item for the lexeme's language (`Q1860` English); `None` when absent or not an item id. */
  readonly language: Option.Option<ItemId>;
  /** The item for its lexical category (`Q1084` noun); `None` when absent or not an item id. */
  readonly lexicalCategory: Option.Option<ItemId>;
  /** The lexeme's own statements, as {@link WikidataItem.claims}. */
  readonly claims: Readonly<Record<string, readonly Statement[]>>;
  /**
   * Its forms, in Wikibase's order and at most {@link MAX_LIST_ENTRIES}. A
   * form whose id is invalid or belongs to another lexeme is dropped.
   */
  readonly forms: readonly LexemeForm[];
  /** Its senses, with the rules of {@link WikidataLexeme.forms}. */
  readonly senses: readonly LexemeSense[];
}
