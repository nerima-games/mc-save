import { WorldId } from '@nerima-games/mc-kernel'
import { Effect, Option, Result } from 'effect'
import { describe, expect } from 'vitest'
import {
  EpochMillis,
  PlayTimeMillis,
  StorageOperation,
  ThumbnailBase64,
  WorldName,
} from '../src/domain/brand-types.js'
import { durablePreviousKey } from '../src/domain/durable-key.js'
import type { SaveEnvelope } from '../src/domain/envelope.js'
import { StorageError } from '../src/domain/errors.js'
import {
  failingStorageLayer,
  InMemoryStorageLayer,
  makeInMemoryStorage,
  SaveKey,
  StoragePort,
  type StorageMutation,
  type StorageService,
} from '../src/domain/storage-port.js'
import {
  listWorldIndex,
  lastPlayedWorld,
  loadWorldIndexEntry,
  putWorldIndexEntry,
  removeWorldIndexEntry,
  updateWorldIndexEntry,
  WORLD_INDEX_FORMAT,
  WORLD_INDEX_NAMESPACE,
  worldIndexKey,
  type WorldIndexEntry,
} from '../src/application/world-index.js'
import { effect } from './support/effect-test.js'
import { sealedTestEnvelope } from './support/save-envelope.js'

const FORMAT_NAME = 'mc-save/world-index'

// Widens a value's static type to `T` with no runtime transformation and no type
// assertion, so a test can hand the code under test a value the types forbid.
const widen = <T,>(value: unknown): T => {
  const bag: Record<string, any> = {}
  bag['value'] = value
  return bag['value']
}

// The branded fields are overridden with plain values, which `entry` brands through the constructors.
type PlainFields = {
  readonly name: string
  readonly createdAt: number
  readonly lastPlayedAt: number
  readonly playTimeMs: number
  readonly thumbnail: string
}
type EntryOverrides = Partial<Omit<WorldIndexEntry, keyof PlainFields> & PlainFields>

const entry = (overrides: EntryOverrides = {}): WorldIndexEntry => {
  const { name = 'Alpha', createdAt = 1_000, lastPlayedAt = 2_000, playTimeMs = 500, thumbnail, ...rest } = overrides
  return {
    worldId: WorldId('alpha'),
    mode: 'survival',
    difficulty: 'normal',
    teardownComplete: true,
    ...rest,
    name: WorldName(name),
    createdAt: EpochMillis(createdAt),
    lastPlayedAt: EpochMillis(lastPlayedAt),
    playTimeMs: PlayTimeMillis(playTimeMs),
    ...(thumbnail === undefined ? {} : { thumbnail: ThumbnailBase64(thumbnail) }),
  }
}

// A row whose plain overrides skip the brand constructors, for values the constructors reject.
const invalidEntry = (overrides: EntryOverrides): WorldIndexEntry => widen<WorldIndexEntry>({ ...entry(), ...overrides })

const keyOf = (worldId: string): ReturnType<typeof SaveKey> => SaveKey(`world-index/${encodeURIComponent(worldId)}`)

const withStorage = <A, E>(body: Effect.Effect<A, E, StoragePort>): Effect.Effect<A, E> =>
  body.pipe(Effect.provide(InMemoryStorageLayer))

const keysOf = Effect.gen(function* () {
  const storage = yield* StoragePort
  return yield* storage.keys
})

const THUMBNAIL = 'aGVsbG8='

// A torn write: the envelope is well-formed but its payload no longer matches the
// checksum sealed over the original payload.
const tornEnvelope = (payload: WorldIndexEntry): SaveEnvelope => ({
  ...sealedTestEnvelope(FORMAT_NAME, 1, entry({ name: 'Original' })),
  payload,
})

