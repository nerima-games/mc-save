/**
 * The world index: one small summary row per world, for the world-list screen.
 *
 * Rows are ordinary durable envelopes in the existing `saves` store under
 * `world-index/<encoded world id>`, so the store layout does not change and a
 * torn write falls back to the previous row. The index is a cache of
 * presentation data; it never holds world data and is never needed to decode a
 * world.
 *
 * Everything read from storage is treated as untrusted: a row is accepted only
 * if it decodes under the format schema and its payload names the world its key
 * names. A bad row is reported, never fatal to the rest of the listing.
 */
import { DIFFICULTIES, GAME_MODES, WorldId, type Difficulty, type GameMode } from '@nerima-games/mc-kernel'
import { Effect, Option, Result, Schema, SchemaIssue } from 'effect'
import { SaveKeyNamespace, SaveMaxBytes, ValidationMessage } from '../domain/brand-types.js'
import { durablePreviousKey, isDurablePreviousKey } from '../domain/durable-key.js'
import { loadDurably, saveDurably } from '../domain/durable-save.js'
import { SaveDecodeError, type StorageError } from '../domain/errors.js'
import { defineFormat, type SaveFormat } from '../domain/format.js'
import type { SaveKey } from '../domain/save-key.js'
import { saveKeyForWorld } from '../domain/save-key.js'
import { StoragePort } from '../domain/storage-port.js'

const NAME_MAX_LENGTH = 64
const THUMBNAIL_MAX_LENGTH = 65_536
// A row is a few hundred bytes plus the thumbnail. A tighter read bound than the
// 16 MiB default keeps a hostile or bloated row from being fully decoded when the
// world list is built.
const WORLD_INDEX_MAX_BYTES: SaveMaxBytes = SaveMaxBytes(2 * THUMBNAIL_MAX_LENGTH)

const FORMAT_NAME = 'mc-save/world-index'
const FORMAT_VERSION = 1

// Canonical base64 (RFC 4648, with padding): whole quads, `=` only at the end.
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u

/** Reserved key namespace; the full key is `world-index/<encoded world id>`. */
export const WORLD_INDEX_NAMESPACE: SaveKeyNamespace = SaveKeyNamespace('world-index')

const KEY_PREFIX = `${WORLD_INDEX_NAMESPACE}/`

/**
 * One row of the world list.
 *
 * `createdAt` and `lastPlayedAt` are epoch milliseconds supplied by the caller;
 * this module never reads a clock. An absent `thumbnail` means "draw the plain
 * biome-colour tile".
 */
export type WorldIndexEntry = {
  readonly worldId: WorldId
  /** Non-blank after trimming, at most 64 characters. */
  readonly name: string
  readonly mode: GameMode
  readonly difficulty: Difficulty
  readonly createdAt: number
  readonly lastPlayedAt: number
  readonly playTimeMs: number
  /** Base64 of a small image, at most 65536 characters. */
  readonly thumbnail?: string
  /** Whether the last teardown of the world ran to completion. */
  readonly teardownComplete: boolean
}

type WorldIndexEntryEncoded = Omit<WorldIndexEntry, 'worldId'> & { readonly worldId: string }

const worldIdSchema = Schema.fromBrand('WorldId', WorldId)(Schema.String)

const epochMillisSchema = Schema.Number.pipe(
  Schema.check(Schema.makeFilter((value) => (Number.isSafeInteger(value) && value >= 0) || 'must be a non-negative safe integer')),
)

const nameSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => value.trim().length > 0 || 'must not be blank'),
    Schema.makeFilter((value) => value.length <= NAME_MAX_LENGTH || 'must be at most 64 characters'),
  ),
)

const thumbnailSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (value) =>
        (value.length > 0 && value.length <= THUMBNAIL_MAX_LENGTH && BASE64_PATTERN.test(value)) ||
        'must be non-empty base64 of at most 65536 characters',
    ),
  ),
)

const worldIndexEntrySchema: Schema.Codec<WorldIndexEntry, WorldIndexEntryEncoded> = Schema.Struct({
  worldId: worldIdSchema,
  name: nameSchema,
  mode: Schema.Literals(GAME_MODES),
  difficulty: Schema.Literals(DIFFICULTIES),
  createdAt: epochMillisSchema,
  lastPlayedAt: epochMillisSchema,
  playTimeMs: epochMillisSchema,
  thumbnail: Schema.optionalKey(thumbnailSchema),
  teardownComplete: Schema.Boolean,
}).pipe(
  Schema.check(
    Schema.makeFilter((entry) =>
      entry.lastPlayedAt >= entry.createdAt
        ? undefined
        : { path: ['lastPlayedAt'], issue: 'must not be earlier than createdAt' },
    ),
  ),
)

