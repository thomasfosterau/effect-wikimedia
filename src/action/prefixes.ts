import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { lenientField, type RetryOptions, sanitiseText, WikimediaClient } from "../core/index.ts";
import { actionRequest } from "./internal.ts";

const SiteNamespace = Schema.Struct({
  /** The namespace number (6 is File, 14 is Category). */
  id: lenientField(Schema.Int),
  /** The namespace's canonical (English) name. */
  canonical: lenientField(Schema.String),
  /** The namespace's localised name (`formatversion=1` writes it under `*`). */
  "*": lenientField(Schema.String),
});

const SiteNamespaceAlias = Schema.Struct({
  /** The number of the namespace the alias names. */
  id: lenientField(Schema.Int),
  /** The alias (`formatversion=1` writes it under `*`). */
  "*": lenientField(Schema.String),
});

const SiteInterwiki = Schema.Struct({
  /** The interwiki prefix, such as `fr` or `wikt`. */
  prefix: lenientField(Schema.String),
  /** The language's name; present only when the prefix is a language code. */
  language: Schema.optional(Schema.Unknown),
  /** Present when the prefix is one of `$wgExtraInterlanguageLinkPrefixes`. */
  extralanglink: Schema.optional(Schema.Unknown),
  /** Present when the prefix names this wiki itself, so a link through it is a local link. */
  localinterwiki: Schema.optional(Schema.Unknown),
});

/** The `query` fields `siprop=namespaces|namespacealiases|interwikimap` returns. */
export const siteinfoLinkFields = {
  /** The wiki's namespaces, keyed by namespace number. */
  namespaces: Schema.optional(Schema.Record(Schema.String, SiteNamespace)),
  /** The wiki's namespace aliases, such as `Image` for File. */
  namespacealiases: Schema.optional(Schema.Array(SiteNamespaceAlias)),
  /** The wiki's interwiki prefixes. */
  interwikimap: Schema.optional(Schema.Array(SiteInterwiki)),
};

/**
 * Lenient schema for the
 * `action=query&meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap`
 * response envelope: the decode step {@link getHiddenLinkPrefixes} runs before
 * {@link normaliseHiddenLinkPrefixes}. Every field is optional and every leaf
 * `Unknown`, so a partial or extended response decodes, but a container of the
 * wrong kind (such as an alias list that is not an array) fails the decode,
 * which {@link getHiddenLinkPrefixes} reports as a `RequestFailed`.
 */
export const SiteinfoResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(Schema.Struct(siteinfoLinkFields)),
});
export type SiteinfoResponse = typeof SiteinfoResponse.Type;

/** Cap on how many prefixes {@link normaliseHiddenLinkPrefixes} keeps. */
export const MAX_HIDDEN_LINK_PREFIXES = 2000;

/** Whether `id` is the File (6) or Category (14) namespace, whose links render outside the prose. */
const isHiddenLinkNamespace = (id?: number): boolean => id === 6 || id === 14;

/** A prefix from the response, or `None` when it is not a usable namespace or interwiki name. */
function linkPrefix(value?: string): Option.Option<string> {
  return Option.filter(
    sanitiseText(value),
    (prefix) => prefix.length <= 255 && !/[:|[\]{}#<>]/.test(prefix),
  );
}

/** Whether an interwiki entry is an interlanguage prefix other than this wiki's own. */
function isInterlanguage(iw: SiteinfoInterwiki): boolean {
  return (
    (iw.language !== undefined || iw.extralanglink !== undefined) && iw.localinterwiki === undefined
  );
}

type SiteinfoInterwiki = typeof SiteInterwiki.Type;

/**
 * Normalises a `SiteinfoResponse` to the link prefixes whose wikilinks render
 * outside the prose: the File and Category namespaces' canonical and
 * localised names and their aliases, then the interlanguage prefixes (an
 * interwiki prefix that is a language code or an extra interlanguage prefix,
 * less one naming this wiki itself). Deduplicated, in response order, and
 * capped at {@link MAX_HIDDEN_LINK_PREFIXES}; a value that is not a string,
 * is empty, or holds a character a title prefix cannot is dropped.
 */
export function normaliseHiddenLinkPrefixes(response: SiteinfoResponse): readonly string[] {
  const query = response.query;
  const namespaces = Record.values(query?.namespaces ?? {}).filter((ns) =>
    isHiddenLinkNamespace(ns.id),
  );
  const aliases = (query?.namespacealiases ?? []).filter((alias) =>
    isHiddenLinkNamespace(alias.id),
  );
  const candidates = [
    ...namespaces.flatMap((ns) => [ns.canonical, ns["*"]]),
    ...aliases.map((alias) => alias["*"]),
    ...(query?.interwikimap ?? []).filter(isInterlanguage).map((iw) => iw.prefix),
  ];
  return Array.take(
    Array.dedupe(Array.getSomes(Array.map(candidates, linkPrefix))),
    MAX_HIDDEN_LINK_PREFIXES,
  );
}

/**
 * Fetches the link prefixes whose wikilinks render outside the prose on
 * `host` (its File and Category namespace names and aliases, and its
 * interlanguage prefixes) from the Action API's
 * `meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap`, for
 * {@link Wikitext.StripToTextOptions.hiddenLinkPrefixes}:
 *
 * ```ts
 * const hiddenLinkPrefixes = yield* Action.getHiddenLinkPrefixes("de.wikipedia.org");
 * Wikitext.stripToText(doc, { hiddenLinkPrefixes });
 * ```
 *
 * A wiki's set changes rarely, so fetch it once per wiki and reuse it, or
 * use {@link SiteTextConfigCache}, which does that for you.
 * Fails with {@link Core.InvalidRequest}, before any request is sent, for an
 * invalid host; {@link Core.RateLimited} for a `429` / `503` or a `maxlag` /
 * `ratelimited` error once `retry` (default {@link Core.RetryPolicy}) is
 * exhausted; and {@link Core.RequestFailed} for any other non-2xx status, a
 * transport error, any other API error code ({@link Core.ApiErrorFailure})
 * or a response that does not decode.
 */
export const getHiddenLinkPrefixes = Effect.fn("Action.getHiddenLinkPrefixes")(function* (
  host: string,
  retry?: RetryOptions,
) {
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", {
      meta: "siteinfo",
      siprop: "namespaces|namespacealiases|interwikimap",
    }),
    SiteinfoResponse,
    retry,
  );

  return normaliseHiddenLinkPrefixes(response);
});
