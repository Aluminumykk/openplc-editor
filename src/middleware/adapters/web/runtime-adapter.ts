/**
 * Web RuntimePort stub — 目标运行时（OpenPLC Runtime v3/v4 bootloader + REST）
 * 是桌面/云产品能力；本构建不与真实 runtime 通信，全部方法明确拒绝。
 * UE 内嵌模式接 JS 桥后，debugger 口承担监视，此处仍保持不可用。
 */

import type { BootloaderPort, RuntimePort } from '../../shared/ports/runtime-port'
import { t } from './i18n-web'

const NOT_AVAILABLE = () => t('runtime.notAvailable')

function notAvailable<T>(): Promise<T> {
  return Promise.resolve({ success: false, error: NOT_AVAILABLE() } as unknown as T)
}

function createWebBootloaderAdapter(): BootloaderPort {
  return {
    getCapabilities: () => notAvailable(),
    login: () => notAvailable(),
    getStatus: () => notAvailable(),
    getDeviceInfo: () => notAvailable(),
    getRuntimeLogs: () => notAvailable(),
    startUpdate: () => notAvailable(),
    getUpdateProgress: () => notAvailable(),
    restartRuntime: () => notAvailable(),
    clearSession: () => Promise.resolve(),
  }
}

export function createWebRuntimeAdapter(): RuntimePort {
  return {
    bootloader: createWebBootloaderAdapter(),

    login: () => notAvailable(),
    createUser: () => notAvailable(),
    getUsersInfo: () =>
      Promise.resolve({ hasUsers: false, error: NOT_AVAILABLE() }),
    getRuntimeCapabilities: () => Promise.resolve({ features: null, error: NOT_AVAILABLE() }),
    listUsers: () => notAvailable(),
    whoAmI: () => notAvailable(),
    updateUser: () => notAvailable(),
    updateOwnAccount: () => notAvailable(),
    deleteUser: () => notAvailable(),
    getStatus: () => notAvailable(),
    startPlc: () => notAvailable(),
    stopPlc: () => notAvailable(),
    getLogs: () => notAvailable(),
    getSerialPorts: () => Promise.resolve({ success: false, error: NOT_AVAILABLE() }),
    getCompilationStatus: () => notAvailable(),
    clearCredentials: () => Promise.resolve({ success: true }),

    isReadyForDebug: () => false,
  }
}
