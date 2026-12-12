import { WorldId } from '@nerima-games/mc-kernel'
import { Effect, Option, Result, Schema } from 'effect'
import { describe, expect } from 'vitest'
import { exportWorld, importWorld } from '../src/application/world-bundle.js'
import { SaveKeyNamespace, SaveKeySegment } from '../src/domain/brand-types.js'
import { SaveDecodeError, StorageError } from '../src/domain/errors.js'
import { saveDurably } from '../src/domain/durable-save.js'
import { defineFormat } from '../src/domain/format.js'
import { isPermissionDeniedCause } from '../src/domain/indexeddb-layout.js'
import { indexedDbStorageLayer } from '../src/domain/indexeddb-storage.js'
import { makeIdbDatabaseName } from '../src/domain/indexeddb-surface.js'
import { classifyStorageFailure, isStorageConflict } from '../src/domain/storage-failure.js'
import { SaveKey, saveKeyForWorld } from '../src/domain/save-key.js'
import { makeInMemoryStorage, StoragePort, type StorageService } from '../src/domain/storage-port.js'
import { makeFakeIndexedDb, QUOTA_EXCEEDED_ERROR } from './fake-indexeddb.js'
import { effect } from './support/effect-test.js'
import { sealedTestEnvelope } from './support/save-envelope.js'

const SENTINEL = 'KEY-SENTINEL-91b4c7d2'
const DATABASE = makeIdbDatabaseName('mc-save/test/failure-kinds')
const A = SaveKey('alpha')
const envelope = (payload: unknown) => sealedTestEnvelope('mc-save/test/failure', 1, payload)

const classifyPut = (name: string) =>
  Effect.gen(function* () {
    const factory = makeFakeIndexedDb()
    factory.failNextWrite(name, 'injected by the test')
    const error = yield* Effect.gen(function* () {
      const storage = yield* StoragePort
      return yield* Effect.flip(storage.put(A, envelope({})))
    }).pipe(Effect.provide(indexedDbStorageLayer({ factory, databaseName: DATABASE })))
    return classifyStorageFailure(error)
  })

const world = WorldId('overworld')
const worldKey = (...segments: ReadonlyArray<string>): SaveKey =>
  Result.getOrThrow(
    saveKeyForWorld(
      world,
      Result.getOrThrow(SaveKeyNamespace.result('chunk')),
      segments.map((segment) => Result.getOrThrow(SaveKeySegment.result(segment))),
    ),
  )

const seeded = Effect.gen(function* () {
  const storage = yield* makeInMemoryStorage
  yield* storage.put(worldKey('0'), envelope({ n: 0 }))
  yield* storage.put(worldKey('1'), envelope({ n: 1 }))
  return storage
})

const exportedBundle = Effect.gen(function* () {
  const storage = yield* seeded
  return yield* exportWorld(world).pipe(Effect.provideService(StoragePort, storage))
})

const format = Result.getOrThrow(defineFormat({ name: 'failure-save', version: 1, schema: Schema.Struct({ n: Schema.Number }) }))

describe('classification through durable saves', () => {
  effect('classifies failures from IndexedDB writes', () =>
    Effect.gen(function* () {
      for (const { name, tag } of [
        { name: 'QuotaExceededError', tag: 'QuotaExceeded' },
        { name: 'SecurityError', tag: 'PermissionDenied' },
        { name: 'NotAllowedError', tag: 'PermissionDenied' },
        { name: 'UnknownError', tag: 'Other' },
      ]) {
        const factory = makeFakeIndexedDb()
        factory.failNextWrite(name, 'injected by the test')
        const error = yield* Effect.flip(saveDurably(format, A, { n: 1 })).pipe(
          Effect.provide(indexedDbStorageLayer({ factory, databaseName: DATABASE })),
        )
        expect(classifyStorageFailure(error), name).toStrictEqual({ _tag: tag })
      }
    }),
  )

  effect('classifies a competing write when the durable save expectation is stale', () =>
    Effect.gen(function* () {
      const inner = yield* makeInMemoryStorage
      const racing: StorageService = {
        ...inner,
        commitBatch: (mutations) => inner.put(A, envelope({ winner: true })).pipe(Effect.andThen(inner.commitBatch(mutations))),
      }
      const error = yield* Effect.flip(saveDurably(format, A, { n: 1 }).pipe(Effect.provideService(StoragePort, racing)))
      expect(classifyStorageFailure(error)).toStrictEqual({ _tag: 'VersionConflict' })
      expect(yield* inner.get(A)).toStrictEqual(Option.some(envelope({ winner: true })))
    }),
  )
})

