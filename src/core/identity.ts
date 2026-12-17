import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/**
 * The default `User-Agent` and `Api-User-Agent` value this package sends
 * when the caller sets none through {@link UserAgent}: it names this package
 * and links its public npm page, and no consumer. Wikimedia's User-Agent policy
 * (https://meta.wikimedia.org/wiki/User-Agent_policy) asks every caller to
 * identify itself so abusive traffic can be contacted rather than
 * blanket-blocked, and an unidentified default `fetch` UA risks a hard block;
 * this default only identifies the library, so production callers should
 * provide their own UA with their contact details. It carries no version
 * number, because the build injects none and a hard-coded one drifts.
 */
export const USER_AGENT =
  "effect-wikimedia (+https://www.npmjs.com/package/@thomasfosterau/effect-wikimedia)";

/**
 * The value this package sends as both the `User-Agent` and the
 * `Api-User-Agent` header on every {@link WikimediaClient} request;
 * defaults to {@link USER_AGENT}. Provide your own, with your contact details,
 * as Wikimedia's User-Agent policy asks
 * (https://meta.wikimedia.org/wiki/User-Agent_policy) — for example
 * `"my-bot/1.2 (https://example.org/my-bot; bot@example.org) effect-wikimedia"`.
 *
 * Node sends both headers verbatim, as does any other server-side `fetch`
 * that doesn't restrict `User-Agent`; a Web Worker or Service Worker in a
 * browser follows the browser's rules. A browser may drop
 * `User-Agent`: the Fetch standard lets a page set it, but Chromium-based
 * browsers silently replace it with their own. Wikimedia asks browser
 * clients to identify themselves with `Api-User-Agent` instead
 * (https://www.mediawiki.org/wiki/API:Etiquette), which browsers send as
 * given, so that header carries this value to Wikimedia from a browser.
 * `Api-User-Agent` is not a CORS-safelisted header, so in a browser a
 * cross-origin request needs a CORS preflight (`OPTIONS`) first. The Action
 * API (with `origin=*`, which this package sends by default) and the REST API
 * allow the header in their preflight responses, and WDQS's nginx config
 * lists it too, though no live WDQS preflight has been checked.
 *
 * `Dumps.fromHttpRange` sends this value as `User-Agent` only. It is a
 * Node-only download from the dump host, which serves static files rather
 * than an API, and Node already sends `User-Agent` as given.
 *
 * {@link WikimediaClient} reads it once, when its layer is built;
 * `Dumps.fromHttpRange` reads it from the program's context when the stream
 * runs, unless its own `userAgent` option is set. To reach both from one
 * place, merge it into the layer
 * (`Layer.provideMerge(Layer.succeed(Core.UserAgent, ua))`) or provide it
 * outside the `Effect.provide` that builds the layer
 * (`Effect.provideService(Core.UserAgent, ua)`). `Layer.provide` reaches the
 * client only. A `provideService` the layer build doesn't see (one inside
 * `Effect.provide(layer)`, or per run on a `ManagedRuntime` made from the
 * layer) reaches the dump download only.
 */
export const UserAgent: Context.Reference<string> = Context.Reference<string>(
  "effect-wikimedia/UserAgent",
  { defaultValue: () => USER_AGENT },
);

/**
 * Sets {@link UserAgent} from the `WIKIMEDIA_USER_AGENT` configuration value
 * (an environment variable under the default `ConfigProvider`), keeping
 * {@link USER_AGENT} when it is unset. For an application that configures
 * from its environment:
 * `Core.wikimediaLayer.pipe(Layer.provideMerge(Core.userAgentFromConfig))`.
 * Fails with a `Config.ConfigError` when the value is set but blank.
 */
export const userAgentFromConfig: Layer.Layer<never, Config.ConfigError> = Layer.effect(
  UserAgent,
  Config.NonEmptyString("WIKIMEDIA_USER_AGENT").pipe(Config.withDefault(USER_AGENT)),
);

/**
 * Default `maxlag` seconds sent on every request (the etiquette guide's
 * recommended default for bots/scripts). A replica lagged past this many
 * seconds declines the request outright (HTTP 200 with an
 * `error.code: "maxlag"` body, or occasionally a `5xx`) rather than serving
 * stale data — see {@link detectMaxlagSignal}. It is also the wait, in
 * seconds, a {@link RateLimited} carries when the response has no
 * `Retry-After` header in seconds.
 */
export const DEFAULT_MAXLAG_SECONDS = 5;

/**
 * The Action API path every `/w/api.php` request uses; {@link buildUrl}
 * keys the `origin=*` parameter on it, so a surface module that targets
 * this path gets anonymous CORS without having to remember to ask for it.
 */
export const ACTION_API_PATH = "/w/api.php";
