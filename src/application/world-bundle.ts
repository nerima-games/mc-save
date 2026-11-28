/**
 * Export and import of one world as a portable bundle.
 *
 * The bundle is a UTF-8 JSON document of envelope entries. mc-save only deals in bytes; the host owns file dialogs
 * and any container format around them.
 *
 * Wire format, version 1:
 * `{ bundle: 'mc-save/world-bundle', version: 1, worldId, entries: [{ namespace, segments, envelope }] }`
 *
 * Import parses an untrusted file, so every check runs before anything is written, the size is bounded before the
 * bytes are decoded, and no error carries file contents: failures name a location such as `entries[3]` only.
 */
import { WorldId } from '@nerima-games/mc-kernel'
import { Effect, Option, Result, Schema, type Brand } from 'effect'
import { SaveKeyNamespace, SaveKeySegment, SaveMaxBytes, WorldBundleMaxEntries } from '../domain/brand-types.js'
import { DURABLE_PREVIOUS_SUFFIX, isDurablePreviousKey } from '../domain/durable-key.js'
import { SaveEnvelopeSchema, type SaveEnvelope } from '../domain/envelope.js'
import { SaveDecodeError, StorageError } from '../domain/errors.js'
import { validateSaveEnvelope } from '../domain/integrity.js'
import { saveKeyForWorld, type SaveKey } from '../domain/save-key.js'
import { StoragePort, type StorageMutation } from '../domain/storage-port.js'

export const DEFAULT_MAX_WORLD_BUNDLE_BYTES: SaveMaxBytes = SaveMaxBytes(256 * 1024 * 1024)
export const DEFAULT_MAX_WORLD_BUNDLE_ENTRIES: WorldBundleMaxEntries = WorldBundleMaxEntries(100_000)

export type WorldBundleExportOptions = {
  readonly maxBytes?: SaveMaxBytes
}

export type WorldBundleImportOptions = {
  readonly maxBytes?: SaveMaxBytes
  readonly maxEntries?: WorldBundleMaxEntries
}

const BUNDLE_NAME = 'mc-save/world-bundle'
const BUNDLE_VERSION = 1

type BundleEntryIdentity = {
  readonly namespace: string
  readonly segments: ReadonlyArray<string>
}

const bundleDecodeError = (reason: string, version: number = 0): SaveDecodeError =>
  new SaveDecodeError({ format: BUNDLE_NAME, version, reason })

const invalidLimit = (name: string): SaveDecodeError =>
  bundleDecodeError(`${name} must be a non-negative safe integer`)

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Options are caller-supplied: a getter may throw, so the read happens inside Result.try. The option types are
// branded, but the value is untrusted at runtime, so the brand constructor checks it again.
const readLimit = <Limit extends number & Brand.Brand<string>>(
  options: unknown,
  name: 'maxBytes' | 'maxEntries',
  fallback: Limit,
  limitBrand: { readonly result: (value: number) => Result.Result<Limit, unknown> },
): Result.Result<Limit, SaveDecodeError> => {
  if (options === undefined) return Result.succeed(fallback)
  if (!isRecord(options)) return Result.fail(bundleDecodeError('options must be an object'))
  return Result.flatMap(
    Result.try({
      try: (): unknown => Reflect.get(options, name),
      catch: () => bundleDecodeError('options could not be read'),
    }),
    (value) => {
      if (value === undefined) return Result.succeed(fallback)
      return typeof value === 'number'
        ? Result.mapError(limitBrand.result(value), () => invalidLimit(name))
        : Result.fail(invalidLimit(name))
    },
  )
}

const checkedWorldId = (worldId: unknown): Result.Result<WorldId, SaveDecodeError> => {
  if (typeof worldId !== 'string') return Result.fail(bundleDecodeError('world id must be valid'))
  return Result.mapError(WorldId.result(worldId), () => bundleDecodeError('world id must be valid'))
}

const encodeWorldIdSegment = (worldId: WorldId): Result.Result<string, SaveDecodeError> =>
  Result.try({
    try: () => encodeURIComponent(worldId),
    catch: () => bundleDecodeError('world id could not be encoded'),
  })

