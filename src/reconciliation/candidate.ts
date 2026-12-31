/**
 * The candidate and fact shapes, field bounds, input validators and curated
 * property allowlists of the reconciliation namespace. Pure: no network.
 *
 * A {@link WikidataCandidate} is the provider-neutral match the lookup
 * service (`./lookup.ts`) normalises the `Wikidata` / `Action` results into
 * (`./normalise.ts`), for a reviewer to disambiguate; a {@link WikidataFacts}
 * is what Enrich returns for a confirmed QID. Nothing here persists anything:
 * storing a chosen QID or the facts is the caller's job.
 *
 * @copyright Thomas Foster
 * @module reconciliation/candidate
 */

import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { normaliseTitle, normaliseWikimediaHost } from "../core/index.ts";

/**
 * A provider-neutral Wikidata candidate match. Every string field is
 * already trimmed and length-bounded by the normalisers, so consumers
 * treat these as trusted application values, not raw upstream output.
 */
export interface WikidataCandidate {
  /** The Wikidata item id (`Q<digits>`), validated and safe to persist. */
  readonly qid: string;
  /** English display label, if the item carries one. */
  readonly label: Option.Option<string>;
  /** Short English description, used for disambiguation, if present. */
  readonly description: Option.Option<string>;
  /**
   * `instance of` (P31) target QIDs, at most {@link MAX_INSTANCE_OF} — these
   * help a reviewer tell a person from a film from a concept, or a caller
   * classify the candidate. Empty when the item has none.
   */
  readonly instanceOf: readonly string[];
}

// ── Field bounds ──────────────────────────────────────────────────────

/**
 * Upper bound, in UTF-16 code units, on a candidate's label or description
 * as `WikidataLookup` returns it: 2000. It is deliberately tighter than
 * `Core.MAX_TEXT_FIELD_LENGTH` (4000), which bounds the `Action` and `Rest`
 * clients (`Wikidata` applies its own 4000 bound). The clamp keeps a hostile
 * or malformed response from pushing an unbounded blob through the service
 * (defence in depth).
 */
export const MAX_CANDIDATE_TEXT_LENGTH = 2000;

/** Cap on how many candidates a single search returns. */
export const MAX_CANDIDATES = 20;

/** Cap on how many `instance of` targets we keep per candidate. */
export const MAX_INSTANCE_OF = 10;

/**
 * Upper bound on a search-label query. Wikidata's `wbsearchentities`
 * ignores anything beyond a sane length; we clamp first so an unbounded
 * caller value never reaches the query string.
 */
export const MAX_LABEL_QUERY_LENGTH = 300;

/**
 * Cleans an untrusted free-text value for a reconciliation candidate: trims
 * it, collapses each internal whitespace run to one space, and clamps it to
 * {@link MAX_CANDIDATE_TEXT_LENGTH} (2000) code units. Returns `None` for a
 * missing (`undefined`) value or an empty / whitespace-only string, so callers can map
 * "nothing usable" to an absent field rather than an empty string.
 *
 * Differs from `Core.sanitiseText`, which only trims, keeps internal
 * whitespace and clamps to `Core.MAX_TEXT_FIELD_LENGTH` (4000).
 */
export function sanitiseCandidateText(value?: string): Option.Option<string> {
  return collapseAndClamp(MAX_CANDIDATE_TEXT_LENGTH, value);
}

/**
 * Trims `value`, collapses each internal whitespace run to one space and
 * clamps it to `max` code units; `None` for `undefined` or a value with
 * nothing left.
 */
function collapseAndClamp(max: number, value?: string): Option.Option<string> {
  if (value === undefined) return Option.none();
  const collapsed = value.replace(/\s+/g, " ").trim();
  return String.isEmpty(collapsed) ? Option.none() : Option.some(collapsed.slice(0, max));
}

/**
 * Trims an untrusted short token (an external-id value, a Commons filename)
 * and returns it, or `None` for an empty value, one over 256
 * code units, or one holding an ASCII control character. A codepoint check
 * (not a literal-control-char regex) keeps this source file free of control
 * bytes.
 */
