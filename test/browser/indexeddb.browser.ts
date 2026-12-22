import { Effect, Option, Result } from 'effect'
import { expect } from 'vitest'
import { indexedDbStorageLayer, makeIndexedDbStorage } from '../../src/domain/indexeddb-storage.js'
import { makeIdbDatabaseName } from '../../src/domain/indexeddb-surface.js'
import { SaveKey } from '../../src/domain/save-key.js'
import { storagePortContract } from '../storage-port-contract.js'
import { effect } from '../support/effect-test.js'
import { sealedTestEnvelope } from '../support/save-envelope.js'

let databaseSequence = 0

/** Narrows a stored envelope payload to the shape this test's fixtures use. */
const hasNumericValue = (payload: unknown): payload is { readonly value: number } =>
  typeof payload === 'object' && payload !== null && 'value' in payload && typeof payload.value === 'number'

storagePortContract('IndexedDB (Chromium)', () =>
  indexedDbStorageLayer({
    databaseName: makeIdbDatabaseName(`mc-save/browser/${databaseSequence++}`),
    factory: indexedDB,
  }),
)

effect('serializes compare-and-set commits across independent IndexedDB connections', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const databaseName = makeIdbDatabaseName(`mc-save/browser/concurrency/${databaseSequence++}`)
      const first = yield* makeIndexedDbStorage({ databaseName, factory: indexedDB })
      const second = yield* makeIndexedDbStorage({ databaseName, factory: indexedDB })
      const key = SaveKey('concurrency')
      const initial = sealedTestEnvelope('mc-save/test/browser-concurrency', 1, { value: 0 })
      const firstUpdate = sealedTestEnvelope('mc-save/test/browser-concurrency', 1, { value: 1 })
      const secondUpdate = sealedTestEnvelope('mc-save/test/browser-concurrency', 1, { value: 2 })

      yield* first.put(key, initial)
      const outcomes = yield* Effect.all(
        [
          Effect.result(first.commitBatch([{ _tag: 'Put', key, envelope: firstUpdate, expected: Option.some(initial) }])),
          Effect.result(second.commitBatch([{ _tag: 'Put', key, envelope: secondUpdate, expected: Option.some(initial) }])),
        ],
        { concurrency: 'unbounded' },
      )

      expect(outcomes.filter((outcome) => Result.isSuccess(outcome))).toHaveLength(1)
      expect(outcomes.filter((outcome) => Result.isFailure(outcome))).toHaveLength(1)

      const stored = yield* first.get(key)
      expect(Option.isSome(stored)).toBe(true)
      if (Option.isSome(stored) && hasNumericValue(stored.value.payload)) {
        expect([1, 2]).toContain(stored.value.payload.value)
      } else {
        expect.fail('expected a stored payload with a numeric value')
      }
    }),
  ),
)

effect('reopens a connection the browser closed for a database deletion', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const databaseName = makeIdbDatabaseName(`mc-save/browser/reconnect/${databaseSequence++}`)
      const storage = yield* makeIndexedDbStorage({ databaseName, factory: indexedDB })
      const key = SaveKey('reconnect')
      const envelope = sealedTestEnvelope('mc-save/test/browser-reconnect', 1, { value: 1 })
      yield* storage.put(key, envelope)

      yield* Effect.callback<void>((resume) => {
        indexedDB.deleteDatabase(databaseName).onsuccess = () => resume(Effect.void)
      })

      yield* storage.put(key, envelope)
      expect(Option.isSome(yield* storage.get(key))).toBe(true)
    }),
  ),
)
