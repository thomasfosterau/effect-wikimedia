import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  InvalidRequest,
  normaliseWikimediaHost,
  type RetryOptions,
  type WikimediaError,
  WikimediaClient,
} from "../core/index.ts";
import { actionRequest } from "./internal.ts";
import { normaliseRedirectAliases, siteinfoMagicWordFields } from "./magic-words.ts";
import { normaliseHiddenLinkPrefixes, siteinfoLinkFields } from "./prefixes.ts";

/**
 * Lenient schema for the
 * `action=query&meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap|magicwords`
 * response envelope: the decode step {@link getSiteTextConfig} runs before
 * {@link normaliseSiteTextConfig}. Its `query` holds the fields of both
 * {@link SiteinfoResponse} and {@link MagicWordsResponse}, with the same
 * leniency.
 */
export const SiteTextConfigResponse = Schema.Struct({
  /** The query result; absent on an error response. */
  query: Schema.optional(Schema.Struct({ ...siteinfoLinkFields, ...siteinfoMagicWordFields })),
});
export type SiteTextConfigResponse = typeof SiteTextConfigResponse.Type;

/**
 * A wiki's settings for reading its wikitext as text: the two values the
 * `Wikitext` queries take per wiki, from one siteinfo request.
 */
export interface SiteTextConfig {
  /**
   * The link prefixes whose wikilinks render outside the prose, as
   * {@link getHiddenLinkPrefixes} returns them, for
   * {@link Wikitext.StripToTextOptions.hiddenLinkPrefixes}.
   */
  readonly hiddenLinkPrefixes: readonly string[];
  /**
   * The spellings of the redirect magic word, as {@link getRedirectAliases}
   * returns them, for {@link Wikitext.RedirectTargetOptions.aliases}.
   */
  readonly redirectAliases: readonly string[];
}

/**
 * Normalises a `SiteTextConfigResponse` to both values:
 * {@link normaliseHiddenLinkPrefixes} and {@link normaliseRedirectAliases}
 * of the same response.
 */
export function normaliseSiteTextConfig(response: SiteTextConfigResponse): SiteTextConfig {
  return {
    hiddenLinkPrefixes: normaliseHiddenLinkPrefixes(response),
    redirectAliases: normaliseRedirectAliases(response),
  };
}

/**
 * Fetches both of a wiki's text settings, its hidden link prefixes and its
 * redirect spellings, in one Action API request
 * (`meta=siteinfo&siprop=namespaces|namespacealiases|interwikimap|magicwords`),
 * where {@link getHiddenLinkPrefixes} and {@link getRedirectAliases} make one
 * each:
 *
 * ```ts
 * const { hiddenLinkPrefixes, redirectAliases } = yield* Action.getSiteTextConfig("de.wikipedia.org");
 * Wikitext.stripToText(doc, { hiddenLinkPrefixes });
 * Wikitext.redirectTarget(doc, { aliases: redirectAliases });
 * ```
 *
 * A wiki's settings change rarely, so fetch them once per wiki and reuse
 * them, or use {@link SiteTextConfigCache}. Fails as {@link getHiddenLinkPrefixes} does.
 */
export const getSiteTextConfig = Effect.fn("Action.getSiteTextConfig")(function* (
  host: string,
  retry?: RetryOptions,
) {
  const client = yield* WikimediaClient;
  const response = yield* client.getJson(
    actionRequest(host, "query", {
      meta: "siteinfo",
      siprop: "namespaces|namespacealiases|interwikimap|magicwords",
    }),
    SiteTextConfigResponse,
    retry,
  );

  return normaliseSiteTextConfig(response);
});

