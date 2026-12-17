/**
 * The **Wikidata** surface: a fully typed Wikidata item / claim model plus
 * the `wbgetentities` (batched entity fetch) and `wbsearchentities` (label
 * search) endpoints of the Wikibase Action API (`/w/api.php`).
 *
 * Requests are anonymous: `Core` sends every `/w/api.php` request with
 * `origin=*`, so a browser page on another origin can read the response,
 * and MediaWiki then ignores any session cookies or `Authorization` header
 * (see {@link Core.WikimediaRequest}).
 *
 * Rather than narrowing only the handful of fields reconciliation needs,
 * this module exposes the honest thing: a
 * discriminated `DataValue` union covering every Wikibase datavalue kind
 * (`wikibase-entityid`, `time`, `globecoordinate`, `quantity`,
 * `monolingualtext`, `string`, `external-id`), branded `Q`/`P`/`L` ids,
 * per-language label / description / alias maps, sitelinks, and statements
 * with rank, qualifiers, and references.
 *
 * **Lenient at the wire, honest in the type.** The Schema layer is
 * deliberately `Unknown`-heavy (every field optional, values left `Unknown`
 * where their shape varies) so a partial, malformed, or *future* payload
 * decodes rather than throwing; the pure normalisers next to each schema
 * then build the typed model. A datavalue whose `type` this module does not
 * recognise — a datatype Wikibase adds after this code ships — degrades to a
 * typed {@link UnknownValue} member carrying the raw payload, **never** a
 * decode failure. The type model is the part that is allowed to be strict.
 *
 * Imports only {@link Core} — never `Action`, `Rest`, or `Commons` — so
 * a consumer that imports only `Wikidata` from the package barrel never
 * pulls those modules' code into a bundle.
 *
 * @copyright Thomas Foster
 * @module
 */

export {
  type EntityId,
  type EntityValueId,
  FormId,
  ItemId,
  LexemeId,
  parseEntityId,
  parseEntityValueId,
  parseFormId,
  parseItemId,
  parseLexemeId,
  parsePropertyId,
  parseSenseId,
  PropertyId,
  SenseId,
} from "./ids.ts";
export {
  type DataValue,
  type ExternalIdValue,
  type GlobeCoordinateValue,
  type LanguageMap,
  type LexemeForm,
  type LexemeSense,
  MAX_IDS_PER_REQUEST,
  MAX_LIST_ENTRIES,
  MAX_SITELINKS,
  type MonolingualTextValue,
  type NoValueSnak,
  type QuantityValue,
  type Reference,
  type Sitelink,
  type Snak,
  type SomeValueSnak,
  type Statement,
  type StatementRank,
  type StringValue,
  type TimeValue,
  type UnknownValue,
  type ValueSnak,
  type WikibaseEntityIdValue,
  type WikidataItem,
  type WikidataLexeme,
} from "./model.ts";
export {
  decodeEntity,
  decodeLexeme,
  normaliseDataValue,
  normaliseEntities,
  normaliseItem,
  normaliseLexeme,
  normaliseLexemes,
  normaliseSnak,
  normaliseStatement,
  WbGetEntitiesResponse,
} from "./decode.ts";
export {
  Backend,
  getEntities,
  type GetEntitiesOptions,
  getEntity,
  getLexemes,
  layerAction,
  layerRest,
  MAX_SEARCH_RESULTS,
  normaliseSearch,
  searchEntities,
  type SearchEntitiesOptions,
  type SearchHit,
  WbSearchResponse,
} from "./client.ts";
