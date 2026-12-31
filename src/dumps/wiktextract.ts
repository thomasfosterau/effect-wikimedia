/**
 * **Wiktextract** reader: Wiktionary entries as [Wiktextract](https://github.com/tatuylonen/wiktextract)
 * extracts them from the Wikimedia dumps and [kaikki.org](https://kaikki.org)
 * publishes them, one JSON object per line (JSONL). Each line is one word in
 * one language and part of speech, with its etymology, senses, quotations,
 * pronunciations, forms, related terms and translations.
 *
 * Lenient as the entity-dump reader is: an unknown field is ignored, a field
 * of the wrong kind reads as absent, and a line that is not an entry is a
 * typed {@link DumpLineError} element, never a stream failure. Wiktionary
 * text is CC BY-SA 4.0: keep the entry's page and revision with anything you
 * store from it.
 *
 * @copyright Thomas Foster
 * @module dumps/wiktextract
 */

import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as String from "effect/String";
import type { DumpLineError } from "./entities.ts";

// ── Bounds ───────────────────────────────────────────────────────────────

/** Upper bound on a free-text field (a gloss, an etymology, a quotation). */
const MAX_TEXT_LENGTH = 8000;

/** Upper bound on a short field (a word, a tag, a language code). */
const MAX_SHORT_LENGTH = 500;

/** Upper bound on each list on an entry or sense. */
export const MAX_WIKTEXTRACT_LIST_ENTRIES = 1000;

/** Upper bound on how much of an offending line is retained on a {@link DumpLineError}. */
const MAX_RAW_LENGTH = 500;

// ── Model ────────────────────────────────────────────────────────────────

/**
 * One template call in an etymology (`inh`, `bor`, `der`, `cog`, `af`,
 * `compound`, …) with its arguments and its expansion: the structured trail
 * an etymology's text was written from.
 */
export interface EtymologyTemplate {
  /** The template's name (`"inh"` inherited, `"bor"` borrowed, `"der"` derived, …). */
  readonly name: string;
  /**
   * Its arguments by position (`"1"`, `"2"`) or name, as strings. For
   * `inh|en|enm|cat`, `"2"` is the source language and `"3"` the etymon.
   */
  readonly args: Readonly<Record<string, string>>;
  /** The text the template expands to (`"Middle English cat"`); `None` when absent. */
  readonly expansion: Option.Option<string>;
}

/** A usage example or quotation illustrating a sense. */
export interface WiktextractExample {
  /** The example's text. An example without text is dropped. */
  readonly text: string;
  /** Its citation for a quotation (`"1892, Walter Besant, …"`); `None` for a plain example. */
  readonly ref: Option.Option<string>;
  /** `"quotation"`, `"example"` or another kind Wiktextract gives; `None` when absent. */
  readonly type: Option.Option<string>;
  /** A translation of a foreign-language example into English; `None` when absent. */
  readonly translation: Option.Option<string>;
  /**
   * The `[start, end)` UTF-16 offsets of the bold (usually the defined term)
   * in {@link WiktextractExample.text}; pairs outside the text are dropped.
   */
  readonly boldTextOffsets: ReadonlyArray<readonly [number, number]>;
}

/** One sense of an entry: its glosses, labels and examples. */
export interface WiktextractSense {
  /**
   * The glosses, outermost first: a subsense repeats its parent's gloss
   * before its own. Empty for a sense Wiktextract found no gloss for.
   */
  readonly glosses: readonly string[];
  /** The glosses with their qualifiers and labels as Wiktionary shows them. */
  readonly rawGlosses: readonly string[];
  /** Grammatical and usage tags (`"countable"`, `"slang"`, `"obsolete"`). */
  readonly tags: readonly string[];
  /** Subject fields (`"zoology"`, `"computing"`). */
  readonly topics: readonly string[];
  /** Its examples and quotations, in page order. */
  readonly examples: readonly WiktextractExample[];
  /** Synonyms given on the sense itself. */
  readonly synonyms: readonly WiktextractRelated[];
  /** Words this sense is a form or spelling of (`alt_of` / `form_of`). */
  readonly formOf: readonly string[];
}

