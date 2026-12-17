---
"@thomasfosterau/effect-wikimedia": minor
---

Add authenticated and POST requests. `Core.WikimediaClient` gains `postForm`, which sends a form body. A `WikimediaRequest` with `auth: "user"` is sent with a bearer token from the new `Core.WikimediaAuth` service: `layerStatic(token)` for a fixed token, or `layerOAuth2({ host, clientId, clientSecret, refreshToken })` for tokens from a MediaWiki OAuth 2 provider, refreshed when they expire or are refused. On the Action API it carries `assert=user` instead of `origin=*`. `Core.WikimediaError` gains `Core.AuthFailed`, so an exhaustive match on it needs a new case. Anonymous requests are unchanged.