describe('world index format and key', () => {
  effect('defines the format as mc-save/world-index version 1', () =>
    Effect.sync(() => {
      expect(Result.isSuccess(WORLD_INDEX_FORMAT)).toBe(true)
      if (Result.isSuccess(WORLD_INDEX_FORMAT)) {
        expect(WORLD_INDEX_FORMAT.success.name).toBe(FORMAT_NAME)
        expect(WORLD_INDEX_FORMAT.success.version).toBe(1)
      }
      expect(WORLD_INDEX_NAMESPACE).toBe('world-index')
    }),
  )

  effect('percent-encodes a world id into one key segment', () =>
    Effect.sync(() => {
      const key = worldIndexKey(WorldId('a/b c'))
      expect(key).toStrictEqual(Result.succeed(SaveKey('world-index/a%2Fb%20c')))
    }),
  )

  effect('rejects a blank world id without producing a key', () =>
    withStorage(
      Effect.gen(function* () {
        const blank = widen<WorldId>('   ')
        expect(Result.isFailure(worldIndexKey(blank))).toBe(true)
        expect(yield* Effect.flip(loadWorldIndexEntry(blank))).toMatchObject({ _tag: 'SaveDecodeError' })
        expect(yield* Effect.flip(removeWorldIndexEntry(blank))).toMatchObject({ _tag: 'SaveDecodeError' })
        expect(yield* keysOf).toStrictEqual([])
      }),
    ),
  )
})

