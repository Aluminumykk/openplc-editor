/**
 * rbcpp WASM 会话壳 web 侧门面（工位 C 从这里 import）。
 *
 * - createWasmSession：真实 WASM（Worker）优先，胶水缺失自动降级内存 mock
 * - isWasmRuntimeLive：最近一次会话是否落在真实 wasm 运行时上
 * - WasmSession / StepResult / DebugStepResult / WasmSessionError：契约类型
 */

export type { WasmSessionDeps } from './client'
export { createWasmSession, DEFAULT_CALL_TIMEOUT_MS,isWasmRuntimeLive } from './client'
export { createMockSession, extractInitialVariables } from './mock'
export type {
  CreateWasmSessionOptions,
  DebugStepResult,
  StepResult,
  StepVariable,
  WasmSession,
} from './types'
export { WasmSessionError } from './types'