/** A row that could not be used. `reason` never carries the stored payload. */
export type WorldIndexCorruptRow = {
  readonly key: SaveKey
  readonly reason: ValidationMessage
}

export type WorldIndexListing = {
  /** Most recently played first; ties by `createdAt` descending, then `worldId` ascending. */
  readonly valid: ReadonlyArray<WorldIndexEntry>
  readonly corrupt: ReadonlyArray<WorldIndexCorruptRow>
}

/**
 * The index format. Its version is the index version; a later layout adds a
 * migration through `defineFormat`. The result is exposed unopened so that a
 * definition failure stays a typed value instead of an exception at import time.
 */
export const WORLD_INDEX_FORMAT: Result.Result<
  SaveFormat<WorldIndexEntry, WorldIndexEntryEncoded>,
  ReadonlyArray<ValidationMessage>
> = defineFormat({ name: FORMAT_NAME, version: FORMAT_VERSION, schema: worldIndexEntrySchema })

type IndexError = StorageError | SaveDecodeError

const invalid = (reason: string): SaveDecodeError =>
  new SaveDecodeError({ format: FORMAT_NAME, version: FORMAT_VERSION, reason })

const withFormat = <A>(
  use: (format: SaveFormat<WorldIndexEntry, WorldIndexEntryEncoded>) => Effect.Effect<A, IndexError, StoragePort>,
): Effect.Effect<A, IndexError, StoragePort> =>
  // The definition arguments are constants, so a failure here is a programming error, not a runtime condition.
  Effect.fromResult(WORLD_INDEX_FORMAT).pipe(Effect.orDie, Effect.flatMap(use))

// Schema issues quote the offending input, and a thumbnail can be 64 KiB, so the
// reason names only the failing fields.
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: () => 'invalid',
  checkHook: () => undefined,
})

const validateEntry = (value: unknown): Result.Result<WorldIndexEntry, ValidationMessage> => {
  const decoded = Result.try({
    try: () => Schema.decodeUnknownResult(worldIndexEntrySchema)(value, { errors: 'all' }),
    catch: () => ValidationMessage('world index entry could not be read'),
  })
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
  if (Result.isSuccess(decoded.success)) return Result.succeed(decoded.success.success)
  const fields = new Set(
    formatIssues(decoded.success.failure.issue).issues.map((issue) =>
      issue.path === undefined || issue.path.length === 0 ? 'entry' : issue.path.map(String).join('.'),
    ),
  )
  return Result.fail(ValidationMessage(`invalid world index entry: ${[...fields].join(', ')}`))
}

const validated = (value: unknown): Effect.Effect<WorldIndexEntry, SaveDecodeError> =>
  Effect.fromResult(Result.mapError(validateEntry(value), invalid))

/** The storage key of a world's row. */
export const worldIndexKey = (worldId: WorldId): Result.Result<SaveKey, ValidationMessage> =>
  saveKeyForWorld(worldId, WORLD_INDEX_NAMESPACE)

const keyOf = (worldId: WorldId): Effect.Effect<SaveKey, SaveDecodeError> =>
  Effect.fromResult(Result.mapError(worldIndexKey(worldId), invalid))

/** Validate `entry` and write it durably; a torn write leaves the previous row readable. */
export const putWorldIndexEntry = (
  entry: WorldIndexEntry,
): Effect.Effect<void, IndexError, StoragePort> =>
  Effect.gen(function* () {
    const checked = yield* validated(entry)
    const key = yield* keyOf(checked.worldId)
    yield* withFormat((format) => saveDurably(format, key, checked, { maxBytes: WORLD_INDEX_MAX_BYTES }))
  })

/**
 * Read one row. `none` when the world has no row.
 *
 * A row whose payload names a different world than its key is corrupt, not
 * valid: it would otherwise let one world's list entry masquerade as another's.
 */
export const loadWorldIndexEntry = (
  worldId: WorldId,
): Effect.Effect<Option.Option<WorldIndexEntry>, IndexError, StoragePort> =>
  Effect.gen(function* () {
    const key = yield* keyOf(worldId)
    const stored = yield* withFormat((format) => loadDurably(format, key, WORLD_INDEX_MAX_BYTES))
    if (Option.isSome(stored) && stored.value.worldId !== worldId) {
      return yield* invalid('the stored world id does not match the key it is stored under')
    }
    return stored
  })

/**
 * Read-modify-write one row. `none` when the world has no row.
 *
 * The result of `update` is validated again and must keep the world id.
 * Load and save are two storage steps, not one atomic step: callers serialize
 * updates per world (the host holds a per-world Web Lock) or a concurrent
 * update can be lost.
 */