describe('putWorldIndexEntry and loadWorldIndexEntry', () => {
  effect('round-trips a row with and without a thumbnail under the reserved key', () =>
    withStorage(
      Effect.gen(function* () {
        const withThumbnail = entry({ thumbnail: THUMBNAIL })
        const plain = entry({ worldId: WorldId('beta'), name: 'Beta' })
        yield* putWorldIndexEntry(withThumbnail)
        yield* putWorldIndexEntry(plain)

        expect(yield* keysOf).toStrictEqual([keyOf('alpha'), keyOf('beta')])
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(withThumbnail))
        const loadedPlain = yield* loadWorldIndexEntry(WorldId('beta'))
        expect(loadedPlain).toStrictEqual(Option.some(plain))
        expect(Option.isSome(loadedPlain) && 'thumbnail' in loadedPlain.value).toBe(false)
        expect(yield* loadWorldIndexEntry(WorldId('missing'))).toStrictEqual(Option.none())
      }),
    ),
  )

  effect('keeps the previous row beside the latest one on overwrite', () =>
    withStorage(
      Effect.gen(function* () {
        yield* putWorldIndexEntry(entry({ name: 'First' }))
        yield* putWorldIndexEntry(entry({ name: 'Second' }))

        expect(yield* keysOf).toStrictEqual([keyOf('alpha'), durablePreviousKey(keyOf('alpha'))])
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(entry({ name: 'Second' })))
      }),
    ),
  )

  effect('accepts the boundary values of every bounded field', () =>
    withStorage(
      Effect.gen(function* () {
        const boundary = entry({
          name: 'n'.repeat(64),
          createdAt: 0,
          lastPlayedAt: Number.MAX_SAFE_INTEGER,
          playTimeMs: Number.MAX_SAFE_INTEGER,
          thumbnail: 'A'.repeat(65_536),
        })
        yield* putWorldIndexEntry(boundary)
        yield* putWorldIndexEntry(entry({ worldId: WorldId('equal'), createdAt: 7, lastPlayedAt: 7 }))

        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(boundary))
        expect(Option.isSome(yield* loadWorldIndexEntry(WorldId('equal')))).toBe(true)
      }),
    ),
  )

  effect('rejects invalid rows with a field-naming reason and writes nothing', () =>
    withStorage(
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [string, WorldIndexEntry, string]> = [
          ['blank name', invalidEntry({ name: '   ' }), 'name'],
          ['empty name', invalidEntry({ name: '' }), 'name'],
          ['65-character name', invalidEntry({ name: 'n'.repeat(65) }), 'name'],
          ['negative createdAt', invalidEntry({ createdAt: -1 }), 'createdAt'],
          ['negative lastPlayedAt', invalidEntry({ lastPlayedAt: -1, createdAt: -2 }), 'createdAt, lastPlayedAt'],
          ['negative playTimeMs', invalidEntry({ playTimeMs: -1 }), 'playTimeMs'],
          ['fractional playTimeMs', invalidEntry({ playTimeMs: 1.5 }), 'playTimeMs'],
          ['unsafe createdAt', invalidEntry({ createdAt: Number.MAX_SAFE_INTEGER + 1, lastPlayedAt: Number.MAX_SAFE_INTEGER + 2 }), 'createdAt, lastPlayedAt'],
          ['NaN playTimeMs', invalidEntry({ playTimeMs: Number.NaN }), 'playTimeMs'],
          ['lastPlayedAt before createdAt', entry({ createdAt: 2_000, lastPlayedAt: 1_999 }), 'lastPlayedAt'],
          ['oversize thumbnail', invalidEntry({ thumbnail: 'A'.repeat(65_540) }), 'thumbnail'],
          ['non-base64 thumbnail', invalidEntry({ thumbnail: 'not base64!' }), 'thumbnail'],
          ['unpadded thumbnail', invalidEntry({ thumbnail: 'aGVsbG8' }), 'thumbnail'],
          ['misplaced padding', invalidEntry({ thumbnail: 'aG=sbG8=' }), 'thumbnail'],
          ['empty thumbnail', invalidEntry({ thumbnail: '' }), 'thumbnail'],
          ['unknown mode', widen<WorldIndexEntry>({ ...entry(), mode: 'hardcore' }), 'mode'],
          ['unknown difficulty', widen<WorldIndexEntry>({ ...entry(), difficulty: 'nightmare' }), 'difficulty'],
          ['non-boolean teardownComplete', widen<WorldIndexEntry>({ ...entry(), teardownComplete: 'yes' }), 'teardownComplete'],
          ['undefined thumbnail', widen<WorldIndexEntry>({ ...entry(), thumbnail: undefined }), 'thumbnail'],
          ['non-object row', widen<WorldIndexEntry>(null), 'entry'],
        ]
        for (const [label, candidate, field] of cases) {
          const error = yield* Effect.flip(putWorldIndexEntry(candidate))
          expect(error, label).toMatchObject({
            _tag: 'SaveDecodeError',
            reason: `invalid world index entry: ${field}`,
          })
        }
        expect(yield* keysOf).toStrictEqual([])
      }),
    ),
  )

  effect('reports a row whose fields cannot be read as a decode error and writes nothing', () =>
    withStorage(
      Effect.gen(function* () {
        const unreadable = Object.defineProperty({ ...entry() }, 'name', {
          enumerable: true,
          get: () => {
            throw new Error('getter exploded')
          },
        })
        const error = yield* Effect.flip(putWorldIndexEntry(widen<WorldIndexEntry>(unreadable)))
        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'world index entry could not be read' })
        expect(yield* keysOf).toStrictEqual([])
      }),
    ),
  )

  effect('does not echo an oversize thumbnail in the rejection reason', () =>
    withStorage(
      Effect.gen(function* () {
        const error = yield* Effect.flip(putWorldIndexEntry(invalidEntry({ thumbnail: `${'A'.repeat(65_536)}!` })))
        expect(JSON.stringify(error.message).length).toBeLessThan(200)
        expect(error).not.toHaveProperty('cause')
      }),
    ),
  )
})

