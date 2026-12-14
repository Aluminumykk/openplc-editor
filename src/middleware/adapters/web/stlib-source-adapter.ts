/**
 * Web StlibSourcePort adapter — 给 ST LSP worker 喂 .stlib 归档文本。
 *
 * 与桌面适配器同形：sourceLabel 是库名，readStlib 返回归档 JSON 文本
 * （worker 侧用 strucpp 的 `loadStlibFromString` 解析）。
 */

import type { StlibSource, StlibSourcePort } from '../../shared/ports/stlib-source-port'
import { ensureStlibCache, onStlibsChanged } from './stlib-store'

export function createWebStlibSourceAdapter(): StlibSourcePort {
  let generation = 0

  onStlibsChanged(() => {
    generation += 1
  })

  return {
    async listStlibs(): Promise<StlibSource[]> {
      const loaded = await ensureStlibCache()
      // generation 读取把"缓存已在 await 期间被失效"的情况留给下一次调用，
      // worker 的 refreshStlibs 会重走 listStlibs。
      void generation
      return loaded.map((entry) => ({ name: entry.name, version: entry.version, sourceLabel: entry.name }))
    },

    async readStlib(sourceLabel: string): Promise<string> {
      const loaded = await ensureStlibCache()
      const entry = loaded.find((item) => item.name === sourceLabel)
      if (!entry) {
        throw new Error(`Unknown stlib source '${sourceLabel}' — not present in the web library cache.`)
      }
      return entry.json
    },
  }
}
