/**
 * The **EventStreams** surface: Wikimedia's change feeds
 * (`https://stream.wikimedia.org/v2/stream/…`) as a `Stream` of typed
 * events that reconnects and resumes from the last event it delivered.
 *
 * Imports only {@link Core}.
 *
 * @copyright Thomas Foster
 * @module
 */

import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import {
  DecodeFailure,
  InvalidRequest,
  lenientField,
  RequestFailed,
  TransportFailure,
  WikimediaClient,
  type WikimediaError,
} from "./core/index.ts";

/** The EventStreams host. */
export const HOST = "stream.wikimedia.org";

/**
 * The largest single event, in UTF-16 code units, the stream accepts: 1 MiB,
 * far above any edit event. A larger one fails the stream rather than
 * resuming into it again.
 */
export const MAX_EVENT_SIZE = 1024 * 1024;

const STREAM_NAME = /^[a-z][a-z0-9.-]{0,99}$/;

/**
 * A stream's name, such as `"recentchange"`, `"page-create"`,
 * `"revision-create"` or `"page-move"`: lower-case letters, digits, `.`
 * and `-`, starting with a letter. The full list is at
 * `https://stream.wikimedia.org/?doc`.
 */
export type StreamName = string;

/**
 * The id of an event, as EventStreams sends it: an opaque string (a JSON
 * array of Kafka topic offsets) to pass back as {@link StreamOptions.since}
 * to resume after that event. Store it as you receive it.
 */
export const LastEventId = Schema.String.pipe(Schema.brand("EventStreams/LastEventId"));
/** See {@link LastEventId}. */
export type LastEventId = typeof LastEventId.Type;

/** Options for {@link stream}. */
export interface StreamOptions<A> {
  /**
   * Where to start: a {@link LastEventId} resumes right after that event, a
   * `DateTime.Utc` starts at the first event at or after that time. Omit to
   * start with new events. EventStreams keeps events for a limited time
   * (about a week), so resuming from an older point skips what has expired.
   */
  readonly since?: DateTime.Utc | LastEventId;
  /**
   * Keeps only the events it returns `true` for. EventStreams can't filter
   * on the server, so every event of the named streams is still downloaded.
   */
  readonly filter?: (event: A) => boolean;
  /**
   * How to wait between reconnections, fed each failure that ends a
   * connection. Defaults to an exponential backoff from 1 second, capped at
   * 30 seconds and jittered, without limit. It is reset once a reconnection
   * delivers an event, and only consulted for failures worth retrying (see
   * {@link stream}).
   */
  readonly reconnect?: Schedule.Schedule<unknown, WikimediaError>;
}

/** One event {@link stream} delivers: its decoded body and its {@link LastEventId}. */
export interface StreamEvent<A> {
  /** The event's id, to store and pass back as {@link StreamOptions.since}. */
  readonly id: LastEventId;
  /** The event's body, decoded. */
  readonly event: A;
}

/**
 * Events dropped by {@link stream} because their body did not decode through
 * the caller's schema; each is also logged at `Debug` level.
 */
export const skippedEvents = Metric.counter("wikimedia_eventstreams_skipped", {
  description: "EventStreams events whose body did not decode",
});

const Canary = Schema.Struct({
  meta: Schema.Struct({ domain: Schema.Literal("canary") }),
});
const isCanary = Schema.is(Canary);

const DEFAULT_RECONNECT: Schedule.Schedule<unknown, WikimediaError> = Schedule.exponential(
  "1 second",
).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.jittered,
);

/** Whether a failure that ended a connection is worth reconnecting after. */
const isTransient = (error: WikimediaError): boolean =>
  Match.value(error).pipe(
    Match.tag("RateLimited", () => true),
    Match.tag("RequestFailed", ({ reason }) =>
      Match.value(reason).pipe(
        Match.tag("TransportFailure", "TimeoutFailure", () => true),
        Match.tag("HttpStatusFailure", ({ status }) => status >= 500),
        Match.orElse(() => false),
      ),
    ),
    Match.orElse(() => false),
  );