/**
 * Per-wiki text settings, fetched once per wiki and shared: one
 * {@link getSiteTextConfig} request per host, reused until it expires.
 * Concurrent lookups for the same host share one request, and a failed
 * lookup is not kept, so the next call tries again. Build it with
 * {@link siteTextConfigCacheLayer}:
 *
 * ```ts
 * const program = Effect.gen(function* () {
 *   const settings = yield* Action.SiteTextConfigCache;
 *   const hiddenLinkPrefixes = yield* settings.getHiddenLinkPrefixes("de.wikipedia.org");
 *   const aliases = yield* settings.getRedirectAliases("de.wikipedia.org"); // no second request
 * }).pipe(
 *   Effect.provide(Action.siteTextConfigCacheLayer().pipe(Layer.provideMerge(Core.wikimediaLayer))),
 * );
 * ```
 *
 * Hosts are cached by their normalised form, so `DE.wikipedia.org` and
 * `de.wikipedia.org` share an entry. Each method fails as
 * {@link getSiteTextConfig} does.
 */
export class SiteTextConfigCache extends Context.Service<
  SiteTextConfigCache,
  {
    /** Both of `host`'s text settings, as {@link getSiteTextConfig} returns them. */
    readonly getSiteTextConfig: (host: string) => Effect.Effect<SiteTextConfig, WikimediaError>;
    /** `host`'s hidden link prefixes, as {@link getHiddenLinkPrefixes} returns them. */
    readonly getHiddenLinkPrefixes: (
      host: string,
    ) => Effect.Effect<readonly string[], WikimediaError>;
    /** `host`'s redirect spellings, as {@link getRedirectAliases} returns them. */
    readonly getRedirectAliases: (host: string) => Effect.Effect<readonly string[], WikimediaError>;
  }
>()("effect-wikimedia/Action/SiteTextConfigCache") {}

/** How long {@link SiteTextConfigCache} keeps a wiki's settings by default. */
export const DEFAULT_SITE_TEXT_CONFIG_TTL: Duration.Input = "6 hours";

/** How many wikis {@link SiteTextConfigCache} keeps by default. */
export const DEFAULT_SITE_TEXT_CONFIG_CAPACITY = 1000;

/** Options for {@link siteTextConfigCacheLayer}. */
export interface SiteTextConfigCacheOptions {
  /** How long a wiki's settings are kept; {@link DEFAULT_SITE_TEXT_CONFIG_TTL} by default. */
  readonly timeToLive?: Duration.Input;
  /**
   * How many wikis are kept, the least recently used dropped first;
   * {@link DEFAULT_SITE_TEXT_CONFIG_CAPACITY} by default.
   */
  readonly capacity?: number;
  /** The retry policy for each lookup; the {@link Core.RetryPolicy} in context by default. */
  readonly retry?: RetryOptions;
}

/**
 * Makes a {@link SiteTextConfigCache} over the {@link WikimediaClient} in
 * context, with a cache of its own. Most programs provide
 * {@link siteTextConfigCacheLayer} instead.
 */
export const makeSiteTextConfigCache = Effect.fnUntraced(function* (
  options: SiteTextConfigCacheOptions = {},
) {
  const timeToLive = options.timeToLive ?? DEFAULT_SITE_TEXT_CONFIG_TTL;
  const cache = yield* Cache.makeWith((host: string) => getSiteTextConfig(host, options.retry), {
    capacity: options.capacity ?? DEFAULT_SITE_TEXT_CONFIG_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? timeToLive : 0),
  });

  const lookup = (host: string): Effect.Effect<SiteTextConfig, WikimediaError> =>
    Option.match(normaliseWikimediaHost(host), {
      onNone: () => Effect.fail(new InvalidRequest({ kind: "host", value: host })),
      onSome: (key) => Cache.get(cache, key),
    });
  return SiteTextConfigCache.of({
    getSiteTextConfig: lookup,
    getHiddenLinkPrefixes: (host) =>
      Effect.map(lookup(host), (config) => config.hiddenLinkPrefixes),
    getRedirectAliases: (host) => Effect.map(lookup(host), (config) => config.redirectAliases),
  });
});

/**
 * Provides a {@link SiteTextConfigCache} over the {@link WikimediaClient} in
 * context. Each build of the layer has its own cache, so build it once (as
 * `Effect.provide` at the program's entry point does) to share the cache.
 */
export const siteTextConfigCacheLayer = (
  options: SiteTextConfigCacheOptions = {},
): Layer.Layer<SiteTextConfigCache, never, WikimediaClient> =>
  Layer.effect(SiteTextConfigCache)(makeSiteTextConfigCache(options));
