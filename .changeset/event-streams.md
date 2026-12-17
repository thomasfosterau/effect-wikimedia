---
"@thomasfosterau/effect-wikimedia": minor
---

Add the `EventStreams` namespace: Wikimedia's change feeds (`recentchange`, `revision-create`, `page-create`, `page-move`) as a `Stream` of typed events that reconnects and resumes with `Last-Event-ID`. `Core.WikimediaClient` gains `getStream`, a streaming GET; a hand-written `WikimediaClient` stub needs the new member.
