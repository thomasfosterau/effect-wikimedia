/**
 * The Wikibase REST API backend (`/w/rest.php/wikibase/v1`): its wire
 * format, and the mapping into the Action API's, so the same normalisers
 * build the same typed model from either.
 *
 * @module
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  lenient,
  lenientArray,
  RequestFailed,
  type RetryOptions,
  UnsupportedFailure,
  WikimediaClient,
  type WikimediaError,
} from "../core/index.ts";
import { isJsonObject, normaliseItem } from "./decode.ts";
import type { EntityId } from "./ids.ts";
import type { WikidataItem } from "./model.ts";

const RestProperty = Schema.Struct({
  id: Schema.String,
  data_type: Schema.optional(Schema.NullOr(Schema.String)),
});

const RestValue = Schema.Struct({
  type: Schema.String,
  content: Schema.optional(Schema.Json),
});

const RestPart = Schema.Struct({ property: RestProperty, value: RestValue });
type RestPart = typeof RestPart.Type;

const RestStatement = Schema.Struct({
  id: Schema.optional(Schema.String),
  rank: Schema.optional(Schema.String),
  property: RestProperty,
  value: RestValue,
  qualifiers: Schema.optional(lenientArray(RestPart)),
  references: Schema.optional(
    lenientArray(
      Schema.Struct({
        hash: Schema.optional(Schema.String),
        parts: lenientArray(RestPart),
      }),
    ),
  ),
});
type RestStatement = typeof RestStatement.Type;

/** An item or property as the Wikibase REST API sends it. */
const RestEntity = Schema.Struct({
  id: Schema.String,
  type: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Record(Schema.String, lenient(Schema.String))),
  descriptions: Schema.optional(Schema.Record(Schema.String, lenient(Schema.String))),
  aliases: Schema.optional(Schema.Record(Schema.String, lenient(lenientArray(Schema.String)))),
  statements: Schema.optional(Schema.Record(Schema.String, lenient(lenientArray(RestStatement)))),
  sitelinks: Schema.optional(
    Schema.Record(
      Schema.String,
      lenient(
        Schema.Struct({
          title: Schema.String,
          badges: Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    ),
  ),
});
/** See {@link RestEntity}. */
type RestEntity = typeof RestEntity.Type;

/** The Action API datavalue `type` for each REST `data_type` whose content is not a plain string. */
const DATAVALUE_TYPES = HashMap.make(
  ["time", "time"],
  ["globe-coordinate", "globecoordinate"],
  ["quantity", "quantity"],
  ["monolingualtext", "monolingualtext"],
);

const ENTITY_DATA_TYPE = /^wikibase-(item|property|lexeme|form|sense)$/;

/** The Action API `datavalue` for a REST value's `content` of `dataType`. */
const datavalueOf = (dataType: string, content: Schema.Json): Schema.JsonObject => {
  const entity = ENTITY_DATA_TYPE.exec(dataType);
  if (entity !== null) {
    return { type: "wikibase-entityid", value: { id: content, "entity-type": entity[1] ?? "" } };
  }
  if (dataType === "time" && isJsonObject(content)) {
    // The REST API leaves out the fields Wikibase always sets to 0.
    const defaults: Schema.JsonObject = { timezone: 0, before: 0, after: 0 };
    return { type: "time", value: Record.union(defaults, content, (_, given) => given) };
  }
  const type = HashMap.get(DATAVALUE_TYPES, dataType);
  if (Option.isSome(type)) return { type: type.value, value: content };
  return Schema.is(Schema.String)(content)
    ? { type: "string", value: content }
    : { type: dataType, value: content };
};

/** The Action API snak for a REST property and value. */
const snakOf = ({ property, value }: RestPart): Schema.JsonObject => {
  const dataType = property.data_type ?? "";
  const base = {
    snaktype: value.type,
    property: property.id,
    ...(Schema.is(Schema.String)(property.data_type) && { datatype: property.data_type }),
  };
  return value.type === "value" && value.content !== undefined
    ? { ...base, datavalue: datavalueOf(dataType, value.content) }
    : base;
};

/** Groups REST parts by property, in first-seen order, as the Action API's snak maps. */
const snakMap = (parts: ReadonlyArray<RestPart>) => {
  const order = Array.dedupe(Array.map(parts, (part) => part.property.id));
  const snaks: Schema.JsonObject = Record.fromEntries(
    Array.map(order, (id) => [
      id,
      Array.map(
        Array.filter(parts, (part) => part.property.id === id),
        snakOf,
      ),
    ]),
  );
  return { snaks, order };
};

const statementOf = (statement: RestStatement): Schema.JsonObject => {
  const qualifiers = snakMap(Array.filter(statement.qualifiers ?? [], Predicate.isNotUndefined));
  const references = Array.map(
    Array.filter(statement.references ?? [], Predicate.isNotUndefined),
    (reference) => {
      const { snaks, order } = snakMap(Array.filter(reference.parts, Predicate.isNotUndefined));
      return {
        ...(reference.hash !== undefined && { hash: reference.hash }),
        snaks,
        "snaks-order": order,
      };
    },
  );
  return {
    ...(statement.id !== undefined && { id: statement.id }),
    ...(statement.rank !== undefined && { rank: statement.rank }),
    type: "statement",
    mainsnak: snakOf(statement),
    qualifiers: qualifiers.snaks,
    "qualifiers-order": qualifiers.order,
    references,
  };
};

const terms = (record: Readonly<Record<string, string>> = {}) =>
  Record.map(record, (value, language) => ({ language, value }));

/**
 * A REST API entity in the Action API's wire format: labels and
 * descriptions as `{ language, value }`, statements as `claims` with
 * `mainsnak`, qualifier and reference snak maps, and each value as a
 * `datavalue` of the Action API's type.
 */
const toActionEntity = (entity: RestEntity): Schema.JsonObject => ({
  id: entity.id,
  ...(entity.type !== undefined && { type: entity.type }),
  labels: terms(entity.labels),
  descriptions: terms(entity.descriptions),
  aliases: Record.map(entity.aliases ?? {}, (list, language) =>
    Array.map(Array.filter(list, Predicate.isNotUndefined), (value) => ({ language, value })),
  ),
  claims: Record.map(entity.statements ?? {}, (list) =>
    Array.map(Array.filter(list, Predicate.isNotUndefined), statementOf),
  ),
  sitelinks: Record.map(entity.sitelinks ?? {}, ({ title, badges }, site) => ({
    site,
    title,
    badges: badges ?? [],
  })),
});

/** The REST resource for an entity id: items and properties only. */
const resourceOf = (id: EntityId): Option.Option<string> =>
  id.startsWith("Q")
    ? Option.some("items")
    : id.startsWith("P")
      ? Option.some("properties")
      : Option.none();

/**
 * {@link UnsupportedFailure} for `operation` on the REST backend, as a
 * {@link RequestFailed}.
 */
export const unsupported = (operation: string) =>
  new RequestFailed({ reason: new UnsupportedFailure({ operation, backend: "rest" }) });

/** Fetches one item or property from the REST API; `None` on a 404. */
export const getEntityRest = (
  host: string,
  id: EntityId,
  retry?: RetryOptions,
): Effect.Effect<Option.Option<WikidataItem>, WikimediaError, WikimediaClient> =>
  Effect.gen(function* () {
    const resource = resourceOf(id);
    if (Option.isNone(resource)) return yield* unsupported("getEntity (lexemes)");
    const client = yield* WikimediaClient;
    const entity = yield* client.getJson(
      {
        host,
        path: `/w/rest.php/wikibase/v1/entities/${resource.value}/${id}`,
        maxlagSeconds: Option.none(),
      },
      RestEntity,
      retry,
    );

    return normaliseItem(toActionEntity(entity));
  }).pipe(
    Effect.catchReason("RequestFailed", "HttpStatusFailure", (reason, error) =>
      reason.status === 404 ? Effect.succeedNone : Effect.fail(error),
    ),
  );
