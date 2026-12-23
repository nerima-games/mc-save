# Public API

The package exports its public API from `src/index.ts`. Internal modules that are not re-exported are not part of the package contract.

## Formats and envelopes

`defineFormat` validates a format name and positive safe-integer version. It returns a `Result` from Effect; handle its failure before passing the format to other APIs. `defineFormatMigration` validates a migration step's source version and transform. Pass a contiguous migration chain through `defineFormat({ migrations })`; each step receives the value decoded by its source schema and returns the next version's encoded payload. `decodeSave` decodes the final payload with the current schema. Future versions and older versions without a complete chain fail with `SaveDecodeError`. `encodeSave` always writes the current format version.

`sealSaveEnvelope` validates and seals an envelope synchronously through `Result`. `validateSaveEnvelope` checks an untrusted envelope and its integrity through an Effect. The default encoded-size limit is `DEFAULT_MAX_SAVE_BYTES`; persistence read and write options can override the applicable limit.

`saveEnvelope` creates a draft. `SaveEnvelopeSchema` and `SaveEnvelopeDraftSchema` validate the corresponding wire shapes. The envelope contains the format name, version, payload, optional extensions, and, once sealed, integrity metadata.

`undefinedFieldsAsNull`, `encodeUndefinedAsNull`, and `restoreNullAsUndefined` handle explicitly named fields whose domain value may be `undefined`. They do not recursively change unrelated `null` values or array elements.

## Persistence and storage

The main operations are `saveTo`, `loadFrom`, and `listFrom`. They use the `StoragePort` Effect service:

- `saveTo` encodes, seals, validates, then writes one value.
- `loadFrom` validates read options before storage lookup, returns `Option.none()` only for a missing key, and revalidates stored data before decoding it.
- `SaveReadOptions.record` identifies a failing load as a save, head, or chunk; `repair` lets a wrapper provide recovery facts. Save and head reads check for a decodable durable previous value by default. For a chunk read, `loadFrom` has no checkpoint context and defaults `lastHealthyRevisionAvailable` to `false`; a wrapper that knows checkpoint status can pass `repair` to override that guidance.
- `listFrom` validates read options before enumerating keys, then returns valid values and per-key decode failures separately. Invalid options and storage failures fail the whole listing; its `corrupt` partition contains decode failures and does not mean every save is safe to delete.
- Decode failures identify the affected save record and include repair guidance. Listing entries omit error causes, which may contain payload data.
- `saveBatch` prepares every entry before one atomic `commitBatch` call.
- `saveDurably` and `loadDurably` use a previous-value key for recovery.
- `withStorageRetry` wraps the storage service with a `StorageRetryPolicy`.
- `writeRevisionedSave` publishes chunks before the head, attempts to restore prior values after a typed write failure, and best-effort removes obsolete chunks after publication.
- `writeRevisionedSaveWithCheckpoint` retains the validated prior revision under caller-defined revision-specific keys before publishing the replacement. `readRevisionedSave` and `loadRetainedRevision` return valid chunks plus per-chunk decode failures, with the actual stored chunk keys in repair metadata.
- `makeWriteQueue` serializes writes. `enqueue` schedules a write; `drain` waits for queued writes and reports the most recent failure not yet observed by `drain`. A later success does not erase that failure.

`StoragePort` exposes `get`, `put`, `remove`, `commitBatch`, `readBatch`, and `keys`. The package provides `makeInMemoryStorage`, `InMemoryStorageLayer`, `makeIndexedDbStorage`, `indexedDbStorageLayer`, and `failingStorageLayer`. Both adapters reject malformed envelope values and sparse or `undefined` batch arrays with `StorageError`; they keep valid empty batches and missing keys distinct. An IndexedDB connection that the browser closed, or that the adapter closed on `versionchange`, is reopened by the next operation: one attempt per operation, and a failed attempt returns the `indexeddb.open` error.

`SaveKey` is a branded key type. For untrusted strings, call `SaveKey.result(raw)` and propagate the `BrandError` before using `.success`. `saveKeyForWorld` already returns `Result<SaveKey, ValidationMessage>`; handle that Result directly.

### Failure kinds

`classifyStorageFailure(error)` maps a `StorageError` or `SaveDecodeError` to a `StorageFailure`, a tagged value with only a `_tag`, so a save-failure screen can choose its reason sentence. The result never includes the storage key, the cause, or the operation text.

