import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as String from "effect/String";
import { InvalidRequest } from "./errors.ts";

/**
 * Hosts allowed verbatim, in addition to the suffix-matched families below:
 * Wikidata's bare and `www` hosts, MediaWiki's own wiki (`www.mediawiki.org`),
 * Wikifunctions (`www.wikifunctions.org`), multilingual Wikisource,
 * which lives on the bare `wikisource.org`, and the bare `wikimedia.org`,
 * which serves the Analytics API (`/api/rest_v1/metrics/`). Each other bare
 * form is listed because it redirects to, or is, a wiki in its own right.
 */
const ALLOWED_HOSTS: HashSet.HashSet<string> = HashSet.make(
  "wikidata.org",
  "www.wikidata.org",
  "mediawiki.org",
  "www.mediawiki.org",
  "wikifunctions.org",
  "www.wikifunctions.org",
  "wikisource.org",
  "wikimedia.org",
);

/**
 * Host suffixes accepted for the per-wiki families: any language edition of
 * Wikipedia (`en.wikipedia.org`, `zh-yue.wikipedia.org`, …), any other
 * Wikimedia project host (`commons.wikimedia.org`, `meta.wikimedia.org`,
 * `species.wikimedia.org`, …), any Wikidata subdomain — notably
 * `query.wikidata.org`, the Wikidata Query Service (WDQS) SPARQL endpoint the
 * `Sparql` module targets — and any language edition of the sister projects
 * that run on their own second-level domain (`en.wiktionary.org`,
 * `de.wikivoyage.org`, `fr.wikisource.org`, …). A closed list of
 * Wikimedia-owned domains: third-party MediaWiki sites (Fandom and the like)
 * stay out, so the SSRF guard still pins every request to Wikimedia.
 */
const ALLOWED_HOST_SUFFIXES: readonly string[] = [
  ".wikipedia.org",
  ".wikimedia.org",
  ".wikidata.org",
  ".wiktionary.org",
  ".wikivoyage.org",
  ".wikisource.org",
  ".wikiquote.org",
  ".wikibooks.org",
  ".wikinews.org",
  ".wikiversity.org",
];

/** Upper bound on a host string before it is even pattern-checked. */
const MAX_HOST_LENGTH = 100;

/**
 * Validates and lower-cases an untrusted wiki host. Only Wikimedia-owned
 * hosts are accepted: a subdomain of `wikipedia.org`, `wikimedia.org`,
 * `wikidata.org` or a sister project's domain (`wiktionary.org`,
 * `wikivoyage.org`, `wikisource.org`, `wikiquote.org`, `wikibooks.org`,
 * `wikinews.org`, `wikiversity.org`), or exactly `wikidata.org`,
 * `www.wikidata.org`, `mediawiki.org`, `www.mediawiki.org`,
 * `wikifunctions.org`, `www.wikifunctions.org`, `wikisource.org` or
 * `wikimedia.org`. This is
 * the SSRF guard: every request this package builds
 * targets `https://<validated host><fixed path>`, so a caller (or a value
 * threaded through from an untrusted source) can never redirect a request
 * to an arbitrary host. Returns `None` for anything else.
 */
export function normaliseWikimediaHost(raw: string): Option.Option<string> {
  if (!Predicate.isString(raw)) return Option.none();
  const cleaned = raw.trim().toLowerCase();
  if (String.isEmpty(cleaned) || cleaned.length > MAX_HOST_LENGTH) return Option.none();
  // Hostnames only: letters, digits, dot, hyphen. Rejects anything that
  // could smuggle a path, port, or credentials into the host position.
  if (!/^[a-z0-9.-]+$/.test(cleaned)) return Option.none();
  const allowed =
    HashSet.has(ALLOWED_HOSTS, cleaned) ||
    Array.some(
      ALLOWED_HOST_SUFFIXES,
      (suffix) => cleaned.endsWith(suffix) && cleaned.length > suffix.length,
    );
  return allowed ? Option.some(cleaned) : Option.none();
}

/** Upper bound on a MediaWiki title / filename before validation. */
export const MAX_TITLE_LENGTH = 512;

/**
 * Whether `title` is one of the relative-path forms MediaWiki's
 * `TitleParser` rejects (`title-invalid-relative`): exactly `.` or `..`, a
 * leading `./` or `../`, a `/./` or `/../` anywhere, or a trailing `/.` or
 * `/..`. `encodeURIComponent` leaves dots alone, so a bare `.` or `..` path
 * segment would otherwise be removed by `new URL`'s dot-segment
 * normalisation and the request would reach a different path.
 */
