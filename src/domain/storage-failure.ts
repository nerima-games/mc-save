import type { SaveDecodeError, StorageError } from './errors.js'
import { isPermissionDenied, isQuotaExceeded } from './indexeddb-layout.js'

/**
 * What a player-facing screen needs to choose wording for a failed save. It carries no key, cause, or operation
 * text, so it is safe to log or display.
 */
export type StorageFailure =
  | { readonly _tag: 'QuotaExceeded' }
  | { readonly _tag: 'PermissionDenied' }
  | { readonly _tag: 'VersionConflict' }
  | { readonly _tag: 'Other' }

const CONFLICT_MARKER = ':conflict'

/** True when a `commitBatch` expectation no longer held, as reported by the in-memory and IndexedDB adapters and `importWorld`. */
export const isStorageConflict = (error: StorageError): boolean => error.operation.endsWith(CONFLICT_MARKER)

export const classifyStorageFailure = (error: StorageError | SaveDecodeError): StorageFailure => {
  if (error._tag === 'SaveDecodeError') return { _tag: 'Other' }
  if (isQuotaExceeded(error)) return { _tag: 'QuotaExceeded' }
  if (isPermissionDenied(error)) return { _tag: 'PermissionDenied' }
  if (isStorageConflict(error)) return { _tag: 'VersionConflict' }
  return { _tag: 'Other' }
}
