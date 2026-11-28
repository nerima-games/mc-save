import { Effect, Result } from 'effect'
import { saveBatch, type SaveBatchEntry } from '../domain/batch-save.js'
import { FlushBatchSize, FlushEntryCount } from '../domain/brand-types.js'
import { StorageError, type SaveDecodeError } from '../domain/errors.js'
import type { StoragePort } from '../domain/storage-port.js'

export type FlushProgress = { readonly written: FlushEntryCount; readonly total: FlushEntryCount }

export type FlushOptions = {
  /** Entries per atomic commit. Positive safe integer. Default `DEFAULT_FLUSH_BATCH_SIZE`. */
  readonly batchSize?: FlushBatchSize
  /** Called with the progress before the first commit and after each commit. Must not fail. */
  readonly onProgress?: (progress: FlushProgress) => Effect.Effect<void>
}

export const DEFAULT_FLUSH_BATCH_SIZE: FlushBatchSize = FlushBatchSize(16)

type ProgressCallback = (progress: FlushProgress) => Effect.Effect<void>

type ResolvedFlushOptions = {
  readonly batchSize: FlushBatchSize
  readonly onProgress: ProgressCallback | undefined
}

const OPERATION = 'flushWithProgress'

const invalid = (cause: unknown): StorageError => new StorageError({ operation: OPERATION, cause })

const isProgressCallback = (value: unknown): value is ProgressCallback => typeof value === 'function'

const resolveOptions = (options: FlushOptions | undefined): Result.Result<ResolvedFlushOptions, StorageError> => {
  if (options === undefined) return Result.succeed({ batchSize: DEFAULT_FLUSH_BATCH_SIZE, onProgress: undefined })
  if (typeof options !== 'object' || options === null) return Result.fail(invalid('flush options must be an object'))

  const fields = Result.try({
    try: () => ({
      batchSize: Reflect.get(options, 'batchSize'),
      onProgress: Reflect.get(options, 'onProgress'),
    }),
    catch: (cause) => invalid(cause),
  })
  if (Result.isFailure(fields)) return Result.fail(fields.failure)

  const { batchSize, onProgress } = fields.success
  // The option arrives untrusted, so a branded type is not proof: the brand constructor checks it again.
  const checkedBatchSize =
    batchSize === undefined
      ? Result.succeed(DEFAULT_FLUSH_BATCH_SIZE)
      : Result.mapError(FlushBatchSize.result(batchSize), () => invalid('batchSize must be a positive safe integer'))
  if (Result.isFailure(checkedBatchSize)) return Result.fail(checkedBatchSize.failure)
  if (onProgress !== undefined && !isProgressCallback(onProgress)) {
    return Result.fail(invalid('onProgress must be a function'))
  }
  return Result.succeed({ batchSize: checkedBatchSize.success, onProgress })
}

const snapshotEntries = (entries: ReadonlyArray<SaveBatchEntry>): Result.Result<ReadonlyArray<SaveBatchEntry>, StorageError> => {
  if (!Array.isArray(entries)) return Result.fail(invalid('entries must be an array'))
  return Result.try({ try: () => Array.from(entries), catch: (cause) => invalid(cause) })
}

/**
 * Commit `entries` in sequential groups of `batchSize` and report progress, for
 * UIs that show `{written} / {total}`.
 *
 * Invariants the caller relies on:
 *
 * - Entries are split in order into groups of `batchSize` (default
 *   `DEFAULT_FLUSH_BATCH_SIZE`). Each group is one atomic `saveBatch` commit;
 *   groups are committed strictly one after another, in the given order.
 * - Atomicity is per group, NOT across the flush. When a group fails, earlier
 *   groups stay committed, later groups are not attempted, and the Effect fails
 *   with that group's error. `onProgress` was last called with the number of
 *   entries actually committed. Put commit markers (heads) LAST in `entries` and
 *   retry by flushing again: writes are idempotent puts. A caller that needs
 *   all-or-nothing must use `saveBatch` instead.
 * - Entries are prepared (encoded, sealed, validated) per group, inside
 *   `saveBatch`. A validation failure in group k therefore leaves groups before
 *   k committed, unlike a single `saveBatch` call, which prepares everything
 *   before it writes anything.
 * - `onProgress` is called with `{ written: 0, total }` first, then after each
 *   successful group with the cumulative count: `written` never decreases and
 *   equals `total` on success. An empty `entries` calls it once with
 *   `{ written: 0, total: 0 }` and returns without touching storage. The result
 *   is the final progress.
 * - `entries` is copied once up front, so mutating the caller's array during the
 *   flush (for example from `onProgress`) changes neither what is written nor
 *   `total`. Options and `entries` are validated before the first callback;
 *   invalid ones fail with a `StorageError` whose operation is `flushWithProgress`.
 * - Interruption has no special handling: groups already committed stay committed.
 */
export const flushWithProgress = (
  entries: ReadonlyArray<SaveBatchEntry>,
  options?: FlushOptions,
): Effect.Effect<FlushProgress, StorageError | SaveDecodeError, StoragePort> =>
  Effect.gen(function* () {
    const { batchSize, onProgress } = yield* Effect.fromResult(resolveOptions(options))
    const snapshot = yield* Effect.fromResult(snapshotEntries(entries))
    const total = FlushEntryCount(snapshot.length)
    const report = (written: FlushEntryCount): Effect.Effect<void> =>
      onProgress === undefined ? Effect.void : onProgress({ written, total })

    let written = FlushEntryCount(0)
    yield* report(written)
    while (written < total) {
      const end = FlushEntryCount(Math.min(total, written + batchSize))
      yield* saveBatch(snapshot.slice(written, end))
      written = end
      yield* report(written)
    }
    return { written, total }
  })
