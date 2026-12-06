---
"@thomasfosterau/effect-wikimedia": minor
---

`Core.WikimediaClient` gains layer statics in Effect's service style: `WikimediaClient.layer` (over any `HttpClient`), `WikimediaClient.layerFetch` (over the platform `fetch`) and `WikimediaClient.layerTest(routes, options)`, the real client answering from fixture responses instead of the network, for testing code that uses this package. `routes` maps URL substrings to `Core.WikimediaTestResponse`s (status, a JSON `body` or a `text` body, headers; an array answers in turn), or is a function from the outgoing `Request` to one; `options.onRequest` sees each request as sent. `Core.wikimediaClientLayer` and `Core.wikimediaLayer` stay, as aliases of `WikimediaClient.layer` and `WikimediaClient.layerFetch`, so no migration is needed.
