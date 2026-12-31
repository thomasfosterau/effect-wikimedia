/**
 * Maps typed `Wikidata` / `Action` results onto {@link WikidataCandidate}s and
 * {@link WikidataFacts}, re-validating every field against the bounds and
 * allowlists in `./candidate.ts`. Pure: no network.
 *
 * The `Wikidata` module already types the wire; this module decides which
 * fields become a {@link WikidataCandidate} and which claims become a
 * {@link WikidataFact}. Field bounds, the curated `EXTERNAL_ID_AUTHORITIES`
 * allowlist and the injection-guard character classes are applied here,
 * because a typed value is not yet a trusted one.
 *
 * @copyright Thomas Foster
 * @module reconciliation/normalise
 */

import * as Array from "effect/Array";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import type * as Action from "../action/index.ts";
import type * as Wikidata from "../wikidata/index.ts";
import {
  DATE_PROPERTIES,
  DEFAULT_TERMS_LANGUAGE,
  MAX_ALIASES,
  MAX_FACTS_PER_PROPERTY,
  normaliseLanguageCode,
  type StatementFact,
  type WikidataSitelink,
  type WikidataTerms,
  EXTERNAL_ID_AUTHORITIES,
  IMAGE_PROPERTIES,
  MAX_CANDIDATES,
  MAX_DATES,
  MAX_IMAGES,
  MAX_INSTANCE_OF,
  MAX_SAME_AS,
  normaliseCommonsImage,
  normaliseExternalIdValue,
  normaliseQid,
  normaliseTimeValue,
  sanitiseCandidateText,
  type DateFact,
  type IdentifierFact,
  type ImageFact,
  type WikidataCandidate,
  type WikidataFact,
  type WikidataFacts,
  wikidataEntityIri,
} from "./candidate.ts";

// ── wbsearchentities (label search) ───────────────────────────────────

/**
 * Maps one typed `wbsearchentities` hit to a neutral candidate. Empty when
 * the hit's id is not a well-formed QID (a defensive re-validation of the
 * general package's already-typed `EntityId` — this layer's candidates are
 * always item ids). A search hit carries no claims, so `instanceOf` is
 * empty here; {@link withInstanceOf} fills it from the fetched item.
 */
export function hitToCandidate(hit: Wikidata.SearchHit): readonly WikidataCandidate[] {
  return Option.toArray(
    Option.map(normaliseQid(hit.id), (qid) => ({
      qid,
      label: Option.flatMap(hit.label, sanitiseCandidateText),
      description: Option.flatMap(hit.description, sanitiseCandidateText),
      instanceOf: [],
    })),
  );
}

// ── list=search (identifier search) ────────────────────────────────────

/**
 * Extracts the matched QIDs from a `haswbstatement` search (run through
 * `Action.search` — for a main-namespace Wikidata item, the page title
 * *is* the QID). Non-QID titles are dropped; the result is de-duplicated
 * and capped at {@link MAX_CANDIDATES}.
 */
export function dedupedQids(hits: readonly Action.SearchResult[]): readonly string[] {
  return Array.take(
    Array.dedupe(Array.filterMap(hits, (hit) => present(normaliseQid(hit.title)))),
    MAX_CANDIDATES,
  );
}

/** `Result.succeed` for a validated value, `Result.failVoid` for a rejected (`None`) one. */
function present<A>(value: Option.Option<A>): Result.Result<A, void> {
  return Option.match(value, { onNone: () => Result.failVoid, onSome: Result.succeed });
}

/** The validated `wikibase-entityid` targets of a P31 (`instance of`) statement list, capped. */
function instanceOfQids(item: Wikidata.WikidataItem): readonly string[] {
  return Array.take(
    Array.filterMap(statementValues(item, "P31"), (value) =>
      Predicate.isTagged(value, "wikibase-entityid")
        ? present(normaliseQid(value.id))
        : Result.failVoid,
    ),
    MAX_INSTANCE_OF,
  );
}

/**
 * The candidate with its `instanceOf` read from `item`, the candidate's
 * fetched item; unchanged when the item was not fetched.
 */
export function withInstanceOf(
  candidate: WikidataCandidate,
  item: Option.Option<Wikidata.WikidataItem>,
): WikidataCandidate {
  return Option.match(item, {
    onNone: () => candidate,
    onSome: (fetched) => ({ ...candidate, instanceOf: instanceOfQids(fetched) }),
  });
}

/**
 * Maps a fetched `WikidataItem` (keyed by `qid`, the identifier-search
 * match) to a neutral candidate. Re-validates the echoed id, falling back to
 * the requested `qid` (already validated before the request was built). A
 * caller whose batched `wbgetentities` fetch didn't return the id (an
 * upstream miss for one QID in the batch) has no item to pass and no
 * candidate.
 */
