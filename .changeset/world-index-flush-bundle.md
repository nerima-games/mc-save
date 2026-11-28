---
'@nerima-games/mc-save': minor
---

Add a world index (`putWorldIndexEntry`, `listWorldIndex`, `lastPlayedWorld`, and related functions), `flushWithProgress` for chunk flushes with progress reports, and `exportWorld` / `importWorld` for moving one world as a JSON bundle. All three use the existing `saves` store; the IndexedDB layout version is unchanged.
