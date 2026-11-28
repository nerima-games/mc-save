---
'@nerima-games/mc-save': minor
---

Add `classifyStorageFailure` and `isStorageConflict` so a save-failure screen can choose wording from a key-free `StorageFailure` kind (`QuotaExceeded`, `PermissionDenied`, `VersionConflict`, `Other`), and mark IndexedDB `SecurityError` and `NotAllowedError` failures with a `:permission-denied` operation suffix.