const closed = new RequestFailed({
  reason: new TransportFailure({ cause: "EventStreams closed the connection" }),
});

const tooLarge = new RequestFailed({
  reason: new DecodeFailure({
    cause: new Sse.SseError({ reason: new Sse.EventTooLarge({ maxEventSize: MAX_EVENT_SIZE }) }),
  }),
});

const fromSseFailure = (failure: Sse.Retry | Sse.SseError): Effect.Effect<never, WikimediaError> =>
  Sse.Retry.is(failure)
    ? Effect.andThen(Effect.sleep(failure.duration), Effect.fail(closed))
    : Effect.fail(new RequestFailed({ reason: new DecodeFailure({ cause: failure }) }));

/**
 * Reads the named EventStreams streams as a `Stream` of events whose body
 * decodes through `schema`, with each event's {@link LastEventId}. The
 * stream never ends on its own.
 *
 * When a connection drops, ends or times out, or the server answers `5xx` or
 * `429`, it reconnects after a wait from {@link StreamOptions.reconnect},
 * sending `Last-Event-ID` with the last event delivered, so none is
 * delivered twice. An event whose body does not decode is skipped and
 * counted in {@link skippedEvents}, and Wikimedia's canary events
 * (`meta.domain` `"canary"`) are dropped. It fails with
 * {@link Core.InvalidRequest} (`"streamName"`) for a malformed name before
 * connecting, with {@link Core.RequestFailed} for a `4xx` answer, and with
 * {@link Core.RequestFailed} ({@link Core.DecodeFailure}) for an event larger
 * than {@link MAX_EVENT_SIZE}. Interrupting it closes the connection.
 *
 * @example
 * ```ts
 * import * as Stream from "effect/Stream";
 * import { EventStreams } from "@thomasfosterau/effect-wikimedia";
 *
 * // Article edits on English Wikipedia, as they happen.
 * const edits = EventStreams.stream(["recentchange"], EventStreams.RecentChange, {
 *   filter: (change) => change.wiki === "enwiki" && change.namespace === 0,
 * }).pipe(Stream.map(({ event }) => event.title));
 * ```
 */
