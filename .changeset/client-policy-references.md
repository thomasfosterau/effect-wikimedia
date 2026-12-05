---
"@thomasfosterau/effect-wikimedia": minor
---

`Core.WikimediaClient` gains a per-attempt time limit, `Core.RequestTimeout` (2 minutes by default); an attempt that runs over fails as `Core.RequestFailed` with a `TimeoutFailure` reason and isn't retried. The `maxlag` retry is now an `Effect.retry` over `Core.maxlagSchedule(options)`, a `Schedule` you can combine with your own, and its default comes from `Core.RetryPolicy`, a reference you can set for a whole program with `Effect.provideService(Core.RetryPolicy, options)` instead of passing `retry` to each call; a `retry` argument still wins. Each wait is logged at `Debug` level, and each attempt runs in a `WikimediaClient.attempt` span annotated with the host, path and status. `Core.userAgentFromConfig` sets `Core.UserAgent` from `WIKIMEDIA_USER_AGENT`.