const stripDurableSuffix = (key: string): string =>
  key.endsWith(DURABLE_PREVIOUS_SUFFIX) ? key.slice(0, key.length - DURABLE_PREVIOUS_SUFFIX.length) : key

/** `<namespace>/<world>/<segment>...`: the world is always the second part. */
const hasWorldSegment = (key: string, encodedWorldId: string): boolean => {
  const parts = key.split('/')
  return parts.length >= 2 && parts[1] === encodedWorldId
}

// ---------------------------------------------------------------------------
// UTF-8
// ---------------------------------------------------------------------------

type Utf8Decoder = { readonly decode: (input: Uint8Array) => string }
type Utf8Encoder = { readonly encode: (input: string) => Uint8Array }
type Utf8DecoderConstructor = new (label: 'utf-8', options: { readonly fatal: boolean }) => Utf8Decoder
type Utf8EncoderConstructor = new () => Utf8Encoder

// TextDecoder/TextEncoder are not declared by this repo's DOM-free `lib`; read them off globalThis the way
// minecraft-compression.ts reads the stream globals.
const globalConstructor = (name: 'TextDecoder' | 'TextEncoder'): unknown =>
  Object.getOwnPropertyDescriptor(globalThis, name)?.value

const isDecoderConstructor = (value: unknown): value is Utf8DecoderConstructor => typeof value === 'function'
const isEncoderConstructor = (value: unknown): value is Utf8EncoderConstructor => typeof value === 'function'

const decodeUtf8Strict = (bytes: Uint8Array): Result.Result<string, SaveDecodeError> => {
  const Decoder = globalConstructor('TextDecoder')
  if (!isDecoderConstructor(Decoder)) return Result.fail(bundleDecodeError('UTF-8 decoding is unavailable'))
  return Result.try({
    try: () => new Decoder('utf-8', { fatal: true }).decode(bytes),
    catch: () => bundleDecodeError('bundle is not valid UTF-8'),
  })
}