/** A pronunciation: an IPA transcription, an audio file, rhymes or a homophone. */
export interface WiktextractSound {
  /** The IPA transcription (`"/ˈkæt/"`); `None` when this sound has none. */
  readonly ipa: Option.Option<string>;
  /** The enPR respelling (`"kăt"`); `None` when absent. */
  readonly enpr: Option.Option<string>;
  /** The Commons file name of a recording (`"En-uk-a cat.ogg"`); `None` when absent. */
  readonly audio: Option.Option<string>;
  /** An `https:` URL of the recording as Ogg; `None` unless one was given. */
  readonly oggUrl: Option.Option<string>;
  /** An `https:` URL of the recording as MP3; `None` unless one was given. */
  readonly mp3Url: Option.Option<string>;
  /** The rhyme (`"-æt"`); `None` when absent. */
  readonly rhymes: Option.Option<string>;
  /** A homophone; `None` when absent. */
  readonly homophone: Option.Option<string>;
  /** The accent or variety (`"Received-Pronunciation"`, `"US"`). */
  readonly tags: readonly string[];
}

/** An inflected or variant form of an entry. */
export interface WiktextractForm {
  /** The form as written (`"cats"`). A form without one is dropped. */
  readonly form: string;
  /** Its grammatical tags (`"plural"`, `"alternative"`). */
  readonly tags: readonly string[];
}

/** A related term: a synonym, antonym, derived term and the like. */
export interface WiktextractRelated {
  /** The related word. One without a word is dropped. */
  readonly word: string;
  /** The sense of the entry it relates to, as a short gloss; `None` when not given. */
  readonly sense: Option.Option<string>;
  /** Its tags (`"informal"`, `"British"`). */
  readonly tags: readonly string[];
  /** Where Wiktextract found it (`"Thesaurus:cat"`); `None` when on the page itself. */
  readonly source: Option.Option<string>;
}

/** A translation of an entry into another language. */
export interface WiktextractTranslation {
  /** The translation. One without a word is dropped. */
  readonly word: string;
  /** The target language's name (`"German"`); `None` when absent. */
  readonly lang: Option.Option<string>;
  /** The target language's Wiktionary code (`"de"`); `None` when absent. */
  readonly code: Option.Option<string>;
  /** The sense translated, as a short gloss; `None` when not given. */
  readonly sense: Option.Option<string>;
  /** A romanisation of a word in another script; `None` when absent. */
  readonly roman: Option.Option<string>;
  /** Its tags (`"masculine"`, `"feminine"`). */
  readonly tags: readonly string[];
}

/**
 * One Wiktextract entry: one word, in one language, as one part of speech,
 * under one etymology. A Wiktionary page yields one entry per language,
 * etymology and part of speech.
 */