export function itemToCandidate(
  item: Wikidata.WikidataItem,
  qid: string,
  language: string,
): WikidataCandidate {
  return {
    qid: Option.getOrElse(normaliseQid(item.id), () => qid),
    label: sanitiseCandidateText(item.labels[language]),
    description: sanitiseCandidateText(item.descriptions[language]),
    instanceOf: instanceOfQids(item),
  };
}

// ── wbgetentities → enrich facts ──────────────────────────

/**
 * The values of every preferred and normal `value`-kind statement on
 * `property`, in claim order. Deprecated statements are left out, as
 * {@link rankedValues} leaves them out: Wikibase marks them as known to be
 * wrong, so they never become a fact or an instance-of class.
 */
function statementValues(
  item: Wikidata.WikidataItem,
  property: string,
): readonly Wikidata.DataValue[] {
  return Array.map(rankedValues(item, property), ([value]) => value);
}

/**
 * {@link IdentifierFact}s — one per allowlisted external-id claim
 * ({@link EXTERNAL_ID_AUTHORITIES}). Only a typed `external-id` datavalue
 * is read (the property's registered Wikibase datatype); its value is
 * re-validated by {@link normaliseExternalIdValue}, then checked against
 * the authority's identifier format and percent-encoded into its fixed IRI
 * template, so a hostile value never reaches a stored IRI. A value outside
 * the format yields no fact.
 */
function identifierFacts(item: Wikidata.WikidataItem): IdentifierFact[] {
  const facts = Array.flatMap(Record.toEntries(EXTERNAL_ID_AUTHORITIES), ([property, scheme]) =>
    Array.filterMap(
      statementValues(item, property),
      (value): Result.Result<IdentifierFact, void> => {
        if (!Predicate.isTagged(value, "external-id")) return Result.failVoid;
        return present(
          Option.flatMap(normaliseExternalIdValue(value.value), (validated) =>
            Option.map(scheme.iri(validated), (iri): IdentifierFact => ({
              _tag: "Identifier",
              property,
              authority: scheme.authority,
              value: validated,
              iri,
            })),
          ),
        );
      },
    ),
  );
  return Array.take(facts, MAX_SAME_AS);
}

/** Wikibase's precision code when it is an integer in its 0–14 range. */
function timePrecision(precision: Option.Option<number>): Option.Option<number> {
  return Option.filter(precision, (code) => Number.isInteger(code) && code >= 0 && code <= 14);
}

/**
 * The {@link DateFact} `calendar` for a time value's calendar model: the
 * entity IRI of proleptic Gregorian (`Q1985727`) or proleptic Julian
 * (`Q1985786`), as `http` (Wikibase's concept URI, what the JSON carries)
 * or `https`. Anything else, including a missing model, is `None`.
 */
function timeCalendar(
  calendarModel: Option.Option<string>,
): Option.Option<NonNullable<DateFact["calendar"]>> {
  return Option.flatMap(calendarModel, (model) =>
    Option.map(
      Option.fromNullOr(/^https?:\/\/www\.wikidata\.org\/entity\/(Q1985727|Q1985786)$/.exec(model)),
      (match) => (match[1] === "Q1985727" ? "gregorian" : "julian"),
    ),
  );
}

/**
 * {@link DateFact}s ({@link DATE_PROPERTIES}) — the typed `time` value
 * validated by {@link normaliseTimeValue}, its precision code range-checked,
 * its calendar model mapped to a calendar, and the property's English label.
 */
function dateFacts(item: Wikidata.WikidataItem): DateFact[] {
  const facts = Array.flatMap(Record.toEntries(DATE_PROPERTIES), ([property, label]) =>
    Array.filterMap(statementValues(item, property), (value): Result.Result<DateFact, void> => {
      if (!Predicate.isTagged(value, "time")) return Result.failVoid;
      return present(
        Option.map(normaliseTimeValue(value.time), (time): DateFact => ({
          _tag: "Date",
          property,
          label,
          time,
          // `DateFact` is a stored wire schema, so its absences stay `null`.
          precision: Option.getOrNull(timePrecision(value.precision)),
          calendar: Option.getOrNull(timeCalendar(value.calendarModel)),
        })),
      );
    }),
  );
  return Array.take(facts, MAX_DATES);
}

/**
 * {@link ImageFact}s ({@link IMAGE_PROPERTIES}) — the Commons filename and
 * the `Special:FilePath` URL built by {@link normaliseCommonsImage}.
 * Deliberately keeps this namespace's own filename → URL policy rather than
 * `Commons.filePathUrl` — that helper canonicalises spaces to underscores
 * (MediaWiki's canonical title form), which would change the `iri` of facts
 * a consumer has already stored.
 */