describe('updateWorldIndexEntry', () => {
  effect('persists both teardown flag transitions and preserves other worlds through deletion', () =>
    withStorage(
      Effect.gen(function* () {
        for (const initial of [false, true]) {
          const alpha = entry({ teardownComplete: initial })
          const beta = entry({ worldId: WorldId('beta'), teardownComplete: !initial })
          yield* putWorldIndexEntry(alpha)
          yield* putWorldIndexEntry(beta)
          for (const flag of [!initial, initial]) {
            const expected = { ...alpha, teardownComplete: flag }
            expect(yield* updateWorldIndexEntry(alpha.worldId, (row) => ({ ...row, teardownComplete: flag }))).toStrictEqual(Option.some(expected))
            expect(yield* loadWorldIndexEntry(alpha.worldId)).toStrictEqual(Option.some(expected))
            expect((yield* listWorldIndex()).valid).toContainEqual(expected)
            expect(yield* loadWorldIndexEntry(beta.worldId)).toStrictEqual(Option.some(beta))
          }
          yield* removeWorldIndexEntry(alpha.worldId)
          expect(yield* loadWorldIndexEntry(alpha.worldId)).toStrictEqual(Option.none())
          expect((yield* listWorldIndex()).valid).toStrictEqual([beta])
          yield* removeWorldIndexEntry(beta.worldId)
        }
      }),
    ),
  )

  effect('applies the update, returns the new row and keeps the old one as previous', () =>
    withStorage(
      Effect.gen(function* () {
        yield* putWorldIndexEntry(entry())

        const updated = yield* updateWorldIndexEntry(WorldId('alpha'), (current) => ({
          ...current,
          lastPlayedAt: EpochMillis(9_000),
          playTimeMs: PlayTimeMillis(current.playTimeMs + 100),
        }))

        const expected = entry({ lastPlayedAt: 9_000, playTimeMs: 600 })
        expect(updated).toStrictEqual(Option.some(expected))
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(expected))
        expect(yield* keysOf).toContain(durablePreviousKey(keyOf('alpha')))
      }),
    ),
  )

  effect('returns none for an absent row without calling update or writing', () =>
    withStorage(
      Effect.gen(function* () {
        let calls = 0
        const result = yield* updateWorldIndexEntry(WorldId('missing'), (current) => {
          calls += 1
          return current
        })

        expect(result).toStrictEqual(Option.none())
        expect(calls).toBe(0)
        expect(yield* keysOf).toStrictEqual([])
      }),
    ),
  )

  effect('rejects an update that changes the world id and leaves the row untouched', () =>
    withStorage(
      Effect.gen(function* () {
        yield* putWorldIndexEntry(entry())

        const error = yield* Effect.flip(
          updateWorldIndexEntry(WorldId('alpha'), (current) => ({ ...current, worldId: WorldId('beta') })),
        )

        expect(error).toMatchObject({
          _tag: 'SaveDecodeError',
          reason: 'a world index update must not change the world id',
        })
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(entry()))
        expect(yield* loadWorldIndexEntry(WorldId('beta'))).toStrictEqual(Option.none())
        expect(yield* keysOf).toStrictEqual([keyOf('alpha')])
      }),
    ),
  )

  effect('re-validates the updated row', () =>
    withStorage(
      Effect.gen(function* () {
        yield* putWorldIndexEntry(entry())

        const blankName = yield* Effect.flip(
          updateWorldIndexEntry(WorldId('alpha'), (current) => ({ ...current, name: widen<WorldName>(' ') })),
        )
        const timeTravel = yield* Effect.flip(
          updateWorldIndexEntry(WorldId('alpha'), (current) => ({ ...current, lastPlayedAt: widen<EpochMillis>(current.createdAt - 1) })),
        )

        expect(blankName).toMatchObject({ _tag: 'SaveDecodeError', reason: 'invalid world index entry: name' })
        expect(timeTravel).toMatchObject({ _tag: 'SaveDecodeError', reason: 'invalid world index entry: lastPlayedAt' })
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(entry()))
      }),
    ),
  )

  effect('reports an update function that throws as a decode error', () =>
    withStorage(
      Effect.gen(function* () {
        yield* putWorldIndexEntry(entry())

        const error = yield* Effect.flip(
          updateWorldIndexEntry(WorldId('alpha'), () => {
            throw new Error('boom')
          }),
        )

        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'the world index update function threw' })
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(entry()))
      }),
    ),
  )
})