| `StorageFailure` | Wording a screen can show (the library returns only the tag) | Comes from |
| --- | --- | --- |
| `QuotaExceeded` | The browser's storage quota is insufficient | `operation` ends with `:quota-exceeded`, which the IndexedDB adapter appends for a `QuotaExceededError` cause |
| `PermissionDenied` | Saving is blocked by browser settings | `operation` ends with `:permission-denied`, which the IndexedDB adapter appends for a `SecurityError` or `NotAllowedError` cause |
| `VersionConflict` | Another tab changed this world | `operation` ends with `:conflict` (`isStorageConflict`): a `commitBatch` whose `expected` value no longer matched, from either adapter or from `importWorld` (`worldBundle.import:conflict`) |
| `Other` | Something went wrong while saving | Everything else |

`SecurityError` and `NotAllowedError` are the only causes treated as permission failures; they are the DOMException names the platform defines for insecure or refused access. `ReadOnlyError` and `VersionError` are not. `Other` also covers import errors such as `worldBundle.import:world-exists`, bundle and save decode errors, a blocked database open (`:blocked`), and an incomplete transaction (`:incomplete`).

## World index, flush progress, and world bundles

These three APIs live in `src/application/` and use only `StoragePort`. They add records to the existing `saves` store and do not change the IndexedDB layout version.

### World index

The world index keeps one summary row per world for the world-list screen: name, mode, difficulty, creation and last-played times, play time, an optional thumbnail, and a flag that records whether the last teardown finished. Each row is a durable save of the `mc-save/world-index` format (version 1) under the key `world-index/<encoded world id>` (`WORLD_INDEX_NAMESPACE`). mc-save reserves the `world-index` namespace: consumers must not store their own data under it, because `listWorldIndex` and `removeWorldIndexEntry` treat every record there as an index row. The format version is the index version; later changes use `defineFormat` migrations.

- `putWorldIndexEntry` validates and writes a row with `saveDurably`. `loadWorldIndexEntry` reads it with `loadDurably`. `updateWorldIndexEntry` loads, applies a caller function, re-validates, and writes. It returns `Option.none()` for an absent row and rejects a function that changes the world id.
- `listWorldIndex` returns `valid` rows sorted by `lastPlayedAt` descending (ties: `createdAt` descending, then world id) and `corrupt` rows as a key and a short reason without the stored cause. A row whose payload world id differs from its key is corrupt. `lastPlayedWorld` returns the first valid row.
- `removeWorldIndexEntry` removes the row and its previous-value key in one `commitBatch`. An absent row is not an error.
- `WorldIndexEntry` fields use the brands `WorldName`, `EpochMillis` (`createdAt`, `lastPlayedAt`), `PlayTimeMillis` (`playTimeMs`), and `ThumbnailBase64`. Each brand constructor enforces the limits above, so build a value with `WorldName.result(raw)` (or the constructor, which throws) before calling `putWorldIndexEntry`.
- Times are caller-supplied epoch milliseconds; mc-save never reads a clock. `updateWorldIndexEntry` is a load followed by a save, not one atomic step. The caller must serialize updates per world, for example under a per-world Web Lock.

### Flush progress

`flushWithProgress(entries, { batchSize?, onProgress? })` commits `SaveBatchEntry` values in order, in groups of `batchSize` (default `DEFAULT_FLUSH_BATCH_SIZE`). It calls `onProgress({ written, total })` before the first group and after each group, and returns the final progress. `batchSize` is a `FlushBatchSize` (positive safe integer), and `written` and `total` are `FlushEntryCount` values (non-negative safe integers).

Each group is atomic; the flush as a whole is not. If a group fails, earlier groups stay committed and the Effect fails with that group's error. Put commit markers last in `entries` and retry by flushing again. A caller that needs all-or-nothing writes uses `saveBatch`.

Because only a group is atomic, reusing the chunk keys that an old head points to can leave a mix of the old head, new chunks, and old chunks when a middle group fails. To keep the old revision readable across a failed flush, either write each revision under different chunk keys or serialize all writes to the same world.

### World bundles

`exportWorld(worldId, { maxBytes? })` returns UTF-8 JSON bytes (`mc-save/world-bundle`, version 1) that hold every envelope of one world. A stored key belongs to a world when its second `/`-separated part is the encoded world id and it is not a `::previous` key. A member key that does not rebuild identically through `saveKeyForWorld` fails the whole export instead of being skipped. The world index row is one of those keys, so it travels with the bundle. Output is deterministic and capped by `DEFAULT_MAX_WORLD_BUNDLE_BYTES`. `maxBytes` is a `SaveMaxBytes`.