const encodeUtf8 = (text: string): Result.Result<Uint8Array, StorageError> => {
  const Encoder = globalConstructor('TextEncoder')
  if (!isEncoderConstructor(Encoder)) {
    return Result.fail(new StorageError({ operation: 'worldBundle.export:encode', cause: 'UTF-8 encoding is unavailable' }))
  }
  // `encode` cannot throw for a string: lone surrogates become U+FFFD.
  return Result.succeed(new Encoder().encode(text))
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

const exportError = (operation: string, key?: string, cause?: string): StorageError =>
  new StorageError({
    operation: `worldBundle.export:${operation}`,
    ...(key === undefined ? {} : { key }),
    ...(cause === undefined ? {} : { cause }),
  })

/** Decode a stored key into the identity `saveKeyForWorld` rebuilds it from, or fail rather than drop data. */
const entryIdentityOf = (worldId: WorldId, key: SaveKey): Result.Result<BundleEntryIdentity, StorageError> => {
  const decoded = Result.try({
    try: () => {
      const [namespace = '', , ...parts] = key.split('/')
      // `SaveKeySegment` accepts every string, so only the percent-decoding can throw here.
      return { namespace: decodeURIComponent(namespace), segments: parts.map((part) => SaveKeySegment(decodeURIComponent(part))) }
    },
    catch: () => exportError('invalid-key', key, 'key is not valid percent-encoding'),
  })
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
  const { namespace, segments } = decoded.success
  const namespaceBrand = SaveKeyNamespace.result(namespace)
  const rebuilt = Result.isFailure(namespaceBrand) ? undefined : saveKeyForWorld(worldId, namespaceBrand.success, segments)
  if (rebuilt === undefined || Result.isFailure(rebuilt) || rebuilt.success !== key) {
    return Result.fail(exportError('invalid-key', key, 'key does not round-trip through saveKeyForWorld'))
  }
  return Result.succeed({ namespace, segments })
}

// A Uint8Array payload is a valid envelope value but JSON turns it into a plain object, so exporting it would
// change the stored value.
const containsBinaryValue = (root: unknown): boolean => {
  const pending: Array<unknown> = [root]
  while (pending.length > 0) {
    const value = pending.pop()
    if (value instanceof Uint8Array) return true
    if (typeof value === 'object' && value !== null) {
      for (const child of Object.values(value)) pending.push(child)
    }
  }
  return false
}

const envelopeWire = (envelope: SaveEnvelope): unknown => ({
  format: envelope.format,
  version: envelope.version,
  payload: envelope.payload,
  integrity: {
    algorithm: envelope.integrity.algorithm,
    byteLength: envelope.integrity.byteLength,
    checksum: envelope.integrity.checksum,
  },
  ...(envelope.extensions === undefined ? {} : { extensions: envelope.extensions }),
})

const validateStoredEnvelope = (
  key: SaveKey,
  stored: unknown,
): Effect.Effect<SaveEnvelope, SaveDecodeError | StorageError> =>
  Effect.gen(function* () {
    if (!Option.isOption(stored)) return yield* Effect.fail(exportError('invalid-read', key, 'storage returned an invalid option'))
    if (Option.isNone(stored)) {
      return yield* Effect.fail(exportError('key-missing', key, 'key disappeared while the world was being read'))
    }
    const decoded = Schema.decodeUnknownResult(SaveEnvelopeSchema)(stored.value)
    const record = { _tag: 'Save', key } as const
    if (Result.isFailure(decoded)) {
      return yield* Effect.fail(new SaveDecodeError({
        format: BUNDLE_NAME,
        version: BUNDLE_VERSION,
        reason: 'stored envelope is malformed',
        record,
      }))
    }
    return yield* validateSaveEnvelope(decoded.success).pipe(
      Effect.mapError(() => new SaveDecodeError({
        format: BUNDLE_NAME,
        version: BUNDLE_VERSION,
        reason: 'stored envelope failed validation',
        record,
      })),
    )
  })

/**
 * Serialize every key of `worldId` into one bundle.
 *
 * A key that cannot be rebuilt exactly from its decoded parts, a key that vanishes between listing and reading,
 * and a payload JSON cannot represent all fail the export: a bundle that silently lacked data would look like a
 * complete backup. `previous` durable keys are skipped on purpose; they are recovery state of the local store.
 */
export const exportWorld = (
  worldId: WorldId,
  options?: WorldBundleExportOptions,
): Effect.Effect<Uint8Array, StorageError | SaveDecodeError, StoragePort> =>
  Effect.gen(function* () {
    const maxBytes = yield* Effect.fromResult(readLimit(options, 'maxBytes', DEFAULT_MAX_WORLD_BUNDLE_BYTES, SaveMaxBytes))
    const checked = yield* Effect.fromResult(checkedWorldId(worldId))
    const encodedWorldId = yield* Effect.fromResult(encodeWorldIdSegment(checked))
    const storage = yield* StoragePort

    const listed = yield* storage.keys
    // The default sort orders by UTF-16 code units, which keeps the bundle byte-stable.
    const keys = listed
      .filter((key) => !isDurablePreviousKey(key) && hasWorldSegment(key, encodedWorldId))
      .toSorted()
    if (keys.length === 0) {
      return yield* Effect.fail(exportError('world-not-found'))
    }
    const entries: Array<{ readonly key: SaveKey; readonly identity: BundleEntryIdentity }> = []
    for (const key of keys) {
      entries.push({ key, identity: yield* Effect.fromResult(entryIdentityOf(checked, key)) })
    }

    // One read gives one consistent view of the whole set.
    const stored = yield* storage.readBatch(keys)
    if (!Array.isArray(stored) || stored.length !== keys.length) {
      return yield* Effect.fail(exportError('invalid-read', undefined, 'storage returned a different number of values'))
    }

    const header = `{"bundle":${JSON.stringify(BUNDLE_NAME)},"version":${String(BUNDLE_VERSION)},"worldId":`
    const parts: Array<string> = []
    // UTF-16 length is a lower bound of the UTF-8 size, so this stops growth early without a false rejection.
    let lowerBound = header.length
    for (const [index, { key, identity }] of entries.entries()) {
      const envelope = yield* validateStoredEnvelope(key, stored[index])
      if (containsBinaryValue(envelope.payload) || containsBinaryValue(envelope.extensions)) {
        return yield* Effect.fail(exportError('unsupported-payload', key, 'binary payloads cannot be written as JSON'))
      }
      const text = yield* Effect.try({
        try: () => JSON.stringify({ namespace: identity.namespace, segments: identity.segments, envelope: envelopeWire(envelope) }),
        catch: () => exportError('encode', key, 'entry could not be serialized'),
      })
      parts.push(text)
      lowerBound += text.length + 1
      if (lowerBound > maxBytes) {
        return yield* Effect.fail(exportError('too-large', undefined, `bundle exceeds the ${String(maxBytes)} byte limit`))
      }
    }

    const document = `${header}${JSON.stringify(checked)},"entries":[${parts.join(',')}]}`
    const bytes = yield* Effect.fromResult(encodeUtf8(document))
    if (bytes.byteLength > maxBytes) {
      return yield* Effect.fail(exportError('too-large', undefined, `bundle exceeds the ${String(maxBytes)} byte limit`))
    }
    return bytes
  })

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const hasOnlyKeys = (record: Readonly<Record<string, unknown>>, allowed: ReadonlyArray<string>): boolean =>
  Object.keys(record).every((key) => allowed.includes(key))

const ownField = (record: Readonly<Record<string, unknown>>, name: string): unknown =>
  Object.hasOwn(record, name) ? record[name] : undefined

type ParsedEntry = {
  readonly key: SaveKey
  readonly envelope: SaveEnvelope
}

const parseEntry = (
  worldId: WorldId,
  raw: unknown,
  index: number,
): Effect.Effect<ParsedEntry, SaveDecodeError> =>
  Effect.gen(function* () {
    const at = `entries[${String(index)}]`
    const fail = (reason: string): Effect.Effect<never, SaveDecodeError> =>
      Effect.fail(bundleDecodeError(`${at} ${reason}`, BUNDLE_VERSION))

    if (!isRecord(raw) || !hasOnlyKeys(raw, ['namespace', 'segments', 'envelope'])) {
      return yield* fail('must be an object with namespace, segments and envelope')
    }
    const rawNamespace = ownField(raw, 'namespace')
    const namespace = typeof rawNamespace === 'string' ? SaveKeyNamespace.result(rawNamespace) : undefined
    if (namespace === undefined || Result.isFailure(namespace)) {
      return yield* fail('namespace must be a non-blank string')
    }

    const rawSegments = ownField(raw, 'segments')
    if (!Array.isArray(rawSegments)) return yield* fail('segments must be an array')
    const segments: Array<SaveKeySegment> = []
    for (const rawSegment of rawSegments) {
      const segment = SaveKeySegment.result(rawSegment)
      if (Result.isFailure(segment)) return yield* fail('segments must contain only strings')
      segments.push(segment.success)
    }

    const key = saveKeyForWorld(worldId, namespace.success, segments)
    if (Result.isFailure(key)) return yield* fail('does not form a valid save key')

    const decoded = Schema.decodeUnknownResult(SaveEnvelopeSchema)(ownField(raw, 'envelope'))
    if (Result.isFailure(decoded)) return yield* fail('envelope is malformed')
    const envelope = yield* validateSaveEnvelope(decoded.success).pipe(
      Effect.mapError(() => bundleDecodeError(`${at} envelope failed validation`, BUNDLE_VERSION)),
    )
    return { key: key.success, envelope }
  })

type BundleHeader = {
  readonly worldId: WorldId
  readonly rawEntries: ReadonlyArray<unknown>
}

const parseHeader = (document: unknown, maxEntries: WorldBundleMaxEntries): Result.Result<BundleHeader, SaveDecodeError> => {
  if (!isRecord(document) || !hasOnlyKeys(document, ['bundle', 'version', 'worldId', 'entries'])) {
    return Result.fail(bundleDecodeError('document is not a world bundle'))
  }
  if (ownField(document, 'bundle') !== BUNDLE_NAME) return Result.fail(bundleDecodeError('document is not a world bundle'))
  const version = ownField(document, 'version')
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    return Result.fail(bundleDecodeError('bundle version is missing or malformed'))
  }
  if (version > BUNDLE_VERSION) {
    return Result.fail(bundleDecodeError(
      `bundle version ${String(version)} is newer than the supported version ${String(BUNDLE_VERSION)}; update mc-save to open it`,
      version,
    ))
  }
  const worldId = checkedWorldId(ownField(document, 'worldId'))
  if (Result.isFailure(worldId)) return Result.fail(bundleDecodeError('bundle worldId is invalid', BUNDLE_VERSION))
  const entries = ownField(document, 'entries')
  if (!Array.isArray(entries)) return Result.fail(bundleDecodeError('bundle entries must be an array', BUNDLE_VERSION))
  if (entries.length === 0) return Result.fail(bundleDecodeError('bundle contains no entries', BUNDLE_VERSION))
  if (entries.length > maxEntries) {
    return Result.fail(bundleDecodeError(`bundle exceeds the ${String(maxEntries)} entry limit`, BUNDLE_VERSION))
  }
  return Result.succeed({ worldId: worldId.success, rawEntries: entries })
}