export const stream = <S extends Schema.Top>(
  names: Array.NonEmptyReadonlyArray<StreamName>,
  schema: S,
  options?: StreamOptions<S["Type"]>,
): Stream.Stream<StreamEvent<S["Type"]>, WikimediaError, WikimediaClient | S["DecodingServices"]> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const invalid = Array.findFirst(names, (name) => !STREAM_NAME.test(name));
      if (Option.isSome(invalid)) {
        return yield* new InvalidRequest({ kind: "streamName", value: invalid.value });
      }
      const client = yield* WikimediaClient;
      const since = Option.fromNullishOr(options?.since);
      const lastId = yield* Ref.make(Option.filter(since, Predicate.isString));
      const startParams = Option.match(Option.filter(since, DateTime.isDateTime), {
        onNone: () => ({}),
        onSome: (time) => ({ since: DateTime.formatIso(time) }),
      });
      const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
      const decodeEvent = Schema.decodeUnknownEffect(schema);
      const keep = options?.filter ?? (() => true);

      const toEvent = (sse: Sse.Event) =>
        Effect.gen(function* () {
          // `Sse.decode` bounds an event split over chunks; one that arrives
          // whole is held to the same limit here.
          if (sse.data.length > MAX_EVENT_SIZE) return yield* tooLarge;
          const body = yield* decodeBody(sse.data);
          if (isCanary(body)) return Option.none();
          const event = yield* decodeEvent(body);
          if (sse.id !== undefined) yield* Ref.set(lastId, Option.some(sse.id));

          return keep(event)
            ? Option.some<StreamEvent<S["Type"]>>({ id: LastEventId.make(sse.id ?? ""), event })
            : Option.none();
        }).pipe(
          Effect.catchTag("SchemaError", (error) =>
            Effect.as(
              Effect.logDebug("wikimedia: skipped an EventStreams event that did not decode").pipe(
                Effect.annotateLogs({ "wikimedia.event.id": sse.id ?? "", error: error.message }),
                Effect.andThen(Metric.update(skippedEvents, 1)),
                // A skipped event is still delivered, as far as resuming goes.
                Effect.andThen(
                  sse.id === undefined ? Effect.void : Ref.set(lastId, Option.some(sse.id)),
                ),
              ),
              Option.none(),
            ),
          ),
        );

      const connect = Stream.unwrap(
        Effect.map(Ref.get(lastId), (resumeFrom) => {
          const params = Option.isSome(resumeFrom) ? {} : startParams;
          const headers = Option.match(resumeFrom, {
            onNone: () => ({ accept: "text/event-stream" }),
            onSome: (id) => ({ accept: "text/event-stream", "last-event-id": id }),
          });
          return client
            .getStream(
              {
                host: HOST,
                path: `/v2/stream/${names.join(",")}`,
                params,
                maxlagSeconds: Option.none(),
              },
              headers,
            )
            .pipe(
              Stream.decodeText,
              Stream.pipeThroughChannel(Sse.decode({ maxEventSize: MAX_EVENT_SIZE })),
              Stream.catchIf(
                (failure): failure is Sse.Retry | Sse.SseError =>
                  Sse.Retry.is(failure) || Predicate.isTagged(failure, "SseError"),
                (failure) => Stream.fromEffect(fromSseFailure(failure)),
              ),
              Stream.concat(Stream.fail(closed)),
            );
        }),
      );

      const schedule = (options?.reconnect ?? DEFAULT_RECONNECT).pipe(
        Schedule.while(({ input }) => isTransient(input)),
      );
      return connect.pipe(
        Stream.mapEffect(toEvent),
        Stream.filter(Option.isSome),
        Stream.map((event) => event.value),
        Stream.retry(schedule),
      );
    }),
  );

// ── Event schemas ────────────────────────────────────────────────────────

const Meta = Schema.Struct({
  /** The event's own id (a UUID). */
  id: lenientField(Schema.String),
  /** When the event happened, as ISO 8601. */
  dt: lenientField(Schema.String),
  /** The wiki's domain, such as `"en.wikipedia.org"`. */
  domain: lenientField(Schema.String),
  /** The stream the event came from. */
  stream: lenientField(Schema.String),
  /** The canonical URL of the page the event is about. */
  uri: lenientField(Schema.String),
});

const Performer = Schema.Struct({
  /** The user's name, or an IP address for a logged-out edit. */
  user_text: lenientField(Schema.String),
  /** The user's id; absent for a logged-out edit. */
  user_id: lenientField(Schema.Int),
  /** Whether the user is in the `bot` group. */
  user_is_bot: lenientField(Schema.Boolean),
  /** The user's groups, such as `"autoconfirmed"`. */
  user_groups: lenientField(Schema.Array(Schema.String)),
});

const OldNew = Schema.Struct({
  /** The value before the change; absent for a new page. */
  old: lenientField(Schema.Int),
  /** The value after the change. */
  new: lenientField(Schema.Int),
});

/**
 * A `recentchange` event: an edit, page creation, log action or category
 * change on any wiki, as in its recent changes.
 */
