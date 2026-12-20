---
"@thomasfosterau/effect-wikimedia": patch
---

Validate `Core.WikimediaRequest.path` before constructing request URLs, rejecting authority-override payloads, backslashes and control characters. `Core.WikimediaClient` now refuses HTTP redirects instead of following them, so requests and credentials cannot leave the validated Wikimedia host through a redirect.