function trimmedToken(raw: string): Option.Option<string> {
  const trimmed = raw.trim();
  if (String.isEmpty(trimmed) || trimmed.length > 256) return Option.none();
  const hasControl = Array.some(Array.fromIterable(trimmed), (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  return hasControl ? Option.none() : Option.some(trimmed);
}

// ── Input validation (SSRF / injection defence) ───────────────────────

/**
 * Normalises an untrusted label-search string into a value safe to place
 * in the Wikidata query string, or `None` if there is nothing to search.
 *
 * The query is sent as a URL **query parameter** (not a path segment) and
 * is percent-encoded by `URLSearchParams` before transmission, so this is
 * primarily about rejecting useless input early and bounding length — but
 * we still trim, collapse whitespace, and clamp so a megabyte of caller
 * text never reaches the request builder.
 */
export function normaliseLabelQuery(raw: string): Option.Option<string> {
  return collapseAndClamp(MAX_LABEL_QUERY_LENGTH, raw);
}

/**
 * Validates a Wikidata item id (`Q` followed by digits) and upper-cases
 * the leading letter. Returns `None` for anything else.
 *
 * The strict character class is the SSRF / injection guard: a QID echoed
 * back by an upstream response, or supplied by a caller, may be slotted
 * into a request and is persisted downstream, so it must be exclusively
 * `Q` plus digits — never a slash, dot, or anything that could escape its
 * intended position.
 */
export function normaliseQid(raw: string): Option.Option<string> {
  const cleaned = raw.trim().toUpperCase();
  return /^Q[1-9]\d{0,18}$/.test(cleaned) ? Option.some(cleaned) : Option.none();
}

/**
 * Validates a Wikidata property id (`P` followed by digits). Used to key
 * an identifier lookup (e.g. `P214` = VIAF, `P244` = LCCN). Returns
 * `None` for anything else.
 *
 * Like {@link normaliseQid}, the strict class is the injection guard: the
 * property id is interpolated into the `haswbstatement:` search clause, so
 * it must be exclusively `P` plus digits.
 */
export function normalisePropertyId(raw: string): Option.Option<string> {
  const cleaned = raw.trim().toUpperCase();
  return /^P[1-9]\d{0,18}$/.test(cleaned) ? Option.some(cleaned) : Option.none();
}

/**
 * Validates an external-identifier **value** for use in a
 * `haswbstatement:"P<prop>=<value>"` search clause.
 *
 * External identifier values (VIAF numbers, ISNIs, ORCIDs, …) are short
 * tokens. We accept a conservative character class: letters, digits, and
 * the separators that appear in real identifiers (`-`, `.`, `:`, `/`, `_`,
 * and single spaces, as in ISNIs). Everything CirrusSearch treats as syntax
 * inside a quoted keyword value is refused: `"` and `\` (which would end
 * or escape the quoting), `|` (which ORs a second statement), `*` (a
 * prefix query), control characters and runs of whitespace. The caller
 * quotes the clause, so a space or `:` can't start another keyword.
 */
export function normaliseExternalIdValue(raw: string): Option.Option<string> {
  return Option.filter(trimmedToken(raw), (token) =>
    /^[A-Za-z0-9._:/-]+(?: [A-Za-z0-9._:/-]+)*$/.test(token),
  );
}

// ── Enrich: the fact union + extraction helpers ──────────

/**
 * The confirmed item itself (`_tag: "Item"`): the canonical Wikidata
 * correspondence for the QID that was enriched. `enrich` always returns
 * exactly one, first.
 */
export const ItemFact = Schema.TaggedStruct("Item", {
  /** The confirmed item id (`Q<digits>`), validated by {@link normaliseQid}. */
  qid: Schema.String,
  /** The item's entity IRI, `http://www.wikidata.org/entity/<qid>` ({@link wikidataEntityIri}). */
  iri: Schema.String,
});

/** The confirmed item itself; see {@link ItemFact}. */
export type ItemFact = typeof ItemFact.Type;

/**
 * An external identifier the item carries (`_tag: "Identifier"`), a
 * `sameAs` link to one of the curated {@link EXTERNAL_ID_AUTHORITIES}.
 * `{ property, value }` is an `ExternalIdentifier`-shaped pair, so it
 * can be passed back to `WikidataLookup.searchByIdentifier`.
 */
export const IdentifierFact = Schema.TaggedStruct("Identifier", {
  /** The Wikidata external-identifier property, e.g. `"P214"` (VIAF). */
  property: Schema.String,
  /** The authority's local name from {@link EXTERNAL_ID_AUTHORITIES}, e.g. `"viaf"`. */
  authority: Schema.String,
  /** The identifier as the claim spells it (an ISNI may keep Wikidata's spaces). */
  value: Schema.String,
  /** The authority's IRI for the identifier, built from a fixed template, e.g. `https://viaf.org/viaf/113230702`. */
  iri: Schema.String,
});

/** An external identifier the item carries; see {@link IdentifierFact}. */
export type IdentifierFact = typeof IdentifierFact.Type;

/**
 * A calendar date claim on the item (`_tag: "Date"`), for one of the
 * {@link DATE_PROPERTIES}.
 */
export const DateFact = Schema.TaggedStruct("Date", {
  /** The Wikidata date property, e.g. `"P569"`. */
  property: Schema.String,
  /** The property's English label from {@link DATE_PROPERTIES}, e.g. `"date of birth"`. */
  label: Schema.String,
  /**
   * The Wikibase timestamp without its leading `+`, e.g.
   * `"1952-03-11T00:00:00Z"` (see {@link normaliseTimeValue}). Read it with
   * `precision`: a year-precision date is stored as `"1952-00-00T00:00:00Z"`.
   * Read it with `calendar` too: a Julian `time` is not the Gregorian day
   * with the same digits.
   */
  time: Schema.String,
  /**
   * Wikibase's precision code, an integer from 0 (billion years) to 14
   * (second): 9 is a year, 10 a month, 11 a day. `null` when the claim
   * carries none or it is out of range.
   */
  precision: Schema.NullOr(Schema.Int),
  /**
   * The calendar `time` is written in, from the claim's Wikibase calendar
   * model: `"gregorian"` for proleptic Gregorian (`Q1985727`), `"julian"` for
   * proleptic Julian (`Q1985786`). Julian dates are common before 1582, and
   * their `time` is not a Gregorian date. `null` when the claim names no
   * calendar model or one that is neither of these, so read `time` as of
   * unknown calendar.
   */
  calendar: Schema.NullOr(Schema.Literals(["gregorian", "julian"])),
});

/** A calendar date claim on the item; see {@link DateFact}. */
export type DateFact = typeof DateFact.Type;

/**
 * A Commons image claim on the item (`_tag: "Image"`), for one of the
 * {@link IMAGE_PROPERTIES}.
 */
export const ImageFact = Schema.TaggedStruct("Image", {
  /** The Wikidata image property, e.g. `"P18"`. */
  property: Schema.String,
  /**
   * The Commons filename as the claim spells it. Wikibase `commonsMedia`
   * values carry no `File:` prefix; {@link normaliseCommonsImage} doesn't strip one.
   */
  filename: Schema.String,
  /** The file's `Special:FilePath` URL on Commons (see {@link normaliseCommonsImage}). */
  iri: Schema.String,
});

/** A Commons image claim on the item; see {@link ImageFact}. */
export type ImageFact = typeof ImageFact.Type;

/**
 * A single fact pulled from a confirmed Wikidata item, as a union tagged by
 * fact kind: {@link ItemFact} (`"Item"`), {@link IdentifierFact}
 * (`"Identifier"`), {@link DateFact} (`"Date"`) or {@link ImageFact}
 * (`"Image"`). Branch on `_tag`, or use the schema's `match`, `guards` and
 * `isAnyOf`, e.g. `WikidataFact.match(fact, { Item: …, Identifier: …, Date: …, Image: … })`.
 * Every string in a fact `enrich` returns is already validated and clamped,
 * so consumers treat them as trusted application values; decoding through
 * the schema checks only the shape. How a fact is stored is the caller's
 * choice.
 */
export const WikidataFact = Schema.Union([ItemFact, IdentifierFact, DateFact, ImageFact]).pipe(
  Schema.toTaggedUnion("_tag"),
);

/** A single fact pulled from a confirmed Wikidata item; see {@link WikidataFact}. */
export type WikidataFact = typeof WikidataFact.Type;

/** The selected facts `WikidataLookup.enrich` extracts from a confirmed Wikidata item. */
export interface WikidataFacts {
  /** The confirmed item id the facts were pulled for. */
  readonly qid: string;
  /** The facts, in order: the {@link ItemFact}, then {@link IdentifierFact}s, {@link DateFact}s and {@link ImageFact}s. */
  readonly facts: readonly WikidataFact[];
  /** The item's label, description and aliases in the requested language, and its sitelinks. */
  readonly terms: WikidataTerms;
}

/** Cap on how many {@link IdentifierFact}s we extract per item. */
export const MAX_SAME_AS = 30;

/** Cap on how many {@link DateFact}s we extract per item. */
export const MAX_DATES = 10;

/** Cap on how many {@link ImageFact}s we extract per item. */
export const MAX_IMAGES = 5;

/** The `http://www.wikidata.org/entity/<id>` IRI for a validated Q/P id. */
export function wikidataEntityIri(id: string): string {
  return `http://www.wikidata.org/entity/${id}`;
}

/**
 * One curated external-identifier authority: its local name and the
 * builder that turns a Wikidata claim value into the authority's IRI.
 */
export interface ExternalIdAuthority {
  /** Local authority name, reported as {@link IdentifierFact}'s `authority`, e.g. `"viaf"`. */
  readonly authority: string;
  /**
   * Builds the authority's IRI for an identifier value, or returns `null`
   * when the value doesn't match the authority's identifier format. The
   * value is percent-encoded into a single path segment of a fixed host,
   * so the result never points outside that authority's identifier path.
   */
  readonly iri: (value: string) => Option.Option<string>;
}

/**
 * Builds an {@link ExternalIdAuthority} whose `iri` checks `format` (an
 * anchored pattern for the whole value) before it percent-encodes the
 * value, after `canonical` has rewritten it, into `template`.
 */
const externalIdAuthority = (
  authority: string,
  format: RegExp,
  template: (encoded: string) => string,
  canonical: (value: string) => string = (value) => value,
): ExternalIdAuthority => ({
  authority,
  iri: (value) =>
    Predicate.isString(value) && format.test(value)
      ? Option.some(template(encodeURIComponent(canonical(value))))
      : Option.none(),
});

/**
 * Curated allowlist of Wikidata external-identifier properties we lift as
 * `sameAs` links — property id → the local authority name and the IRI
 * builder that turns an identifier value into a resolvable URL.
 *
 * Deliberately a closed set: only well-known authorities over known hosts,
 * so an enriched `sameAs` IRI is always a fixed template plus one
 * percent-encoded path segment — never an arbitrary host or path from the
 * untrusted response. Each `iri` returns `None` for a value outside the
 * authority's identifier format, which also refuses `.`, `..` and `/`.
 * Each format is anchored at both ends and is at least as permissive as
 * the property's Wikidata "format as a regular expression" (P1793)
 * constraint: VIAF and BnF follow it, ISNI, ORCID and GND accept a wider
 * set of shapes, and P244 (LCCN) uses the Library of Congress's normalised
 * LCCN form (https://www.loc.gov/marc/lccn-namespace.html) — an 8- or
 * 10-digit year and serial number after a prefix of up to 3 letters — with
 * this package's own requirement that the prefix have at least one letter,
 * since a name-authority LCCN always does. Every value a format accepts is
 * digits, ASCII letters and `-` (ISNI's spaces are removed first), so the
 * percent-encoding is defence in depth that changes no accepted value.
 * No template needs a `/` inside the value. P213 (ISNI) accepts
 * Wikidata's spaced form (`0000 0001 2103 2683`) and the compact form; its
 * IRI always uses the compact form.
 */
export const EXTERNAL_ID_AUTHORITIES: Record.ReadonlyRecord<string, ExternalIdAuthority> = {
  P214: externalIdAuthority(
    "viaf",
    /^[1-9]\d(?:\d{0,7}|\d{17,20})$/,
    (value) => `https://viaf.org/viaf/${value}`,
  ),
  P213: externalIdAuthority(
    "isni",
    /^0000(?: \d{4} \d{4} \d{3}|\d{11})[\dX]$/,
    (value) => `https://isni.org/isni/${value}`,
    (value) => value.replaceAll(" ", ""),
  ),
  P496: externalIdAuthority(
    "orcid",
    /^0000-000[1-9]-\d{4}-\d{3}[\dX]$/,
    (value) => `https://orcid.org/${value}`,
  ),
  P244: externalIdAuthority(
    "lccn",
    /^[a-z]{1,3}(?:\d{8}|\d{10})$/,
    (value) => `https://id.loc.gov/authorities/names/${value}`,
  ),
  P227: externalIdAuthority(
    "gnd",
    /^(?:1[012]?\d{7}[\dX]|[47]\d{6}-\d|[1-9]\d{0,7}-[\dX]|3\d{7}[\dX])$/,
    (value) => `https://d-nb.info/gnd/${value}`,
  ),
  P268: externalIdAuthority(
    "bnf",
    /^\d{8}[\dbcdfghjkmnpqrstvwxz]$/,
    (value) => `https://catalogue.bnf.fr/ark:/12148/cb${value}`,
  ),
};

/**
 * Wikidata properties whose value is a calendar date we lift as a
 * {@link DateFact}, mapped to the English label reported as its `label`.
 */
export const DATE_PROPERTIES: Record.ReadonlyRecord<string, string> = {
  P569: "date of birth",
  P570: "date of death",
  P571: "inception",
  P576: "dissolved, abolished or demolished date",
};

/** Wikidata image properties (Commons media) we lift as an {@link ImageFact}. */
export const IMAGE_PROPERTIES: readonly string[] = ["P18"];

/**
 * Validates and trims a Wikidata time value's `time` string (e.g.
 * `"+1879-03-14T00:00:00Z"`). Returns the value with the leading `+`
 * dropped, or `None` for anything that isn't a Wikidata-shaped timestamp.
 * The strict pattern is the guard: a stored date is surfaced downstream,
 * so it must be exclusively a sign, digits, and the fixed separators.
 */
export function normaliseTimeValue(raw: string): Option.Option<string> {
  const trimmed = raw.trim();
  // Wikidata times are `±YYYYYYYYYYY-MM-DDThh:mm:ssZ` (year up to 16 digits).
  if (!/^[+-]\d{1,16}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(trimmed)) return Option.none();
  return Option.some(trimmed.replace(/^\+/, ""));
}

/**
 * Validates a Commons media filename (the value of a P18 image claim) and
 * builds its stable `Special:FilePath` URL. Rejects control characters, the
 * `|`/`#`/`?` that could break out of the path segment, the `<`, `>`, `[`,
 * `]`, `{` and `}` no MediaWiki title may contain, and MediaWiki's
 * relative-path titles (`.`, `..`, a leading `./` or `../`, a `/./` or
 * `/../` anywhere, a trailing `/.` or `/..`), which `new URL` would resolve
 * into a different path; the filename is percent-encoded into the fixed
 * Commons host. Returns `None` for unusable input, as `Commons.filePathUrl`
 * does. The returned `filename` is the trimmed claim as spelled (the
 * {@link ImageFact} `filename`) and `iri` is its `Special:FilePath` URL;
 * both are trusted.
 */
export function normaliseCommonsImage(raw: string): Option.Option<{
  /** The trimmed claim value as spelled: no `File:` prefix stripped, spaces not turned into underscores. */
  readonly filename: string;
  /** `https://commons.wikimedia.org/wiki/Special:FilePath/` plus `filename` percent-encoded as one path segment (a space becomes `%20`). */
  readonly iri: string;
}> {
  // Control characters are checked on the raw string: `normaliseTitle`
  // collapses whitespace (tab, newline, CR, ...) to `_` before its own
  // control-character check, so it can't be relied on to reject them here.
  // `normaliseTitle` adds the illegal characters and relative-path forms; its
  // whitespace-collapsed result is discarded so `filename` keeps the claim's
  // own spelling.
  return Option.map(
    Option.filter(
      trimmedToken(raw),
      (trimmed) => !/[|#?]/.test(trimmed) && Option.isSome(normaliseTitle(trimmed)),
    ),
    (trimmed) => ({
      filename: trimmed,
      iri: `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(trimmed)}`,
    }),
  );
}

// ── Terms ─────────────────────────────────────────────────────────────

/**
 * The default language for terms: English. Labels, descriptions and aliases
 * are returned in one language; there is no fallback to another.
 */
export const DEFAULT_TERMS_LANGUAGE = "en";

/** Cap on how many aliases {@link WikidataTerms} keeps. */
export const MAX_ALIASES = 50;

/**
 * Validates a Wikimedia language code (`en`, `pt-br`, `zh-hant`,
 * `be-tarask`) and lower-cases it, or returns `None`. The strict pattern
 * keeps the code safe to place in a request's `languages` parameter.
 */
export function normaliseLanguageCode(raw: string): Option.Option<string> {
  const cleaned = raw.trim().toLowerCase();
  return /^[a-z]{2,3}(?:-[a-z0-9]{1,8}){0,3}$/.test(cleaned) ? Option.some(cleaned) : Option.none();
}

/** A page linked to the item on a Wikimedia wiki. */
export interface WikidataSitelink {
  /** The wiki's global site id, such as `"enwiki"` or `"commonswiki"`. */
  readonly site: string;
  /** The linked page's title, with spaces and any namespace prefix, such as `"Douglas Adams"`. */
  readonly title: string;
}

/** An item's terms in one language, and its sitelinks. */
export interface WikidataTerms {
  /** The language the label, description and aliases are in, such as `"en"`. */
  readonly language: string;
  /** The item's label in {@link WikidataTerms.language}; `None` when it has none in that language. */
  readonly label: Option.Option<string>;
  /** The item's description in {@link WikidataTerms.language}; `None` when it has none. */
  readonly description: Option.Option<string>;
  /** The item's aliases in {@link WikidataTerms.language}, in Wikidata's order, at most {@link MAX_ALIASES}. */
  readonly aliases: readonly string[];
  /**
   * Every page linked to the item, whatever its language, in Wikidata's
   * order. A sitelink whose site id isn't lower-case letters, digits and
   * `_` is dropped.
   */
  readonly sitelinks: readonly WikidataSitelink[];
}

// ── Classes ───────────────────────────────────────────────────────────

/** Default for how many `subclass of` (P279) steps the class walk takes above an item's direct classes. */
export const DEFAULT_CLASS_DEPTH = 10;

/** The most `subclass of` steps a class walk may be asked to take. */
export const MAX_CLASS_DEPTH = 20;

/**
 * Cap on how many classes one level of the class walk visits; further
 * classes at that level are not followed.
 */
export const MAX_CLASSES_PER_LEVEL = 500;

/** One of the requested classes that the item is an instance of, and how far up it was reached. */
export interface ClassMatch {
  /** The matched class's item id (`Q<digits>`), as requested. */
  readonly qid: string;
  /**
   * How many `subclass of` (P279) steps above the item's direct classes the
   * class was first reached: `0` for a direct `instance of` (P31) class,
   * `1` for a superclass of one, and so on.
   */
  readonly depth: number;
}

// ── Articles ──────────────────────────────────────────────────────────

/** The wiki a bare article title is looked up on: English Wikipedia. */
export const DEFAULT_ARTICLE_HOST = "en.wikipedia.org";

/** A page on a Wikimedia wiki: its host and title. */
export interface ArticleReference {
  /** The wiki's host, validated and lower-cased, such as `"en.wikipedia.org"`. */
  readonly host: string;
  /** The page title, with spaces rather than underscores, such as `"Douglas Adams"`. */
  readonly title: string;
}

/** `new URL(value)`, or `None` when it throws. */
const parseUrl = Option.liftThrowable((value: string) => new URL(value));

/** `decodeURIComponent(value)`, or `None` for a malformed escape. */
const decodeComponent = Option.liftThrowable(decodeURIComponent);

/** The title a wiki page URL names: the path after `/wiki/`, or `/w/index.php`'s `title`. */
function titleFromUrl(url: URL): Option.Option<string> {
  if (url.pathname.startsWith("/wiki/")) {
    return decodeComponent(url.pathname.slice("/wiki/".length));
  }
  return url.pathname === "/w/index.php"
    ? Option.fromNullOr(url.searchParams.get("title"))
    : Option.none();
}

/** A validated {@link ArticleReference}, with the title's underscores turned into spaces. */
function articleReference(host: string, title: string): Option.Option<ArticleReference> {
  return Option.flatMap(normaliseWikimediaHost(host), (validHost) =>
    Option.map(normaliseTitle(title), (validTitle) => ({
      host: validHost,
      title: validTitle.replaceAll("_", " "),
    })),
  );
}

/**
 * Parses an untrusted article reference: a page URL on a Wikimedia wiki
 * (`https://en.wikipedia.org/wiki/Douglas_Adams`, the same without the
 * scheme, a mobile `en.m.wikipedia.org` URL, or `/w/index.php?title=…`), or
 * otherwise a bare title on `host`. A URL's percent-escapes are decoded and
 * its query and fragment ignored. Returns `None` for a URL off the
 * Wikimedia hosts `Core.normaliseWikimediaHost` accepts, one that names no
 * page, or a title `Core.normaliseTitle` rejects.
 */
export function parseArticleReference(
  raw: string,
  host: string = DEFAULT_ARTICLE_HOST,
): Option.Option<ArticleReference> {
  const trimmed = raw.trim();
  const withScheme = /^[a-z0-9.-]+\.[a-z]+\/(?:wiki\/|w\/index\.php)/i.test(trimmed)
    ? `https://${trimmed}`
    : trimmed;
  if (!/^https?:\/\//i.test(withScheme)) return articleReference(host, trimmed);
  return Option.flatMap(parseUrl(withScheme), (url) =>
    Option.flatMap(titleFromUrl(url), (title) =>
      articleReference(url.hostname.replace(/^([a-z0-9-]+)\.m\./, "$1."), title),
    ),
  );
}

// ── Statement facts ───────────────────────────────────────────────────

/** Cap on how many statement facts `facts` returns for one property. */
export const MAX_FACTS_PER_PROPERTY = 50;

/** The fields every {@link StatementFact} carries. */
const statementFields = {
  /** The property the statement is on, such as `"P31"`. */
  property: Schema.String,
  /** The statement's rank; deprecated statements are never returned. */
  rank: Schema.Literals(["preferred", "normal"]),
};

/** A statement whose value is a Wikidata item (`_tag: "ItemValue"`). */
export const ItemValueFact = Schema.TaggedStruct("ItemValue", {
  ...statementFields,
  /** The value's item id (`Q<digits>`). */
  qid: Schema.String,
  /** The value's entity IRI, `http://www.wikidata.org/entity/<qid>`. */
  iri: Schema.String,
});

/** A statement whose value is a Wikidata item; see {@link ItemValueFact}. */
export type ItemValueFact = typeof ItemValueFact.Type;

/** A statement whose value is a point in time (`_tag: "Time"`); read as {@link DateFact} is. */
export const TimeFact = Schema.TaggedStruct("Time", {
  ...statementFields,
  /** The Wikibase timestamp without its leading `+`, read as a {@link DateFact}'s `time` is. */
  time: Schema.String,
  /** Wikibase's precision code from 0 to 14 (11 is a day), or `null`. */
  precision: Schema.NullOr(Schema.Int),
  /** The calendar `time` is written in, or `null` when unknown. */
  calendar: Schema.NullOr(Schema.Literals(["gregorian", "julian"])),
});

/** A statement whose value is a point in time; see {@link TimeFact}. */
export type TimeFact = typeof TimeFact.Type;

/** A statement whose value is a quantity (`_tag: "Quantity"`). */
export const QuantityFact = Schema.TaggedStruct("Quantity", {
  ...statementFields,
  /** The amount as a decimal string without a leading `+`, such as `"2145906"` or `"-273.15"`. */
  amount: Schema.String,
  /** The unit's item id, such as `"Q11573"` (metre); `null` for a dimensionless quantity. */
  unit: Schema.NullOr(Schema.String),
  /** The lower bound of the amount's uncertainty, in the same form; `null` when none is given. */
  lowerBound: Schema.NullOr(Schema.String),
  /** The upper bound of the amount's uncertainty, in the same form; `null` when none is given. */
  upperBound: Schema.NullOr(Schema.String),
});

/** A statement whose value is a quantity; see {@link QuantityFact}. */
export type QuantityFact = typeof QuantityFact.Type;

/** A statement whose value is a geographic coordinate (`_tag: "Coordinate"`). */
export const CoordinateFact = Schema.TaggedStruct("Coordinate", {
  ...statementFields,
  /** The latitude in decimal degrees, north positive, from -90 to 90. */
  latitude: Schema.Finite,
  /** The longitude in decimal degrees, east positive, from -360 to 360. */
  longitude: Schema.Finite,
  /** The coordinate's precision in degrees, or `null`. */
  precision: Schema.NullOr(Schema.Finite),
  /** The item id of the body the coordinate is on (`"Q2"` is Earth), or `null` when not given. */
  globe: Schema.NullOr(Schema.String),
});

/** A statement whose value is a geographic coordinate; see {@link CoordinateFact}. */
export type CoordinateFact = typeof CoordinateFact.Type;

/** A statement whose value is a plain string (`_tag: "String"`): a URL, a Commons file, a formula, …. */
export const StringFact = Schema.TaggedStruct("String", {
  ...statementFields,
  /** The string, whitespace collapsed and cut at {@link MAX_CANDIDATE_TEXT_LENGTH} code units. */
  value: Schema.String,
  /** The property's datatype, such as `"url"`, `"commonsMedia"` or `"string"`; `null` when not given. */
  datatype: Schema.NullOr(Schema.String),
});

/** A statement whose value is a plain string; see {@link StringFact}. */
export type StringFact = typeof StringFact.Type;

/** A statement whose value is an external identifier (`_tag: "ExternalId"`), for any property. */
export const ExternalIdFact = Schema.TaggedStruct("ExternalId", {
  ...statementFields,
  /** The identifier, whitespace collapsed and cut at {@link MAX_CANDIDATE_TEXT_LENGTH} code units. */
  value: Schema.String,
});

/** A statement whose value is an external identifier; see {@link ExternalIdFact}. */
export type ExternalIdFact = typeof ExternalIdFact.Type;

/** A statement whose value is text in one language (`_tag: "Text"`), such as an official name. */
export const TextFact = Schema.TaggedStruct("Text", {
  ...statementFields,
  /** The text, whitespace collapsed and cut at {@link MAX_CANDIDATE_TEXT_LENGTH} code units. */
  text: Schema.String,
  /** The text's language code, such as `"fr"`; `null` when missing or malformed. */
  language: Schema.NullOr(Schema.String),
});

/** A statement whose value is text in one language; see {@link TextFact}. */
export type TextFact = typeof TextFact.Type;

/**
 * A statement on an item for any property, as `WikidataLookup.facts`
 * returns it, tagged by value kind: {@link ItemValueFact} (`"ItemValue"`),
 * {@link TimeFact} (`"Time"`), {@link QuantityFact} (`"Quantity"`),
 * {@link CoordinateFact} (`"Coordinate"`), {@link StringFact} (`"String"`),
 * {@link ExternalIdFact} (`"ExternalId"`) or {@link TextFact} (`"Text"`).
 * Branch on `_tag` or use the schema's `match`. Every value is validated and
 * bounded before it is returned; decoding through the schema checks only the
 * shape.
 */
export const StatementFact = Schema.Union([
  ItemValueFact,
  TimeFact,
  QuantityFact,
  CoordinateFact,
  StringFact,
  ExternalIdFact,
  TextFact,
]).pipe(Schema.toTaggedUnion("_tag"));

/** A statement on an item for any property; see {@link StatementFact}. */
export type StatementFact = typeof StatementFact.Type;