`importWorld(bytes, { maxBytes?, maxEntries? })` treats the bytes as untrusted. It checks the byte length before decoding, decodes UTF-8 strictly, validates the header, every key, and every envelope, and writes nothing unless all of them pass. It refuses a world that already has any key, then writes with one `commitBatch` whose puts all expect an absent key. That absence check is per imported key, not an atomic check of the whole world, so the import assumes that world ids do not collide, for example because they are random. A key created by another writer during the import fails with a `StorageError` whose operation is `worldBundle.import:conflict`; other adapter errors keep their operation and cause but lose the key. Errors name locations such as `entries[3]` and never quote file contents or keys from the file. A bundle with a newer version fails with a message that says so. `maxEntries` is a `WorldBundleMaxEntries` (non-negative safe integer), and `maxBytes` is a `SaveMaxBytes`; both are checked again at runtime, so an invalid value fails with `SaveDecodeError`.

The bundle is a single JSON document, not a zip archive. A host that offers a zip file must wrap the bytes itself.

## Save-slice bundles

The save-slice bundle API uses the contracts from `@nerima-games/mc-kernel`:

- `encodeSaveBundle` snapshots and encodes registered slices.
- `decodeSaveBundle` clones and validates an unknown bundle.
- `resolveSaveMigrationPath` finds a unique forward migration path or returns a typed missing/ambiguous-path error.
- `restoreSaveBundle` validates registration coverage, applies migrations, and decodes every slice before calling any restore callback.

Bundle operations expose typed errors for malformed snapshots, missing entries, unregistered slices, missing or ambiguous migration paths, schema errors, and errors from the consumer's restore callbacks. The migration contracts and branded IDs are defined by the kernel; mc-save does not provide local copies.

## Registry and errors

`emptyRegistry`, `registerFormat`, `registerFormats`, `lookupFormat`, and `describeRegistry` provide immutable format registration. Registration returns a `Result` and rejects duplicate names with `DuplicateFormatError`.

Persistence and codec failures use tagged errors such as `StorageError`, `SaveDecodeError`, `MinecraftJavaSaveError`, `MinecraftCompressionError`, `NbtFormatError`, and `AnvilRegionError`. Pure validation helpers and byte codecs may return `Result`; Effectful codecs and storage operations return typed Effects. `minecraftJavaSaveError` and `errorReason` return `Result` values, so formatting or brand failures remain visible in the failure channel.

## Minecraft Java codecs

The package exports codecs for Java modified UTF-8, NBT, gzip/zlib/none/LZ4 compression, Anvil regions, and external `.mcc` chunks. File-level functions encode and decode the supported Minecraft Java save files while preserving unknown NBT fields. Path helpers cover level metadata, player data, stats, advancements, map and world data files, structures, resource packs, and region/entity/POI storage.

Key codec entry points and return types are:

- `encodeMinecraftJavaSave(save, options?)` returns `Effect.Effect<ReadonlyArray<MinecraftJavaSaveFile>, MinecraftJavaSaveError | TypeError>`; `decodeMinecraftJavaSave(files, options?)` returns `Effect.Effect<MinecraftJavaSave, MinecraftJavaSaveError | TypeError>`.
- `validateMinecraftJavaSave(save, resolvedOptions)` and `validateMinecraftJavaSaveFiles(files, resolvedOptions)` return `Result.Result` values with `MinecraftJavaSaveError | TypeError`; `resolveMinecraftJavaSaveOptions(options?)` validates user options and returns the resolved options in `Result.Result<ResolvedMinecraftJavaSaveOptions, MinecraftJavaSaveError | TypeError>`.
- `encodeNbt(document, options?)` and `decodeNbt(bytes, options?)` return `Result.Result` values with `NbtFormatError`.
- `encodeMinecraftNbtFile(document, options?)` and `decodeMinecraftNbtFile(bytes, options?)` return `Effect.Effect` values with NBT, compression, LZ4, or type errors.
- `compressMinecraft(bytes, compression, options?)` and `decompressMinecraft(bytes, compression, options?)` return `Effect.Effect` values with compression or LZ4 errors.
- `encodeMinecraftSessionLock(value)` and `decodeMinecraftSessionLock(bytes)` return `Result.Result` values with `TypeError` on invalid values or bytes.

Coordinate operations use `ChunkCoord`, `ChunkAxis`, `CHUNK_SIZE_XZ`, and `chunkCoord` from `@nerima-games/mc-kernel/domain/coordinates`. `WorldId` is imported from the kernel package root. These types are not redefined by mc-save.

The codecs validate byte, file-count, and total-size limits. They preserve supported unknown wire data but do not define game-specific player or chunk schemas. Anvil compression ID `127` is retained as a custom algorithm payload; mc-save does not decompress an arbitrary custom algorithm.

## 0.6 declaration comparison

The exhaustive packaged declaration comparison is in [`docs/api-migration-0.6.0.md`](./api-migration-0.6.0.md). It includes all changed callable and constructor signatures; exported interface, type alias, and class members; union variant fields; exported constant types; field presence and mutability; class heritage; index signatures; and checked construction paths for the new brands.
