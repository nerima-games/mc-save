import { inspect } from 'node:util'
import { WorldId } from '@nerima-games/mc-kernel'
import { Effect, Option, Result } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MAX_WORLD_BUNDLE_BYTES,
  DEFAULT_MAX_WORLD_BUNDLE_ENTRIES,
  exportWorld,
  importWorld,
  type WorldBundleImportOptions,
} from '../src/application/world-bundle.js'
import { SaveChecksum, SaveKeyNamespace, SaveKeySegment, SaveMaxBytes, WorldBundleMaxEntries } from '../src/domain/brand-types.js'
import { durablePreviousKey } from '../src/domain/durable-key.js'
import type { SaveEnvelope } from '../src/domain/envelope.js'
import { SaveDecodeError, StorageError } from '../src/domain/errors.js'
import { SaveKey, saveKeyForWorld } from '../src/domain/save-key.js'
import {
  makeInMemoryStorage,
  StoragePort,
  type StorageMutation,
  type StorageService,
} from '../src/domain/storage-port.js'
import { applyUntrustedArgument } from './support/apply-untrusted-argument.js'
import { effect } from './support/effect-test.js'
import { sealedTestEnvelope } from './support/save-envelope.js'

const SENTINEL = 'PAYLOAD-SENTINEL-7f3a91c2'

const world = WorldId('overworld')
const slashWorld = WorldId('realm/one é?#')
const otherWorld = WorldId('other')

const keyOf = (id: WorldId, namespace: string, ...segments: ReadonlyArray<string>): SaveKey =>
  Result.getOrThrow(
    saveKeyForWorld(
      id,
      Result.getOrThrow(SaveKeyNamespace.result(namespace)),
      segments.map((segment) => Result.getOrThrow(SaveKeySegment.result(segment))),
    ),
  )

const envelopeOf = (payload: unknown, extensions?: Readonly<Record<string, unknown>>): SaveEnvelope =>
  sealedTestEnvelope('test-format', 1, payload, extensions)

const run = <A, E>(storage: StorageService, program: Effect.Effect<A, E, StoragePort>): Effect.Effect<A, E> =>
  program.pipe(Effect.provideService(StoragePort, storage))

const fresh = (initial: ReadonlyArray<readonly [SaveKey, SaveEnvelope]> = []): Effect.Effect<StorageService, StorageError> =>
  Effect.gen(function* () {
    const storage = yield* makeInMemoryStorage
    for (const [key, envelope] of initial) yield* storage.put(key, envelope)
    return storage
  })

const sortedKeys = (storage: StorageService): Effect.Effect<ReadonlyArray<string>, StorageError> =>
  storage.keys.pipe(Effect.map((keys) => [...keys].sort()))

const snapshot = (storage: StorageService): Effect.Effect<ReadonlyArray<readonly [string, SaveEnvelope]>, StorageError> =>
  Effect.gen(function* () {
    const keys = yield* sortedKeys(storage)
    const values = yield* storage.readBatch(keys.map((key) => SaveKey(key)))
    return keys.flatMap((key, index) => {
      const value = values[index]
      return value !== undefined && Option.isSome(value) ? [[key, value.value] as const] : []
    })
  })

// Widens a value's static type to `T` with no runtime transformation and no type assertion, so a test can hand
// the code under test a value the types forbid.
const widen = <T,>(value: unknown): T => {
  const bag: Record<string, any> = {}
  bag['value'] = value
  return bag['value']
}

// A global is replaced only while `program` runs; the test's own helpers keep the real one.
const withStubbedGlobal = <A, E>(name: string, value: unknown, program: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      vi.stubGlobal(name, value)
    }),
    () => program,
    () =>
      Effect.sync(() => {
        vi.unstubAllGlobals()
      }),
  )

const throwingGetter = (name: string): object =>
  Object.defineProperty({}, name, {
    enumerable: true,
    get: () => {
      throw new Error('getter exploded')
    },
  })

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const parseBundle = (bytes: Uint8Array): Record<string, any> => JSON.parse(new TextDecoder().decode(bytes))

const bundleOf = (document: unknown): Uint8Array => encode(JSON.stringify(document))

/** Everything an inspector of the error could read: message, fields, cause chain. */
const describeError = (error: unknown): string => `${String(Reflect.get(Object(error), 'message'))}\n${inspect(error, { depth: null })}`

