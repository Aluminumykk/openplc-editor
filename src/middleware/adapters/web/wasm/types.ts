/**
 * rbcpp WASM 会话壳（工位 A：robocpp/crates/rbcpp-wasm）的 web 侧契约。
 *
 * 真实运行形态：Session 跑在专职 Web Worker 里（worker.ts），client.ts 经
 * postMessage RPC 驱动；wasm 胶水缺失/加载失败时降级为内存 mock（mock.ts）。
 * 工位 C（adapter 改线）只依赖本目录导出的 createWasmSession / WasmSession。
 */

/** createWasmSession 入参。 */
export interface CreateWasmSessionOptions {
  /** 工程源文本（rbcpp 文本项目源；以 `<` 开头按 PLCopen XML 导入）。 */
  source: string
  /** 程序入口名；缺省取工程中第一个 PROGRAM。 */
  entry?: string | null
  /** 解释器时钟每周期推进的毫秒数（50ms 扫描传 50）；缺省按 1ms 处理。 */
  cycleTimeMs?: number | null
  /** 单次 RPC 超时，缺省 10000ms。超时即终止 worker（会话死）并 reject。 */
  timeoutMs?: number
}

/**
 * step() 返回的单个变量。注意与 snapshot 的差异：step 的 variables 里 value
 * 是解析后的 JSON 值（rbcpp 实测：数字返回 number、BOOL 返回 boolean）；
 * snapshot 的值才是 JSON 文本（"42" / "true"）。名字为 rbcpp 规范化后的大写标识符。
 */
export interface StepVariable {
  name: string
  value: string | number | boolean | null
}

/** step()/stepTraced() 的解析结果。trace 仅 stepTraced 携带。 */
export interface StepResult {
  cycle: number
  variables: StepVariable[]
  trace?: Array<{ line: number; column: number }>
}

/** 调试步进类调用的解析结果（debug_step / step_over / step_out / continue）。 */
export interface DebugStepResult {
  cycle: number
  line: number | null
  column: number | null
  completed: boolean
}

/**
 * 会话最小接口（工位 C 依赖）。isWasm 区分真实 wasm 会话与 mock 降级会话。
 * 所有方法：超时（默认 10s，超时即终止 worker 并标记会话死）；会话销毁后
 * 再调用一律 reject（WasmSessionError kind='destroyed'）。
 */
export interface WasmSession {
  /** true = 真实 rbcpp WASM 运行时；false = 内存 mock 降级。 */
  readonly isWasm: boolean
  /** 执行一个扫描周期。 */
  step(): Promise<StepResult>
  /** 执行一个扫描周期并返回语句轨迹。 */
  stepTraced(): Promise<StepResult>
  /** 只读当前全部变量快照；值为 JSON 文本。 */
  snapshot(): Promise<Record<string, string>>
  /** 读变量（大小写不敏感）；未知变量返回 null；返回值为 JSON 文本。 */
  read(name: string): Promise<string | null>
  /** 写变量（两个周期之间生效）；失败 reject。 */
  write(name: string, value: string): Promise<void>
  /** 排队 VAR_ACCESS 强置（白名单），下一周期开始应用；失败 reject。 */
  force(name: string, value: string): Promise<void>
  /** 开始一次调试扫描（准备帧栈）。 */
  debugBegin(): Promise<void>
  debugStep(): Promise<DebugStepResult>
  debugStepOver(): Promise<DebugStepResult>
  debugStepOut(): Promise<DebugStepResult>
  debugContinue(): Promise<DebugStepResult>
  /** 添加断点；condition 缺省/空 = 无条件。 */
  debugAddBreakpoint(line: number, condition?: string | null): Promise<void>
  debugClearBreakpoints(): Promise<void>
  /** 停点处求值表达式，返回解析后的 JSON 值。注意：wasm 侧错误 JSON 与值同形，调用方需自行辨别。 */
  debugEvaluate(expression: string): Promise<unknown>
  /** 销毁会话：终止 worker（worker 终止即会话死），此后一切调用 reject。幂等。 */
  destroy(): Promise<void>
}

/** 会话/传输错误。kind：timeout=RPC 超时（worker 已终止）；rpc=wasm 侧或 worker 报错；destroyed=会话已销毁；unavailable=wasm 运行时不可用（仅握手期）。 */
export class WasmSessionError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'rpc' | 'destroyed' | 'unavailable',
  ) {
    super(message)
    this.name = 'WasmSessionError'
  }
}

// ---------------------------------------------------------------------------
// client ↔ worker 消息协议（内部；worker.ts 与 client.ts 共用）
// ---------------------------------------------------------------------------

/** worker 侧可被 RPC 调用的 Session 方法名（与 rbcpp_wasm 胶水同名）。 */
export type WasmCallMethod =
  | 'step'
  | 'step_traced'
  | 'read'
  | 'snapshot'
  | 'write'
  | 'force'
  | 'debug_begin'
  | 'debug_step'
  | 'debug_step_over'
  | 'debug_step_out'
  | 'debug_continue'
  | 'debug_add_breakpoint'
  | 'debug_clear_breakpoints'
  | 'debug_evaluate'

/** client → worker。 */
export type ClientMessage =
  | { kind: 'init'; id: number; source: string; entry: string | null; cycleTimeMs: number | null }
  | { kind: 'call'; id: number; method: WasmCallMethod; args: unknown[] }
  | { kind: 'destroy'; id: number }

/**
 * worker → client。
 * ready.status：live=会话已建；unavailable=胶水缺失/加载失败（client 降级 mock）；
 * error=源码级失败（解析/语义错误，client 直接 reject，不降级）。
 */
export type WorkerMessage =
  | { kind: 'ready'; id: number; status: 'live' | 'unavailable' | 'error'; message?: string }
  | { kind: 'result'; id: number; value?: string; error?: string }
  | { kind: 'fatal'; error: string }