export interface WiktextractEntry {
  /** The headword (`"cat"`), the Wiktionary page title. */
  readonly word: string;
  /** The language's name (`"English"`); `None` when absent. */
  readonly lang: Option.Option<string>;
  /** The language's Wiktionary code (`"en"`); `None` when absent. */
  readonly langCode: Option.Option<string>;
  /** The part of speech (`"noun"`, `"verb"`, `"prefix"`); `None` when absent. */
  readonly pos: Option.Option<string>;
  /** Which of the page's etymologies this entry is under, from 1; `None` when it has only one. */
  readonly etymologyNumber: Option.Option<number>;
  /** The etymology as text; `None` when absent. */
  readonly etymologyText: Option.Option<string>;
  /** The templates the etymology was written with. */
  readonly etymologyTemplates: readonly EtymologyTemplate[];
  /** The senses, in page order. */
  readonly senses: readonly WiktextractSense[];
  /** The pronunciations. */
  readonly sounds: readonly WiktextractSound[];
  /** The inflected and variant forms. */
  readonly forms: readonly WiktextractForm[];
  /** Synonyms. */
  readonly synonyms: readonly WiktextractRelated[];
  /** Antonyms. */
  readonly antonyms: readonly WiktextractRelated[];
  /** Broader terms. */
  readonly hypernyms: readonly WiktextractRelated[];
  /** Narrower terms. */
  readonly hyponyms: readonly WiktextractRelated[];
  /** Terms derived from this one. */
  readonly derived: readonly WiktextractRelated[];
  /** Other related terms. */
  readonly related: readonly WiktextractRelated[];
  /** Coordinate terms. */
  readonly coordinateTerms: readonly WiktextractRelated[];
  /** Translations into other languages. */
  readonly translations: readonly WiktextractTranslation[];
}

/** A decoded Wiktextract line: the entry plus its 1-based line number. */
export interface WiktextractHit {
  /** Always `"wiktextract"`; tells a hit from a {@link DumpLineError} (`"error"`). */
  readonly _tag: "wiktextract";
  /** 1-based line number in the JSONL text. */
  readonly line: number;
  /** The entry on this line. */
  readonly entry: WiktextractEntry;
}

/** One element of a Wiktextract stream: a decoded entry, or a per-line error. */
export type WiktextractRecord = WiktextractHit | DumpLineError;

// ── Readers over parsed JSON ─────────────────────────────────────────────

const isJsonObject = (value?: Schema.Json): value is Schema.JsonObject =>
  Predicate.isObject(value) && !globalThis.Array.isArray(value);

const fieldsOf = (value?: Schema.Json): Schema.JsonObject => (isJsonObject(value) ? value : {});

/** A trimmed, bounded, non-empty string, or `None`. */
function textOf(value?: Schema.Json, max = MAX_SHORT_LENGTH): Option.Option<string> {
  if (!Predicate.isString(value)) return Option.none();
  const trimmed = value.trim();
  return String.isEmpty(trimmed) ? Option.none() : Option.some(trimmed.slice(0, max));
}

/** An `https:` URL, or `None`. */
const httpsUrlOf = (value?: Schema.Json): Option.Option<string> =>
  Option.filter(textOf(value, 2000), (url) => url.startsWith("https://"));

/**
 * The first {@link MAX_WIKTEXTRACT_LIST_ENTRIES} elements of a list that `transform`
 * keeps; none when `value` is not a list. `transform` is not called once that many
 * are kept.
 */
function listOf<A>(transform: (item: Schema.Json) => Option.Option<A>, value?: Schema.Json): A[] {
  return Array.reduce(
    globalThis.Array.isArray(value) ? value : [],
    Array.empty<A>(),
    (kept, item) => {
      if (kept.length < MAX_WIKTEXTRACT_LIST_ENTRIES) {
        const usable = transform(item);
        if (Option.isSome(usable)) kept.push(usable.value);
      }
      return kept;
    },
  );
}

/** The first {@link MAX_WIKTEXTRACT_LIST_ENTRIES} objects of a list that `transform` keeps. */
const objectsOf = <A>(
  transform: (fields: Schema.JsonObject) => Option.Option<A>,
  value?: Schema.Json,
): A[] => listOf((item) => (isJsonObject(item) ? transform(item) : Option.none()), value);

const stringsOf = (value?: Schema.Json, max = MAX_SHORT_LENGTH): string[] =>
  listOf((item) => textOf(item, max), value);

function templateOf(fields: Schema.JsonObject): Option.Option<EtymologyTemplate> {
  return Option.map(textOf(fields["name"]), (name) => ({
    name,
    args: Record.fromEntries(
      Array.getSomes(
        Array.map(
          Array.filter(Record.toEntries(fieldsOf(fields["args"])), ([key]) => key !== "__proto__"),
          ([key, value]) => Option.map(textOf(value), (text) => [key, text] as const),
        ),
      ),
    ),
    expansion: textOf(fields["expansion"], MAX_TEXT_LENGTH),
  }));
}