const worldEntries = (id: WorldId): ReadonlyArray<readonly [SaveKey, SaveEnvelope]> => [
  [keyOf(id, 'metadata'), envelopeOf({ name: 'Home', seed: 12 }, { mod: { flag: true } })],
  [keyOf(id, 'chunk', '0', '-1'), envelopeOf({ blocks: [1, 2, 3] })],
  [keyOf(id, 'chunk', '10', 'a/b c%20?#&é\u{1f389}'), envelopeOf({ blocks: [4], note: 'special' })],
  [keyOf(id, 'chunk', ''), envelopeOf({ empty: true })],
  [keyOf(id, 'world-index'), envelopeOf({ ids: ['x'] })],
]

const exported = (initial: ReadonlyArray<readonly [SaveKey, SaveEnvelope]>, id: WorldId = world): Effect.Effect<Uint8Array, StorageError | SaveDecodeError> =>
  Effect.gen(function* () {
    const storage = yield* fresh(initial)
    return yield* run(storage, exportWorld(id))
  })

const failureOf = <A, E>(program: Effect.Effect<A, E>): Effect.Effect<E, A> =>
  Effect.flip(program)

const importFailure = (
  bytes: Uint8Array,
  options?: WorldBundleImportOptions,
): Effect.Effect<StorageError | SaveDecodeError, StorageError | WorldId> =>
  Effect.gen(function* () {
    const storage = yield* fresh()
    const error = yield* failureOf(run(storage, importWorld(bytes, options)))
    expect(yield* sortedKeys(storage)).toEqual([])
    return error
  })

const validBundle = (): Effect.Effect<Record<string, any>, StorageError | SaveDecodeError> =>
  exported(worldEntries(world)).pipe(Effect.map(parseBundle))

describe('exportWorld / importWorld round trip', () => {
  effect('reproduces identical keys and envelopes, including a world id with "/" and special segments', () =>
    Effect.gen(function* () {
      for (const id of [world, slashWorld]) {
        const source = yield* fresh(worldEntries(id))
        const bytes = yield* run(source, exportWorld(id))
        const target = yield* fresh()
        const imported = yield* run(target, importWorld(bytes))
        expect(imported).toBe(id)
        const expected = yield* snapshot(source)
        expect(expected).toHaveLength(worldEntries(id).length)
        expect(yield* snapshot(target)).toEqual(expected)
      }
    }),
  )

  effect('writes every entry in one commitBatch whose Puts all expect the key to be absent', () =>
    Effect.gen(function* () {
      const bytes = yield* exported(worldEntries(world))
      const inner = yield* fresh()
      const batches: Array<ReadonlyArray<StorageMutation>> = []
      const recording: StorageService = {
        ...inner,
        commitBatch: (mutations) => {
          batches.push(mutations)
          return inner.commitBatch(mutations)
        },
      }
      yield* run(recording, importWorld(bytes))
      expect(batches).toHaveLength(1)
      const [batch = []] = batches
      expect(batch).toHaveLength(worldEntries(world).length)
      for (const mutation of batch) {
        expect(mutation._tag).toBe('Put')
        expect(mutation.expected).toEqual(Option.none())
      }
    }),
  )

  effect('exports the key snapshot and the values with a single readBatch', () =>
    Effect.gen(function* () {
      const inner = yield* fresh(worldEntries(world))
      let reads = 0
      const counting: StorageService = {
        ...inner,
        readBatch: (keys) => {
          reads += 1
          return inner.readBatch(keys)
        },
        get: () => Effect.die('export must not read keys one by one'),
      }
      yield* run(counting, exportWorld(world))
      expect(reads).toBe(1)
    }),
  )
})

