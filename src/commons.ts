/**
 * The **Commons** surface: Wikimedia Commons file info, structured data
 * (MediaInfo captions and statements) and stable `Special:FilePath` URL
 * construction.
 *
 * `getFileInfo` requests are anonymous: `Core` sends every `/w/api.php` request with
 * `origin=*`, so a browser page on another origin can read the response,
 * and MediaWiki then ignores any session cookies or `Authorization` header
 * (see {@link Core.WikimediaRequest}).
 *
 * Imports only {@link Core}, and Wikidata's pure statement readers for
 * structured data — never `Action` or `Rest` — so a consumer that imports
 * only `Commons` from the package barrel never pulls those modules' code
 * into a bundle.
 *
 * @copyright Thomas Foster
 * @module
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as String from "effect/String";
import * as Schema from "effect/Schema";
import {
  lenient,
  lenientField,
  normaliseTitle,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
  type WikimediaError,
} from "./core/index.ts";
import {
  WbGetEntitiesResponse,
  isJsonObject,
  normaliseClaims,
  normaliseTermMap,
  stringOf,
} from "./wikidata/decode.ts";
import { MAX_IDS_PER_REQUEST, type LanguageMap, type Statement } from "./wikidata/model.ts";

// ── FilePath URL construction ───────────────────────────────────────────

/** Cap on a thumbnail width request, defensive against an absurd caller value. */
export const MAX_THUMBNAIL_WIDTH = 10_000;

/** Options for {@link filePathUrl}. */
export interface FilePathOptions {
  /** Request a thumbnail of this pixel width instead of the full-size original. */
  readonly width?: number;
}

/**
 * Builds a Commons file's stable `Special:FilePath` URL. `filename` is the
 * bare filename (with or without a leading `File:` prefix — either is
 * accepted and normalised away) and is validated by {@link normaliseTitle}
 * before being percent-encoded into the fixed `commons.wikimedia.org` host,
 * so a hostile filename can never redirect the URL elsewhere. Returns
 * `None` for unusable input, matching `Reconciliation.normaliseCommonsImage`,
 * including a lone UTF-16 surrogate (which would make `encodeURIComponent`
 * throw) and a relative-path filename such as `..` (checked after the
 * `File:` prefix is removed) that would otherwise resolve to another path.
 *
 * `Special:FilePath` redirects to the actual media URL, and — given
 * `?width=`, an integer bounded by {@link MAX_THUMBNAIL_WIDTH} — to a
 * generated thumbnail instead of the original.
 */
export function filePathUrl(filename: string, options?: FilePathOptions): Option.Option<string> {
  return Option.flatMap(normaliseTitle(filename.replace(/^File:/i, "")), (title) => {
    const url = new URL(
      `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(title)}`,
    );
    if (options?.width !== undefined) {
      if (
        !Number.isInteger(options.width) ||
        options.width <= 0 ||
        options.width > MAX_THUMBNAIL_WIDTH
      ) {
        return Option.none();
      }
      url.searchParams.set("width", globalThis.String(options.width));
    }
    return Option.some(url.toString());
  });
}

// ── File info (Action API imageinfo) ────────────────────────────────────

/** Lenient schema for one `imageinfo` entry. */
const ImageInfoEntry = Schema.Struct({
  /** The file's direct URL, which {@link FileInfo.url} re-validates. */
  url: lenientField(Schema.String),
  /** The file description page's URL, which {@link FileInfo.descriptionUrl} re-validates. */
  descriptionurl: lenientField(Schema.String),
  /** The width in pixels. */
  width: lenientField(Schema.Int),
  /** The height in pixels. */
  height: lenientField(Schema.Int),
  /** The MIME type. */
  mime: lenientField(Schema.String),
  /** The size in bytes. */
  size: lenientField(Schema.Int),
  /** The file page's metadata, narrowed to {@link EXTMETADATA_FIELDS}. */
  extmetadata: lenientField(
    Schema.Record(Schema.String, lenient(Schema.Struct({ value: lenientField(Schema.String) }))),
  ),
});
type ImageInfoEntry = typeof ImageInfoEntry.Type;

