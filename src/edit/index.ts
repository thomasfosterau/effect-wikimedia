/**
 * Writes: page edits (`action=edit`) and Wikidata entity edits
 * (`wbeditentity`), made as the user in {@link Core.WikimediaAuth} with a
 * CSRF token, the base revision for conflict detection, `assert` and
 * `maxlag`.
 *
 * @module Edit
 */

import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import {
  ApiErrorFailure,
  InvalidRequest,
  lenientField,
  RequestFailed,
  requireRevisionId,
  requireTitle,
  type RetryOptions,
  sanitiseText,
  toNonNegativeInt,
  WikimediaClient,
  type WikimediaError,
} from "../core/index.ts";
import type { EntityId } from "../wikidata/index.ts";
import { encodeEntityChange, type EntityChange } from "./entity.ts";

export {
  type AliasChange,
  type ChangedStatement,
  encodeEntityChange,
  type EntityChange,
  type SnaksByProperty,
  type StatementChange,
} from "./entity.ts";

/**
 * The page or entity changed since the edit's base revision, so the wiki
 * refused it rather than overwrite the newer revision. Read the page or
 * entity again, reapply the change, and send it with the new revision id.
 */
export class EditConflict extends Schema.TaggedError<
  EditConflict,
  { readonly brand: unique symbol }
>()("EditConflict", {
  /** The page title or entity id the edit was for. */
  target: Schema.String,
  /** The base revision the edit was made against. */
  baseRevisionId: Schema.Int,
}) {}

/** What a successful edit did. */
export interface EditResult {
  /** The edited page's id; `None` when the answer had none. */
  readonly pageId: Option.Option<number>;
  /** The edited page's title or the entity's id; `None` when the answer had none. */
  readonly title: Option.Option<string>;
  /** The revision the edit replaced; `None` when the answer had none. */
  readonly oldRevisionId: Option.Option<number>;
  /** The revision the edit made; `None` when it made none. */
  readonly newRevisionId: Option.Option<number>;
  /** When the new revision was saved, as MediaWiki's ISO 8601 text; `None` when absent. */
  readonly timestamp: Option.Option<string>;
  /** `true` when the content was already as given, so no revision was made. */
  readonly noChange: boolean;
}

const API = "/w/api.php";

/** The Action API codes for a conflict with a newer revision. */
const CONFLICT_CODES = ["editconflict", "edit-conflict"];

const TokenAnswer = Schema.Struct({
  /** The `meta=tokens` result. */
  query: lenientField(
    Schema.Struct({
      /** The tokens asked for. */
      tokens: lenientField(
        Schema.Struct({ /** The CSRF token. */ csrftoken: lenientField(Schema.String) }),
      ),
    }),
  ),
});

/** MediaWiki's token for an anonymous session, which no write accepts. */
const ANONYMOUS_TOKEN = "+\\";

/** A failure carrying an Action API error `code`, as a {@link RequestFailed}. */
const apiFailure = (code: string, info: string) =>
  new RequestFailed({ reason: new ApiErrorFailure({ code, info: Option.some(info) }) });

/** The Action API error code `error` carries, if it is one. */
const apiCodeOf = (error: WikimediaError): Option.Option<string> =>
  Match.value(error).pipe(
    Match.tag("RequestFailed", ({ reason }) =>
      Match.value(reason).pipe(
        Match.tag("ApiErrorFailure", ({ code }) => Option.some(code)),
        Match.orElse(() => Option.none()),
      ),
    ),
    Match.orElse(() => Option.none()),
  );

const isBadToken = (error: WikimediaError) =>
  Option.exists(apiCodeOf(error), (code) => code === "badtoken");

const isConflict = (error: WikimediaError) =>
  Option.exists(apiCodeOf(error), (code) => Array.contains(CONFLICT_CODES, code));

/**
 * A CSRF token for `host`, fetched as the user in {@link Core.WikimediaAuth}
 * (`meta=tokens`). {@link page} and {@link entity} fetch their own, so call
 * this only for a write they don't cover. Fails with {@link Core.RequestFailed}
 * (`notoken`) when the answer has no token, or only the anonymous one.
 */