describe('listWorldIndex and lastPlayedWorld', () => {
  effect('lists nothing for an empty store', () =>
    withStorage(
      Effect.gen(function* () {
        expect(yield* listWorldIndex()).toStrictEqual({ valid: [], corrupt: [] })
        expect(yield* lastPlayedWorld()).toStrictEqual(Option.none())
      }),
    ),
  )

  effect('orders by lastPlayedAt desc, then createdAt desc, then worldId asc', () =>
    withStorage(
      Effect.gen(function* () {
        const newest = entry({ worldId: WorldId('newest'), lastPlayedAt: 900, createdAt: 10 })
        const midA = entry({ worldId: WorldId('mid-a'), lastPlayedAt: 300, createdAt: 200 })
        const midB = entry({ worldId: WorldId('mid-b'), lastPlayedAt: 300, createdAt: 200 })
        const tieCreated = entry({ worldId: WorldId('tie-created'), lastPlayedAt: 300, createdAt: 100 })
        const oldest = entry({ worldId: WorldId('z-old'), lastPlayedAt: 100, createdAt: 50 })
        for (const row of [midB, oldest, tieCreated, newest, midA]) yield* putWorldIndexEntry(row)

        const listing = yield* listWorldIndex()

        expect(listing.valid).toStrictEqual([newest, midA, midB, tieCreated, oldest])
        expect(listing.corrupt).toStrictEqual([])
        expect(yield* lastPlayedWorld()).toStrictEqual(Option.some(newest))
      }),
    ),
  )

  effect('breaks a recency tie by worldId whichever order storage lists the keys in', () =>
    Effect.gen(function* () {
      const tieA = entry({ worldId: WorldId('tie-a') })
      const tieB = entry({ worldId: WorldId('tie-b') })
      const inner = yield* makeInMemoryStorage
      for (const listed of [[keyOf('tie-a'), keyOf('tie-b')], [keyOf('tie-b'), keyOf('tie-a')]]) {
        const service: StorageService = { ...inner, keys: Effect.succeed(listed) }
        yield* Effect.gen(function* () {
          yield* putWorldIndexEntry(tieA)
          yield* putWorldIndexEntry(tieB)

          expect((yield* listWorldIndex()).valid).toStrictEqual([tieA, tieB])
        }).pipe(Effect.provideService(StoragePort, service))
      }
    }),
  )

  effect('lists a row once per listed key when storage repeats a key', () =>
    Effect.gen(function* () {
      const inner = yield* makeInMemoryStorage
      const service: StorageService = { ...inner, keys: Effect.succeed([keyOf('alpha'), keyOf('beta'), keyOf('beta')]) }
      yield* Effect.gen(function* () {
        yield* putWorldIndexEntry(entry())
        yield* putWorldIndexEntry(entry({ worldId: WorldId('beta') }))

        const listing = yield* listWorldIndex()

        expect(listing.valid).toStrictEqual([entry(), entry({ worldId: WorldId('beta') }), entry({ worldId: WorldId('beta') })])
        expect(listing.corrupt).toStrictEqual([])
      }).pipe(Effect.provideService(StoragePort, service))
    }),
  )

  effect('ignores previous records, other namespaces, and keys of another shape', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* putWorldIndexEntry(entry({ name: 'First' }))
        yield* putWorldIndexEntry(entry({ name: 'Second' }))
        const lookalike = sealedTestEnvelope(FORMAT_NAME, 1, entry({ worldId: WorldId('decoy') }))
        const ignored = [
          'world-index',
          'world-index/',
          'world-index/decoy/extra',
          'world-index-other/decoy',
          'other/decoy',
          'world-index/ghost::previous',
        ]
        for (const key of ignored) yield* storage.put(SaveKey(key), lookalike)
        yield* storage.put(SaveKey('world/first'), sealedTestEnvelope('another-format', 1, { name: 'x' }))

        const listing = yield* listWorldIndex()

        expect(listing).toStrictEqual({ valid: [entry({ name: 'Second' })], corrupt: [] })
      }),
    ),
  )

  effect('reports a corrupt row without its cause while valid rows are still returned', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* putWorldIndexEntry(entry({ worldId: WorldId('good-1'), lastPlayedAt: 5_000 }))
        yield* storage.put(
          keyOf('broken'),
          sealedTestEnvelope(FORMAT_NAME, 1, { ...entry({ worldId: WorldId('broken') }), mode: 'TOPSECRET-mode' }),
        )
        yield* storage.put(keyOf('foreign'), sealedTestEnvelope('another-format', 1, { name: 'x' }))
        yield* putWorldIndexEntry(entry({ worldId: WorldId('good-2'), lastPlayedAt: 3_000 }))

        const listing = yield* listWorldIndex()

        expect(listing.valid.map((row) => row.worldId)).toStrictEqual(['good-1', 'good-2'])
        expect(listing.corrupt).toStrictEqual([
          { key: keyOf('broken'), reason: 'the payload does not satisfy the current schema' },
          { key: keyOf('foreign'), reason: 'envelope belongs to format "another-format", not "mc-save/world-index"' },
        ])
        expect(JSON.stringify(listing.corrupt)).not.toContain('TOPSECRET')
        expect(listing.corrupt.every((row) => !('cause' in row))).toBe(true)
        expect((yield* lastPlayedWorld())).toStrictEqual(Option.some(entry({ worldId: WorldId('good-1'), lastPlayedAt: 5_000 })))
      }),
    ),
  )

  effect('reports an oversize stored row as corrupt', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* storage.put(
          keyOf('big-thumbnail'),
          sealedTestEnvelope(FORMAT_NAME, 1, { ...entry({ worldId: WorldId('big-thumbnail') }), thumbnail: 'A'.repeat(65_540) }),
        )
        yield* storage.put(
          keyOf('big-row'),
          sealedTestEnvelope(FORMAT_NAME, 1, { ...entry({ worldId: WorldId('big-row') }), thumbnail: 'A'.repeat(140_000) }),
        )

        const listing = yield* listWorldIndex()

        expect(listing.valid).toStrictEqual([])
        expect(listing.corrupt.map((row) => row.key)).toStrictEqual([keyOf('big-thumbnail'), keyOf('big-row')])
      }),
    ),
  )

  effect('reports keys that cannot name a world as corrupt without reading them', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        const valid = sealedTestEnvelope(FORMAT_NAME, 1, entry({ worldId: WorldId('a') }))
        yield* storage.put(SaveKey('world-index/%61'), valid)
        yield* storage.put(SaveKey('world-index/%ZZ'), valid)
        yield* storage.put(SaveKey('world-index/%20'), valid)

        const listing = yield* listWorldIndex()

        expect(listing.valid).toStrictEqual([])
        expect(listing.corrupt).toStrictEqual([
          {
            key: SaveKey('world-index/%61'),
            reason: 'the world index key is not the canonical encoding of its world id',
          },
          { key: SaveKey('world-index/%ZZ'), reason: 'the world index key is not valid percent-encoding' },
          { key: SaveKey('world-index/%20'), reason: 'the world index key names no valid world id' },
        ])
      }),
    ),
  )

  effect('falls back to the previous row when the latest row is torn', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* putWorldIndexEntry(entry({ name: 'First' }))
        yield* putWorldIndexEntry(entry({ name: 'Second' }))
        yield* storage.put(keyOf('alpha'), tornEnvelope(entry({ name: 'Torn' })))

        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(entry({ name: 'First' })))
        expect(yield* listWorldIndex()).toStrictEqual({ valid: [entry({ name: 'First' })], corrupt: [] })

        yield* storage.put(keyOf('alpha'), sealedTestEnvelope(FORMAT_NAME, 1, { name: 'schema-invalid' }))

        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.some(entry({ name: 'First' })))
        expect(yield* listWorldIndex()).toStrictEqual({ valid: [entry({ name: 'First' })], corrupt: [] })
      }),
    ),
  )

  effect('reports a torn latest row with no previous row as corrupt', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* storage.put(keyOf('alpha'), tornEnvelope(entry()))

        expect(yield* Effect.flip(loadWorldIndexEntry(WorldId('alpha')))).toMatchObject({ _tag: 'SaveDecodeError' })
        const listing = yield* listWorldIndex()
        expect(listing.valid).toStrictEqual([])
        expect(listing.corrupt.map((row) => row.key)).toStrictEqual([keyOf('alpha')])
      }),
    ),
  )

  effect('treats a payload whose world id differs from its key as corrupt', () =>
    withStorage(
      Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* putWorldIndexEntry(entry({ worldId: WorldId('beta'), name: 'Beta' }))
        yield* storage.put(keyOf('alpha'), sealedTestEnvelope(FORMAT_NAME, 1, entry({ worldId: WorldId('beta') })))

        const mismatch = 'the stored world id does not match the key it is stored under'
        expect(yield* Effect.flip(loadWorldIndexEntry(WorldId('alpha')))).toMatchObject({
          _tag: 'SaveDecodeError',
          reason: mismatch,
        })
        const listing = yield* listWorldIndex()
        expect(listing.valid).toStrictEqual([entry({ worldId: WorldId('beta'), name: 'Beta' })])
        expect(listing.corrupt).toStrictEqual([{ key: keyOf('alpha'), reason: mismatch }])
      }),
    ),
  )

  effect('lists a world id containing a slash under one encoded key', () =>
    withStorage(
      Effect.gen(function* () {
        const slashed = entry({ worldId: WorldId('a/b c'), name: 'Slashed' })
        yield* putWorldIndexEntry(slashed)

        expect(yield* keysOf).toStrictEqual([SaveKey('world-index/a%2Fb%20c')])
        expect(yield* listWorldIndex()).toStrictEqual({ valid: [slashed], corrupt: [] })
        expect(yield* loadWorldIndexEntry(WorldId('a/b c'))).toStrictEqual(Option.some(slashed))
      }),
    ),
  )

  effect('fails the whole listing when one row cannot be read from storage', () =>
    Effect.gen(function* () {
      const inner = yield* makeInMemoryStorage
      const failure = new StorageError({ operation: 'test.readBatch', key: keyOf('bad') })
      const service: StorageService = {
        ...inner,
        readBatch: (keys) => (keys.includes(keyOf('bad')) ? Effect.fail(failure) : inner.readBatch(keys)),
      }
      yield* Effect.gen(function* () {
        yield* putWorldIndexEntry(entry({ worldId: WorldId('good') }))
        yield* putWorldIndexEntry(entry({ worldId: WorldId('bad') }))
      }).pipe(Effect.provideService(StoragePort, inner))

      const error = yield* Effect.flip(listWorldIndex()).pipe(Effect.provideService(StoragePort, service))

      expect(error).toBe(failure)
    }),
  )

  effect('skips a row that disappears between enumeration and read', () =>
    Effect.gen(function* () {
      const inner = yield* makeInMemoryStorage
      const service: StorageService = {
        ...inner,
        keys: Effect.map(inner.keys, (keys) => [...keys, keyOf('vanished')]),
      }
      return yield* Effect.gen(function* () {
        yield* putWorldIndexEntry(entry())

        expect(yield* listWorldIndex()).toStrictEqual({ valid: [entry()], corrupt: [] })
      }).pipe(Effect.provideService(StoragePort, service))
    }),
  )
})