/** The `extmetadata` fields {@link getFileInfo} asks for, which feed {@link FileLicence}. */
const EXTMETADATA_FIELDS = [
  "LicenseShortName",
  "LicenseUrl",
  "UsageTerms",
  "Artist",
  "Credit",
  "AttributionRequired",
] as const;

/** Lenient schema for one `query.pages[*]` entry carrying `imageinfo`. */
const FileInfoPage = Schema.Struct({
  title: lenientField(Schema.String),
  missing: Schema.optional(Schema.Unknown),
  imageinfo: Schema.optional(Schema.Array(ImageInfoEntry)),
});
type FileInfoPage = typeof FileInfoPage.Type;

/** Lenient schema for the `action=query&prop=imageinfo` response envelope. */
const FileInfoResponse = Schema.Struct({
  query: Schema.optional(
    Schema.Struct({
      pages: Schema.optional(Schema.Record(Schema.String, FileInfoPage)),
    }),
  ),
});
type FileInfoResponse = typeof FileInfoResponse.Type;

/** File metadata for a Commons (or other-wiki-local) media file. */
export interface FileInfo {
  /** The canonical `File:`-namespaced title. */
  readonly title: string;
  /** The direct media URL. */
  readonly url: Option.Option<string>;
  /** The `File:` description page URL. */
  readonly descriptionUrl: Option.Option<string>;
  /** Pixel width, when known. */
  readonly width: Option.Option<number>;
  /** Pixel height, when known. */
  readonly height: Option.Option<number>;
  /** The MIME type, e.g. `"image/jpeg"`. */
  readonly mime: Option.Option<string>;
  /** File size in bytes, when known. */
  readonly size: Option.Option<number>;
  /**
   * The licence and attribution from the file page's metadata, when the page
   * names a licence. A reuser must credit the file as `licence` requires.
   */
  readonly licence: Option.Option<FileLicence>;
}

/**
 * A file's licence and the credit it asks for, from the Commons file page's
 * `extmetadata`. The free-text fields are plain text: MediaWiki gives them as
 * HTML, which is reduced to its text.
 */
export interface FileLicence {
  /** The licence's short name, e.g. `"CC BY-SA 4.0"` or `"Public domain"`. */
  readonly shortName: string;
  /** The licence's deed or legal-code URL, when it has one. */
  readonly url: Option.Option<string>;
  /** The longer usage terms, e.g. `"Creative Commons Attribution-Share Alike 4.0"`. */
  readonly usageTerms: Option.Option<string>;
  /** The author, as the file page credits them. */
  readonly artist: Option.Option<string>;
  /** The source or credit line, e.g. `"Own work"`. */
  readonly credit: Option.Option<string>;
  /** Whether the licence requires attribution, when the page says. */
  readonly attributionRequired: Option.Option<boolean>;
}

/** `new URL(value)`, or `None` when it throws on an unparseable URL. */
const parseUrl = Option.liftThrowable((value: string) => new URL(value));

/** Whether `url` is `https:` on one of the hosts Commons media is served from. */
function isMediaUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    url.protocol === "https:" &&
    (host === "upload.wikimedia.org" ||
      host.endsWith(".wikipedia.org") ||
      host.endsWith(".wikimedia.org"))
  );
}

/** A URL string re-validated against a fixed allowed-host set, or `None`. */
function toWikimediaMediaUrl(value?: string): Option.Option<string> {
  const candidate =
    value !== undefined && String.isNonEmpty(value) && value.length <= 2000
      ? parseUrl(value)
      : Option.none();
  return Option.map(Option.filter(candidate, isMediaUrl), (url) => url.toString());
}

/** Upper bound on the HTML of one `extmetadata` value that {@link htmlText} reads. */
const MAX_EXTMETADATA_LENGTH = 16_000;

/** The character references HTML text from `extmetadata` commonly carries. */
const NAMED_REFERENCES = HashMap.make(
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
);

/** The character a numeric reference names, or the reference unchanged when it names none. */
function numericReference(reference: string, digits: string, radix: number): string {
  const code = Number.parseInt(digits, radix);
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
    ? globalThis.String.fromCodePoint(code)
    : reference;
}

