---
"@thomasfosterau/effect-wikimedia": minor
---

Add `Enterprise`, a client for Wikimedia Enterprise. With an Enterprise account (`EnterpriseAuth.layer`, which logs in, refreshes and revokes tokens itself), `article` looks an article up on demand across projects, `projects`, `snapshots` and `chunks` read their metadata, and `downloadSnapshot` / `downloadChunk` stream a snapshot's articles as they download, gunzipped and unpacked without holding the archive in memory. Requests keep to the account's rate (`RequestsPerSecond`, 10 by default).
