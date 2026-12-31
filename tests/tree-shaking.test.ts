/**
 * Proves the package's module-per-surface tree-shaking boundary: importing one surface namespace from the
 * barrel (`Action`, `Rest`, or `Commons`) must not pull the other two
 * surface modules' code into a bundle.
 *
 * This is a **bundle check**, not an assertion about the source graph:
 * each case runs a real `esbuild` bundle (tree-shaking + `sideEffects:
 * false` enabled, the dependencies marked external so the check isolates
 * this package's own module boundaries) over an entry that imports and uses
 * exactly one surface namespace, then inspects the emitted code for each
 * surface's `Effect.fn` span-name markers (`"Action.getWikitext"`,
 * `"Rest.getPageMetadata"`, `"Commons.getFileInfo"`, `"Wikidata.getEntities"`,
 * `"Sparql.query"`, …) — string literals unique to each module's source, so
 * their presence/absence in the output is a direct, unambiguous read of what
 * got bundled.
 *
 * @module tests/tree-shaking
 */

import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect } from "vite-plus/test";
import { build } from "esbuild";
import { expectDefined } from "./helpers/narrow.ts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Span-name markers unique to each surface module's `Effect.fn` calls. */
const MARKERS = {
  action: ["Action.getWikitext", "Action.getPageMetadata", "Action.search", "Action.parsePage"],
  rest: [
    "Rest.getPageMetadata",
    "Rest.getRevisionMetadata",
    "Rest.getParsedHtml",
    "Rest.getRevisionHtml",
  ],
  commons: ["Commons.getFileInfo"],
  analytics: ["Analytics.pageviewsPerArticle", "Analytics.editsPerPage", "Analytics.uniqueDevices"],
  enterprise: ["Enterprise.article", "Enterprise.snapshot", "api.enterprise.wikimedia.com"],
  wikidata: ["Wikidata.getEntities", "Wikidata.searchEntities"],
  sparql: ["Sparql.query"],
  edit: ["Edit.page", "Edit.entity", "Edit.csrfToken"],
  // EventStreams has no `Effect.fn`: its metric name and host are its own.
  eventStreams: ["wikimedia_eventstreams_skipped", "stream.wikimedia.org"],
  // Literals unique to the Dumps modules, on the referenced pipeline paths —
  // one per sub-module (entities / xml / sources). Their presence proves the
  // Dumps surface bundled; their absence proves it did not.
  dumps: ["dumps/not-an-entity", "dumps/malformed-revision", "dumps/source-read-failed"],
  reconciliation: [
    "WikidataLookup.searchByLabel",
    "WikidataLookup.searchByIdentifier",
    "WikidataLookup.enrich",
  ],
  // Wikitext has no `Effect.fn`: these are names from its HTML5 entity table
  // (`src/wikitext/entities.ts`), the largest thing it bundles.
  wikitext: ["CounterClockwiseContourIntegral", "DoubleLongLeftRightArrow"],
} as const;

type Surface =
  | "Action"
  | "Rest"
  | "Commons"
  | "Analytics"
  | "Enterprise"
  | "Wikidata"
  | "Sparql"
  | "Edit"
  | "EventStreams"
  | "Dumps"
  | "Reconciliation"
  | "Wikitext";

/** esbuild rejected the entry that imports one namespace, so its bundle can't be inspected. */
class BundleFailed extends Schema.TaggedError<BundleFailed, { readonly brand: unique symbol }>()(
  "BundleFailed",
  { namespace: Schema.String, cause: Schema.Defect() },
) {}