/**
 * The text of an `extmetadata` HTML value: tags dropped, character references
 * decoded, whitespace collapsed, then {@link sanitiseText}. Only for display
 * as text; the result is not HTML and must still be escaped when rendered.
 */
function htmlText(value?: string): Option.Option<string> {
  if (value === undefined) return Option.none();
  const text = value
    .slice(0, MAX_EXTMETADATA_LENGTH)
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(\d{1,7});/g, (reference, digits: string) =>
      numericReference(reference, digits, 10),
    )
    .replace(/&#x([\da-f]{1,6});/gi, (reference, digits: string) =>
      numericReference(reference, digits, 16),
    )
    .replace(/&([a-z]+);/gi, (reference, name: string) =>
      Option.getOrElse(HashMap.get(NAMED_REFERENCES, name.toLowerCase()), () => reference),
    )
    .replace(/\s+/g, " ");
  return sanitiseText(text);
}

/** An `http:` or `https:` URL string, or `None`. */
function toWebUrl(value?: string): Option.Option<string> {
  const candidate =
    value !== undefined && value.length <= 2000 ? parseUrl(value.trim()) : Option.none();
  return Option.map(
    Option.filter(candidate, (url) => url.protocol === "https:" || url.protocol === "http:"),
    (url) => url.toString(),
  );
}

/** The licence an `imageinfo` entry's `extmetadata` names, or `None` when it names none. */
function toFileLicence(entry: ImageInfoEntry): Option.Option<FileLicence> {
  const metadata = entry.extmetadata ?? {};
  const field = (name: (typeof EXTMETADATA_FIELDS)[number]) =>
    Option.flatMap(Record.get(metadata, name), (item) => htmlText(item.value));
  return Option.map(field("LicenseShortName"), (shortName) => ({
    shortName,
    url: Option.flatMap(Record.get(metadata, "LicenseUrl"), (item) => toWebUrl(item.value)),
    usageTerms: field("UsageTerms"),
    artist: field("Artist"),
    credit: field("Credit"),
    attributionRequired: Option.flatMap(field("AttributionRequired"), (value) =>
      value === "true" ? Option.some(true) : value === "false" ? Option.some(false) : Option.none(),
    ),
  }));
}

/** A `FileInfoPage` carrying a real title that Wikimedia didn't flag as missing. */
function isUsableFilePage(page: FileInfoPage): boolean {
  return page.title !== undefined && page.missing === undefined;
}

function normaliseFileInfo(response: FileInfoResponse, title: string): Option.Option<FileInfo> {
  const page = Record.values(response.query?.pages ?? {}).find(isUsableFilePage);
  if (page === undefined) return Option.none();
  const entry: ImageInfoEntry = page.imageinfo?.[0] ?? {};
  return Option.some({
    title: page.title ?? title,
    url: toWikimediaMediaUrl(entry.url),
    descriptionUrl: toWikimediaMediaUrl(entry.descriptionurl),
    width: toNonNegativeInt(entry.width, 100_000),
    height: toNonNegativeInt(entry.height, 100_000),
    mime: Option.map(Option.fromUndefinedOr(entry.mime), (mime) => mime.slice(0, 100)),
    size: toNonNegativeInt(entry.size, 10_000_000_000),
    licence: toFileLicence(entry),
  });
}

/**
 * Fetches file metadata (direct URL, description-page URL, dimensions,
 * MIME type, size, and licence and attribution) for a Commons (or other-wiki-local) media file, via the
 * Action API's `imageinfo` prop. `filename` accepts a bare filename or a
 * `File:`-prefixed title; `host` is typically `"commons.wikimedia.org"` but
 * any validated Wikimedia host works (files can be local to a wiki).
 * Succeeds with `None` when no such file exists upstream. Fails with
 * `InvalidRequest`, before any request is sent, for an invalid host or a
 * filename `normaliseTitle` rejects once the `File:` prefix is removed
 * (including a lone UTF-16 surrogate and the relative-path forms `.` and
 * `..`).
 */
