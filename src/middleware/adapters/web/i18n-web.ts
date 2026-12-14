/**
 * 轻量 i18n 取词助手：web 适配层错误文案统一走 `web` namespace，
 * 随当前语言（en/zh）自动切换。适配层非 React 组件，直接用 i18n 实例。
 *
 * 注：i18next 对 `t` 有强类型化（key 是字面量联合），这里用宽松签名
 * 避免每个 adapter 都受模板字面量联合约束；key 拼错会在运行时落回
 * 英文（fallbackLng），不会抛错。
 */
import { i18n } from '@root/frontend/locales/i18n'

type TFunc = (key: string, options?: Record<string, unknown>) => string

const translate = i18n.t.bind(i18n) as TFunc

export function t(key: string, options?: Record<string, unknown>): string {
  return translate(`web:${key}`, options)
}