/** Bundles a one-line entry that imports and uses only the given namespace from the package barrel. */
const bundleImporting = Effect.fn("bundleImporting")(function* (namespace: Surface) {
  const path = yield* Path.Path;
  const srcDir = yield* path.fromFileUrl(new URL("../src", import.meta.url));
  const entryByNamespace: Record<Surface, string> = {
    Action: `import { Action } from "./index";\nconsole.log(Action.getWikitext, Action.getPageMetadata, Action.search, Action.parsePage);\n`,
    Rest: `import { Rest } from "./index";\nconsole.log(Rest.getPageMetadata, Rest.getRevisionMetadata, Rest.getParsedHtml, Rest.getRevisionHtml);\n`,
    Commons: `import { Commons } from "./index";\nconsole.log(Commons.getFileInfo, Commons.filePathUrl);\n`,
    Analytics: `import { Analytics } from "./index";\nconsole.log(Analytics.pageviewsPerArticle, Analytics.editsPerPage, Analytics.uniqueDevices);\n`,
    Enterprise: `import { Enterprise } from "./index";\nconsole.log(Enterprise.article, Enterprise.snapshot, Enterprise.downloadSnapshot, Enterprise.EnterpriseClient);\n`,
    Wikidata: `import { Wikidata } from "./index";\nconsole.log(Wikidata.getEntities, Wikidata.searchEntities);\n`,
    Sparql: `import { Sparql } from "./index";\nconsole.log(Sparql.query, Sparql.hasLimitClause);\n`,
    Edit: `import { Edit } from "./index";\nconsole.log(Edit.page, Edit.entity, Edit.csrfToken);\n`,
    EventStreams: `import { EventStreams } from "./index";\nconsole.log(EventStreams.stream, EventStreams.RecentChange);\n`,
    Dumps: `import { Dumps } from "./index";\nconsole.log(Dumps.entityRecords, Dumps.pageRecords, Dumps.incrementalRecords, Dumps.fromFile, Dumps.gunzip);\n`,
    Reconciliation: `import { Reconciliation } from "./index";\nconsole.log(Reconciliation.WikidataLookup, Reconciliation.wikidataLookupLayer);\n`,
    Wikitext: `import { Wikitext } from "./index";\nconsole.log(Wikitext.parse, Wikitext.stripToText, Wikitext.serialize);\n`,
  };

  const result = yield* Effect.tryPromise({
    try: () =>
      build({
        stdin: {
          contents: entryByNamespace[namespace],
          resolveDir: srcDir,
          loader: "ts",
        },
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
        target: "esnext",
        treeShaking: true,
        minify: false,
        logLevel: "silent",
        // `effect` (the peer) and `@thomasfosterau/effect-parse` (the `Wikitext`
        // parser's combinators) are the package's only dependencies; excluding
        // them keeps the check focused on this package's own module boundaries
        // (and keeps the bundle fast — effect is large). `node:*` builtins are
        // external too — the Dumps sources module is the one Node-only module.
        external: ["effect", "effect/*", "@thomasfosterau/effect-parse", "node:*"],
      }),
    catch: (cause) => new BundleFailed({ namespace, cause }),
  });

  return expectDefined(result.outputFiles?.[0]?.text, "esbuild output");
});

/** Each surface, its own markers, and the marker groups it must NOT pull. */
const SURFACES: readonly {
  readonly namespace: Surface;
  readonly own: readonly string[];
  readonly foreign: readonly (readonly string[])[];
}[] = [
  {
    namespace: "Action",
    own: MARKERS.action,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "Rest",
    own: MARKERS.rest,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "Commons",
    own: MARKERS.commons,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "Wikidata",
    own: MARKERS.wikidata,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "Sparql",
    own: MARKERS.sparql,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    // Edit imports only Wikidata's types, so no Wikidata code reaches it.
    namespace: "Edit",
    own: MARKERS.edit,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "EventStreams",
    own: MARKERS.eventStreams,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    // Dumps legitimately depends on the Wikidata module (it decodes each dump
    // line through `Wikidata`'s item model), so Wikidata is *not* foreign here — only
    // the unrelated Action / Rest / Commons / Sparql surfaces are.
    namespace: "Dumps",
    own: MARKERS.dumps,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.sparql,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    // Reconciliation is the one namespace layered *on top* of the raw clients:
    // it drives Action (label search) and Wikidata (entity fetch) over Core, so
    // those are not foreign. The surfaces it never touches are.
    namespace: "Reconciliation",
    own: MARKERS.reconciliation,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "Analytics",
    own: MARKERS.analytics,
    foreign: [
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    namespace: "Enterprise",
    own: MARKERS.enterprise,
    foreign: [
      MARKERS.analytics,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
      MARKERS.wikitext,
    ],
  },
  {
    // Wikitext imports nothing outside `src/wikitext/` (AGENTS.md).
    namespace: "Wikitext",
    own: MARKERS.wikitext,
    foreign: [
      MARKERS.analytics,
      MARKERS.enterprise,
      MARKERS.edit,
      MARKERS.eventStreams,
      MARKERS.action,
      MARKERS.rest,
      MARKERS.commons,
      MARKERS.wikidata,
      MARKERS.sparql,
      MARKERS.dumps,
      MARKERS.reconciliation,
    ],
  },
];

layer(NodeServices.layer)("module-per-surface tree-shaking", (it) => {
  it.effect.each(SURFACES)(
    "importing $namespace pulls no other surface's code",
    ({ namespace, own, foreign }) =>
      Effect.gen(function* () {
        const bundle = yield* bundleImporting(namespace);
        // The markers each check misses, so a failure names them.
        expect(own.filter((marker) => !bundle.includes(marker))).toEqual([]);
        expect(foreign.flat().filter((marker) => bundle.includes(marker))).toEqual([]);
      }),
  );
});
