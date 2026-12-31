/**
 * `EventStreams`: Server-Sent Events framing, typed decoding, resuming with
 * `Last-Event-ID`, skipping, and closing the connection, over a stubbed
 * `fetch`.
 *
 * @module tests/event-streams
 */

import { it } from "@effect/vitest";
import { assertInstanceOf } from "@effect/vitest/utils";
import { describe, expect } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import { Core, EventStreams } from "../src/index.ts";
import { provideLayer } from "./helpers/client.ts";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const change = (count: number, extra: Partial<typeof EventStreams.RecentChange.Encoded> = {}) => ({
  meta: {
    domain: "en.wikipedia.org",
    stream: "mediawiki.recentchange",
    dt: "2026-12-17T00:00:00Z",
  },
  wiki: "enwiki",
  type: "edit",
  namespace: 0,
  title: `Page ${count}`,
  timestamp: 1_800_000_000 + count,
  user: "Ada",
  bot: false,
  revision: { old: count, new: count + 1 },
  ...extra,
});

const idOf = (count: number) =>
  json([{ topic: "eqiad.mediawiki.recentchange", partition: 0, offset: count }]);

/** One SSE event, as EventStreams frames it. */
const frame = (count: number, data: string = json(change(count))) =>
  `event: message
id: ${idOf(count)}
data: ${data}

`;

const sse = (text: string): Core.WikimediaTestResponse => ({
  text: `:ok\n\n${text}`,
  headers: { "content-type": "text/event-stream" },
});

/** Reconnects at once, so tests don't wait on the backoff. */
const now = { reconnect: Schedule.forever };

const recording = (responses: ReadonlyArray<Core.WikimediaTestResponse>) => {
  const requests: Array<Request> = [];
  const layer = Core.WikimediaClient.layerTest(
    { "stream.wikimedia.org": responses },
    { onRequest: (request) => requests.push(request) },
  );
  return { requests, layer };
};

const titles = (events: ReadonlyArray<EventStreams.StreamEvent<EventStreams.RecentChange>>) =>
  events.map(({ event }) => event.title);

