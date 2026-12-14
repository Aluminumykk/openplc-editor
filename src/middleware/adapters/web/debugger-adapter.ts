/**
 * Web DebuggerPort — 独立浏览器模式下不可用（没有 PLC 可连）。
 *
 * UE 内嵌模式下本 adapter 将改走 `window.ue` JS 桥：批量读变量、
 * 写/强置、RUN/STOP 都由 UE 侧的 rbcpp 会话供给（见
 * `../../shared/ports/debugger-port.ts` 的端口头注释——官方 web 版
 * 也是同一接口换传输）。桥协议落地前，先给出明确错误。
 */

import type { DebuggerPort } from '../../shared/ports/debugger-port'
import { t } from './i18n-web'

const NOT_CONNECTED = () => t('debugger.notConnected')

export function createWebDebuggerAdapter(): DebuggerPort {
  const disconnectedListeners = new Set<() => void>()

  return {
    async connect() {
      return { success: false, error: NOT_CONNECTED() }
    },

    async disconnect() {
      for (const listener of disconnectedListeners) listener()
      return { success: true }
    },

    async getVariablesList() {
      return { success: false, error: NOT_CONNECTED(), needsReconnect: true }
    },

    async setVariable() {
      return { success: false, error: NOT_CONNECTED() }
    },

    async verifyMd5() {
      return { success: false, error: NOT_CONNECTED() }
    },

    async readProgramMd5() {
      return { success: false, error: NOT_CONNECTED() }
    },

    async readDebugFile() {
      return { success: false, error: NOT_CONNECTED() }
    },

    onDisconnected(callback: () => void) {
      disconnectedListeners.add(callback)
      return () => disconnectedListeners.delete(callback)
    },

    async setPlcState() {
      return { success: false, error: NOT_CONNECTED(), unsupported: true }
    },
    isConnected(): boolean {
      return false
    },
  }
}