export const getFileInfo = Effect.fn("Commons.getFileInfo")(function* (
  host: string,
  filename: string,
  retry?: RetryOptions,
) {
  const title = yield* requireTitle(filename.replace(/^File:/i, ""), "filename");
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    {
      host,
      path: "/w/api.php",
      params: {
        action: "query",
        titles: `File:${title}`,
        prop: "imageinfo",
        iiprop: "url|size|mime|extmetadata",
        iiextmetadatafilter: EXTMETADATA_FIELDS.join("|"),
        format: "json",
      },
    },
    FileInfoResponse,
    retry,
  );

  return normaliseFileInfo(response, title);
});

// ── Structured data (MediaInfo entities) ────────────────────────────────

/** The host every structured-data request goes to: MediaInfo lives only on Commons. */
const COMMONS_HOST = "commons.wikimedia.org";

/** A Commons **MediaInfo** id: `M` and the file page's id (`M64170530`). */
export const MediaInfoId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^M[1-9]\d{0,18}$/)),
  Schema.brand("Commons/MediaInfoId"),
);
export type MediaInfoId = typeof MediaInfoId.Type;

/**
 * A file's structured data on Commons: its multilingual captions and its
 * statements ("depicts", "creator", …), read with the same lenient readers as
 * `Wikidata.getEntities`.
 */
export interface MediaInfo {
  /** The MediaInfo entity's id, `M` and the file page's id. */
  readonly id: MediaInfoId;
  /** The caption in each language, keyed by language code. Empty when the file has none. */
  readonly captions: LanguageMap;
  /**
   * Statements keyed by property id (`"P180"` for depicts), as
   * `Wikidata.WikidataItem.claims` holds them. Empty when the file has none.
   */
  readonly statements: Readonly<Record<string, readonly Statement[]>>;
}

/** Lenient schema for one `query.pages[*]` entry with its page id. */
const PageIdPage = Schema.Struct({
  pageid: lenientField(Schema.Int),
  title: lenientField(Schema.String),
  missing: Schema.optional(Schema.Unknown),
});
type PageIdPage = typeof PageIdPage.Type;

/** Lenient schema for an `action=query&titles=…` response, with its title normalisations. */
const PageIdResponse = Schema.Struct({
  query: Schema.optional(
    Schema.Struct({
      normalized: lenientField(
        Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
      ),
      pages: Schema.optional(Schema.Record(Schema.String, PageIdPage)),
    }),
  ),
});
type PageIdResponse = typeof PageIdResponse.Type;

/** A found page's title and MediaInfo id; `None` for a missing page or one without an id. */
function pageMediaInfoId(page: PageIdPage): Option.Option<readonly [string, MediaInfoId]> {
  if (page.missing !== undefined || page.title === undefined || page.pageid === undefined) {
    return Option.none();
  }
  const title = page.title;
  return Option.map(
    Schema.decodeOption(MediaInfoId)(`M${page.pageid}`),
    (id) => [title, id] as const,
  );
}

/** The titles asked for (before normalisation) to the MediaInfo id of each file that exists. */
function mediaInfoIds(response: PageIdResponse): HashMap.HashMap<string, MediaInfoId> {
  const asked = HashMap.fromIterable(
    Array.map(response.query?.normalized ?? [], ({ from, to }) => [to, from] as const),
  );
  return HashMap.fromIterable(
    Array.map(
      Array.getSomes(Array.map(Record.values(response.query?.pages ?? {}), pageMediaInfoId)),
      ([title, id]) => [Option.getOrElse(HashMap.get(asked, title), () => title), id] as const,
    ),
  );
}

/** One MediaInfo entity, or `None` when it carries no usable id. Missing structured data reads as empty. */
function normaliseMediaInfo(raw: Schema.Json): Option.Option<MediaInfo> {
  if (!isJsonObject(raw) || "missing" in raw) return Option.none();
  return Option.map(
    Option.flatMap(stringOf(raw["id"]), Schema.decodeUnknownOption(MediaInfoId)),
    (id): MediaInfo => ({
      id,
      captions: normaliseTermMap(raw["labels"]),
      statements: normaliseClaims(raw["statements"] ?? raw["claims"]),
    }),
  );
}

