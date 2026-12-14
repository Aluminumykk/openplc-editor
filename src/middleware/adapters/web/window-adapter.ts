/**
 * Web WindowPort adapter — 浏览器标签页没有最小化/最大化概念，
 * 多数方法是 no-op；reload 映射 location.reload，关闭请求映射 beforeunload。
 */

import type { Unsubscribe } from '../../shared/ports/types'
import type { WindowPort } from '../../shared/ports/window-port'

export function createWebWindowAdapter(): WindowPort {
  const closeListeners = new Set<() => void>()

  window.addEventListener('beforeunload', () => {
    for (const listener of closeListeners) listener()
  })

  return {
    minimize(): void {},
    maximize(): void {},
    close(): void {
      window.close()
    },
    hide(): void {},
    reload(): void {
      window.location.reload()
    },
    requestQuit(): void {
      for (const listener of closeListeners) listener()
    },
    onQuitRequested(callback: () => void): Unsubscribe {
      closeListeners.add(callback)
      return () => closeListeners.delete(callback)
    },
    quit(): void {},
    rebuildMenu(): void {},
    onCloseRequested(callback: () => void): Unsubscribe {
      closeListeners.add(callback)
      return () => closeListeners.delete(callback)
    },
    onMaximizedChanged(): Unsubscribe {
      return () => {}
    },
    enableAutoCloseHandshake(): Unsubscribe {
      return () => {}
    },
  }
}