export const updateWorldIndexEntry = (
  worldId: WorldId,
  update: (entry: WorldIndexEntry) => WorldIndexEntry,
): Effect.Effect<Option.Option<WorldIndexEntry>, IndexError, StoragePort> =>
  Effect.gen(function* () {
    const current = yield* loadWorldIndexEntry(worldId)
    if (Option.isNone(current)) return Option.none<WorldIndexEntry>()
    const entry = current.value
    const updated = yield* Effect.try({
      try: () => update(entry),
      catch: () => invalid('the world index update function threw'),
    })
    const checked = yield* validated(updated)
    if (checked.worldId !== worldId) {
      return yield* invalid('a world index update must not change the world id')
    }
    yield* putWorldIndexEntry(checked)
    return Option.some(checked)
  })

// Only keys of the exact shape `world-index/<one segment>` are candidates, which
// leaves out `::previous` records, other namespaces, and unrelated keys.
const worldSegmentOf = (key: SaveKey): string | undefined => {
  if (isDurablePreviousKey(key) || !key.startsWith(KEY_PREFIX)) return undefined
  const segment = key.slice(KEY_PREFIX.length)
  return segment.length === 0 || segment.includes('/') ? undefined : segment
}

// A key we could have written decodes to a world id that encodes back to the same
// key; anything else cannot be addressed by `loadWorldIndexEntry`.
const worldIdOfKey = (key: SaveKey, segment: string): Result.Result<WorldId, ValidationMessage> =>
  Result.flatMap(
    Result.flatMap(
      Result.try({
        try: () => decodeURIComponent(segment),
        catch: () => ValidationMessage('the world index key is not valid percent-encoding'),
      }),
      (decoded) => Result.mapError(WorldId.result(decoded), () => ValidationMessage('the world index key names no valid world id')),
    ),
    (worldId) =>
      Result.flatMap(worldIndexKey(worldId), (canonical) =>
        canonical === key
          ? Result.succeed(worldId)
          : Result.fail(ValidationMessage('the world index key is not the canonical encoding of its world id')),
      ),
  )

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const byRecency = (left: WorldIndexEntry, right: WorldIndexEntry): number =>
  right.lastPlayedAt - left.lastPlayedAt ||
  right.createdAt - left.createdAt ||
  compareText(left.worldId, right.worldId)

type RowOutcome = Result.Result<Option.Option<WorldIndexEntry>, WorldIndexCorruptRow>

/**
 * Every world's row, with unusable rows reported instead of failing the list.
 *
 * Each row is read through the durable path, so a corrupt latest row falls back
 * to its previous row. A decode failure becomes a `corrupt` item without its
 * cause. A storage failure fails the whole listing because the list could not
 * be completed.
 */
export const listWorldIndex = (): Effect.Effect<WorldIndexListing, IndexError, StoragePort> =>
  Effect.gen(function* () {
    const storage = yield* StoragePort
    const keys = yield* storage.keys
    const valid: Array<WorldIndexEntry> = []
    const corrupt: Array<WorldIndexCorruptRow> = []

    for (const key of keys) {
      const segment = worldSegmentOf(key)
      if (segment === undefined) continue
      const worldId = worldIdOfKey(key, segment)
      if (Result.isFailure(worldId)) {
        corrupt.push({ key, reason: worldId.failure })
        continue
      }
      const outcome: RowOutcome = yield* loadWorldIndexEntry(worldId.success).pipe(
        Effect.map((entry): RowOutcome => Result.succeed(entry)),
        Effect.catchTags({
          SaveDecodeError: (error) =>
            Effect.succeed<RowOutcome>(Result.fail({ key, reason: ValidationMessage(error.reason) })),
        }),
      )
      if (Result.isFailure(outcome)) corrupt.push(outcome.failure)
      // `none` means the row was removed between enumerating keys and reading it.
      else if (Option.isSome(outcome.success)) valid.push(outcome.success.value)
    }

    return { valid: valid.toSorted(byRecency), corrupt }
  })

/** The most recently played world, for the "continue" button. */
export const lastPlayedWorld = (): Effect.Effect<Option.Option<WorldIndexEntry>, IndexError, StoragePort> =>
  listWorldIndex().pipe(Effect.map((listing) => Option.fromIterable(listing.valid)))

/** Remove a world's row and its `::previous` record in one atomic batch. A missing row is not an error. */
export const removeWorldIndexEntry = (
  worldId: WorldId,
): Effect.Effect<void, IndexError, StoragePort> =>
  Effect.gen(function* () {
    const key = yield* keyOf(worldId)
    const storage = yield* StoragePort
    yield* storage.commitBatch([
      { _tag: 'Remove', key },
      { _tag: 'Remove', key: durablePreviousKey(key) },
    ])
  })