/** The `File:` titles of `filenames` (at most {@link MAX_IDS_PER_REQUEST}) to their MediaInfo ids. */
const lookUpMediaInfoIds = (
  client: WikimediaClient["Service"],
  titles: readonly string[],
  retry?: RetryOptions,
) =>
  Effect.map(
    client.getJson(
      {
        host: COMMONS_HOST,
        path: "/w/api.php",
        params: { action: "query", titles: titles.join("|"), format: "json" },
      },
      PageIdResponse,
      retry,
    ),
    mediaInfoIds,
  );

/** The MediaInfo entities for `ids` (at most {@link MAX_IDS_PER_REQUEST}), keyed by id. */
const fetchMediaInfos = (
  client: WikimediaClient["Service"],
  ids: readonly MediaInfoId[],
  retry?: RetryOptions,
) =>
  Effect.map(
    client.getJson(
      {
        host: COMMONS_HOST,
        path: "/w/api.php",
        params: { action: "wbgetentities", ids: ids.join("|"), format: "json" },
      },
      WbGetEntitiesResponse,
      retry,
    ),
    (response) =>
      HashMap.fromIterable(
        Array.flatMap(Record.values(response.entities ?? {}), (raw) =>
          Array.map(Option.toArray(normaliseMediaInfo(raw)), (info) => [info.id, info] as const),
        ),
      ),
  );

/** {@link fetchMediaInfos}, sending nothing when no file was found. */
const fetchMediaInfosOf = (
  client: WikimediaClient["Service"],
  ids: readonly MediaInfoId[],
  retry?: RetryOptions,
): Effect.Effect<HashMap.HashMap<MediaInfoId, MediaInfo>, WikimediaError> =>
  Array.isReadonlyArrayNonEmpty(ids)
    ? fetchMediaInfos(client, ids, retry)
    : Effect.succeed(HashMap.empty());

/**
 * Fetches the structured data (captions and statements) of Commons files,
 * keyed by each filename as given. A filename may be bare or `File:`-prefixed.
 * Each batch of {@link MAX_IDS_PER_REQUEST} files costs two requests: one
 * resolving the files' page ids, and one `wbgetentities` for their MediaInfo
 * entities. A file with no structured data has empty `captions` and
 * `statements`; a file Commons doesn't have is absent from the result. Fails
 * with `InvalidRequest`, before any request is sent, for a filename
 * `normaliseTitle` rejects, and as `getFileInfo` does for a failed request.
 */
export const getStructuredDataMany = Effect.fn("Commons.getStructuredDataMany")(function* (
  filenames: readonly string[],
  retry?: RetryOptions,
) {
  const files = yield* Effect.forEach(
    filenames,
    (filename) =>
      Effect.map(
        requireTitle(filename.replace(/^File:/i, ""), "filename"),
        (title) => ({ filename, title: `File:${title}` }) as const,
      ),
    { concurrency: 1 },
  );
  const client = yield* WikimediaClient;
  const batches = yield* Effect.forEach(
    Array.chunksOf(Array.dedupe(Array.map(files, (file) => file.title)), MAX_IDS_PER_REQUEST),
    (titles) =>
      Effect.flatMap(lookUpMediaInfoIds(client, titles, retry), (ids) =>
        Effect.map(fetchMediaInfosOf(client, [...HashMap.values(ids)], retry), (infos) =>
          Array.flatMap([...ids], ([title, id]) => [
            [title, Option.getOrElse(HashMap.get(infos, id), () => emptyMediaInfo(id))] as const,
          ]),
        ),
      ),
    { concurrency: 1 },
  );

  const byTitle = HashMap.fromIterable(Array.flatten(batches));
  return Record.fromEntries(
    Array.flatMap(files, ({ filename, title }) =>
      Array.map(Option.toArray(HashMap.get(byTitle, title)), (info) => [filename, info] as const),
    ),
  );
});

/** The structured data of a file whose MediaInfo entity Commons didn't send. */
const emptyMediaInfo = (id: MediaInfoId): MediaInfo => ({ id, captions: {}, statements: {} });

/**
 * Fetches one Commons file's structured data: {@link getStructuredDataMany}
 * for a single file. `None` when Commons has no such file.
 */
export const getStructuredData = Effect.fn("Commons.getStructuredData")(function* (
  filename: string,
  retry?: RetryOptions,
) {
  const found = yield* getStructuredDataMany([filename], retry);

  return Record.get(found, filename);
});
