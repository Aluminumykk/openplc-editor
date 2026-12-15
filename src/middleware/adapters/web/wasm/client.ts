/**
 * createWasmSession —— rbcpp WASM 会话壳的 web 客户端（工位 C 的集成契约）。
 *
 * 真实路径：起一个专职 Web Worker（worker.ts 经 webpack `new Worker(new URL(...))`
 * 拆成独立 chunk），握手成功后经 postMessage RPC 驱动 Session；每个方法带超时
 * （默认 10s，可经 options.timeoutMs 覆盖），超时即终止 worker——worker 终止即
 * 会话死，此后一切调用 reject（kind='destroyed'）。
 *
 * 降级路径：握手报 unavailable（胶水 manifest 缺失 / 胶水加载失败 / 实例化失败）
 * 或 Worker 本身起不来时，返回内存 mock 会话（mock.ts）。源码级错误（握手报
 * error，如解析失败）不降级，直接 reject。`isWasmRuntimeLive()` 反映最近一次
 * createWasmSession 是否落在真实 wasm 运行时上。
 */

import { createMockSession } from './mock'
import type {
  CreateWasmSessionOptions,
  DebugStepResult,
  StepResult,
  StepVariable,
  WasmCallMethod,
  WasmSession,
  WorkerMessage,
} from './types'
import { WasmSessionError } from './types'

/** 单次 RPC 的缺省超时（ms）。 */
export const DEFAULT_CALL_TIMEOUT_MS = 10_000

let lastSessionIsWasm = false

/**
 * 最近一次 createWasmSession 是否落在真实 rbcpp WASM 运行时时返回 true；
 * 落在 mock 降级会话上返回 false。上层（工位 C）据此向用户/日志区分。
 */
export function isWasmRuntimeLive(): boolean {
  return lastSessionIsWasm
}

/** 测试注入口：替换默认 worker 创建（jsdom 无 Worker）。 */
export interface WasmSessionDeps {
  createWorker?: () => Worker
}

async function defaultCreateWorker(): Promise<Worker> {
  // 惰性动态 import：worker-factory 里的 import.meta.url 只在 webpack 产物里
  // 合法（esnext）；jest（CJS）经 deps.createWorker 注入假 worker，永不加载它。
  const { createDefaultWorker } = await import('./worker-factory')
  return createDefaultWorker()
}

interface PendingCall {
  resolve: (value: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new WasmSessionError(`wasm 返回非 JSON：${value.slice(0, 120)}`, 'rpc')
  }
}

/** 解包 wasm 的 JSON 返回：单键 {"error":..} 视为失败抛出；其余原样返回。 */
function unwrap(value: string): unknown {
  const parsed = parseJson(value)
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 1 && keys[0] === 'error' && typeof record.error === 'string') {
      throw new WasmSessionError(record.error, 'rpc')
    }
  }
  return parsed
}

function parseStep(value: string): StepResult {
  const parsed = unwrap(value) as { cycle?: number; variables?: StepVariable[]; trace?: StepResult['trace'] }
  return { cycle: parsed.cycle ?? 0, variables: parsed.variables ?? [], trace: parsed.trace }
}

function parseDebugStep(value: string): DebugStepResult {
  const parsed = unwrap(value) as { cycle?: number; line?: number | null; column?: number | null; completed?: boolean }
  return {
    cycle: parsed.cycle ?? 0,
    line: parsed.line ?? null,
    column: parsed.column ?? null,
    completed: parsed.completed === true,
  }
}

function degradeToMock(options: CreateWasmSessionOptions): WasmSession {
  lastSessionIsWasm = false
  return createMockSession(options)
}

/**
 * 创建一个 PLC 会话：优先真实 rbcpp WASM（Worker 内），不可用时降级内存 mock。
 * 源码级错误（解析/语义失败）在两种模式下行为一致：直接 reject，不悄悄降级。
 */