describe('classifyStorageFailure on errors the adapters really produce', () => {
  effect('classifies QuotaExceededError as QuotaExceeded', () =>
    Effect.gen(function* () {
      expect(yield* classifyPut(QUOTA_EXCEEDED_ERROR)).toStrictEqual({ _tag: 'QuotaExceeded' })
    }),
  )

  effect('classifies SecurityError and NotAllowedError as PermissionDenied', () =>
    Effect.gen(function* () {
      expect(yield* classifyPut('SecurityError')).toStrictEqual({ _tag: 'PermissionDenied' })
      expect(yield* classifyPut('NotAllowedError')).toStrictEqual({ _tag: 'PermissionDenied' })
    }),
  )

  effect('leaves ReadOnlyError, VersionError and unknown names as Other', () =>
    Effect.gen(function* () {
      for (const name of ['ReadOnlyError', 'VersionError', 'UnknownError', 'PermissionDenied']) {
        expect(yield* classifyPut(name)).toStrictEqual({ _tag: 'Other' })
      }
    }),
  )

  effect('classifies an in-memory commitBatch whose expected value is stale as VersionConflict', () =>
    Effect.gen(function* () {
      const storage = yield* seeded
      const error = yield* Effect.flip(
        storage.commitBatch([
          { _tag: 'Put', key: worldKey('0'), envelope: envelope({ n: 9 }), expected: Option.none() },
        ]),
      )
      expect(error.operation).toBe('in-memory.commitBatch:conflict')
      expect(isStorageConflict(error)).toBe(true)
      expect(classifyStorageFailure(error)).toStrictEqual({ _tag: 'VersionConflict' })
    }),
  )

  effect('classifies an IndexedDB commitBatch whose expected value is stale as VersionConflict', () =>
    Effect.gen(function* () {
      const factory = makeFakeIndexedDb()
      const error = yield* Effect.gen(function* () {
        const storage = yield* StoragePort
        yield* storage.put(A, envelope({ n: 1 }))
        return yield* Effect.flip(
          storage.commitBatch([
            { _tag: 'Put', key: A, envelope: envelope({ n: 2 }), expected: Option.some(envelope({ n: 0 })) },
          ]),
        )
      }).pipe(Effect.provide(indexedDbStorageLayer({ factory, databaseName: DATABASE })))
      expect(error.operation).toBe('indexeddb.commitBatch:conflict')
      expect(classifyStorageFailure(error)).toStrictEqual({ _tag: 'VersionConflict' })
    }),
  )

  effect('classifies a racing writer during importWorld as VersionConflict', () =>
    Effect.gen(function* () {
      const bytes = yield* exportedBundle
      const inner = yield* makeInMemoryStorage
      const racing: StorageService = {
        ...inner,
        commitBatch: (mutations) =>
          inner.put(worldKey('0'), envelope({ winner: true })).pipe(Effect.andThen(inner.commitBatch(mutations))),
      }
      const error = yield* Effect.flip(importWorld(bytes).pipe(Effect.provideService(StoragePort, racing)))
      if (!(error instanceof StorageError)) throw new Error('expected a StorageError from the racing import')
      expect(error.operation).toBe('worldBundle.import:conflict')
      expect(classifyStorageFailure(error)).toStrictEqual({ _tag: 'VersionConflict' })
    }),
  )

  effect('classifies worldBundle.import:world-exists as Other', () =>
    Effect.gen(function* () {
      const bytes = yield* exportedBundle
      const storage = yield* seeded
      const error = yield* Effect.flip(importWorld(bytes).pipe(Effect.provideService(StoragePort, storage)))
      if (!(error instanceof StorageError)) throw new Error('expected a StorageError for an existing world')
      expect(error.operation).toBe('worldBundle.import:world-exists')
      expect(classifyStorageFailure(error)).toStrictEqual({ _tag: 'Other' })
    }),
  )

  effect('classifies a bundle SaveDecodeError as Other', () =>
    Effect.gen(function* () {
      const storage = yield* makeInMemoryStorage
      const error = yield* Effect.flip(
        importWorld(new TextEncoder().encode('not a bundle')).pipe(Effect.provideService(StoragePort, storage)),
      )
      if (!(error instanceof SaveDecodeError)) throw new Error('expected a SaveDecodeError for malformed bytes')
      expect(classifyStorageFailure(error)).toStrictEqual({ _tag: 'Other' })
    }),
  )
})

describe('classifyStorageFailure on hand-built errors', () => {
  effect('classifies an unrelated StorageError as Other', () =>
    Effect.sync(() => {
      expect(classifyStorageFailure(new StorageError({ operation: 'indexeddb.put' }))).toStrictEqual({
        _tag: 'Other',
      })
    }),
  )

  effect('keeps blocked and incomplete operations as Other', () =>
    Effect.sync(() => {
      for (const operation of ['indexeddb.open:blocked', 'indexeddb.transaction:incomplete']) {
        expect(classifyStorageFailure(new StorageError({ operation }))).toStrictEqual({ _tag: 'Other' })
      }
    }),
  )

  effect('returns nothing but the tag, and never the key', () =>
    Effect.sync(() => {
      for (const operation of [
        'indexeddb.put:quota-exceeded',
        'indexeddb.put:permission-denied',
        'indexeddb.commitBatch:conflict',
        'indexeddb.put',
      ]) {
        const result = classifyStorageFailure(
          new StorageError({ operation, key: SENTINEL, cause: { payload: SENTINEL } }),
        )
        expect(Object.keys(result)).toStrictEqual(['_tag'])
        expect(JSON.stringify(result)).not.toContain(SENTINEL)
      }
    }),
  )
})

describe('isPermissionDeniedCause', () => {
  const nameOf = (name: unknown): object => ({ name })
  const throwingName = (): object =>
    Object.defineProperty({}, 'name', {
      get: () => {
        throw new Error('name could not be read')
      },
    })

  effect('is true for exactly SecurityError and NotAllowedError', () =>
    Effect.sync(() => {
      expect(isPermissionDeniedCause(nameOf('SecurityError'))).toBe(true)
      expect(isPermissionDeniedCause(nameOf('NotAllowedError'))).toBe(true)
    }),
  )

  effect('is false for other names, including quota and PermissionDenied', () =>
    Effect.sync(() => {
      for (const name of ['QuotaExceededError', 'ReadOnlyError', 'VersionError', 'PermissionDenied', '']) {
        expect(isPermissionDeniedCause(nameOf(name))).toBe(false)
      }
    }),
  )

  effect('is false for a non-object, a throwing name getter and a non-string name', () =>
    Effect.sync(() => {
      for (const cause of [undefined, null, 'SecurityError', 42, throwingName(), nameOf(42), nameOf(undefined)]) {
        expect(isPermissionDeniedCause(cause)).toBe(false)
      }
    }),
  )
})