const CONFLICT_SUFFIX = ':conflict'

const withoutBundleKey = (error: StorageError): StorageError =>
  error.operation.endsWith(CONFLICT_SUFFIX)
    ? new StorageError({
        operation: 'worldBundle.import:conflict',
        cause: 'another writer created a key of this world during the import; nothing was imported',
      })
    : new StorageError({ operation: error.operation, cause: error.cause })

/**
 * Write a bundle produced by `exportWorld` into storage and return its world id.
 *
 * Nothing is written unless the whole bundle validates and the world is absent. The write is one `commitBatch`
 * whose every `Put` expects the key to be absent, so a racing writer surfaces as a `worldBundle.import:conflict`
 * error instead of a merge, and import never overwrites. Adapter errors are rebuilt without their `key`, which
 * comes from the untrusted file and would otherwise appear in the error message.
 */
export const importWorld = (
  bytes: Uint8Array,
  options?: WorldBundleImportOptions,
): Effect.Effect<WorldId, StorageError | SaveDecodeError, StoragePort> =>
  Effect.gen(function* () {
    const maxBytes = yield* Effect.fromResult(readLimit(options, 'maxBytes', DEFAULT_MAX_WORLD_BUNDLE_BYTES, SaveMaxBytes))
    const maxEntries = yield* Effect.fromResult(
      readLimit(options, 'maxEntries', DEFAULT_MAX_WORLD_BUNDLE_ENTRIES, WorldBundleMaxEntries),
    )

    // The size check precedes decoding so an oversized input never allocates a string.
    if (!(bytes instanceof Uint8Array)) return yield* Effect.fail(bundleDecodeError('bundle must be a Uint8Array'))
    if (bytes.byteLength > maxBytes) {
      return yield* Effect.fail(bundleDecodeError(`bundle exceeds the ${String(maxBytes)} byte limit`))
    }

    const text = yield* Effect.fromResult(decodeUtf8Strict(bytes))
    const document = yield* Effect.fromResult(
      Result.try({
        try: (): unknown => JSON.parse(text),
        // The parser's own message quotes the input, so it is dropped.
        catch: () => bundleDecodeError('bundle is not valid JSON'),
      }),
    )
    const header = yield* Effect.fromResult(parseHeader(document, maxEntries))
    const encodedWorldId = yield* Effect.fromResult(encodeWorldIdSegment(header.worldId))

    const mutations: Array<StorageMutation> = []
    const seen = new Set<string>()
    for (const [index, raw] of header.rawEntries.entries()) {
      const entry = yield* parseEntry(header.worldId, raw, index)
      if (seen.has(entry.key)) {
        return yield* Effect.fail(bundleDecodeError(`entries[${String(index)}] duplicates an earlier entry`, BUNDLE_VERSION))
      }
      seen.add(entry.key)
      mutations.push({ _tag: 'Put', key: entry.key, envelope: entry.envelope, expected: Option.none() })
    }

    const storage = yield* StoragePort
    const existing = yield* storage.keys
    // A leftover durable-previous key still belongs to the world: importing next to it could resurrect stale state.
    if (existing.some((key) => hasWorldSegment(stripDurableSuffix(key), encodedWorldId))) {
      return yield* Effect.fail(new StorageError({
        operation: 'worldBundle.import:world-exists',
        cause: 'the world already has stored keys; import never overwrites',
      }))
    }

    yield* storage.commitBatch(mutations).pipe(Effect.mapError(withoutBundleKey))
    return header.worldId
  })