function imageFacts(item: Wikidata.WikidataItem): ImageFact[] {
  const facts = Array.flatMap(IMAGE_PROPERTIES, (property) =>
    Array.filterMap(statementValues(item, property), (value): Result.Result<ImageFact, void> => {
      if (!Predicate.isTagged(value, "string")) return Result.failVoid;
      // Fields spelled out, not spread: a field the helper gains must not
      // reach `ImageFact` at runtime, where no type check would see it.
      return present(
        Option.map(normaliseCommonsImage(value.value), (image): ImageFact => ({
          _tag: "Image",
          property,
          filename: image.filename,
          iri: image.iri,
        })),
      );
    }),
  );
  return Array.take(facts, MAX_IMAGES);
}

/**
 * Builds the {@link WikidataFacts} the enrich operation returns for a
 * confirmed, already-fetched item: the {@link ItemFact} for `qid`, then the
 * `identifierFacts`, `dateFacts` and `imageFacts` branches.
 * Each branch is bounded and re-validates the upstream value, so a hostile
 * response can at worst yield fewer facts — never an injection or an
 * arbitrary host in a returned IRI. Presence (the `wbgetentities` miss /
 * `missing`-sentinel case) is handled by the caller, which only calls this
 * once it has a fetched `WikidataItem` for `qid`.
 */
export function normaliseFacts(
  item: Wikidata.WikidataItem,
  qid: string,
  language: string = DEFAULT_TERMS_LANGUAGE,
): WikidataFacts {
  const facts: WikidataFact[] = [
    { _tag: "Item", qid, iri: wikidataEntityIri(qid) },
    ...identifierFacts(item),
    ...dateFacts(item),
    ...imageFacts(item),
  ];
  return { qid, facts, terms: normaliseTerms(item, language) };
}

/**
 * The item's {@link WikidataTerms} in `language`: its label, description
 * and aliases there (whitespace collapsed and clamped as a candidate's
 * label is), and every sitelink whose site id is well formed.
 */
export function normaliseTerms(item: Wikidata.WikidataItem, language: string): WikidataTerms {
  return {
    language,
    label: sanitiseCandidateText(item.labels[language]),
    description: sanitiseCandidateText(item.descriptions[language]),
    aliases: Array.take(
      Array.dedupe(
        Array.filterMap(item.aliases[language] ?? [], (alias) =>
          present(sanitiseCandidateText(alias)),
        ),
      ),
      MAX_ALIASES,
    ),
    sitelinks: Array.filterMap(Record.values(item.sitelinks), (sitelink) =>
      /^[a-z0-9_]{1,40}$/.test(sitelink.site)
        ? present(
            Option.map(sanitiseCandidateText(sitelink.title), (title): WikidataSitelink => ({
              site: sitelink.site,
              title,
            })),
          )
        : Result.failVoid,
    ),
  };
}

// ── Statements for any property ───────────────────────────────────────

/** The value statements on `property` that aren't deprecated, with their rank. */
function rankedValues(
  item: Wikidata.WikidataItem,
  property: string,
): ReadonlyArray<readonly [Wikidata.DataValue, "preferred" | "normal", Option.Option<string>]> {
  return Array.filterMap(item.claims[property] ?? [], ({ rank, mainsnak }) =>
    Predicate.isTagged(mainsnak, "value") && rank !== "deprecated"
      ? Result.succeed([mainsnak.value, rank, mainsnak.datatype] as const)
      : Result.failVoid,
  );
}

/**
 * The validated item ids that `property`'s preferred and normal statements
 * point to, in claim order and without repeats: an item's classes for
 * `"P31"`, a class's superclasses for `"P279"`. A value that is not an item
 * id is skipped.
 */
export function itemValues(item: Wikidata.WikidataItem, property: string): readonly string[] {
  return Array.dedupe(
    Array.filterMap(rankedValues(item, property), ([value]) =>
      Predicate.isTagged(value, "wikibase-entityid")
        ? present(normaliseQid(value.id))
        : Result.failVoid,
    ),
  );
}

/** The item id an entity IRI (`http(s)://www.wikidata.org/entity/Q…`) names. */
function qidFromIri(iri: string): Option.Option<string> {
  return Option.flatMap(
    Option.fromNullOr(/^https?:\/\/www\.wikidata\.org\/entity\/(Q\d+)$/.exec(iri)),
    (match) => normaliseQid(match[1] ?? ""),
  );
}