export const csrfToken = Effect.fn("Edit.csrfToken")(function* (host: string) {
  const client = yield* WikimediaClient;
  const answer = yield* client.getJson(
    {
      host,
      path: API,
      auth: "user",
      params: { action: "query", meta: "tokens", type: "csrf", format: "json", formatversion: "2" },
    },
    TokenAnswer,
  );
  const token = Option.filter(
    Option.fromUndefinedOr(answer.query?.tokens?.csrftoken),
    (value) => String.isNonEmpty(value) && value !== ANONYMOUS_TOKEN,
  );
  return yield* Option.match(token, {
    onNone: () => Effect.fail(apiFailure("notoken", "the wiki returned no CSRF token")),
    onSome: (value) => Effect.succeed(Redacted.make(value)),
  });
});

/**
 * Runs `write` with a fresh CSRF token, and once more with a new one when
 * the wiki answers `badtoken`; any other failure, and a second `badtoken`,
 * is returned as it is.
 */
const withToken = <A, R>(
  host: string,
  write: (token: Redacted.Redacted) => Effect.Effect<A, WikimediaError, R>,
) => {
  const once = Effect.flatMap(csrfToken(host), write);
  return once.pipe(Effect.catchIf(isBadToken, () => once));
};

/** Turns an edit-conflict answer into {@link EditConflict}. */
const conflictAs =
  (target: string, baseRevisionId: number) =>
  <A, R>(effect: Effect.Effect<A, WikimediaError, R>) =>
    effect.pipe(
      Effect.catchIf(isConflict, () => Effect.fail(new EditConflict({ target, baseRevisionId }))),
    );

// ── Pages ─────────────────────────────────────────────────────────────────

/** A page's new text and how to save it, for {@link page}. */
export interface PageChange {
  /** The page's new wikitext, replacing all of it. */
  readonly text: string;
  /** The edit summary. */
  readonly summary: string;
  /**
   * The revision the new text was made from. The wiki refuses the edit with
   * {@link EditConflict} when the page has changed since.
   */
  readonly baseRevisionId: number;
  /** Marks the edit minor. */
  readonly minor?: boolean;
  /** Marks the edit as a bot's, when the account has the bot right. */
  readonly bot?: boolean;
  /** Change tags to apply; each must be enabled on the wiki. */
  readonly tags?: ReadonlyArray<string>;
  /**
   * The retry policy for a `maxlag` or `ratelimited` answer, the only kind
   * an edit is retried after (default {@link Core.RetryPolicy}).
   */
  readonly retry?: RetryOptions;
}

const EditAnswer = Schema.Struct({
  /** The `action=edit` result. */
  edit: lenientField(
    Schema.Struct({
      /** `Success`, or `Failure` (a captcha or an abuse filter, say). */
      result: lenientField(Schema.String),
      /** The page id. */
      pageid: lenientField(Schema.Int),
      /** The page title. */
      title: lenientField(Schema.String),
      /** The revision replaced. */
      oldrevid: lenientField(Schema.Int),
      /** The revision made. */
      newrevid: lenientField(Schema.Int),
      /** When the revision was saved. */
      newtimestamp: lenientField(Schema.String),
      /** Present when nothing changed. */
      nochange: lenientField(Schema.Boolean),
    }),
  ),
});

/**
 * Replaces a page's text (`action=edit`), as the user in
 * {@link Core.WikimediaAuth}. The token travels in the POST body, never the
 * URL, and the request carries `assert` and `maxlag`. Fails with
 * {@link EditConflict} when the page changed after `baseRevisionId`, and
 * with {@link Core.RequestFailed} when the wiki refuses the edit for another
 * reason (`protectedpage`, a captcha, an abuse filter, …).
 *
 * Nothing sends the edit twice, except once more with a new token after
 * `badtoken`, and a retry after a `maxlag` or `ratelimited` answer, which
 * MediaWiki sends without saving. Writing with a bot needs the wiki's bot
 * flag and its community's approval where policy requires them, as on
 * Wikipedia and Wikidata.
 */
