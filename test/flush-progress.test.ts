import { describe, expect } from 'vitest'
import { Effect, Layer, Result, Schema } from 'effect'
import { saveBatchEntry, type SaveBatchEntry } from '../src/domain/batch-save.js'
import { FlushBatchSize, FlushEntryCount } from '../src/domain/brand-types.js'
import { StorageError, type SaveDecodeError } from '../src/domain/errors.js'
import { defineFormat as defineFormatResult } from '../src/domain/format.js'
import {
  InMemoryStorageLayer,
  SaveKey,
  StoragePort,
  makeInMemoryStorage,
} from '../src/domain/storage-port.js'
import {
  DEFAULT_FLUSH_BATCH_SIZE,
  flushWithProgress,
  type FlushProgress,
} from '../src/application/flush-progress.js'
import { applyUntrustedArgument } from './support/apply-untrusted-argument.js'
import { effect } from './support/effect-test.js'

const Chunk = Result.getOrThrow(
  defineFormatResult({
    name: 'mc-save/test/flush-chunk',
    version: 1,
    schema: Schema.Struct({ index: Schema.Number }),
  }),
)

const chunkKey = (index: number): SaveKey => SaveKey(`world/chunk-${index}`)

const chunkEntries = (count: number): Array<SaveBatchEntry> =>
  Array.from({ length: count }, (_, index) => saveBatchEntry(Chunk, chunkKey(index), { index }))

const expectedKeys = (count: number): Array<SaveKey> => Array.from({ length: count }, (_, index) => chunkKey(index))

// Widens a value's static type to `T` with no runtime transformation and no type assertion, so a
// test can hand a schema-invalid value to a schema-typed parameter and prove that runtime
// validation, not the type checker, rejects it.
const widen = <T,>(value: unknown): T => {
  const bag: Record<string, any> = {}
  bag['value'] = value
  return bag['value']
}

const progressOf = (written: number, total: number): FlushProgress => ({
  written: FlushEntryCount(written),
  total: FlushEntryCount(total),
})

const progressRecorder = (): {
  readonly seen: Array<FlushProgress>
  readonly onProgress: (progress: FlushProgress) => Effect.Effect<void>
} => {
  const seen: Array<FlushProgress> = []
  return {
    seen,
    onProgress: (progress) =>
      Effect.sync(() => {
        seen.push(progress)
      }),
  }
}

// In-memory storage that records the size of every `commitBatch` attempt and fails the attempts
// whose 1-based number is listed, as a quota failure would.
const recordingStorageLayer = (
  sizes: Array<number>,
  failingAttempts: ReadonlyArray<number> = [],
): Layer.Layer<StoragePort> =>
  Layer.effect(
    StoragePort,
    Effect.map(makeInMemoryStorage, (base) => ({
      ...base,
      commitBatch: (mutations: Parameters<typeof base.commitBatch>[0]) =>
        Effect.suspend(() => {
          sizes.push(mutations.length)
          return failingAttempts.includes(sizes.length)
            ? Effect.fail(new StorageError({ operation: 'test.quota' }))
            : base.commitBatch(mutations)
        }),
    })),
  )

const flipStorageError = <A, R>(
  program: Effect.Effect<A, StorageError | SaveDecodeError, R>,
): Effect.Effect<StorageError, A, R> =>
  Effect.flatMap(Effect.flip(program), (error) => {
    if (error._tag !== 'StorageError') throw error
    return Effect.succeed(error)
  })