export async function createWasmSession(
  options: CreateWasmSessionOptions,
  deps: WasmSessionDeps = {},
): Promise<WasmSession> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS

  let worker: Worker
  try {
    worker = deps.createWorker ? deps.createWorker() : await defaultCreateWorker()
  } catch {
    // Worker 起不来（非浏览器环境等）：基础设施不可用，降级。
    return degradeToMock(options)
  }

  const pending = new Map<number, PendingCall>()
  let nextId = 1
  let dead = false

  const die = (error: Error): void => {
    if (dead) {
      return
    }
    dead = true
    for (const call of pending.values()) {
      clearTimeout(call.timer)
      call.reject(error)
    }
    pending.clear()
    try {
      worker.terminate()
    } catch {
      // 已终止
    }
  }

  // --- 握手：worker 加载胶水并建会话 ---
  const handshake = await new Promise<{ status: 'live' | 'unavailable' | 'error'; message?: string }>((resolve) => {
    const timer = setTimeout(() => {
      resolve({ status: 'unavailable', message: 'worker 握手超时' })
    }, timeoutMs)
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as WorkerMessage
      if (message.kind !== 'ready') {
        return
      }
      clearTimeout(timer)
      resolve({ status: message.status, message: message.message })
    }
    worker.onerror = () => {
      clearTimeout(timer)
      resolve({ status: 'unavailable', message: 'worker 脚本加载失败' })
    }
    worker.postMessage({
      kind: 'init',
      id: 0,
      source: options.source,
      entry: options.entry ?? null,
      cycleTimeMs: options.cycleTimeMs ?? null,
    })
  })

  if (handshake.status === 'error') {
    // 源码级错误：透给调用方，不降级 mock（否则坏源会被静默吞掉）。
    try {
      worker.terminate()
    } catch {
      // 已终止
    }
    throw new WasmSessionError(handshake.message ?? 'wasm 会话构建失败', 'rpc')
  }
  if (handshake.status !== 'live') {
    try {
      worker.terminate()
    } catch {
      // 已终止
    }
    return degradeToMock(options)
  }

  lastSessionIsWasm = true

  // --- 握手完成，接管为 RPC 通道 ---
  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as WorkerMessage
    if (message.kind === 'result') {
      const call = pending.get(message.id)
      if (!call) {
        return
      }
      pending.delete(message.id)
      clearTimeout(call.timer)
      if (message.error !== undefined) {
        call.reject(new WasmSessionError(message.error, 'rpc'))
      } else {
        call.resolve(message.value ?? '')
      }
    } else if (message.kind === 'fatal') {
      die(new WasmSessionError(`worker 未捕获错误：${message.error}`, 'rpc'))
    }
  }
  worker.onerror = (event: ErrorEvent) => {
    die(new WasmSessionError(`worker 崩溃：${event.message || '未知错误'}`, 'rpc'))
  }

  const rpc = (method: WasmCallMethod, args: unknown[]): Promise<string> => {
    if (dead) {
      return Promise.reject(new WasmSessionError('会话已销毁', 'destroyed'))
    }
    return new Promise<string>((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        die(new WasmSessionError(`调用 ${method} 超时（${timeoutMs}ms），worker 已终止`, 'timeout'))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      worker.postMessage({ kind: 'call', id, method, args })
    })
  }

  const session: WasmSession = {
    isWasm: true,

    step: async () => parseStep(await rpc('step', [])),
    stepTraced: async () => parseStep(await rpc('step_traced', [])),

    snapshot: async () => {
      const parsed = unwrap(await rpc('snapshot', []))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new WasmSessionError('snapshot 返回了非对象', 'rpc')
      }
      return parsed as Record<string, string>
    },

    read: async (name: string) => {
      const value = await rpc('read', [name])
      if (value.trim() === 'null') {
        return null
      }
      unwrap(value) // {"error":..} 时抛出；其余值原样以 JSON 文本返回
      return value
    },

    write: async (name: string, value: string) => {
      unwrap(await rpc('write', [name, value]))
    },

    force: async (name: string, value: string) => {
      unwrap(await rpc('force', [name, value]))
    },

    debugBegin: async () => {
      unwrap(await rpc('debug_begin', []))
    },

    debugStep: async () => parseDebugStep(await rpc('debug_step', [])),
    debugStepOver: async () => parseDebugStep(await rpc('debug_step_over', [])),
    debugStepOut: async () => parseDebugStep(await rpc('debug_step_out', [])),
    debugContinue: async () => parseDebugStep(await rpc('debug_continue', [])),

    debugAddBreakpoint: async (line: number, condition?: string | null) => {
      unwrap(await rpc('debug_add_breakpoint', [line, condition ?? null]))
    },

    debugClearBreakpoints: async () => {
      unwrap(await rpc('debug_clear_breakpoints', []))
    },

    debugEvaluate: async (expression: string) => unwrap(await rpc('debug_evaluate', [expression])),

    destroy: async () => {
      die(new WasmSessionError('会话已销毁', 'destroyed'))
    },
  }

  return session
}