export const RecentChange = Schema.Struct({
  /** Where and when the event happened. */
  meta: Meta,
  /** The database name of the wiki, such as `"enwiki"` or `"wikidatawiki"`. */
  wiki: Schema.String,
  /** What changed: `"edit"`, `"new"` (a page creation), `"log"`, `"categorize"` or `"external"`. */
  type: Schema.Literals(["edit", "new", "log", "categorize", "external"]),
  /** The page's namespace number (`0` for articles). */
  namespace: Schema.Int,
  /** The page's title, with its namespace prefix and spaces. */
  title: Schema.String,
  /** When the change was made, in seconds since the epoch. */
  timestamp: Schema.Finite,
  /** Who made the change: a user name, or an IP address. */
  user: lenientField(Schema.String),
  /** Whether the change was flagged as a bot's. */
  bot: lenientField(Schema.Boolean),
  /** Whether the edit was marked minor. */
  minor: lenientField(Schema.Boolean),
  /** The edit summary or log comment, as wikitext. */
  comment: lenientField(Schema.String),
  /** The recent-changes id; absent for some log actions. */
  id: lenientField(Schema.Int),
  /** The revision ids before and after an edit. */
  revision: lenientField(OldNew),
  /** The page's length in bytes before and after an edit. */
  length: lenientField(OldNew),
  /** The wiki's host name, such as `"en.wikipedia.org"`. */
  server_name: lenientField(Schema.String),
  /** For a log action, the log, such as `"move"` or `"delete"`. */
  log_type: lenientField(Schema.String),
  /** For a log action, the action, such as `"move_redir"`. */
  log_action: lenientField(Schema.String),
});
/** See {@link RecentChange}. */
export type RecentChange = typeof RecentChange.Type;

const revisionFields = {
  /** Where and when the event happened. */
  meta: Meta,
  /** The database name of the wiki, such as `"enwiki"`. */
  database: Schema.String,
  /** The page's id. */
  page_id: Schema.Int,
  /** The page's title, with underscores for spaces and without its namespace prefix. */
  page_title: Schema.String,
  /** The page's namespace number. */
  page_namespace: Schema.Int,
  /** Whether the page is a redirect. */
  page_is_redirect: lenientField(Schema.Boolean),
  /** The new revision's id. */
  rev_id: Schema.Int,
  /** The previous revision's id; absent for a new page. */
  rev_parent_id: lenientField(Schema.Int),
  /** When the revision was saved, as ISO 8601. */
  rev_timestamp: Schema.String,
  /** The revision's length in bytes. */
  rev_len: lenientField(Schema.Int),
  /** Whether the edit was marked minor. */
  rev_minor_edit: lenientField(Schema.Boolean),
  /** The content model, such as `"wikitext"` or `"wikibase-item"`. */
  rev_content_model: lenientField(Schema.String),
  /** The edit summary, as wikitext. */
  comment: lenientField(Schema.String),
  /** Who saved the revision. */
  performer: lenientField(Performer),
};

/** A `revision-create` event: any new revision of any page. */
export const RevisionCreate = Schema.Struct(revisionFields);
/** See {@link RevisionCreate}. */
export type RevisionCreate = typeof RevisionCreate.Type;

/** A `page-create` event: a page's first revision. */
export const PageCreate = Schema.Struct(revisionFields);
/** See {@link PageCreate}. */
export type PageCreate = typeof PageCreate.Type;

/** A `page-move` event: a page renamed, with its title before the move in `prior_state`. */
export const PageMove = Schema.Struct({
  /** Where and when the event happened. */
  meta: Meta,
  /** The database name of the wiki, such as `"enwiki"`. */
  database: Schema.String,
  /** The page's id, which the move keeps. */
  page_id: Schema.Int,
  /** The page's new title, with underscores for spaces and without its namespace prefix. */
  page_title: Schema.String,
  /** The page's new namespace number. */
  page_namespace: Schema.Int,
  /** The revision the move created. */
  rev_id: lenientField(Schema.Int),
  /** When the page was moved, as ISO 8601. */
  rev_timestamp: lenientField(Schema.String),
  /** The page before the move. */
  prior_state: Schema.Struct({
    /** The old title. */
    page_title: Schema.String,
    /** The old namespace number. */
    page_namespace: Schema.Int,
    /** The page's latest revision before the move. */
    rev_id: lenientField(Schema.Int),
  }),
  /** The reason given for the move, as wikitext. */
  comment: lenientField(Schema.String),
  /** Who moved the page. */
  performer: lenientField(Performer),
});
/** See {@link PageMove}. */
export type PageMove = typeof PageMove.Type;
