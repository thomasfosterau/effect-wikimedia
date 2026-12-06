/**
 * A stubbed `Core.WikimediaClient` for the unit suite: the real client over
 * `Core.WikimediaClient.layerTest`, recording every request it sends.
 *
 * @module tests/helpers/client
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Core } from "../../src/index.ts";

/**
 * Provides `layer`, built for this one effect in a scope that closes when the
 * effect ends, to `effect`.
 */
export const provideLayer =
  <ROut, E2>(layer: Layer.Layer<ROut, E2>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | E2, Exclude<R, ROut>> =>
    Effect.scoped(
      Effect.flatMap(Layer.build(layer), (context: Context.Context<ROut>) =>
        Effect.provideContext(effect, context),
      ),
    );

/**
 * Answers from `routes` (see `Core.WikimediaTestRoutes`): `provideClient`
 * provides a fresh client to one effect, and `requests` / `urls` record what
 * reached the wire under it.
 */
export const stubClient = (routes: Core.WikimediaTestRoutes) => {
  const requests: Request[] = [];
  const urls: string[] = [];
  const layer = Core.WikimediaClient.layerTest(routes, {
    onRequest: (request) => {
      requests.push(request);
      urls.push(request.url);
    },
  });
  return { requests, urls, provideClient: provideLayer(layer) };
};