/** A Wikibase decimal string (`"+12.5"`) without its leading `+`, or `None` if it isn't one. */
function decimalOf(raw: string): Option.Option<string> {
  return /^[+-]?\d{1,64}(?:\.\d{1,64})?$/.test(raw)
    ? Option.some(raw.replace(/^\+/, ""))
    : Option.none();
}

/** A finite number in `[-limit, limit]`. */
function inRange(value: Option.Option<number>, limit: number): Option.Option<number> {
  return Option.filter(value, (count) => Math.abs(count) <= limit);
}

/**
 * The {@link QuantityFact} unit: `Some(None)` for a dimensionless quantity
 * (`"1"` or no unit), `Some(Some(qid))` for a unit item, `None` when the
 * unit is unreadable.
 */
function quantityUnit(unit: Option.Option<string>): Option.Option<Option.Option<string>> {
  return Option.match(unit, {
    onNone: () => Option.some(Option.none()),
    onSome: (iri) =>
      iri === "1" ? Option.some(Option.none()) : Option.map(qidFromIri(iri), Option.some),
  });
}

/** Maps one statement value onto its {@link StatementFact}, or `None` for an unusable or unsupported one. */
function statementFact(
  property: string,
  rank: "preferred" | "normal",
  datatype: Option.Option<string>,
  value: Wikidata.DataValue,
): Option.Option<StatementFact> {
  const base = { property, rank };
  return Match.valueTags(value, {
    "wikibase-entityid": (entity) =>
      Option.map(normaliseQid(entity.id), (qid): StatementFact => ({
        _tag: "ItemValue",
        ...base,
        qid,
        iri: wikidataEntityIri(qid),
      })),
    time: (time) =>
      Option.map(normaliseTimeValue(time.time), (stamp): StatementFact => ({
        _tag: "Time",
        ...base,
        time: stamp,
        precision: Option.getOrNull(timePrecision(time.precision)),
        calendar: Option.getOrNull(timeCalendar(time.calendarModel)),
      })),
    quantity: (quantity) =>
      Option.flatMap(decimalOf(quantity.amount), (amount) =>
        Option.map(quantityUnit(quantity.unit), (unit): StatementFact => ({
          _tag: "Quantity",
          ...base,
          amount,
          unit: Option.getOrNull(unit),
          lowerBound: Option.getOrNull(Option.flatMap(quantity.lowerBound, decimalOf)),
          upperBound: Option.getOrNull(Option.flatMap(quantity.upperBound, decimalOf)),
        })),
      ),
    globecoordinate: (coordinate) =>
      Option.flatMap(inRange(coordinate.latitude, 90), (latitude) =>
        Option.map(inRange(coordinate.longitude, 360), (longitude): StatementFact => ({
          _tag: "Coordinate",
          ...base,
          latitude,
          longitude,
          precision: Option.getOrNull(coordinate.precision),
          globe: Option.getOrNull(Option.flatMap(coordinate.globe, qidFromIri)),
        })),
      ),
    string: (string) =>
      Option.map(sanitiseCandidateText(string.value), (text): StatementFact => ({
        _tag: "String",
        ...base,
        value: text,
        datatype: Option.getOrNull(
          Option.filter(datatype, (type) => /^[A-Za-z][A-Za-z-]{0,39}$/.test(type)),
        ),
      })),
    "external-id": (id) =>
      Option.map(sanitiseCandidateText(id.value), (text): StatementFact => ({
        _tag: "ExternalId",
        ...base,
        value: text,
      })),
    monolingualtext: (text) =>
      Option.map(sanitiseCandidateText(text.text), (clean): StatementFact => ({
        _tag: "Text",
        ...base,
        text: clean,
        language: Option.getOrNull(Option.flatMap(text.language, normaliseLanguageCode)),
      })),
    unknown: () => Option.none(),
  });
}

/**
 * The {@link StatementFact}s for each of `properties` (validated property
 * ids), in the order given and then in claim order: every preferred and
 * normal statement with a value, at most {@link MAX_FACTS_PER_PROPERTY} per
 * property. Statements with "unknown value" or "no value", deprecated
 * statements, and values that fail validation (an item value that is a
 * property or lexeme, a coordinate off the globe, a quantity whose unit is
 * not a Wikidata item) are left out.
 */
export function statementFacts(
  item: Wikidata.WikidataItem,
  properties: readonly string[],
): readonly StatementFact[] {
  return Array.flatMap(properties, (property) =>
    Array.take(
      Array.filterMap(rankedValues(item, property), ([value, rank, datatype]) =>
        present(statementFact(property, rank, datatype, value)),
      ),
      MAX_FACTS_PER_PROPERTY,
    ),
  );
}
