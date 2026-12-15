/**
 * Web ThemePort adapter — localStorage + matchMedia，逻辑与桌面适配器对齐
 * （显式偏好优先，OS 变化只在无显式偏好时跟随；'nineties' 不随 OS 翻转）。
 */

import type { ThemePort, ThemeVariant } from '../../shared/ports/theme-port'
import type { Unsubscribe } from '../../shared/ports/types'

const STORAGE_KEY = 'theme'

function getSystemThemePreference(): ThemeVariant {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function readExplicitPreference(): ThemeVariant | null {
  const stored = localStorage.getItem(STORAGE_KEY)
  return stored === 'dark' || stored === 'light' || stored === 'nineties' ? stored : null
}

function applyThemeToDOM(theme: ThemeVariant): void {
  const root = document.documentElement
  root.classList.remove('dark', 'light', 'nineties')
  root.classList.add(theme)
  root.style.colorScheme = theme === 'dark' ? 'dark' : 'light'
}

export function createWebThemeAdapter(): ThemePort {
  // TIA 皮肤基于浅色：无显式偏好时默认 light（不再跟随系统深色）。
  // 用户在 Display 菜单的显式选择仍优先（localStorage 持久）。
  let explicitPreference: ThemeVariant | null = readExplicitPreference()
  let currentTheme: ThemeVariant = explicitPreference ?? 'light'
  const listeners = new Set<(theme: ThemeVariant) => void>()

  applyThemeToDOM(currentTheme)

  function notifyListeners(): void {
    for (const cb of listeners) cb(currentTheme)
  }

  function applyExplicitTheme(theme: ThemeVariant): void {
    explicitPreference = theme
    try {
      localStorage.setItem(STORAGE_KEY, theme)
    } catch {
      // 私密模式等场景下降级为不持久。
    }
    if (theme === currentTheme) return
    currentTheme = theme
    applyThemeToDOM(theme)
    notifyListeners()
  }

  // OS 级明暗翻转：无显式偏好时跟随；'nineties' 不翻转。
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  media.addEventListener('change', () => {
    if (explicitPreference) return
    if (currentTheme === 'nineties') return
    const next = getSystemThemePreference()
    if (next === currentTheme) return
    currentTheme = next
    applyThemeToDOM(next)
    notifyListeners()
  })

  return {
    getCurrentTheme(): ThemeVariant {
      return currentTheme
    },

    setTheme(theme: ThemeVariant): void {
      applyExplicitTheme(theme)
    },

    toggleTheme(): void {
      applyExplicitTheme(currentTheme === 'dark' ? 'light' : 'dark')
    },

    onThemeChanged(callback: (theme: ThemeVariant) => void): Unsubscribe {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    },
  }
}
