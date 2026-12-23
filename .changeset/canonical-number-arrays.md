---
'@nerima-games/mc-save': patch
---

Canonicalizing an array writes its finite numbers directly, which makes sealing and validating chunk records cheaper. The canonical bytes and checksums are unchanged.