describe('removeWorldIndexEntry', () => {
  effect('removes the row and its previous record and leaves other worlds alone', () =>
    withStorage(
      Effect.gen(function* () {
        yield* putWorldIndexEntry(entry({ name: 'First' }))
        yield* putWorldIndexEntry(entry({ name: 'Second' }))
        yield* putWorldIndexEntry(entry({ worldId: WorldId('beta') }))
        expect(yield* keysOf).toContain(durablePreviousKey(keyOf('alpha')))

        yield* removeWorldIndexEntry(WorldId('alpha'))

        expect(yield* keysOf).toStrictEqual([keyOf('beta')])
        expect(yield* loadWorldIndexEntry(WorldId('alpha'))).toStrictEqual(Option.none())
      }),
    ),
  )

  effect('is idempotent for an absent row', () =>
    withStorage(
      Effect.gen(function* () {
        yield* removeWorldIndexEntry(WorldId('missing'))
        yield* putWorldIndexEntry(entry())
        yield* removeWorldIndexEntry(WorldId('alpha'))
        yield* removeWorldIndexEntry(WorldId('alpha'))

        expect(yield* keysOf).toStrictEqual([])
      }),
    ),
  )

  effect('removes both keys in one atomic batch', () =>
    Effect.gen(function* () {
      const inner = yield* makeInMemoryStorage
      const batches: Array<ReadonlyArray<StorageMutation>> = []
      let singleRemoves = 0
      const service: StorageService = {
        ...inner,
        remove: (key) => {
          singleRemoves += 1
          return inner.remove(key)
        },
        commitBatch: (mutations) => {
          batches.push(mutations)
          return inner.commitBatch(mutations)
        },
      }
      return yield* Effect.gen(function* () {
        yield* removeWorldIndexEntry(WorldId('alpha'))

        expect(batches).toStrictEqual([
          [
            { _tag: 'Remove', key: keyOf('alpha') },
            { _tag: 'Remove', key: durablePreviousKey(keyOf('alpha')) },
          ],
        ])
        expect(singleRemoves).toBe(0)
      }).pipe(Effect.provideService(StoragePort, service))
    }),
  )
})

