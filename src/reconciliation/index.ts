/**
 * The opinionated reconciliation layer over `Action` and `Wikidata`: resolve a
 * label, an external identifier or a wiki article to Wikidata items (Match),
 * find which of a caller's classes an item belongs to (Classify), then pull
 * facts, terms and statements for a confirmed QID (Enrich).
 *
 * Its lookups are anonymous: they go through the Action API, which `Core`
 * calls with `origin=*`, so MediaWiki ignores any session cookies or
 * `Authorization` header (see {@link Core.WikimediaRequest}).
 *
 * @module
 */

export * from "./candidate.ts";
export * from "./lookup.ts";
export * from "./normalise.ts";
