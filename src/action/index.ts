/**
 * The **Action** surface: MediaWiki's `action=query` / `action=parse`
 * endpoints (`/w/api.php`) — page wikitext, page metadata, search, the
 * `parse` endpoint's typed sections / links / categories / templates, and a
 * wiki's hidden link prefixes for {@link Wikitext.stripToText}.
 *
 * Requests are anonymous: `Core` sends every `/w/api.php` request with
 * `origin=*`, so a browser page on another origin can read the response,
 * and MediaWiki then ignores any session cookies or `Authorization` header
 * (see {@link Core.WikimediaRequest}).
 *
 * Imports only {@link Core} — never `Rest` or `Commons` — so a consumer
 * that imports only `Action` from the package barrel never pulls those
 * modules' code into a bundle.
 *
 * Untrusted-response discipline: every schema below is
 * deliberately lenient (fields optional, values left `Unknown` where their
 * shape varies) so a partial or unexpected payload decodes rather than
 * throwing; the normalisers next to each schema then extract, trim and
 * length-cap only the fields this module trusts. A hostile or malformed
 * response can at worst yield fewer / no results, never an injection into a
 * request.
 * Two result fields are HTML as the wiki sent it, trimmed and length-capped
 * but not sanitised: {@link SearchResult.snippet} and
 * {@link ParsedSection.title}. Escape or sanitise them before putting them
 * into a page.
 *
 * The five `*Response` schemas are those raw wire shapes, the decode step
 * before each `normalise*` function. Read the typed results the normalisers
 * build ({@link WikitextResult}, {@link PageMetadata},
 * {@link SearchResult}, {@link ParsedPage}, the prefix list
 * {@link normaliseHiddenLinkPrefixes} returns), not the raw fields.
 *
 * @copyright Thomas Foster
 * @module
 */

export {
  getWikitext,
  normaliseWikitext,
  WikitextResponse,
  type WikitextResult,
} from "./wikitext.ts";
export {
  getPageMetadata,
  normalisePageMetadata,
  type PageMetadata,
  PageMetadataResponse,
} from "./metadata.ts";
export { ArticleResponse } from "./article.ts";
export {
  getLeadExtract,
  getWikibaseItem,
  type LeadExtract,
  MAX_EXTRACT_LENGTH,
  normaliseLeadExtract,
  normaliseWikibaseItem,
  type WikibaseItemLink,
} from "./batched.ts";
export {
  MAX_SEARCH_RESULTS,
  normaliseSearch,
  search,
  type SearchOptions,
  SearchResponse,
  type SearchResult,
} from "./search.ts";
export {
  MAX_PARSE_ENTRIES,
  normaliseParse,
  type ParsedPage,
  type ParsedSection,
  parsePage,
  ParseResponse,
} from "./parse.ts";
export {
  getHiddenLinkPrefixes,
  MAX_HIDDEN_LINK_PREFIXES,
  normaliseHiddenLinkPrefixes,
  SiteinfoResponse,
} from "./prefixes.ts";
export {
  getRedirectAliases,
  MagicWordsResponse,
  MAX_REDIRECT_ALIASES,
  normaliseRedirectAliases,
} from "./magic-words.ts";
export {
  DEFAULT_SITE_TEXT_CONFIG_CAPACITY,
  DEFAULT_SITE_TEXT_CONFIG_TTL,
  getSiteTextConfig,
  makeSiteTextConfigCache,
  normaliseSiteTextConfig,
  type SiteTextConfig,
  SiteTextConfigCache,
  siteTextConfigCacheLayer,
  type SiteTextConfigCacheOptions,
  SiteTextConfigResponse,
} from "./text-settings.ts";
export {
  allPages,
  type AllPagesOptions,
  backlinks,
  type BacklinksOptions,
  categoryMembers,
  type CategoryMembersOptions,
  type Continue,
  DEFAULT_MAX_QUERY_REQUESTS,
  type ListedPage,
  query,
  queryOnce,
  type Namespaces,
  type QueryOptions,
  type QueryPage,
  type QueryParams,
  type RecentChange,
  recentChanges,
  type RecentChangesOptions,
  type Revision,
  revisions,
  type RevisionsOptions,
} from "./query.ts";
