import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A Wikidata **item** id — `Q` followed by digits (`Q42`). */
export const ItemId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^Q[1-9]\d{0,18}$/)),
  Schema.brand("Wikidata/ItemId"),
);
export type ItemId = typeof ItemId.Type;

/** A Wikidata **property** id — `P` followed by digits (`P31`). */
export const PropertyId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^P[1-9]\d{0,18}$/)),
  Schema.brand("Wikidata/PropertyId"),
);
export type PropertyId = typeof PropertyId.Type;

/** A Wikidata **lexeme** id — `L` followed by digits (`L1`). */
export const LexemeId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^L[1-9]\d{0,18}$/)),
  Schema.brand("Wikidata/LexemeId"),
);
export type LexemeId = typeof LexemeId.Type;

/** A lexeme **form** id — a lexeme id, `-F` and digits (`L7-F4`). */
export const FormId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^L[1-9]\d{0,18}-F[1-9]\d{0,18}$/)),
  Schema.brand("Wikidata/FormId"),
);
export type FormId = typeof FormId.Type;

/** A lexeme **sense** id — a lexeme id, `-S` and digits (`L7-S1`). */
export const SenseId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^L[1-9]\d{0,18}-S[1-9]\d{0,18}$/)),
  Schema.brand("Wikidata/SenseId"),
);
export type SenseId = typeof SenseId.Type;

/** Any of the branded entity ids this module surfaces. */
export type EntityId = ItemId | PropertyId | LexemeId;

/**
 * Any id an entity-valued statement can point at: an {@link EntityId}, or a
 * lexeme's {@link FormId} or {@link SenseId}.
 */
export type EntityValueId = EntityId | FormId | SenseId;

/**
 * Validates a Wikidata **item** id (`Q` + digits) and upper-cases it.
 * Returns the branded id, or `None` for anything else. The strict character class is the
 * injection guard: an id echoed from an untrusted response may be slotted
 * back into a request or persisted downstream, so it must be exclusively
 * `Q` plus digits — never a slash, dot, or path-escaping byte.
 */
export function parseItemId(raw: string): Option.Option<ItemId> {
  return Schema.decodeOption(ItemId)(raw.trim().toUpperCase());
}

/** Validates a Wikidata **property** id (`P` + digits); returns the branded id or `None`. */
export function parsePropertyId(raw: string): Option.Option<PropertyId> {
  return Schema.decodeOption(PropertyId)(raw.trim().toUpperCase());
}

/** Validates a Wikidata **lexeme** id (`L` + digits); returns the branded id or `None`. */
export function parseLexemeId(raw: string): Option.Option<LexemeId> {
  return Schema.decodeOption(LexemeId)(raw.trim().toUpperCase());
}

/** Validates a lexeme **form** id (`L7-F4`), upper-cased; returns the branded id or `None`. */
export function parseFormId(raw: string): Option.Option<FormId> {
  return Schema.decodeOption(FormId)(raw.trim().toUpperCase());
}

/** Validates a lexeme **sense** id (`L7-S1`), upper-cased; returns the branded id or `None`. */
export function parseSenseId(raw: string): Option.Option<SenseId> {
  return Schema.decodeOption(SenseId)(raw.trim().toUpperCase());
}

/**
 * Validates any entity id, dispatching on the leading letter. Returns the
 * appropriate branded id, or `None` for anything that is not a plain
 * `Q`/`P`/`L` id. A lexeme form or sense (`L1-F1`, `L1-S1`) is not an
 * entity of its own here, so it is `None`: use {@link parseEntityValueId},
 * which accepts them too.
 */
export function parseEntityId(raw: string): Option.Option<EntityId> {
  const head = raw.trim().charAt(0).toUpperCase();
  if (head === "Q") return parseItemId(raw);
  if (head === "P") return parsePropertyId(raw);
  if (head === "L") return parseLexemeId(raw);
  return Option.none();
}

/**
 * Validates any id an entity-valued statement can point at: an entity id as
 * {@link parseEntityId} accepts, or a lexeme form or sense id. Returns the
 * branded id, or `None` for anything else.
 */
export function parseEntityValueId(raw: string): Option.Option<EntityValueId> {
  return Option.firstSomeOf<EntityValueId>([
    parseEntityId(raw),
    parseFormId(raw),
    parseSenseId(raw),
  ]);
}
