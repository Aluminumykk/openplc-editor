/**
 * Web SimulatorPort stub — 桌面模拟器是主进程 Python 运行时，浏览器没有。
 * 仿真能力由 UE 内嵌模式下的 rbcpp 会话承担（后续接 JS 桥）。
 */

import type { SimulatorPort } from '../../shared/ports/simulator-port'
import { t } from './i18n-web'

const NOT_AVAILABLE = () => t('simulator.notAvailable')

export function createWebSimulatorAdapter(): SimulatorPort {
  return {
    async loadFirmware() {
      return { success: false, error: NOT_AVAILABLE() }
    },

    async preparePython() {},

    onLog() {
      return () => {}
    },

    async stop() {
      return { success: true }
    },

    isRunning(): boolean {
      return false
    },

    onStopped() {
      return () => {}
    },

    async connectDebugger() {},

    disconnectDebugger(): void {},

    async getDebugMd5Hash() {
      return ''
    },

    async getDebugVariablesList() {
      return { success: false, error: NOT_AVAILABLE() }
    },

    async setDebugVariable() {
      return { success: false, error: NOT_AVAILABLE() }
    },
  }
}