function offsetsOf(length: number, value?: Schema.Json) {
  return listOf((pair) => {
    if (!globalThis.Array.isArray(pair) || pair.length !== 2) return Option.none();
    const [start, end] = pair;
    return Predicate.isNumber(start) &&
      Predicate.isNumber(end) &&
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      start < end &&
      end <= length
      ? Option.some([start, end] as const)
      : Option.none();
  }, value);
}

function exampleOf(fields: Schema.JsonObject): Option.Option<WiktextractExample> {
  // Offsets index the text as given, so it is bounded but never trimmed.
  const raw = fields["text"];
  if (!Predicate.isString(raw) || String.isEmpty(raw.trim())) return Option.none();
  const text = raw.slice(0, MAX_TEXT_LENGTH);
  return Option.some({
    text,
    ref: textOf(fields["ref"], MAX_TEXT_LENGTH),
    type: textOf(fields["type"]),
    translation: textOf(fields["english"] ?? fields["translation"], MAX_TEXT_LENGTH),
    boldTextOffsets: offsetsOf(text.length, fields["bold_text_offsets"]),
  });
}

const relatedOf = (fields: Schema.JsonObject): Option.Option<WiktextractRelated> =>
  Option.map(textOf(fields["word"]), (word) => ({
    word,
    sense: textOf(fields["sense"], MAX_TEXT_LENGTH),
    tags: stringsOf(fields["tags"]),
    source: textOf(fields["source"]),
  }));

const senseOf = (fields: Schema.JsonObject): Option.Option<WiktextractSense> =>
  Option.some({
    glosses: stringsOf(fields["glosses"], MAX_TEXT_LENGTH),
    rawGlosses: stringsOf(fields["raw_glosses"], MAX_TEXT_LENGTH),
    tags: stringsOf(fields["tags"]),
    topics: stringsOf(fields["topics"]),
    examples: objectsOf(exampleOf, fields["examples"]),
    synonyms: objectsOf(relatedOf, fields["synonyms"]),
    formOf: [
      ...objectsOf((alt) => textOf(alt["word"]), fields["alt_of"]),
      ...objectsOf((form) => textOf(form["word"]), fields["form_of"]),
    ],
  });

const soundOf = (fields: Schema.JsonObject): Option.Option<WiktextractSound> =>
  Option.some({
    ipa: textOf(fields["ipa"]),
    enpr: textOf(fields["enpr"]),
    audio: textOf(fields["audio"]),
    oggUrl: httpsUrlOf(fields["ogg_url"]),
    mp3Url: httpsUrlOf(fields["mp3_url"]),
    rhymes: textOf(fields["rhymes"]),
    homophone: textOf(fields["homophone"]),
    tags: stringsOf(fields["tags"]),
  });

const formOf = (fields: Schema.JsonObject): Option.Option<WiktextractForm> =>
  Option.map(textOf(fields["form"]), (form) => ({ form, tags: stringsOf(fields["tags"]) }));

const translationOf = (fields: Schema.JsonObject): Option.Option<WiktextractTranslation> =>
  Option.map(textOf(fields["word"]), (word) => ({
    word,
    lang: textOf(fields["lang"]),
    code: textOf(fields["code"] ?? fields["lang_code"]),
    sense: textOf(fields["sense"], MAX_TEXT_LENGTH),
    roman: textOf(fields["roman"]),
    tags: stringsOf(fields["tags"]),
  }));

/**
 * Decodes one parsed Wiktextract JSON object into a typed
 * {@link WiktextractEntry}. Returns `None` when the value is not an object
 * or has no `word`. Pure and total: it never throws on any JSON value.
 */