export const page = Effect.fn("Edit.page")(function* (
  host: string,
  title: string,
  change: PageChange,
) {
  const target = yield* requireTitle(title);
  const baseRevisionId = yield* requireRevisionId(change.baseRevisionId);
  const client = yield* WikimediaClient;
  const answer = yield* withToken(host, (token) =>
    client.postForm(
      {
        host,
        path: API,
        auth: "user",
        params: { action: "edit", format: "json", formatversion: "2" },
      },
      {
        title: target,
        text: change.text,
        summary: change.summary,
        baserevid: globalThis.String(baseRevisionId),
        ...(change.minor === true && { minor: "1" }),
        ...(change.bot === true && { bot: "1" }),
        ...(change.tags !== undefined && { tags: change.tags.join("|") }),
        token: Redacted.value(token),
      },
      EditAnswer,
      change.retry,
    ),
  ).pipe(conflictAs(target, baseRevisionId));
  const edit = answer.edit ?? {};
  if (edit.result !== "Success") {
    return yield* apiFailure("editfailed", `the wiki answered ${edit.result ?? "no result"}`);
  }

  const result: EditResult = {
    pageId: toNonNegativeInt(edit.pageid),
    title: sanitiseText(edit.title),
    oldRevisionId: toNonNegativeInt(edit.oldrevid),
    newRevisionId: toNonNegativeInt(edit.newrevid),
    timestamp: sanitiseText(edit.newtimestamp),
    noChange: edit.nochange === true,
  };
  return result;
});

// ── Wikidata entities ─────────────────────────────────────────────────────

/** How to save an entity change, for {@link entity}. */
export interface EntityEditOptions {
  /** The edit summary. */
  readonly summary: string;
  /**
   * The revision the change was made from. The wiki refuses the edit with
   * {@link EditConflict} when the entity has changed since.
   */
  readonly baseRevisionId: number;
  /** Marks the edit as a bot's, when the account has the bot right. */
  readonly bot?: boolean;
  /** Change tags to apply; each must be enabled on the wiki. */
  readonly tags?: ReadonlyArray<string>;
  /**
   * The retry policy for a `maxlag` or `ratelimited` answer, the only kind
   * an edit is retried after (default {@link Core.RetryPolicy}).
   */
  readonly retry?: RetryOptions;
}

const EntityAnswer = Schema.Struct({
  /** The edited entity. */
  entity: lenientField(
    Schema.Struct({
      /** The entity id. */
      id: lenientField(Schema.String),
      /** The entity's revision after the edit. */
      lastrevid: lenientField(Schema.Int),
      /** Present when nothing changed. */
      nochange: lenientField(Schema.Union([Schema.Boolean, Schema.String])),
    }),
  ),
});

const JsonText = Schema.fromJsonString(Schema.Unknown);

/**
 * Applies `change` to a Wikidata entity (`wbeditentity`), as the user in
 * {@link Core.WikimediaAuth}. Only the parts `change` names change. Fails
 * with {@link EditConflict} when the entity changed after
 * `options.baseRevisionId`, with {@link Core.InvalidRequest}
 * (`"statementValue"`) for a value it can't write (see
 * {@link encodeEntityChange}), and with {@link Core.RequestFailed} when the
 * wiki refuses the edit for another reason. It is sent as {@link page} is:
 * the token in the body, with `assert` and `maxlag`, and never twice except
 * after `badtoken` or a `maxlag` answer. Wikidata's bot policy applies to
 * automated edits.
 */
export const entity = Effect.fn("Edit.entity")(function* (
  host: string,
  id: EntityId,
  change: EntityChange,
  options: EntityEditOptions,
) {
  const baseRevisionId = yield* requireRevisionId(options.baseRevisionId);
  const data = yield* Effect.flatMap(encodeEntityChange(change), (encoded) =>
    Schema.encodeEffect(JsonText)(encoded).pipe(
      Effect.mapError(() => new InvalidRequest({ kind: "entityChange", value: id })),
    ),
  );
  const client = yield* WikimediaClient;
  const answer = yield* withToken(host, (token) =>
    client.postForm(
      {
        host,
        path: API,
        auth: "user",
        params: { action: "wbeditentity", format: "json", formatversion: "2" },
      },
      {
        id,
        data,
        summary: options.summary,
        baserevid: globalThis.String(baseRevisionId),
        ...(options.bot === true && { bot: "1" }),
        ...(options.tags !== undefined && { tags: options.tags.join("|") }),
        token: Redacted.value(token),
      },
      EntityAnswer,
      options.retry,
    ),
  ).pipe(conflictAs(id, baseRevisionId));

  const edited = answer.entity ?? {};
  const noChange = edited.nochange !== undefined && edited.nochange !== false;
  const result: EditResult = {
    pageId: Option.none(),
    title: sanitiseText(edited.id),
    oldRevisionId: Option.some(baseRevisionId),
    newRevisionId: noChange ? Option.none() : toNonNegativeInt(edited.lastrevid),
    timestamp: Option.none(),
    noChange,
  };
  return result;
});