describe('exportWorld', () => {
  effect('excludes other worlds, ::previous keys and keys not made by saveKeyForWorld', () =>
    Effect.gen(function* () {
      const own = worldEntries(world)
      const noise: ReadonlyArray<readonly [SaveKey, SaveEnvelope]> = [
        [keyOf(otherWorld, 'chunk', '0'), envelopeOf({ other: true })],
        // The id appears in a later part, which does not make it a key of that world.
        [keyOf(otherWorld, 'chunk', world), envelopeOf({ lookalike: true })],
        // A longer id that merely starts with the world id.
        [keyOf(WorldId('overworld2'), 'chunk', '0'), envelopeOf({ prefix: true })],
        [durablePreviousKey(keyOf(world, 'metadata')), envelopeOf({ stale: true })],
        [SaveKey('manual-key'), envelopeOf({ manual: true })],
        [SaveKey('a/overworld-not'), envelopeOf({ manual: true })],
      ]
      const bytes = yield* exported([...noise, ...own])
      const document = parseBundle(bytes)
      expect(document['worldId']).toBe(world)
      expect(document['entries']).toHaveLength(own.length)

      const target = yield* fresh()
      yield* run(target, importWorld(bytes))
      expect(yield* sortedKeys(target)).toEqual(own.map(([key]) => key).sort())
    }),
  )

  effect('is deterministic: byte-identical across runs and independent of insertion order', () =>
    Effect.gen(function* () {
      const forward = yield* fresh(worldEntries(world))
      const backward = yield* fresh([...worldEntries(world)].reverse())
      const first = yield* run(forward, exportWorld(world))
      const second = yield* run(forward, exportWorld(world))
      const third = yield* run(backward, exportWorld(world))
      expect(Buffer.from(second).equals(Buffer.from(first))).toBe(true)
      expect(Buffer.from(third).equals(Buffer.from(first))).toBe(true)
    }),
  )

  effect('emits entries sorted by key with decoded namespace and segments', () =>
    Effect.gen(function* () {
      const document = yield* validBundle()
      expect(document['bundle']).toBe('mc-save/world-bundle')
      expect(document['version']).toBe(1)
      const identities = document['entries'].map((entry: Record<string, unknown>) => [entry['namespace'], entry['segments']])
      expect(identities).toEqual([
        ['chunk', ['']],
        ['chunk', ['0', '-1']],
        ['chunk', ['10', 'a/b c%20?#&é\u{1f389}']],
        ['metadata', []],
        ['world-index', []],
      ])
    }),
  )

  effect('fails for a world with no keys, including a world that only has a ::previous key', () =>
    Effect.gen(function* () {
      const storage = yield* fresh([
        [keyOf(otherWorld, 'chunk', '0'), envelopeOf({ other: true })],
        [durablePreviousKey(keyOf(world, 'metadata')), envelopeOf({ stale: true })],
      ])
      const error = yield* failureOf(run(storage, exportWorld(world)))
      expect(error).toBeInstanceOf(StorageError)
      expect(error).toMatchObject({ operation: 'worldBundle.export:world-not-found' })
    }),
  )

  effect('fails when the encoded bundle exceeds maxBytes and succeeds at exactly that size', () =>
    Effect.gen(function* () {
      const storage = yield* fresh(worldEntries(world))
      const bytes = yield* run(storage, exportWorld(world))
      const exact = yield* run(storage, exportWorld(world, { maxBytes: SaveMaxBytes(bytes.byteLength) }))
      expect(exact.byteLength).toBe(bytes.byteLength)
      for (const maxBytes of [bytes.byteLength - 1, 10, 0]) {
        const error = yield* failureOf(run(storage, exportWorld(world, { maxBytes: SaveMaxBytes(maxBytes) })))
        expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.export:too-large' })
      }
    }),
  )

  effect('rejects an invalid maxBytes option', () =>
    Effect.gen(function* () {
      const storage = yield* fresh(worldEntries(world))
      for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5', null, {}]) {
        const error = yield* failureOf(run(storage, exportWorld(world, { maxBytes: widen<SaveMaxBytes>(maxBytes) })))
        expect(error).toBeInstanceOf(SaveDecodeError)
        expect(error).toMatchObject({ reason: 'maxBytes must be a non-negative safe integer' })
      }
    }),
  )

  effect('fails instead of skipping a key that vanishes between listing and reading', () =>
    Effect.gen(function* () {
      const inner = yield* fresh(worldEntries(world))
      const vanished = keyOf(world, 'chunk', '0', '-1')
      const racing: StorageService = {
        ...inner,
        readBatch: (keys) =>
          inner.readBatch(keys).pipe(
            Effect.map((values) => values.map((value, index) => (keys[index] === vanished ? Option.none() : value))),
          ),
      }
      const error = yield* failureOf(run(racing, exportWorld(world)))
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.export:key-missing', key: vanished })
    }),
  )

  effect('fails when storage returns the wrong number of values', () =>
    Effect.gen(function* () {
      const inner = yield* fresh(worldEntries(world))
      const short: StorageService = { ...inner, readBatch: () => Effect.succeed([]) }
      const error = yield* failureOf(run(short, exportWorld(world)))
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.export:invalid-read' })
    }),
  )

  effect('fails the export for keys that do not round-trip rather than dropping them', () =>
    Effect.gen(function* () {
      const bad = ['chunk/overworld/%61', 'chunk/overworld/%E0%A4%A', '%20/overworld/x']
      for (const raw of bad) {
        const storage = yield* fresh([...worldEntries(world), [SaveKey(raw), envelopeOf({ odd: true })]])
        const error = yield* failureOf(run(storage, exportWorld(world)))
        expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.export:invalid-key', key: raw })
      }
    }),
  )

  effect('re-validates stored envelopes and reports a corrupt one without its payload', () =>
    Effect.gen(function* () {
      const good = envelopeOf({ secret: SENTINEL })
      const corrupt: SaveEnvelope = {
        ...good,
        integrity: { ...good.integrity, checksum: Result.getOrThrow(SaveChecksum.result('00000000')) },
      }
      const storage = yield* fresh([...worldEntries(world), [keyOf(world, 'chunk', 'bad'), corrupt]])
      const error = yield* failureOf(run(storage, exportWorld(world)))
      expect(error).toBeInstanceOf(SaveDecodeError)
      expect(describeError(error)).not.toContain(SENTINEL)
    }),
  )

  effect('refuses a binary payload that JSON cannot represent faithfully', () =>
    Effect.gen(function* () {
      const storage = yield* fresh([
        ...worldEntries(world),
        [keyOf(world, 'chunk', 'bin'), envelopeOf({ bytes: new Uint8Array([1, 2, 3]) })],
      ])
      const error = yield* failureOf(run(storage, exportWorld(world)))
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.export:unsupported-payload' })
    }),
  )

  effect('rejects an invalid world id', () =>
    Effect.gen(function* () {
      const storage = yield* fresh(worldEntries(world))
      const error = yield* failureOf(run(storage, applyUntrustedArgument(exportWorld, undefined, [42])))
      expect(error).toBeInstanceOf(SaveDecodeError)
    }),
  )

  effect('rejects options that are not an object', () =>
    Effect.gen(function* () {
      const storage = yield* fresh(worldEntries(world))
      for (const options of [5, null, 'maxBytes', [], () => 1]) {
        const error = yield* failureOf(run(storage, applyUntrustedArgument(exportWorld, undefined, [world, options])))
        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'options must be an object' })
      }
    }),
  )

  effect('reports options whose getter or Proxy trap throws', () =>
    Effect.gen(function* () {
      const storage = yield* fresh(worldEntries(world))
      const trap = vi.fn((): never => {
        throw new Error('trap exploded')
      })
      const hostile = [throwingGetter('maxBytes'), new Proxy({}, { get: trap })]
      for (const options of hostile) {
        const error = yield* failureOf(run(storage, applyUntrustedArgument(exportWorld, undefined, [world, options])))
        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'options could not be read' })
      }
      expect(trap).toHaveBeenCalledTimes(1)
    }),
  )

  effect('rejects a world id that cannot be percent-encoded', () =>
    Effect.gen(function* () {
      const lone = WorldId('\ud800')
      const storage = yield* fresh(worldEntries(world))
      const error = yield* failureOf(run(storage, exportWorld(lone)))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'world id could not be encoded' })
    }),
  )

  effect('fails when storage returns values that are not options', () =>
    Effect.gen(function* () {
      const inner = yield* fresh(worldEntries(world))
      const confused: StorageService = {
        ...inner,
        readBatch: (keys) => Effect.succeed(widen<ReadonlyArray<Option.Option<SaveEnvelope>>>(keys.map(() => 'not an option'))),
      }
      const error = yield* failureOf(run(confused, exportWorld(world)))
      expect(error).toMatchObject({
        _tag: 'StorageError',
        operation: 'worldBundle.export:invalid-read',
        cause: 'storage returned an invalid option',
      })
    }),
  )

  effect('reports a stored envelope that does not decode, without its contents', () =>
    Effect.gen(function* () {
      const inner = yield* fresh(worldEntries(world))
      const malformedKey = keyOf(world, 'metadata')
      const garbled: StorageService = {
        ...inner,
        readBatch: (keys) =>
          inner.readBatch(keys).pipe(
            Effect.map((values) =>
              values.map((value, index) =>
                keys[index] === malformedKey ? Option.some(widen<SaveEnvelope>({ format: SENTINEL })) : value,
              ),
            ),
          ),
      }
      const error = yield* failureOf(run(garbled, exportWorld(world)))
      expect(error).toMatchObject({
        _tag: 'SaveDecodeError',
        format: 'mc-save/world-bundle',
        version: 1,
        reason: 'stored envelope is malformed',
        record: { _tag: 'Save', key: malformedKey },
      })
      expect(describeError(error)).not.toContain(SENTINEL)
    }),
  )

  effect('fails the export of a payload whose own toJSON throws', () =>
    Effect.gen(function* () {
      const key = keyOf(world, 'chunk', 'hostile')
      // A non-enumerable member is invisible to the envelope integrity check but is still called by JSON.stringify.
      const payload = Object.defineProperty({ visible: true }, 'toJSON', {
        enumerable: false,
        value: () => {
          throw new Error('toJSON exploded')
        },
      })
      const hostile = envelopeOf(payload)
      // The in-memory store copies what it holds, which drops the non-enumerable member.
      const inner = yield* fresh([...worldEntries(world), [key, envelopeOf({ visible: true })]])
      const storage: StorageService = {
        ...inner,
        readBatch: (keys) =>
          inner.readBatch(keys).pipe(
            Effect.map((values) => values.map((value, index) => (keys[index] === key ? Option.some(hostile) : value))),
          ),
      }
      const error = yield* failureOf(run(storage, exportWorld(world)))
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.export:encode', key })
    }),
  )

  effect('fails when UTF-8 encoding is unavailable', () =>
    Effect.gen(function* () {
      const storage = yield* fresh(worldEntries(world))
      const error = yield* failureOf(withStubbedGlobal('TextEncoder', undefined, run(storage, exportWorld(world))))
      expect(error).toMatchObject({
        _tag: 'StorageError',
        operation: 'worldBundle.export:encode',
        cause: 'UTF-8 encoding is unavailable',
      })
    }),
  )

  it('brands the limits as non-negative safe integers', () => {
    const accepted = (value: number): ReadonlyArray<boolean> => [
      Result.isSuccess(SaveMaxBytes.result(value)),
      Result.isSuccess(WorldBundleMaxEntries.result(value)),
    ]
    for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) expect(accepted(value), String(value)).toStrictEqual([true, true])
    for (const value of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(accepted(value), String(value)).toStrictEqual([false, false])
    }
  })

  it('exports the default limits', () => {
    expect(DEFAULT_MAX_WORLD_BUNDLE_BYTES).toBe(256 * 1024 * 1024)
    expect(DEFAULT_MAX_WORLD_BUNDLE_ENTRIES).toBe(100_000)
  })
})

