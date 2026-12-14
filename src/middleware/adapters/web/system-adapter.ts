/**
 * Web SystemPort adapter — 浏览器等价物：
 * localStorage 做持久 KV，window.open 开外链，console 做日志。
 */

import type { SystemPort } from '../../shared/ports/system-port'
import type { Architecture, Platform, SystemInfo } from '../../shared/ports/types'

export function createWebSystemAdapter(): SystemPort {
  return {
    async getSystemInfo(): Promise<SystemInfo> {
      const ua = navigator.userAgent
      const platform: Platform = ua.includes('Windows')
        ? 'win32'
        : ua.includes('Mac')
          ? 'darwin'
          : ua.includes('Linux')
            ? 'linux'
            : ''
      const architecture: Architecture = ua.includes('arm') || ua.includes('aarch64') ? 'arm' : ua.includes('x64') || ua.includes('x86_64') ? 'x64' : ''
      return {
        OS: platform,
        architecture,
        prefersDarkMode: window.matchMedia('(prefers-color-scheme: dark)').matches,
        isWindowMaximized: false,
      }
    },

    async getStoreValue(key: string): Promise<unknown> {
      try {
        return localStorage.getItem(key)
      } catch {
        return null
      }
    },

    setStoreValue(key: string, value: string): void {
      try {
        localStorage.setItem(key, value)
      } catch {
        // 忽略持久化失败。
      }
    },

    async openExternalLink(url: string): Promise<{ success: boolean }> {
      window.open(url, '_blank', 'noopener,noreferrer')
      return { success: true }
    },

    log(level: 'info' | 'error', message: string): void {
      if (level === 'error') console.error(message)
      else console.info(message)
    },

    getEdgeFrontendUrl(): string {
      // 无 Edge 账号体系；返回生产默认 merely 让 About/许可链接有个去处。
      return 'https://edge.autonomylogic.com'
    },
  }
}
