---
"@thomasfosterau/effect-wikimedia": minor
---

**Breaking:** `Core.RequestFailed` now carries a tagged `reason` (`HttpStatusFailure` with the `status`, `TransportFailure`, `DecodeFailure` or the new `TimeoutFailure`) in place of its `description` field, so a caller can tell a 404 from a changed response shape without matching strings. Recover from one reason with `Effect.catchReason("RequestFailed", "HttpStatusFailure", …)`.

Migration: `error.description` still reads the same text, now derived from the reason. Code that constructs the error, such as a stubbed `WikimediaClient` in tests, passes a reason instead: replace `new Core.RequestFailed({ description: "wikimedia returned HTTP 404" })` with `new Core.RequestFailed({ reason: new Core.HttpStatusFailure({ status: 404 }) })`, and a decode or transport failure with `new Core.DecodeFailure({ cause })` or `new Core.TransportFailure({ cause })`.
