/**
 * IndexedDB 项目存储 — web 构建的"磁盘"。
 *
 * 两种项目形态共用这一套 records：
 * - `/web/<id>`   — 纯 IndexedDB 项目（files 全量存在 record 里）；
 * - `/webdir/<id>`— 经 File System Access API 打开的本地目录项目
 *   （files 为空，dirHandle 持有目录句柄，句柄本身可结构化克隆进 IDB）。
 *
 * 存名 `openplc-web` / `projects`；最近项目列表在 localStorage
 * （`web-project.ts`），与桌面 electron-store 的角色对应。
 */

export interface WebProjectRecord {
  id: string
  /** project.json 的 meta.name，用于最近项目列表展示。 */
  name: string
  createdAt: string
  updatedAt: string
  /** IndexedDB 项目的完整文件树；目录句柄项目为空对象。 */
  files: Record<string, string>
  /** /webdir/ 项目的目录句柄；/web/ 项目为 null。 */
  dirHandle: FileSystemDirectoryHandle | null
}

const DB_NAME = 'openplc-web'
const DB_VERSION = 1
const STORE = 'projects'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'id' })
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

export function getProjectRecord(id: string): Promise<WebProjectRecord | undefined> {
  return tx('readonly', (store) => store.get(id) as IDBRequest<WebProjectRecord | undefined>)
}

export function putProjectRecord(record: WebProjectRecord): Promise<IDBValidKey> {
  return tx('readwrite', (store) => store.put(record))
}

export function deleteProjectRecord(id: string): Promise<undefined> {
  return tx('readwrite', (store) => store.delete(id))
}

export function listProjectRecords(): Promise<WebProjectRecord[]> {
  return tx('readonly', (store) => store.getAll() as IDBRequest<WebProjectRecord[]>)
}
