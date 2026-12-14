/**
 * .stlib 归档的浏览器端加载缓存 — library 与 stlib-source 两个 adapter 共用。
 *
 * 内置库：构建期由 `WebStlibsPlugin` 打进 `libs/*.stlib` + `libs/index.json`，
 * 这里经 fetch 取回（相对 document.baseURI，兼容子路径托管）。
 * 用户库：`storage/libs-idb.ts`。
 */

import { listUserLibraries, type UserLibraryRecord } from './storage/libs-idb'

export interface LoadedStlib {
  name: string
  version: string
  /** 归档 JSON 文本（parse 后即为 StlibArchiveDTO / loadStlibFromString 的输入）。 */
  json: string
  bundled: boolean
}

let cache: Promise<LoadedStlib[]> | null = null
const listeners = new Set<() => void>()

function assetUrl(rel: string): string {
  return new URL(rel, document.baseURI).toString()
}

async function fetchBundled(): Promise<LoadedStlib[]> {
  const indexResponse = await fetch(assetUrl('libs/index.json'))
  if (!indexResponse.ok) {
    console.warn('[web-stlibs] libs/index.json missing — no bundled system libraries')
    return []
  }
  const index = (await indexResponse.json()) as { libraries?: string[] }
  const names = index.libraries ?? []
  const loaded: LoadedStlib[] = []
  for (const name of names) {
    try {
      const response = await fetch(assetUrl(`libs/${name}.stlib`))
      if (!response.ok) continue
      const json = await response.text()
      const manifest = (JSON.parse(json) as { manifest?: { name?: string; version?: string } }).manifest
      if (!manifest?.name || !manifest.version) continue
      loaded.push({ name: manifest.name, version: manifest.version, json, bundled: true })
    } catch (error) {
      console.warn(`[web-stlibs] failed to load bundled library ${name}:`, error)
    }
  }
  return loaded
}

function mapUserRecords(records: UserLibraryRecord[]): LoadedStlib[] {
  return records.map((record) => ({ name: record.name, version: record.version, json: record.json, bundled: false }))
}

async function loadAll(): Promise<LoadedStlib[]> {
  const [bundled, userRecords] = await Promise.all([fetchBundled(), listUserLibraries()])
  return [...bundled, ...mapUserRecords(userRecords)]
}

export function ensureStlibCache(): Promise<LoadedStlib[]> {
  cache ??= loadAll()
  return cache
}

/** install / uninstall 后调用：清缓存并通知两个 adapter 重取。 */
export function invalidateStlibCache(): void {
  cache = null
  for (const listener of listeners) listener()
}

export function onStlibsChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