function isRelativePathTitle(title: string): boolean {
  return (
    title === "." ||
    title === ".." ||
    title.startsWith("./") ||
    title.startsWith("../") ||
    title.includes("/./") ||
    title.includes("/../") ||
    title.endsWith("/.") ||
    title.endsWith("/..")
  );
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Whether `title` from code unit `index` on holds no control character and
 * no surrogate that isn't half of a high-low pair (a lone surrogate makes
 * `encodeURIComponent` throw). One pass over UTF-16 code units rather than
 * `isWellFormed` (ES2024) or a lookbehind regex (a parse-time SyntaxError
 * before Safari 16.4), so the module loads on any runtime the package
 * supports. Recursion depth is bounded by `MAX_TITLE_LENGTH`, which callers
 * check first.
 */
function hasSafeCodeUnits(title: string, index: number): boolean {
  if (index >= title.length) return true;
  const code = title.charCodeAt(index);
  if (code < 0x20 || code === 0x7f || isLowSurrogate(code)) return false;
  if (!isHighSurrogate(code)) return hasSafeCodeUnits(title, index + 1);
  // `charCodeAt` is NaN past the end, which is no low surrogate; a valid
  // pair skips its low half.
  return isLowSurrogate(title.charCodeAt(index + 1)) && hasSafeCodeUnits(title, index + 2);
}

/**
 * Validates and canonicalises an untrusted MediaWiki title (a page title or
 * a `File:`-namespaced filename): trims, collapses internal whitespace to a
 * single underscore (MediaWiki's canonical title form), bounds length, and
 * rejects control characters, a lone UTF-16 surrogate (which makes
 * `encodeURIComponent` throw `URIError`; a valid surrogate pair such as an
 * emoji is kept), the `|`/`#` that could inject an extra query clause or a
 * fragment, the `<`, `>`, `[`, `]`, `{` and `}` that MediaWiki's default
 * `$wgLegalTitleChars` never allows (such a title names no page, so asking
 * would only spend a request), and MediaWiki's relative-path titles (`.`,
 * `..`, a leading `./` or `../`, a `/./` or `/../` anywhere, a trailing `/.`
 * or `/..`), which `new URL` would otherwise resolve into a different path. The result is still placed through `encodeURIComponent` wherever it
 * lands (a query parameter or a REST path segment) — this validation is the
 * belt to that braces. Returns `null` for unusable input.
 *
 * This is a string-level check, not full MediaWiki title parsing: it does
 * not decode `%XX` sequences, reject `~~~` or apply a wiki's own
 * `$wgLegalTitleChars`, and it knows no wiki's namespaces, so it applies the relative-path rule to the whole
 * string where MediaWiki applies it after removing a namespace prefix
 * (MediaWiki rejects `Talk:../x`; this accepts it, and as `:` encodes to
 * `%3A` the path is unchanged). A caller that strips a prefix itself, as
 * `Commons` strips `File:`, passes the stripped title. Titles that merely
 * contain dots (`Mr._Smith`, `A.B`, `...`) stay valid.
 */
export function normaliseTitle(raw: string): Option.Option<string> {
  if (!Predicate.isString(raw)) return Option.none();
  const collapsed = raw.trim().replace(/\s+/g, "_");
  const valid =
    !String.isEmpty(collapsed) &&
    collapsed.length <= MAX_TITLE_LENGTH &&
    hasSafeCodeUnits(collapsed, 0) &&
    !/[|#<>[\]{}]/.test(collapsed) &&
    !isRelativePathTitle(collapsed);
  return valid ? Option.some(collapsed) : Option.none();
}

/**
 * Validates a title/filename and fails {@link InvalidRequest} for anything
 * {@link normaliseTitle} rejects (blank, too long, control characters, a
 * lone UTF-16 surrogate, `|`, `#`, `<`, `>`, `[`, `]`, `{` or `}`, or a relative-path title such as `.` or
 * `..`), before any request is sent — the `yield*`-able form of {@link normaliseTitle} every surface
 * module's request-building functions start with. `kind` names the field in
 * the resulting error (`"title"` for a page title, `"filename"` for a
 * Commons file).
 */
export function requireTitle(value: string, kind = "title"): Effect.Effect<string, InvalidRequest> {
  return Effect.fromOption(normaliseTitle(value), () => new InvalidRequest({ kind, value }));
}

/**
 * Validates a positive integer revision id and fails {@link InvalidRequest}
 * for anything else — the `yield*`-able form the Rest surface's
 * revision-keyed functions start with.
 */
export function requireRevisionId(revisionId: number): Effect.Effect<number, InvalidRequest> {
  if (!Number.isInteger(revisionId) || revisionId <= 0) {
    return Effect.fail(
      new InvalidRequest({ kind: "revisionId", value: globalThis.String(revisionId) }),
    );
  }
  return Effect.succeed(revisionId);
}