describe('importWorld rejects', () => {
  effect('oversize bytes before decoding them', () =>
    Effect.gen(function* () {
      // 0xff is neither UTF-8 nor JSON: only a size check that runs first can produce the size error.
      const junk = new Uint8Array(64).fill(0xff)
      const oversize = yield* importFailure(junk, { maxBytes: SaveMaxBytes(63) })
      expect(oversize).toBeInstanceOf(SaveDecodeError)
      expect(oversize).toMatchObject({ reason: 'bundle exceeds the 63 byte limit' })
      const withinLimit = yield* importFailure(junk, { maxBytes: SaveMaxBytes(64) })
      expect(withinLimit).toMatchObject({ reason: 'bundle is not valid UTF-8' })
    }),
  )

  effect('invalid UTF-8', () =>
    Effect.gen(function* () {
      const valid = encode('{"a":"é"}')
      const truncated = valid.slice(0, valid.indexOf(0xc3) + 1)
      for (const bytes of [new Uint8Array([0xc3, 0x28]), new Uint8Array([0xed, 0xa0, 0x80]), truncated]) {
        expect(yield* importFailure(bytes)).toMatchObject({ _tag: 'SaveDecodeError', reason: 'bundle is not valid UTF-8' })
      }
    }),
  )

  effect('non-JSON text without quoting it', () =>
    Effect.gen(function* () {
      for (const text of [`not json ${SENTINEL}`, `{"a": ${SENTINEL}}`, '', '{"bundle":']) {
        const error = yield* importFailure(encode(text))
        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'bundle is not valid JSON' })
        expect(describeError(error)).not.toContain(SENTINEL)
      }
    }),
  )

  effect('a value that is not a Uint8Array', () =>
    Effect.gen(function* () {
      const storage = yield* fresh()
      const error = yield* failureOf(run(storage, applyUntrustedArgument(importWorld, undefined, ['{}'])))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'bundle must be a Uint8Array' })
    }),
  )

  effect('invalid limits', () =>
    Effect.gen(function* () {
      const bytes = bundleOf(yield* validBundle())
      const cases: ReadonlyArray<readonly [unknown, string]> = [
        [{ maxBytes: -1 }, 'maxBytes'],
        [{ maxBytes: 1.5 }, 'maxBytes'],
        [{ maxBytes: '5' }, 'maxBytes'],
        [{ maxBytes: null }, 'maxBytes'],
        [{ maxEntries: Number.NaN }, 'maxEntries'],
        [{ maxEntries: -2 }, 'maxEntries'],
        [{ maxEntries: '5' }, 'maxEntries'],
        [{ maxEntries: {} }, 'maxEntries'],
      ]
      for (const [options, name] of cases) {
        const error = yield* importFailure(bytes, widen<WorldBundleImportOptions>(options))
        expect(error).toBeInstanceOf(SaveDecodeError)
        expect(error).toMatchObject({ reason: `${name} must be a non-negative safe integer` })
      }
    }),
  )

  effect('options that are not an object', () =>
    Effect.gen(function* () {
      const bytes = bundleOf(yield* validBundle())
      for (const options of [5, null, 'maxBytes', [], () => 1]) {
        const storage = yield* fresh()
        const error = yield* failureOf(run(storage, applyUntrustedArgument(importWorld, undefined, [bytes, options])))
        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'options must be an object' })
        expect(yield* sortedKeys(storage)).toEqual([])
      }
    }),
  )

  effect('options that cannot be read', () =>
    Effect.gen(function* () {
      const bytes = bundleOf(yield* validBundle())
      for (const options of [throwingGetter('maxBytes'), throwingGetter('maxEntries')]) {
        const storage = yield* fresh()
        const error = yield* failureOf(run(storage, applyUntrustedArgument(importWorld, undefined, [bytes, options])))
        expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'options could not be read' })
        expect(yield* sortedKeys(storage)).toEqual([])
      }
    }),
  )

  effect('a worldId that cannot be percent-encoded', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      expect(yield* importFailure(bundleOf({ ...base, worldId: '\ud800' }))).toMatchObject({
        _tag: 'SaveDecodeError',
        reason: 'world id could not be encoded',
      })
    }),
  )

  effect('bytes when UTF-8 decoding is unavailable', () =>
    Effect.gen(function* () {
      const bytes = bundleOf(yield* validBundle())
      const storage = yield* fresh()
      const error = yield* failureOf(withStubbedGlobal('TextDecoder', undefined, run(storage, importWorld(bytes))))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'UTF-8 decoding is unavailable' })
      expect(yield* sortedKeys(storage)).toEqual([])
    }),
  )

  effect('documents that are not a bundle, wrong bundle name, or with missing/extra fields', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      const without = (field: string): Record<string, unknown> => {
        const { [field]: _removed, ...rest } = base
        return rest
      }
      const documents: ReadonlyArray<unknown> = [
        null,
        [],
        'text',
        42,
        { ...base, bundle: 'mc-save/other' },
        { ...base, bundle: undefined },
        without('bundle'),
        without('version'),
        without('worldId'),
        without('entries'),
        { ...base, entries: {} },
        { ...base, entries: 'x' },
        { ...base, entries: [] },
        { ...base, version: '1' },
        { ...base, version: 1.5 },
        { ...base, version: 0 },
        { ...base, extra: true },
      ]
      for (const document of documents) {
        expect(yield* importFailure(bundleOf(document))).toBeInstanceOf(SaveDecodeError)
      }
    }),
  )

  effect('a newer bundle version with a message that says so, not "corrupt"', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      const error = yield* importFailure(bundleOf({ ...base, version: 2 }))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', version: 2 })
      const reason = error instanceof SaveDecodeError ? error.reason : ''
      expect(reason).toContain('newer')
      expect(reason).not.toContain('corrupt')
    }),
  )

  effect('a blank or invalid worldId', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      for (const worldId of ['', '   ', 7, null, {}]) {
        expect(yield* importFailure(bundleOf({ ...base, worldId }))).toMatchObject({
          _tag: 'SaveDecodeError',
          reason: 'bundle worldId is invalid',
        })
      }
    }),
  )

  effect('more entries than maxEntries, and accepts exactly maxEntries', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      const count: number = base['entries'].length
      const error = yield* importFailure(bundleOf(base), { maxEntries: WorldBundleMaxEntries(count - 1) })
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: `bundle exceeds the ${String(count - 1)} entry limit` })
      const storage = yield* fresh()
      yield* run(storage, importWorld(bundleOf(base), { maxEntries: WorldBundleMaxEntries(count) }))
      expect(yield* sortedKeys(storage)).toHaveLength(count)
    }),
  )

  effect('a bundle with no entries, because importing it would write nothing', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      const error = yield* importFailure(bundleOf({ ...base, entries: [] }))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'bundle contains no entries' })
    }),
  )

  effect('malformed entries, naming only the location', () =>
    Effect.gen(function* () {
      const base = yield* validBundle()
      const [first, ...rest]: Array<Record<string, any>> = base['entries']
      const mutated = (change: Record<string, unknown>): ReadonlyArray<unknown> => [{ ...first, ...change }, ...rest]
      const withoutField = (field: string): ReadonlyArray<unknown> => {
        const { [field]: _removed, ...others } = first ?? {}
        return [others, ...rest]
      }
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<unknown>]> = [
        ['not an object', [null, ...rest]],
        ['array entry', [[], ...rest]],
        ['missing namespace', withoutField('namespace')],
        ['blank namespace', mutated({ namespace: '  ' })],
        ['numeric namespace', mutated({ namespace: 3 })],
        ['missing segments', withoutField('segments')],
        ['segments not an array', mutated({ segments: 'a' })],
        ['non-string segment', mutated({ segments: ['a', 1] })],
        ['null segment', mutated({ segments: [null] })],
        ['lone surrogate segment', mutated({ segments: ['\ud800'] })],
        ['missing envelope', withoutField('envelope')],
        ['null envelope', mutated({ envelope: null })],
        ['extra field smuggling another world key', mutated({ key: 'chunk/other/0' })],
      ]
      for (const [label, entries] of cases) {
        const error = yield* importFailure(bundleOf({ ...base, entries }))
        expect(error, label).toBeInstanceOf(SaveDecodeError)
        expect(error, label).toMatchObject({ reason: expect.stringMatching(/^entries\[0\] /u) })
      }
    }),
  )

  effect('an envelope whose checksum does not match, without quoting the payload', () =>
    Effect.gen(function* () {
      const storage = yield* fresh([[keyOf(world, 'metadata'), envelopeOf({ secret: SENTINEL })]])
      const document = parseBundle(yield* run(storage, exportWorld(world)))
      document['entries'][0]['envelope']['payload'] = { secret: `${SENTINEL}-tampered` }
      const error = yield* importFailure(bundleOf(document))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'entries[0] envelope failed validation' })
      expect(describeError(error)).not.toContain(SENTINEL)
    }),
  )

  effect('a malformed envelope, without quoting its contents', () =>
    Effect.gen(function* () {
      const document = yield* validBundle()
      document['entries'][2]['envelope'] = { format: SENTINEL, version: 'one' }
      const error = yield* importFailure(bundleOf(document))
      expect(error).toMatchObject({ _tag: 'SaveDecodeError', reason: 'entries[2] envelope is malformed' })
      expect(describeError(error)).not.toContain(SENTINEL)
    }),
  )

  effect('duplicate entries', () =>
    Effect.gen(function* () {
      const document = yield* validBundle()
      const first = document['entries'][0]
      const error = yield* importFailure(bundleOf({ ...document, entries: [...document['entries'], first] }))
      expect(error).toMatchObject({
        _tag: 'SaveDecodeError',
        reason: `entries[${String(document['entries'].length)}] duplicates an earlier entry`,
      })
    }),
  )

  effect('entries are confined to the declared world even when namespace or segments try to escape it', () =>
    Effect.gen(function* () {
      const document = yield* validBundle()
      const template = document['entries'][0]
      const entries = [
        { ...template, namespace: 'chunk/other', segments: ['0'] },
        { ...template, namespace: 'chunk', segments: ['../other/0', 'overworld'] },
        { ...template, namespace: 'chunk', segments: ['/other/0'] },
      ]
      const storage = yield* fresh()
      yield* run(storage, importWorld(bundleOf({ ...document, entries })))
      const keys = yield* sortedKeys(storage)
      expect(keys).toHaveLength(3)
      for (const key of keys) expect(key.split('/')[1]).toBe('overworld')
      expect(keys.some((key) => key.startsWith('chunk/other/'))).toBe(false)
    }),
  )
})

