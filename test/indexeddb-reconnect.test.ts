/** A lost connection is reopened by the next operation, once, and a failed reopen reaches the caller. */
import { describe, expect } from 'vitest'
import { Effect, Exit, Option, Scope } from 'effect'
import { makeIndexedDbStorage, STORE_LAYOUT_VERSION } from '../src/domain/indexeddb-storage.js'
import { makeIdbDatabaseName, makeIdbVersion, type IdbFactory } from '../src/domain/indexeddb-surface.js'
import { SaveKey } from '../src/domain/storage-port.js'
import { domException, makeFakeIndexedDb, type FakeIndexedDb } from './fake-indexeddb.js'
import { effect } from './support/effect-test.js'
import { sealedTestEnvelope } from './support/save-envelope.js'

const DATABASE = makeIdbDatabaseName('mc-save/test/reconnect')
const A = SaveKey('alpha')
const B = SaveKey('beta')
const envelope = (value: number) => sealedTestEnvelope('mc-save/test/reconnect', 1, { value })

const counting = (medium: FakeIndexedDb) => {
  const state: { opens: number; refusal: unknown } = { opens: 0, refusal: undefined }
  const factory: IdbFactory = {
    open: (name, version) => {
      state.opens += 1
      if (state.refusal !== undefined) throw state.refusal
      return medium.open(name, version)
    },
  }
  return { factory, state }
}

describe('a lost IndexedDB connection', () => {
  effect('is reopened by the next call to every operation', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const medium = makeFakeIndexedDb()
        const { factory, state } = counting(medium)
        const storage = yield* makeIndexedDbStorage({ factory, databaseName: DATABASE })
        const lose = Effect.sync(() => medium.forceClose(DATABASE))

        yield* lose
        yield* storage.put(A, envelope(1))
        yield* lose
        expect(yield* storage.get(A)).toStrictEqual(Option.some(envelope(1)))
        yield* lose
        yield* storage.commitBatch([{ _tag: 'Put', key: B, envelope: envelope(2) }])
        yield* lose
        expect(yield* storage.readBatch([B])).toStrictEqual([Option.some(envelope(2))])
        yield* lose
        yield* storage.remove(B)
        yield* lose
        expect(yield* storage.keys).toStrictEqual([A])
        expect(state.opens).toBe(7)
      }),
    ),
  )

  effect('is reopened once for operations that find it lost together', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const medium = makeFakeIndexedDb()
        const { factory, state } = counting(medium)
        const storage = yield* makeIndexedDbStorage({ factory, databaseName: DATABASE })

        medium.forceClose(DATABASE)
        yield* Effect.all([storage.put(A, envelope(1)), storage.put(B, envelope(2))], { concurrency: 'unbounded' })

        expect(state.opens).toBe(2)
        expect(yield* storage.keys).toStrictEqual([A, B])
      }),
    ),
  )

  effect('returns the failure of a single reopen attempt, and the following call tries again', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const medium = makeFakeIndexedDb()
        const { factory, state } = counting(medium)
        const storage = yield* makeIndexedDbStorage({ factory, databaseName: DATABASE })

        medium.forceClose(DATABASE)
        state.refusal = domException('SecurityError', 'storage access was revoked')
        const error = yield* Effect.flip(storage.put(A, envelope(1)))
        expect(error.operation).toBe('indexeddb.open:permission-denied')
        expect(error.cause).toBe(state.refusal)
        expect(state.opens).toBe(2)

        state.refusal = undefined
        yield* storage.put(A, envelope(1))
        expect(state.opens).toBe(3)
      }),
    ),
  )

  effect('reports the version conflict after a newer release upgraded the database', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const medium = makeFakeIndexedDb()
        const storage = yield* makeIndexedDbStorage({ factory: medium, databaseName: DATABASE })
        yield* Effect.callback<void>((resume) => {
          const request = medium.open(DATABASE, makeIdbVersion(STORE_LAYOUT_VERSION + 1))
          request.onsuccess = () => resume(Effect.void)
        })

        const error = yield* Effect.flip(storage.put(A, envelope(1)))
        expect(error.operation).toBe('indexeddb.open')
        expect(error.cause).toMatchObject({ name: 'VersionError' })
      }),
    ),
  )

  effect('closes a connection whose reopen finishes after the storage scope closed', () =>
    Effect.gen(function* () {
      const medium = makeFakeIndexedDb()
      const scope = yield* Scope.make()
      let opens = 0
      const factory: IdbFactory = {
        open: (name, version) => {
          opens += 1
          if (opens === 2) Effect.runSync(Scope.close(scope, Exit.void))
          return medium.open(name, version)
        },
      }
      const storage = yield* makeIndexedDbStorage({ factory, databaseName: DATABASE }).pipe(
        Effect.provideService(Scope.Scope, scope),
      )
      medium.forceClose(DATABASE)

      const error = yield* Effect.flip(storage.put(A, envelope(1)))
      expect(error.operation).toBe('indexeddb.put')
      expect(opens).toBe(2)
    }),
  )

  effect('is not assumed for a transaction refused for another reason', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const medium = makeFakeIndexedDb()
        medium.seed(DATABASE, STORE_LAYOUT_VERSION, 'another-store', [])
        const { factory, state } = counting(medium)
        const storage = yield* makeIndexedDbStorage({ factory, databaseName: DATABASE })

        const error = yield* Effect.flip(storage.put(A, envelope(1)))
        expect(error.operation).toBe('indexeddb.put')
        expect(error.cause).toMatchObject({ name: 'NotFoundError' })
        expect(state.opens).toBe(1)
      }),
    ),
  )

  effect('is not reopened after the storage scope closed', () =>
    Effect.gen(function* () {
      const { factory, state } = counting(makeFakeIndexedDb())
      const scope = yield* Scope.make()
      const storage = yield* makeIndexedDbStorage({ factory, databaseName: DATABASE }).pipe(
        Effect.provideService(Scope.Scope, scope),
      )
      yield* Scope.close(scope, Exit.void)

      const error = yield* Effect.flip(storage.put(A, envelope(1)))
      expect(error.operation).toBe('indexeddb.put')
      expect(state.opens).toBe(1)
    }),
  )
})
