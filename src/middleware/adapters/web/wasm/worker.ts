/**
 * PLC 会话 Worker：持有 rbcpp WASM Session（工位 A 产物），onmessage 分发、
 * postMessage 响应、uncaught 错误回传（kind='fatal'）。
 *
 * 本文件由 webpack 经 `new Worker(new URL('./worker.ts', import.meta.url))`
 * 拆成独立 chunk（见 client.ts 的 createDefaultWorker）。wasm 胶水
 * （rbcpp_wasm.js + rbcpp_wasm_bg.wasm）不打进任何 bundle：WebRbcppWasmPlugin
 * 把它们按内容 hash 发布到 rbcpp-wasm/ 并附 manifest.json；本 worker 在收到
 * init 时按 manifest 运行时 fetch + 动态 import（webpackIgnore，构建期不解析），
 * 因此 robocpp 产物目录缺失时构建不失败、运行时握手报 unavailable，
 * 由 client 降级为内存 mock。
 */

import type { ClientMessage } from './types'

/** rbcpp_wasm 胶水 Session 的结构类型（方法均返回 JSON 字符串，构造失败抛 JsError）。 */
interface NativeSession {
  step(): string
  step_traced(): string
  read(name: string): string
  snapshot(): string
  write(name: string, value: string): string
  force(name: string, value: string): string
  debug_begin(): string
  debug_step(): string
  debug_step_over(): string
  debug_step_out(): string
  debug_continue(): string
  debug_add_breakpoint(line: number, condition?: string | null): string
  debug_clear_breakpoints(): string
  debug_evaluate(expression: string): string
  destroy(): string
  cycle_count(): bigint
}

interface WasmGlueModule {
  default(input: { module_or_path: URL | string }): Promise<unknown>
  Session: new (source: string, entry?: string | null, cycleTimeMs?: number | null) => NativeSession
}

interface RbcppWasmManifest {
  glue: string
  wasm: string
}

/** 基础设施不可用（胶水缺失/加载失败）——client 据此降级 mock。 */
class UnavailableError extends Error {}

let session: NativeSession | null = null
let startup: { status: 'live' | 'unavailable' | 'error'; message?: string } | null = null

function post(message: unknown): void {
  self.postMessage(message)
}

function assetBase(): URL {
  // worker chunk 的脚本 URL；WebRbcppWasmPlugin 的资产发布在输出根
  // rbcpp-wasm/ 下，相对 worker 脚本解析（dev/prod、任意 publicPath 均成立）。
  return new URL('.', self.location.href)
}

async function loadManifest(base: URL): Promise<RbcppWasmManifest> {
  let response: Response
  try {
    response = await fetch(new URL('rbcpp-wasm/manifest.json', base))
  } catch {
    throw new UnavailableError('manifest.json 请求失败（网络或资产缺失）')
  }
  if (!response.ok) {
    throw new UnavailableError(`rbcpp-wasm/manifest.json 不存在（HTTP ${response.status}）——wasm 胶水未发布`)
  }
  return (await response.json()) as RbcppWasmManifest
}

async function importGlue(base: URL, manifest: RbcppWasmManifest): Promise<WasmGlueModule> {
  let mod: unknown
  try {
    // 变量式动态 import + webpackIgnore：构建器不解析、不打包胶水，
    // 浏览器按 URL 取回胶水 ESM。
    mod = await import(/* webpackIgnore: true */ new URL(manifest.glue, base).href)
  } catch (error) {
    throw new UnavailableError(
      `rbcpp wasm 胶水加载失败：${manifest.glue}（${error instanceof Error ? error.message : String(error)}）`,
    )
  }
  return mod as WasmGlueModule
}

async function startSession(source: string, entry: string | null, cycleTimeMs: number | null): Promise<void> {
  const base = assetBase()
  const manifest = await loadManifest(base)
  const glue = await importGlue(base, manifest)
  try {
    // 非弃用形态：{ module_or_path }（直接传 URL 会触发胶水的弃用警告）。
    await glue.default({ module_or_path: new URL(manifest.wasm, base) })
  } catch (error) {
    throw new UnavailableError(
      `wasm 二进制实例化失败（${error instanceof Error ? error.message : String(error)}）`,
    )
  }
  // 构造失败 = 源码级错误（解析/语义），不是基础设施问题——上报 error，
  // 让 client 把错误透给调用方而不是悄悄降级 mock。
  session = new glue.Session(source, entry, cycleTimeMs)
}

async function handleInit(message: Extract<ClientMessage, { kind: 'init' }>): Promise<void> {
  try {
    await startSession(message.source, message.entry, message.cycleTimeMs)
    startup = { status: 'live' }
    post({ kind: 'ready', id: message.id, status: 'live' })
  } catch (error) {
    const unavailable = error instanceof UnavailableError
    const text = error instanceof Error ? error.message : String(error)
    startup = { status: unavailable ? 'unavailable' : 'error', message: text }
    post({ kind: 'ready', id: message.id, status: unavailable ? 'unavailable' : 'error', message: text })
  }
}

function handleCall(message: Extract<ClientMessage, { kind: 'call' }>): void {
  const current = session
  if (!current) {
    post({ kind: 'result', id: message.id, error: startup?.message ?? '会话未初始化' })
    return
  }
  try {
    const method = current[message.method] as unknown as (...args: unknown[]) => string
    const value = method.apply(current, message.args)
    post({ kind: 'result', id: message.id, value })
  } catch (error) {
    post({ kind: 'result', id: message.id, error: error instanceof Error ? error.message : String(error) })
  }
}

self.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as ClientMessage
  if (message.kind === 'init') {
    void handleInit(message)
    return
  }
  if (message.kind === 'call') {
    handleCall(message)
    return
  }
  if (message.kind === 'destroy') {
    try {
      session?.destroy()
    } catch {
      // 软销毁失败无所谓：worker 马上被 client 终止，wasm 内存随之回收。
    }
    session = null
    post({ kind: 'result', id: message.id, value: '{"ok":true}' })
  }
})

// uncaught 错误回传：client 把在途调用全部 reject 并终止会话。
self.addEventListener('error', (event: ErrorEvent) => {
  post({ kind: 'fatal', error: event.message || 'worker 未捕获错误' })
})

self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
  const reason: unknown = event.reason
  post({ kind: 'fatal', error: reason instanceof Error ? reason.message : String(reason) })
})