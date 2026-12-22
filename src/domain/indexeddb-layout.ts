import { Result } from 'effect'
import { StorageError } from './errors.js'
import {
  makeIdbExceptionName,
  makeIdbIndexName,
  makeIdbStoreName,
  makeIdbVersion,
  type IdbDatabaseName,
  type IdbExceptionName,
  type IdbFactory,
  type IdbIndexName,
  type IdbStoreName,
  type IdbVersion,
} from './indexeddb-surface.js'

/** The one object store this adapter creates. Deliberately not `chunks`/`metadata`. */
export const SAVE_STORE_NAME: IdbStoreName = makeIdbStoreName('saves')

/** The index that makes `keys` answer in insertion order rather than key order. */
export const INSERTION_INDEX_NAME: IdbIndexName = makeIdbIndexName('by-insertion')

/** The version of the IndexedDB store layout, not of any saved format. */
export const STORE_LAYOUT_VERSION: IdbVersion = makeIdbVersion(2)

/** The marker appended to a storage operation when the medium is full. */
export const QUOTA_EXCEEDED_MARKER = ':quota-exceeded'

/** The marker appended to a storage operation when the browser refuses access to storage. */
export const PERMISSION_DENIED_MARKER = ':permission-denied'

const QUOTA_EXCEEDED_NAME = makeIdbExceptionName('QuotaExceededError')

// The only DOMException names the platform defines for a refused or insecure storage access.
const PERMISSION_DENIED_NAMES: ReadonlyArray<IdbExceptionName> = [
  makeIdbExceptionName('SecurityError'),
  makeIdbExceptionName('NotAllowedError'),
]

export type IndexedDbStorageOptions = {
  readonly factory: IdbFactory
  readonly databaseName: IdbDatabaseName
}

export const isQuotaExceeded = (error: StorageError): boolean =>
  error.operation.endsWith(QUOTA_EXCEEDED_MARKER)

export const isPermissionDenied = (error: StorageError): boolean =>
  error.operation.endsWith(PERMISSION_DENIED_MARKER)

// What `IDBDatabase.transaction` throws once the connection is closed or closing.
const CLOSED_CONNECTION_NAME = makeIdbExceptionName('InvalidStateError')

const exceptionNameOf = (cause: unknown): IdbExceptionName | undefined => {
  if (typeof cause !== 'object' || cause === null) return undefined
  const observedName = Result.try({ try: () => Reflect.get(cause, 'name'), catch: (failure) => failure })
  if (Result.isFailure(observedName)) return undefined
  const name = makeIdbExceptionName.result(observedName.success)
  return Result.isSuccess(name) ? name.success : undefined
}

export const isClosedConnectionCause = (cause: unknown): boolean =>
  exceptionNameOf(cause) === CLOSED_CONNECTION_NAME

export const isQuotaExceededCause = (cause: unknown): boolean => exceptionNameOf(cause) === QUOTA_EXCEEDED_NAME

export const isPermissionDeniedCause = (cause: unknown): boolean => {
  const name = exceptionNameOf(cause)
  return name !== undefined && PERMISSION_DENIED_NAMES.includes(name)
}