describe('flushWithProgress', () => {
  for (const [count, batchSize, sizes] of [
    [0, 4, []],
    [1, 4, [1]],
    [8, 4, [4, 4]],
    [10, 4, [4, 4, 2]],
    [3, 1, [1, 1, 1]],
  ] as const) {
    effect(`reports progress for ${count} entries with batchSize ${batchSize}`, () => {
      const commitSizes: Array<number> = []
      const { seen, onProgress } = progressRecorder()
      return Effect.gen(function* () {
        const result = yield* flushWithProgress(chunkEntries(count), { batchSize: FlushBatchSize(batchSize), onProgress })

        const expected: Array<FlushProgress> = [progressOf(0, count)]
        let written = 0
        for (const size of sizes) {
          written += size
          expected.push(progressOf(written, count))
        }
        expect(seen).toStrictEqual(expected)
        expect(result).toStrictEqual({ written: count, total: count })
        expect(commitSizes).toStrictEqual(sizes)
        const storage = yield* StoragePort
        expect(yield* storage.keys).toStrictEqual(expectedKeys(count))
      }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
    })
  }

  effect('uses DEFAULT_FLUSH_BATCH_SIZE when batchSize is omitted', () => {
    const commitSizes: Array<number> = []
    return Effect.gen(function* () {
      expect(DEFAULT_FLUSH_BATCH_SIZE).toBe(16)
      const result = yield* flushWithProgress(chunkEntries(DEFAULT_FLUSH_BATCH_SIZE * 2 + 1))
      expect(result).toStrictEqual({ written: 33, total: 33 })
      expect(commitSizes).toStrictEqual([16, 16, 1])
    }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
  })

  effect('uses the default batch size for an explicit undefined batchSize', () => {
    const commitSizes: Array<number> = []
    return Effect.gen(function* () {
      yield* flushWithProgress(chunkEntries(17), { batchSize: widen<FlushBatchSize>(undefined) })
      expect(commitSizes).toStrictEqual([16, 1])
    }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
  })

  effect('accepts a batchSize larger than the entry count as one commit', () => {
    const commitSizes: Array<number> = []
    return Effect.gen(function* () {
      const result = yield* flushWithProgress(chunkEntries(3), { batchSize: FlushBatchSize(Number.MAX_SAFE_INTEGER) })
      expect(result).toStrictEqual({ written: 3, total: 3 })
      expect(commitSizes).toStrictEqual([3])
    }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
  })

  effect('commits entries in the given order and reports only committed entries', () => {
    const commitSizes: Array<number> = []
    return Effect.gen(function* () {
      const storage = yield* StoragePort
      const committedAtProgress: Array<number> = []
      yield* flushWithProgress(chunkEntries(5), {
        batchSize: FlushBatchSize(2),
        onProgress: () =>
          Effect.map(storage.keys, (keys) => {
            committedAtProgress.push(keys.length)
          }).pipe(Effect.orDie),
      })
      expect(yield* storage.keys).toStrictEqual(expectedKeys(5))
      expect(committedAtProgress).toStrictEqual([0, 2, 4, 5])
    }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
  })

  effect('works without options', () =>
    Effect.gen(function* () {
      expect(yield* flushWithProgress(chunkEntries(2))).toStrictEqual({ written: 2, total: 2 })
      const storage = yield* StoragePort
      expect(yield* storage.keys).toStrictEqual(expectedKeys(2))
    }).pipe(Effect.provide(InMemoryStorageLayer)),
  )

  describe('when a group fails', () => {
    effect('keeps earlier groups, skips later ones and reports the committed count', () => {
      const commitSizes: Array<number> = []
      const { seen, onProgress } = progressRecorder()
      return Effect.gen(function* () {
        const error = yield* flipStorageError(flushWithProgress(chunkEntries(6), { batchSize: FlushBatchSize(2), onProgress }))
        expect(error.operation).toBe('test.quota')

        const storage = yield* StoragePort
        expect(yield* storage.keys).toStrictEqual(expectedKeys(2))
        expect(seen).toStrictEqual([
          { written: 0, total: 6 },
          { written: 2, total: 6 },
        ])
        // The third group was never attempted.
        expect(commitSizes).toStrictEqual([2, 2])
      }).pipe(Effect.provide(recordingStorageLayer(commitSizes, [2])))
    })

    effect('completes when the same entries are flushed again', () => {
      const commitSizes: Array<number> = []
      const { seen, onProgress } = progressRecorder()
      return Effect.gen(function* () {
        yield* flipStorageError(flushWithProgress(chunkEntries(6), { batchSize: FlushBatchSize(2), onProgress }))
        seen.length = 0

        const result = yield* flushWithProgress(chunkEntries(6), { batchSize: FlushBatchSize(2), onProgress })
        expect(result).toStrictEqual({ written: 6, total: 6 })
        expect(seen).toStrictEqual([
          { written: 0, total: 6 },
          { written: 2, total: 6 },
          { written: 4, total: 6 },
          { written: 6, total: 6 },
        ])
        const storage = yield* StoragePort
        expect(yield* storage.keys).toStrictEqual(expectedKeys(6))
      }).pipe(Effect.provide(recordingStorageLayer(commitSizes, [2])))
    })

    effect('leaves earlier groups committed when a later entry fails validation', () => {
      const { seen, onProgress } = progressRecorder()
      const entries = [
        ...chunkEntries(3),
        saveBatchEntry(Chunk, chunkKey(3), { index: widen<number>('not a number') }),
        saveBatchEntry(Chunk, chunkKey(4), { index: 4 }),
      ]
      return Effect.gen(function* () {
        const error = yield* Effect.flip(flushWithProgress(entries, { batchSize: FlushBatchSize(2), onProgress }))
        expect(error._tag).toBe('SaveDecodeError')

        // Group 1 (chunks 0 and 1) committed; group 2 holds the invalid entry, so chunk 2 is
        // prepared but never written, and group 3 is never reached.
        const storage = yield* StoragePort
        expect(yield* storage.keys).toStrictEqual(expectedKeys(2))
        expect(seen).toStrictEqual([
          { written: 0, total: 5 },
          { written: 2, total: 5 },
        ])
      }).pipe(Effect.provide(InMemoryStorageLayer))
    })
  })

  effect('flushes the entries it was given even when the caller mutates the array in onProgress', () => {
    const commitSizes: Array<number> = []
    const entries = chunkEntries(5)
    const seen: Array<FlushProgress> = []
    return Effect.gen(function* () {
      const result = yield* flushWithProgress(entries, {
        batchSize: FlushBatchSize(2),
        onProgress: (progress) =>
          Effect.sync(() => {
            seen.push(progress)
            entries.splice(0, entries.length, saveBatchEntry(Chunk, SaveKey('world/intruder'), { index: -1 }))
          }),
      })

      expect(result).toStrictEqual({ written: 5, total: 5 })
      expect(seen.map(({ total }) => total)).toStrictEqual([5, 5, 5, 5])
      const storage = yield* StoragePort
      expect(yield* storage.keys).toStrictEqual(expectedKeys(5))
      expect(commitSizes).toStrictEqual([2, 2, 1])
    }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
  })

  describe('argument validation', () => {
    const rejectsBeforeWriting = (
      name: string,
      entries: ReadonlyArray<SaveBatchEntry>,
      options: unknown,
      expectedCause: string,
    ): void => {
      effect(name, () =>
        Effect.gen(function* () {
          const error = yield* flipStorageError(
            applyUntrustedArgument(flushWithProgress, undefined, [entries, options]),
          )
          expect(error.operation).toBe('flushWithProgress')
          expect(error.cause).toBe(expectedCause)
          const storage = yield* StoragePort
          expect(yield* storage.keys).toStrictEqual([])
        }).pipe(Effect.provide(InMemoryStorageLayer)),
      )
    }

    for (const batchSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '4', null, {}]) {
      rejectsBeforeWriting(
        `rejects batchSize ${String(batchSize)}`,
        chunkEntries(2),
        { batchSize },
        'batchSize must be a positive safe integer',
      )
    }
    effect('does not call onProgress when an option is invalid', () => {
      const { seen, onProgress } = progressRecorder()
      return Effect.gen(function* () {
        yield* flipStorageError(flushWithProgress(chunkEntries(2), { batchSize: widen<FlushBatchSize>(0), onProgress }))
        expect(seen).toStrictEqual([])
      }).pipe(Effect.provide(InMemoryStorageLayer))
    })

    rejectsBeforeWriting(
      'rejects an invalid batchSize before the empty-entries shortcut',
      [],
      { batchSize: 0 },
      'batchSize must be a positive safe integer',
    )

    for (const onProgress of ['report', 1, {}, null]) {
      rejectsBeforeWriting(
        `rejects onProgress ${JSON.stringify(onProgress)}`,
        chunkEntries(2),
        { onProgress },
        'onProgress must be a function',
      )
    }

    for (const options of [null, 'batchSize', 4]) {
      rejectsBeforeWriting(
        `rejects options ${JSON.stringify(options)}`,
        chunkEntries(2),
        options,
        'flush options must be an object',
      )
    }

    rejectsBeforeWriting('rejects entries that are not an array', widen<ReadonlyArray<SaveBatchEntry>>('chunk'), {}, 'entries must be an array')

    effect('reports an options getter that throws as a StorageError', () =>
      Effect.gen(function* () {
        const failure = new Error('getter failed')
        const hostile = {
          get batchSize(): FlushBatchSize {
            throw failure
          },
        }
        const error = yield* flipStorageError(flushWithProgress(chunkEntries(2), hostile))
        expect(error.operation).toBe('flushWithProgress')
        expect(error.cause).toBe(failure)
        const storage = yield* StoragePort
        expect(yield* storage.keys).toStrictEqual([])
      }).pipe(Effect.provide(InMemoryStorageLayer)),
    )

    effect('reports an entries array that cannot be read as a StorageError', () =>
      Effect.gen(function* () {
        const failure = new Error('entries unreadable')
        const hostile = new Proxy(chunkEntries(2), {
          get: () => {
            throw failure
          },
        })
        const error = yield* flipStorageError(flushWithProgress(hostile))
        expect(error.operation).toBe('flushWithProgress')
        expect(error.cause).toBe(failure)
      }).pipe(Effect.provide(InMemoryStorageLayer)),
    )
  })

  effect('returns {0, 0} for no entries after a single progress call and without touching storage', () => {
    const { seen, onProgress } = progressRecorder()
    const commitSizes: Array<number> = []
    return Effect.gen(function* () {
      const result = yield* flushWithProgress([], { onProgress })
      expect(result).toStrictEqual({ written: 0, total: 0 })
      expect(seen).toStrictEqual([{ written: 0, total: 0 }])
      expect(commitSizes).toStrictEqual([])
    }).pipe(Effect.provide(recordingStorageLayer(commitSizes)))
  })
})

describe('flush brands', () => {
  const accepts = <A,>(brand: { readonly result: (value: A) => Result.Result<unknown, unknown> }, values: ReadonlyArray<A>): void => {
    for (const value of values) expect(Result.isSuccess(brand.result(value)), String(value)).toBe(true)
  }
  const rejects = <A,>(brand: { readonly result: (value: A) => Result.Result<unknown, unknown> }, values: ReadonlyArray<unknown>): void => {
    for (const value of values) expect(Result.isFailure(brand.result(widen<A>(value))), String(value)).toBe(true)
  }
  const notIntegers = [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '4', null, undefined]

  effect('FlushEntryCount accepts non-negative safe integers only', () =>
    Effect.sync(() => {
      accepts(FlushEntryCount, [0, 1, Number.MAX_SAFE_INTEGER])
      rejects(FlushEntryCount, [-1, ...notIntegers])
    }),
  )

  effect('FlushBatchSize accepts positive safe integers only', () =>
    Effect.sync(() => {
      accepts(FlushBatchSize, [1, 16, Number.MAX_SAFE_INTEGER])
      rejects(FlushBatchSize, [0, -1, ...notIntegers])
    }),
  )
})