describe('importWorld side effects', () => {
  effect('refuses an existing world and leaves storage unchanged', () =>
    Effect.gen(function* () {
      const bytes = yield* exported(worldEntries(world))
      const existing: ReadonlyArray<readonly [SaveKey, SaveEnvelope]> = [
        [keyOf(world, 'unrelated-namespace', 'q'), envelopeOf({ keep: true })],
        [keyOf(otherWorld, 'chunk', '0'), envelopeOf({ other: true })],
      ]
      const storage = yield* fresh(existing)
      const before = yield* snapshot(storage)
      const error = yield* failureOf(run(storage, importWorld(bytes)))
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.import:world-exists' })
      expect(yield* snapshot(storage)).toEqual(before)
    }),
  )

  effect('refuses a world that only has a leftover ::previous key', () =>
    Effect.gen(function* () {
      const bytes = yield* exported(worldEntries(world))
      for (const previous of [
        durablePreviousKey(keyOf(world, 'metadata')),
        durablePreviousKey(keyOf(world, 'world-index')),
        durablePreviousKey(keyOf(world, 'chunk', '0', '-1')),
      ]) {
        const storage = yield* fresh([[previous, envelopeOf({ stale: true })]])
        const before = yield* snapshot(storage)
        const error = yield* failureOf(run(storage, importWorld(bytes)))
        expect(error).toMatchObject({ operation: 'worldBundle.import:world-exists' })
        expect(yield* snapshot(storage)).toEqual(before)
      }
    }),
  )

  effect('imports next to other worlds without touching them', () =>
    Effect.gen(function* () {
      const bytes = yield* exported(worldEntries(world))
      const others: ReadonlyArray<readonly [SaveKey, SaveEnvelope]> = [
        [keyOf(otherWorld, 'chunk', '0'), envelopeOf({ other: true })],
        [SaveKey('manual-key'), envelopeOf({ manual: true })],
      ]
      const storage = yield* fresh(others)
      yield* run(storage, importWorld(bytes))
      const after = yield* snapshot(storage)
      expect(after).toHaveLength(others.length + worldEntries(world).length)
      for (const [key, envelope] of others) {
        expect(after).toContainEqual([key, envelope])
      }
    }),
  )

  effect('is all-or-nothing when the commit fails', () =>
    Effect.gen(function* () {
      const bytes = yield* exported(worldEntries(world))
      const inner = yield* fresh()
      const failing: StorageService = {
        ...inner,
        commitBatch: () =>
          Effect.fail(
            new StorageError({ operation: 'test.commitBatch:quota-exceeded', key: keyOf(world, 'metadata'), cause: 'disk full' }),
          ),
        put: () => Effect.die('import must write through commitBatch only'),
      }
      const error = yield* failureOf(run(failing, importWorld(bytes)))
      // The operation keeps its `:quota-exceeded` suffix; the file-derived key is dropped from the error.
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'test.commitBatch:quota-exceeded', cause: 'disk full' })
      expect(error).not.toHaveProperty('key')
      expect(yield* sortedKeys(inner)).toEqual([])
    }),
  )

  effect('writes nothing when a later entry is invalid', () =>
    Effect.gen(function* () {
      const document = yield* validBundle()
      const entries = [...document['entries']]
      entries[entries.length - 1] = { ...entries[entries.length - 1], envelope: null }
      const inner = yield* fresh()
      let commits = 0
      const counting: StorageService = {
        ...inner,
        commitBatch: (mutations) => {
          commits += 1
          return inner.commitBatch(mutations)
        },
      }
      const error = yield* failureOf(run(counting, importWorld(bundleOf({ ...document, entries }))))
      expect(error).toBeInstanceOf(SaveDecodeError)
      expect(commits).toBe(0)
      expect(yield* sortedKeys(inner)).toEqual([])
    }),
  )

  effect('surfaces a racing writer as a key-free import conflict and writes none of the bundle', () =>
    Effect.gen(function* () {
      const bytes = yield* exported(worldEntries(world))
      const inner = yield* fresh()
      const racer = keyOf(world, 'chunk', '0', '-1')
      const racerEnvelope = envelopeOf({ winner: true })
      const racing: StorageService = {
        ...inner,
        commitBatch: (mutations) =>
          inner.put(racer, racerEnvelope).pipe(Effect.andThen(inner.commitBatch(mutations))),
      }
      const error = yield* failureOf(run(racing, importWorld(bytes)))
      expect(error).toMatchObject({ _tag: 'StorageError', operation: 'worldBundle.import:conflict' })
      expect(error).not.toHaveProperty('key')
      expect(describeError(error)).not.toContain(racer)
      expect(yield* snapshot(inner)).toEqual([[racer, racerEnvelope]])
    }),
  )

  effect('never puts a payload sentinel into an error from any failure path', () =>
    Effect.gen(function* () {
      const storage = yield* fresh([[keyOf(world, 'metadata'), envelopeOf({ secret: SENTINEL })]])
      const document = parseBundle(yield* run(storage, exportWorld(world)))
      const entry = document['entries'][0]
      const variants: ReadonlyArray<unknown> = [
        { ...document, version: 2, secret: SENTINEL },
        { ...document, bundle: SENTINEL },
        { ...document, entries: [{ ...entry, extra: SENTINEL }] },
        { ...document, entries: [{ ...entry, segments: [SENTINEL, 5] }] },
        { ...document, entries: [{ ...entry, segments: ['\ud800', SENTINEL] }] },
        { ...document, entries: [entry, entry] },
        { ...document, entries: [{ ...entry, envelope: { ...entry['envelope'], extensions: { x: [SENTINEL] } } }] },
        { ...document, entries: [{ ...entry, envelope: { ...entry['envelope'], integrity: { algorithm: SENTINEL } } }] },
        { ...document, entries: [{ ...entry, envelope: { ...entry['envelope'], version: SENTINEL } }] },
      ]
      for (const variant of variants) {
        const error = yield* importFailure(bundleOf(variant))
        expect(describeError(error)).not.toContain(SENTINEL)
      }
    }),
  )
})