describe("EventStreams.stream", () => {
  it.effect("decodes framed events into typed changes with their ids", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([sse(frame(1) + frame(2))]);
      const events = yield* EventStreams.stream(
        ["recentchange"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.take(2), Stream.runCollect, provideLayer(layer));
      expect(titles(events)).toEqual(["Page 1", "Page 2"]);
      expect(events[1]?.id).toBe(idOf(2));
      const url = new URL(requests[0]?.url ?? "");
      expect(url.pathname).toBe("/v2/stream/recentchange");
      expect(url.searchParams.has("maxlag")).toBe(false);
      expect(requests[0]?.headers.get("accept")).toBe("text/event-stream");
      expect(requests[0]?.headers.has("last-event-id")).toBe(false);
    }),
  );

  it.effect("resumes after a dropped connection from the last event delivered", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([
        sse(frame(1) + frame(2)),
        { status: 503 },
        sse(frame(3)),
      ]);
      const events = yield* EventStreams.stream(
        ["recentchange", "page-create"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.take(3), Stream.runCollect, provideLayer(layer));
      expect(titles(events)).toEqual(["Page 1", "Page 2", "Page 3"]);
      expect(requests).toHaveLength(3);
      expect(new URL(requests[0]?.url ?? "").pathname).toBe("/v2/stream/recentchange,page-create");
      expect(requests[1]?.headers.get("last-event-id")).toBe(idOf(2));
      expect(requests[2]?.headers.get("last-event-id")).toBe(idOf(2));
    }),
  );

  it.effect("starts from a time, then resumes by id rather than by time", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([sse(frame(1)), sse(frame(2))]);
      const since = DateTime.makeUnsafe("2026-12-17T00:00:00Z");
      yield* EventStreams.stream(["recentchange"], EventStreams.RecentChange, {
        ...now,
        since,
      }).pipe(Stream.take(2), Stream.runDrain, provideLayer(layer));
      expect(new URL(requests[0]?.url ?? "").searchParams.get("since")).toBe(
        "2026-12-17T00:00:00.000Z",
      );
      expect(new URL(requests[1]?.url ?? "").searchParams.has("since")).toBe(false);
      expect(requests[1]?.headers.get("last-event-id")).toBe(idOf(1));
    }),
  );

  it.effect("resumes from a stored id", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([sse(frame(8))]);
      yield* EventStreams.stream(["recentchange"], EventStreams.RecentChange, {
        ...now,
        since: EventStreams.LastEventId.make(idOf(7)),
      }).pipe(Stream.take(1), Stream.runDrain, provideLayer(layer));
      expect(requests[0]?.headers.get("last-event-id")).toBe(idOf(7));
    }),
  );

  it.effect("skips events that don't decode, and canary events, and keeps going", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([
        sse(
          frame(1, "{not json") +
            frame(2, json({ wiki: "enwiki" })) +
            frame(3, json(change(3, { meta: { domain: "canary" } }))) +
            frame(4),
        ),
        sse(frame(5)),
      ]);
      const events = yield* EventStreams.stream(
        ["recentchange"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.take(2), Stream.runCollect, provideLayer(layer));
      expect(titles(events)).toEqual(["Page 4", "Page 5"]);
      expect(requests[1]?.headers.get("last-event-id")).toBe(idOf(4));
    }),
  );

  it.effect("a skipped event still moves the resume point", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([sse(frame(1) + frame(2, "{not json")), sse(frame(3))]);
      yield* EventStreams.stream(["recentchange"], EventStreams.RecentChange, now).pipe(
        Stream.take(2),
        Stream.runDrain,
        provideLayer(layer),
      );
      expect(requests[1]?.headers.get("last-event-id")).toBe(idOf(2));
    }),
  );

  it.effect("filters on the client", () =>
    Effect.gen(function* () {
      const { layer } = recording([
        sse(
          frame(1, json(change(1, { namespace: 1 }))) +
            frame(2) +
            frame(3, json(change(3, { wiki: "dewiki" }))),
        ),
      ]);
      const events = yield* EventStreams.stream(["recentchange"], EventStreams.RecentChange, {
        ...now,
        filter: (event) => event.wiki === "enwiki" && event.namespace === 0,
      }).pipe(Stream.take(1), Stream.runCollect, provideLayer(layer));
      expect(titles(events)).toEqual(["Page 2"]);
    }),
  );

  it.effect("fails on a client error rather than reconnecting", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([{ status: 400 }]);
      const error = yield* EventStreams.stream(
        ["recentchange"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.runDrain, Effect.flip, provideLayer(layer));
      assertInstanceOf(error, Core.RequestFailed);
      assertInstanceOf(error.reason, Core.HttpStatusFailure);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("fails on an event over the size limit", () =>
    Effect.gen(function* () {
      const { layer } = recording([
        sse(frame(1, json(change(1, { comment: "x".repeat(EventStreams.MAX_EVENT_SIZE) })))),
      ]);
      const error = yield* EventStreams.stream(
        ["recentchange"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.runDrain, Effect.flip, provideLayer(layer));
      assertInstanceOf(error, Core.RequestFailed);
      assertInstanceOf(error.reason, Core.DecodeFailure);
    }),
  );

  it.effect("rejects a malformed stream name before connecting", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([sse(frame(1))]);
      const error = yield* EventStreams.stream(
        ["recentchange", "../v1"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.runDrain, Effect.flip, provideLayer(layer));
      assertInstanceOf(error, Core.InvalidRequest);
      expect(error.kind).toBe("streamName");
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("waits out a retry directive before reconnecting", () =>
    Effect.gen(function* () {
      const { requests, layer } = recording([sse(`${frame(1)}retry: 0\n\n`), sse(frame(2))]);
      const events = yield* EventStreams.stream(
        ["recentchange"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.take(2), Stream.runCollect, provideLayer(layer));
      expect(titles(events)).toEqual(["Page 1", "Page 2"]);
      expect(requests[1]?.headers.get("last-event-id")).toBe(idOf(1));
    }),
  );

  it.effect("decodes the revision and page-move streams", () =>
    Effect.gen(function* () {
      const revision = {
        meta: { domain: "en.wikipedia.org" },
        database: "enwiki",
        page_id: 1,
        page_title: "Douglas_Adams",
        page_namespace: 0,
        rev_id: 10,
        rev_timestamp: "2026-12-17T00:00:00Z",
        performer: { user_text: "Ada", user_is_bot: false },
      };
      const move = {
        meta: { domain: "en.wikipedia.org" },
        database: "enwiki",
        page_id: 1,
        page_title: "Douglas Noel Adams",
        page_namespace: 0,
        prior_state: { page_title: "Douglas_Adams", page_namespace: 0 },
      };
      const { layer } = recording([
        sse(frame(1, json(revision)) + frame(2, json(revision)) + frame(3, json(move))),
      ]);
      const decoded = yield* Effect.all(
        [
          EventStreams.stream(["revision-create"], EventStreams.RevisionCreate, now).pipe(
            Stream.take(1),
            Stream.runCollect,
          ),
          EventStreams.stream(["page-create"], EventStreams.PageCreate, now).pipe(
            Stream.take(1),
            Stream.runCollect,
          ),
        ],
        { concurrency: 1 },
      ).pipe(provideLayer(layer));
      expect(decoded[0][0]?.event.performer?.user_text).toBe("Ada");
      expect(decoded[1][0]?.event.rev_id).toBe(10);
      const moved = yield* Schema.decodeEffect(EventStreams.PageMove)(move);
      expect(moved.prior_state.page_title).toBe("Douglas_Adams");
    }),
  );

  it.effect("closes the connection when interrupted", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const fetch: typeof globalThis.fetch = () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => controller.enqueue(new TextEncoder().encode(frame(1))),
              cancel: () => {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      const layer = Core.WikimediaClient.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      );
      const events = yield* EventStreams.stream(
        ["recentchange"],
        EventStreams.RecentChange,
        now,
      ).pipe(Stream.take(1), Stream.runCollect, provideLayer(layer));
      expect(titles(events)).toEqual(["Page 1"]);
      expect(cancelled).toBe(true);
    }),
  );
});
