import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

import * as en from './en'
import * as zh from './zh'

export const defaultNS = 'translation'

const STORAGE_KEY = 'openplc-editor:lang'
export const SUPPORTED_LANGUAGES = ['en', 'zh'] as const
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number]

const isSupported = (value: string | null): value is SupportedLanguage =>
  !!value && (SUPPORTED_LANGUAGES as readonly string[]).includes(value)

const resolveLanguage = (): SupportedLanguage => {
  // 显式选择优先（localStorage 持久化）
  const stored = window.localStorage.getItem(STORAGE_KEY)
  if (isSupported(stored)) {
    return stored
  }
  // 否则跟随浏览器语言（zh-* 归入 zh）
  const browser = navigator.language?.toLowerCase() ?? ''
  if (browser.startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}

export const setLanguage = (lang: SupportedLanguage) => {
  window.localStorage.setItem(STORAGE_KEY, lang)
  void i18n.changeLanguage(lang)
}

/** 当前生效语言（i18n 可能给出 en-US 这类区域变体，归一为受支持值）。 */
export const getLanguage = (): SupportedLanguage => {
  const current = i18n.language?.toLowerCase() ?? ''
  return current.startsWith('zh') ? 'zh' : 'en'
}

export const resources = { en, zh } as const

void i18n.use(initReactI18next).init({
  lng: resolveLanguage(),
  fallbackLng: 'en',
  ns: Object.keys(resources.en),
  defaultNS,
  resources,
  interpolation: {
    escapeValue: false,
  },
})

export { i18n }
