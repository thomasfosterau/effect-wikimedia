import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpClient, HttpClientRequest } from "effect/http";
import { AuthFailed, UserAgent } from "../core/index.ts";

/** Wikimedia Enterprise's authentication API. */
const AUTH_URL = "https://auth.enterprise.wikimedia.com";

const HOUR_MS = 60 * 60 * 1000;
/** How long an access token lasts when the login answer gives no `expires_in`. */
const ACCESS_LIFETIME_MS = 24 * HOUR_MS;
/** How long a refresh token lasts. */
const REFRESH_LIFETIME_MS = 90 * 24 * HOUR_MS;
/** How many refreshes one refresh token allows. */
const MAX_REFRESHES = 90;
/** How long before a token's expiry it is treated as expired. */
const MARGIN_MS = 5 * 60 * 1000;

/** A Wikimedia Enterprise account's username and password. */
export interface EnterpriseCredentials {
  /** The account's username. */
  readonly username: string;
  /** The account's password, kept `Redacted` so it never reaches a log. */
  readonly password: Redacted.Redacted;
}

const LoginResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.optional(Schema.Finite),
});

const RefreshResponse = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.optional(Schema.Finite),
});

/** The tokens of one login, and when each stops being used (clock milliseconds). */
interface Session {
  readonly access: Redacted.Redacted;
  readonly accessExpiresAt: number;
  readonly refresh: Redacted.Redacted;
  readonly refreshExpiresAt: number;
  readonly refreshesLeft: number;
}

/** When an access token stops being used: `expires_in` seconds from `now`, less the margin. */
const accessExpiry = (now: number, expiresIn?: number) =>
  now + (expiresIn === undefined ? ACCESS_LIFETIME_MS : expiresIn * 1000) - MARGIN_MS;

/** The session with its access token marked as expired, so the next request renews it. */
const expire = (session: Session): Session => ({ ...session, accessExpiresAt: 0 });

/**
 * Where the `Enterprise` client gets its bearer token. Wikimedia Enterprise
 * has accounts of its own, separate from Wikimedia's OAuth (`Core.WikimediaAuth`).
 */
export class EnterpriseAuth extends Context.Service<
  EnterpriseAuth,
  {
    /** The current access token, logging in or refreshing first when needed. */
    readonly accessToken: Effect.Effect<Redacted.Redacted, AuthFailed>;
    /** Forgets the current access token after the API rejected it, so the next request gets a new one. */
    readonly invalidate: Effect.Effect<void>;
  }
>()("effect-wikimedia/EnterpriseAuth") {
  /**
   * Logs in with `credentials` on the first request (`/v1/login`). Access
   * tokens are refreshed five minutes before they expire
   * (`/v1/token-refresh`), and the layer logs in again once the refresh
   * token is spent (90 days or 90 refreshes) or a refresh fails. When the
   * layer's scope closes it revokes the refresh token (`/v1/token-revoke`).
   * Failures are {@link Core.AuthFailed} (`"refreshFailed"`) and carry only
   * the endpoint and HTTP status, never a token or the password.
   */
  static layer(
    credentials: EnterpriseCredentials,
  ): Layer.Layer<EnterpriseAuth, never, HttpClient.HttpClient> {
    return Layer.effect(EnterpriseAuth)(makeSession(credentials));
  }

  /**
   * A fixed access token, such as one copied from the Enterprise dashboard
   * (it lasts 24 hours). A token the API rejects is not replaced: the
   * request fails with {@link Core.AuthFailed} (`"rejected"`).
   */
  static layerToken(token: Redacted.Redacted): Layer.Layer<EnterpriseAuth> {
    return Layer.succeed(EnterpriseAuth)({
      accessToken: Effect.succeed(token),
      invalidate: Effect.void,
    });
  }
}

const makeSession = Effect.fnUntraced(function* (credentials: EnterpriseCredentials) {
  const http = yield* HttpClient.HttpClient;
  const userAgent = yield* UserAgent;
  const tokens = yield* SynchronizedRef.make(Option.none<Session>());

  const post = <S extends Schema.Top>(
    path: string,
    body: Readonly<Record<string, string>>,
    schema: S,
  ) =>
    Effect.gen(function* () {
      const failed = (detail: string) =>
        new AuthFailed({ reason: "refreshFailed", detail: `${path} ${detail}` });
      const response = yield* http
        .execute(
          HttpClientRequest.post(`${AUTH_URL}${path}`).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
            HttpClientRequest.setHeaders({ "user-agent": userAgent, accept: "application/json" }),
          ),
        )
        .pipe(Effect.mapError(() => failed("was unreachable")));
      if (response.status < 200 || response.status >= 300) {
        return yield* failed(`returned HTTP ${response.status}`);
      }
      const json = yield* Effect.mapError(response.json, () => failed("answered with no JSON"));
      return yield* Schema.decodeEffect(schema)(json).pipe(
        Effect.mapError(() => failed("answered in an unexpected shape")),
      );
    });

  const login = Effect.gen(function* () {
    const answer = yield* post(
      "/v1/login",
      { username: credentials.username, password: Redacted.value(credentials.password) },
      LoginResponse,
    );
    const now = yield* Clock.currentTimeMillis;

    return {
      access: Redacted.make(answer.access_token),
      accessExpiresAt: accessExpiry(now, answer.expires_in),
      refresh: Redacted.make(answer.refresh_token),
      refreshExpiresAt: now + REFRESH_LIFETIME_MS - MARGIN_MS,
      refreshesLeft: MAX_REFRESHES,
    } satisfies Session;
  });

  const refresh = (session: Session) =>
    Effect.gen(function* () {
      const answer = yield* post(
        "/v1/token-refresh",
        { username: credentials.username, refresh_token: Redacted.value(session.refresh) },
        RefreshResponse,
      );
      const now = yield* Clock.currentTimeMillis;

      return {
        ...session,
        access: Redacted.make(answer.access_token),
        accessExpiresAt: accessExpiry(now, answer.expires_in),
        refreshesLeft: session.refreshesLeft - 1,
      } satisfies Session;
    });

  const renew = (
    current: Option.Option<Session>,
    now: number,
  ): Effect.Effect<Session, AuthFailed> =>
    Option.match(current, {
      onNone: () => login,
      onSome: (session) => {
        if (now < session.accessExpiresAt) return Effect.succeed(session);
        const refreshable = session.refreshesLeft > 0 && now < session.refreshExpiresAt;
        return refreshable ? refresh(session).pipe(Effect.catch(() => login)) : login;
      },
    });

  yield* Effect.addFinalizer(() =>
    SynchronizedRef.get(tokens).pipe(
      Effect.flatMap((current) =>
        Option.match(current, {
          onNone: () => Effect.void,
          onSome: (session) =>
            Effect.ignore(
              http.execute(
                HttpClientRequest.post(`${AUTH_URL}/v1/token-revoke`).pipe(
                  HttpClientRequest.bodyJsonUnsafe({
                    refresh_token: Redacted.value(session.refresh),
                  }),
                  HttpClientRequest.setHeaders({ "user-agent": userAgent }),
                ),
              ),
            ),
        }),
      ),
    ),
  );

  return EnterpriseAuth.of({
    accessToken: SynchronizedRef.modifyEffect(tokens, (current) =>
      Effect.gen(function* () {
        const session = yield* renew(current, yield* Clock.currentTimeMillis);

        return [session.access, Option.some(session)] as const;
      }),
    ),
    invalidate: SynchronizedRef.update(tokens, Option.map(expire)),
  });
});
