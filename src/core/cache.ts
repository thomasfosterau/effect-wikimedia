import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Schema from "effect/Schema";

/** The per-request behavior of the optional {@link WikimediaCache}. */
export type WikimediaCacheMode = "default" | "no-store" | "revalidate";

/** A successful response retained for conditional revalidation. */
export interface CachedResponse {
  /** The original successful HTTP status. */
  readonly status: number;
  /** The response body decoded as text. */
  readonly body: string;
  /** Lower-case representation headers needed to decode and revalidate the body. */
  readonly headers: Readonly<Record<string, string>>;
  /** The clock time in milliseconds since the Unix epoch when the response was stored. */
  readonly storedAt: number;
}

const CachedResponseJson = Schema.Struct({
  status: Schema.Int,
  body: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  storedAt: Schema.Finite,
});

const STORE_PREFIX = "effect-wikimedia:response-cache:v1:";

/**
 * Optional storage for anonymous GET responses carrying an `ETag` or
 * `Last-Modified` validator. Provide a layer alongside
 * {@link Core.WikimediaClient} to enable conditional requests; without one,
 * request behavior is unchanged.
 */
export class WikimediaCache extends Context.Service<
  WikimediaCache,
  {
    /** Returns the cached response for `key`, or `None` when it is absent or unreadable. */
    readonly get: (key: string) => Effect.Effect<Option.Option<CachedResponse>>;
    /** Stores `value` under `key`. */
    readonly set: (key: string, value: CachedResponse) => Effect.Effect<void>;
  }
>()("@thomasfosterau/effect-wikimedia/WikimediaCache") {
  /**
   * A process-local cache bounded to `options.capacity` entries. Capacities
   * below one are raised to one.
   */
  static layerMemory(options: { readonly capacity: number }): Layer.Layer<WikimediaCache> {
    return Layer.effect(this)(
      Effect.map(
        Cache.make<string, Option.Option<CachedResponse>>({
          capacity: Math.max(1, Math.floor(options.capacity)),
          lookup: () => Effect.succeedNone,
        }),
        (cache) =>
          this.of({
            get: (key) => Effect.map(Cache.getOption(cache, key), Option.flatten),
            set: (key, value) => Cache.set(cache, key, Option.some(value)),
          }),
      ),
    );
  }

  /**
   * A cache over Effect's {@link KeyValueStore.KeyValueStore}, allowing file,
   * Redis, browser, or other persistent backends. Entries use a
   * package-specific prefix. Store failures and malformed entries are treated
   * as misses, and failed writes are ignored, so persistence cannot prevent a
   * network request.
   */
  static readonly layerKeyValueStore: Layer.Layer<
    WikimediaCache,
    never,
    KeyValueStore.KeyValueStore
  > = Layer.effect(this)(
    Effect.map(KeyValueStore.KeyValueStore, (store) => {
      const schemaStore = KeyValueStore.toSchemaStore(
        KeyValueStore.prefix(store, STORE_PREFIX),
        CachedResponseJson,
      );
      return this.of({
        get: (key) => schemaStore.get(key).pipe(Effect.orElseSucceed(() => Option.none())),
        set: (key, value) => Effect.ignore(schemaStore.set(key, value)),
      });
    }),
  );
}