export function decodeWiktextractEntry(raw: Schema.Json): Option.Option<WiktextractEntry> {
  if (!isJsonObject(raw)) return Option.none();
  return Option.map(textOf(raw["word"]), (word) => {
    const related = (key: string) => objectsOf(relatedOf, raw[key]);
    const etymologyNumber = raw["etymology_number"];
    return {
      word,
      lang: textOf(raw["lang"]),
      langCode: textOf(raw["lang_code"]),
      pos: textOf(raw["pos"]),
      etymologyNumber:
        Predicate.isNumber(etymologyNumber) &&
        Number.isInteger(etymologyNumber) &&
        etymologyNumber > 0
          ? Option.some(etymologyNumber)
          : Option.none(),
      etymologyText: textOf(raw["etymology_text"], MAX_TEXT_LENGTH),
      etymologyTemplates: objectsOf(templateOf, raw["etymology_templates"]),
      senses: objectsOf(senseOf, raw["senses"]),
      sounds: objectsOf(soundOf, raw["sounds"]),
      forms: objectsOf(formOf, raw["forms"]),
      synonyms: related("synonyms"),
      antonyms: related("antonyms"),
      hypernyms: related("hypernyms"),
      hyponyms: related("hyponyms"),
      derived: related("derived"),
      related: related("related"),
      coordinateTerms: related("coordinate_terms"),
      translations: objectsOf(translationOf, raw["translations"]),
    };
  });
}

// ── Lines and streams ────────────────────────────────────────────────────

const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

const boundRaw = (text: string): string =>
  text.length > MAX_RAW_LENGTH ? text.slice(0, MAX_RAW_LENGTH) : text;

/**
 * Decodes one line of Wiktextract JSONL into a {@link WiktextractRecord}, or
 * `None` for a blank line. A line that is not JSON is a
 * {@link DumpLineError} with reason `dumps/invalid-json`, and JSON that is
 * not an entry (no `word`) one with reason `dumps/not-an-entity`.
 */
export function decodeWiktextractLine(
  line: string,
  lineNumber: number,
): Option.Option<WiktextractRecord> {
  const body = line.trim();
  if (String.isEmpty(body)) return Option.none();
  const parsed = parseJson(body);
  if (Option.isNone(parsed)) {
    return Option.some({
      _tag: "error",
      line: lineNumber,
      reason: "dumps/invalid-json",
      raw: boundRaw(body),
    });
  }
  return Option.some(
    Option.match(decodeWiktextractEntry(parsed.value), {
      onNone: (): WiktextractRecord => ({
        _tag: "error",
        line: lineNumber,
        reason: "dumps/not-an-entity",
        raw: boundRaw(body),
      }),
      onSome: (entry): WiktextractRecord => ({ _tag: "wiktextract", line: lineNumber, entry }),
    }),
  );
}

/**
 * Turns a Wiktextract JSONL byte stream (a kaikki.org download, decompressed
 * if need be) into a constant-memory stream of {@link WiktextractRecord}s,
 * one per non-blank line, numbered from 1.
 */
export const wiktextractRecords = <E, R>(
  bytes: Stream.Stream<Uint8Array, E, R>,
): Stream.Stream<WiktextractRecord, E, R> =>
  bytes.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapAccum(
      () => 0,
      (count, line) => {
        const lineNumber = count + 1;
        return [lineNumber, Option.toArray(decodeWiktextractLine(line, lineNumber))];
      },
    ),
  );

/** Projects a {@link WiktextractRecord} stream down to its entries, dropping per-line errors. */
export const onlyWiktextractEntries = <E, R>(
  records: Stream.Stream<WiktextractRecord, E, R>,
): Stream.Stream<WiktextractEntry, E, R> =>
  records.pipe(
    Stream.filter((record): record is WiktextractHit => Predicate.isTagged(record, "wiktextract")),
    Stream.map((hit) => hit.entry),
  );
