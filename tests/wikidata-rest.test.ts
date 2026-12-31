/**
 * The Wikibase REST backend (`Wikidata.layerRest`): the same reads as the
 * Action API decode into the same model, a missing entity is `None`, and the
 * reads the REST API can't serve fail with `UnsupportedFailure` before any
 * request is sent.
 *
 * @module tests/wikidata-rest
 */

import { layer } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { Core, Wikidata } from "../src/index.ts";
import { expectDefined } from "./helpers/narrow.ts";
import { readFixtureJson } from "./helpers/fixtures.ts";
import { provideLayer, stubClient } from "./helpers/client.ts";

const HOST = "www.wikidata.org";

const rest = provideLayer(Wikidata.layerRest);

/** Serves the REST Q42 fixture at every URL, recording what was requested. */
const restStub = Effect.fnUntraced(function* () {
  const body = yield* readFixtureJson("wikidata-rest-q42.json");

  return stubClient(() => ({ body }));
});

/** The Action API's Q42, decoded from the recorded `wbgetentities` fixture. */
const actionQ42 = Effect.fnUntraced(function* () {
  const body = yield* readFixtureJson("wikidata-q42.json");
  const { provideClient } = stubClient(() => ({ body }));
  return yield* Wikidata.getEntity(HOST, "Q42").pipe(provideClient);
});

/** The typed failure reason of a `RequestFailed`, or fails the test. */
const reasonOf = (error: Core.WikimediaError) => {
  if (!Schema.is(Core.RequestFailed)(error)) return expect.unreachable(`got ${String(error)}`);
  return error.reason;
};

/** An item without P9999, whose datatype neither API knows, so its raw shape differs by design. */
const known = (item: Wikidata.WikidataItem) => ({
  ...item,
  claims: Record.remove(item.claims, "P9999"),
});

/** Runs `read` on the REST layer and checks it fails as unsupported, sending nothing. */
const expectUnsupported = <A>(
  operation: string,
  read: Effect.Effect<A, Core.WikimediaError, Core.WikimediaClient>,
) =>
  Effect.gen(function* () {
    const { urls, provideClient } = stubClient(() => ({ body: {} }));
    const error = yield* Effect.flip(read.pipe(provideClient, rest));
    const reason = reasonOf(error);
    expect(reason).toBeInstanceOf(Core.UnsupportedFailure);
    expect(reason).toMatchObject({ operation, backend: "rest" });
    expect(urls).toEqual([]);
  });

layer(NodeServices.layer)("Wikidata.layerRest", (it) => {
  it.effect("reads an item from the entities endpoint", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = yield* restStub();
      const item = yield* Wikidata.getEntity(HOST, "Q42").pipe(provideClient, rest);
      expect(urls).toEqual([`https://${HOST}/w/rest.php/wikibase/v1/entities/items/Q42`]);
      expect(Option.map(item, (wikidataItem) => wikidataItem.labels.en)).toEqual(
        Option.some("Douglas Adams"),
      );
    }),
  );

  it.effect("decodes the same item as the Action API", () =>
    Effect.gen(function* () {
      const { provideClient } = yield* restStub();
      const fromRest = expectDefined(
        Option.getOrUndefined(yield* Wikidata.getEntity(HOST, "Q42").pipe(provideClient, rest)),
        "REST Q42",
      );
      const fromAction = expectDefined(Option.getOrUndefined(yield* actionQ42()), "Action Q42");
      expect(known(fromRest)).toEqual(known(fromAction));
      expect(Record.has(fromRest.claims, "P9999")).toBe(true);
    }),
  );

  it.effect("reads a property from the properties endpoint", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(() => ({
        body: { id: "P31", type: "property", labels: { en: "instance of" } },
      }));
      const property = yield* Wikidata.getEntity(HOST, "P31").pipe(provideClient, rest);
      expect(urls).toEqual([`https://${HOST}/w/rest.php/wikibase/v1/entities/properties/P31`]);
      expect(Option.map(property, (wikidataItem) => wikidataItem.labels.en)).toEqual(
        Option.some("instance of"),
      );
    }),
  );

  it.effect("is None for an entity the REST API answers 404 for", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient(() => ({
        status: 404,
        body: { code: "item-not-found", message: "Could not find an item with the ID: Q0" },
      }));
      expect(yield* Wikidata.getEntity(HOST, "Q999999999").pipe(provideClient, rest)).toEqual(
        Option.none(),
      );
    }),
  );

  it.effect("keeps other HTTP failures", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient(() => ({ status: 403, body: {} }));
      const error = yield* Effect.flip(Wikidata.getEntity(HOST, "Q42").pipe(provideClient, rest));
      expect(reasonOf(error)).toBeInstanceOf(Core.HttpStatusFailure);
    }),
  );

  it.effect("drops malformed leaves rather than failing the read", () =>
    Effect.gen(function* () {
      const { provideClient } = stubClient(() => ({
        body: {
          id: "Q1",
          labels: { en: "universe", de: 7 },
          aliases: { en: ["cosmos", 3] },
          statements: {
            P31: [
              {
                property: { id: "P31", data_type: "wikibase-item" },
                value: { type: "value", content: "Q36906466" },
                qualifiers: [{ property: 1 }],
                references: [{ parts: [{ nope: true }] }],
              },
              { broken: true },
            ],
            P18: "not a list",
          },
          sitelinks: { enwiki: { title: "Universe" }, dewiki: { title: 5 } },
        },
      }));
      const item = expectDefined(
        Option.getOrUndefined(yield* Wikidata.getEntity(HOST, "Q1").pipe(provideClient, rest)),
        "Q1",
      );
      expect(item.labels).toEqual({ en: "universe" });
      expect(item.aliases).toEqual({ en: ["cosmos"] });
      expect(Record.keys(item.sitelinks)).toEqual(["enwiki"]);
      const statements = expectDefined(item.claims.P31, "P31");
      expect(statements).toHaveLength(1);
      expect(statements[0]?.qualifiers).toEqual({});
      expect(statements[0]?.references.map((reference) => reference.snaks)).toEqual([{}]);
    }),
  );

  it.effect("rejects a malformed id before any request", () =>
    Effect.gen(function* () {
      const { urls, provideClient } = stubClient(() => ({ body: {} }));
      const error = yield* Effect.flip(
        Wikidata.getEntity(HOST, "Q42/../../x").pipe(provideClient, rest),
      );
      expect(error).toBeInstanceOf(Core.InvalidRequest);
      expect(urls).toEqual([]);
    }),
  );

  describe("reads the REST API can't serve", () => {
    it.effect("getEntities", () =>
      expectUnsupported("getEntities", Wikidata.getEntities(HOST, ["Q42", "Q1"])),
    );
    it.effect("getEntity for a lexeme", () =>
      expectUnsupported("getEntity (lexemes)", Wikidata.getEntity(HOST, "L7")),
    );
    it.effect("getLexemes", () =>
      expectUnsupported("getLexemes", Wikidata.getLexemes(HOST, ["L7"])),
    );
    it.effect("searchEntities", () =>
      expectUnsupported("searchEntities", Wikidata.searchEntities(HOST, "Douglas Adams")),
    );
  });

  it.effect("layerAction keeps the Action API", () =>
    Effect.gen(function* () {
      const body = yield* readFixtureJson("wikidata-q42.json");
      const { urls, provideClient } = stubClient(() => ({ body }));
      yield* Wikidata.getEntity(HOST, "Q42").pipe(
        provideClient,
        provideLayer(Wikidata.layerAction),
      );
      expect(urls[0]).toContain("/w/api.php");
    }),
  );
});