describe('storage failures', () => {
  effect('propagate from every operation as StorageError', () =>
    Effect.gen(function* () {
      const operation = StorageOperation('test.failing')
      const operations = {
        put: putWorldIndexEntry(entry()),
        load: loadWorldIndexEntry(WorldId('alpha')),
        update: updateWorldIndexEntry(WorldId('alpha'), (current) => current),
        list: listWorldIndex(),
        last: lastPlayedWorld(),
        remove: removeWorldIndexEntry(WorldId('alpha')),
      }
      for (const [label, run] of Object.entries(operations)) {
        const error = yield* Effect.flip(run).pipe(Effect.provide(failingStorageLayer(operation)))
        expect(error, label).toBeInstanceOf(StorageError)
        expect(error, label).toMatchObject({ _tag: 'StorageError', operation: 'test.failing' })
      }
    }),
  )
})

describe('world index brands', () => {
  const accepts = <A,>(brand: { readonly result: (value: A) => Result.Result<unknown, unknown> }, values: ReadonlyArray<A>): void => {
    for (const value of values) expect(Result.isSuccess(brand.result(value)), String(value)).toBe(true)
  }
  const rejects = <A,>(brand: { readonly result: (value: A) => Result.Result<unknown, unknown> }, values: ReadonlyArray<unknown>): void => {
    for (const value of values) expect(Result.isFailure(brand.result(widen<A>(value))), String(value)).toBe(true)
  }
  const notNonNegativeIntegers = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '4', null, undefined]

  effect('EpochMillis accepts non-negative safe integers only', () =>
    Effect.sync(() => {
      accepts(EpochMillis, [0, 1_000, Number.MAX_SAFE_INTEGER])
      rejects(EpochMillis, notNonNegativeIntegers)
    }),
  )

  effect('PlayTimeMillis accepts non-negative safe integers only', () =>
    Effect.sync(() => {
      accepts(PlayTimeMillis, [0, 500, Number.MAX_SAFE_INTEGER])
      rejects(PlayTimeMillis, notNonNegativeIntegers)
    }),
  )

  effect('WorldName is non-blank after trimming and at most 64 characters', () =>
    Effect.sync(() => {
      accepts(WorldName, ['a', ' a ', 'n'.repeat(64)])
      rejects(WorldName, ['', '   ', '\t\n', 'n'.repeat(65), null, 5, undefined])
    }),
  )

  effect('ThumbnailBase64 is non-empty canonical padded base64 of at most 65536 characters', () =>
    Effect.sync(() => {
      accepts(ThumbnailBase64, ['aGVsbG8=', 'aGVs', 'aA==', 'A'.repeat(65_536)])
      rejects(ThumbnailBase64, ['', 'aGVsbG8', 'aG=sbG8=', 'not base64!', 'A'.repeat(65_540), 'A'.repeat(65_537), null, 5, undefined])
    }),
  )
})
