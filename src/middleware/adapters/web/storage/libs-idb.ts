/**
 * 用户安装库的 IndexedDB 存储（内置库由构建期打进静态资源，不在此列）。
 * 独立小库避免给项目库做 schema 迁移。
 */

const DB_NAME = 'openplc-web-libs'
const STORE = 'libs'

export interface UserLibraryRecord {
  /** strucpp manifest name —— 系统池的键。 */
  name: string
  version: string
  /** .stlib 归档的原始 JSON 文本。 */
  json: string
  installedAt: string
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'name' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('indexedDB open failed'))
  })
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = run(db.transaction(STORE, mode).objectStore(STORE))
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('indexedDB request failed'))
      }),
  )
}

export function putUserLibrary(record: UserLibraryRecord): Promise<IDBValidKey> {
  return tx('readwrite', (store) => store.put(record))
}

export function getUserLibrary(name: string): Promise<UserLibraryRecord | undefined> {
  return tx('readonly', (store) => store.get(name) as IDBRequest<UserLibraryRecord | undefined>)
}

export function deleteUserLibrary(name: string): Promise<undefined> {
  return tx('readwrite', (store) => store.delete(name))
}

export function listUserLibraries(): Promise<UserLibraryRecord[]> {
  return tx('readonly', (store) => store.getAll() as IDBRequest<UserLibraryRecord[]>)
}
