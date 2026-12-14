/**
 * Web LibraryPort adapter — 内置 .stlib 走静态资源，用户库走 IndexedDB。
 *
 * 与桌面适配器同一契约：`loadAll()` 返回 parse 后的归档 DTO
 * （内置在前、用户库按名排序在后），`installFromFile` 接受用户
 * 经文件选择器给的 .stlib 文本（CODESYS .lib 导入是 strucpp
 * Node 侧的能力，浏览器不做，给出明确错误）。
 */

import type { LibraryPort, StlibArchiveDTO } from '../../shared/ports/library-port'
import type { InstalledLibrary, LibraryInstallResult } from '../../shared/ports/library-types'
import type { Result, Unsubscribe } from '../../shared/ports/types'
import { t } from './i18n-web'
import { ensureStlibCache, invalidateStlibCache, onStlibsChanged } from './stlib-store'
import { deleteUserLibrary, putUserLibrary } from './storage/libs-idb'

export function createWebLibraryAdapter(): LibraryPort {
  return {
    async loadAll(): Promise<StlibArchiveDTO[]> {
      const loaded = await ensureStlibCache()
      return loaded.map((entry) => JSON.parse(entry.json) as StlibArchiveDTO)
    },

    async listInstalled(): Promise<InstalledLibrary[]> {
      const loaded = await ensureStlibCache()
      return loaded.map((entry) => {
        const manifest = (JSON.parse(entry.json) as StlibArchiveDTO).manifest
        return {
          name: entry.name,
          version: entry.version,
          bundled: entry.bundled,
          installedAt: entry.bundled ? '' : new Date().toISOString(),
          origin: entry.bundled ? ('bundled' as const) : ('stlib' as const),
          ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
          ...(manifest.description ? { description: manifest.description } : {}),
        }
      })
    },

    installFromFile(): Promise<LibraryInstallResult> {
      return new Promise((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.stlib,.lib,.library'
        input.onchange = async () => {
          const file = input.files?.[0]
          if (!file) return resolve({ success: true, canceled: true })
          try {
            if (!file.name.endsWith('.stlib')) {
              return resolve({
                success: false,
                error: t('library.codesysImportNeedsDesktop'),
              })
            }
            const json = await file.text()
            const manifest = (JSON.parse(json) as StlibArchiveDTO).manifest
            if (!manifest?.name || !manifest?.version) {
              return resolve({ success: false, error: t('library.invalidStlib') })
            }
            await putUserLibrary({
              name: manifest.name,
              version: manifest.version,
              json,
              installedAt: new Date().toISOString(),
            })
            invalidateStlibCache()
            resolve({ success: true, canceled: false, name: manifest.name, version: manifest.version, origin: 'stlib' })
          } catch (error) {
            resolve({ success: false, error: error instanceof Error ? error.message : t('library.installFailed') })
          }
        }
        input.click()
      })
    },

    async uninstall(name: string): Promise<Result> {
      const loaded = await ensureStlibCache()
      if (loaded.find((entry) => entry.name === name)?.bundled) {
        return { success: false, error: t('library.bundledCannotUninstall', { name }) }
      }
      await deleteUserLibrary(name)
      invalidateStlibCache()
      return { success: true } as Result
    },

    onLibrariesChanged(callback: () => void): Unsubscribe {
      return onStlibsChanged(callback)
    },

    // 公共目录是 Autonomy 云端能力，本构建没有。
    queryPublicCatalog: undefined,
    installFromCatalog: undefined,
    replaceEmbeddedObjects: undefined,
  }
}
