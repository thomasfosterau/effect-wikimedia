---
"@thomasfosterau/effect-wikimedia": minor
---

`Commons.getFileInfo` now returns the file's licence and attribution as `licence: Option<FileLicence>`: the licence's short name and URL, usage terms, artist, credit line and whether attribution is required, read from the file page's `extmetadata` and reduced to plain text. Code that builds a `FileInfo` value itself now has to set `licence`.
