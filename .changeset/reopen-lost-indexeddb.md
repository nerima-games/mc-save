---
"@nerima-games/mc-save": patch
---

The IndexedDB adapter reopens a connection that was lost: the next operation opens the database again, once, and returns the open failure when that does not succeed. Until now every operation failed until the page was reloaded.
