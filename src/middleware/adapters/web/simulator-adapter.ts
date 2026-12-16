/**
 * Web SimulatorPort — rbcpp WASM 会话仿真实装（工位 C 改线）。
 *
 * 桌面仿真是主进程里的 Python/wasm 运行时 + 虚拟串口；web 独立模式没有
 * 那些，但 rbcpp 的会话壳就是"程序在浏览器里跑"本身：
 *
 *   - loadFirmware(firmware)：firmware 即全量 ST 文本（上游把编译产出的
 *     programSt 传进来）。建会话（入口/扫描周期从当前打开工程推）、拉快照
 *     建变量索引表、起扫描循环（周期 = 任务 interval，缺省 20ms）。
 *   - 监视/强置：getDebugVariablesList/setDebugVariable 按索引表走会话——
 *     读 = 循环缓存的最新值编码成 hex（与桌面 debugger-adapter 的编码
 *     同构）；写 = 解码回 IEC 字面量后 session.write/force（force 排队、
 *     下一周期生效，由循环自然兑现）。
 *   - step 出错 = 程序崩溃：推 stderr 日志、停循环、触发 onStopped。
 *   - getDebugMd5Hash：FNV-1a（非加密）指纹，校验"监视的是这份源"。
 *   - preparePython：no-op（浏览器没有 Python 块运行时）。
 */

import type { SimulatorPort } from '../../shared/ports/simulator-port'
import type { SimulatorDebugResult, Unsubscribe } from '../../shared/ports/types'
import {
  decodeValueBufferToText,
  normalizeStepValue,
  parseDeclaredTypes,
  VariableTable,
} from './debug-variable-table'
import { t } from './i18n-web'
import type { ScanLoop } from './session-scan-loop'
import { createScanLoop, DEFAULT_SCAN_PERIOD_MS } from './session-scan-loop'
import { fnv1aHex } from './stable-hash'
import type { CreateWasmSessionOptions, WasmSession } from './wasm'
import { createWasmSession } from './wasm'

// ---------------------------------------------------------------------------
// 模块级「当前仿真」句柄 —— 语句级调试（debug-session.ts）经此共享同一会话：
// 会话唯一且归仿真器所有，调试只是暂停扫描循环后在同一会话上步进。
// 每页只有一个仿真适配器实例；测试里多实例并存时，最后 loadFirmware 者胜出。
// ---------------------------------------------------------------------------

let activeSession: WasmSession | null = null
let activeLoop: ScanLoop | null = null
let activeRunning = false
let activeCycle = 0

function setActive(session: WasmSession | null, loop: ScanLoop | null, running: boolean): void {
  activeSession = session
  activeLoop = loop
  activeRunning = running
  if (!running) {
    activeCycle = 0
  }
}

/**
 * 当前仿真会话（调试的操作对象）；无仿真 = null。
 */
export function getActiveSimSession(): WasmSession | null {
  return activeSession
}

/**
 * 当前仿真会话的扫描周期计数（监视面板的 tick 源）；无仿真 = 0。
 * 由扫描循环的 onResult 推进——调试暂停扫描循环时冻结，
 * 监视面板据此显示"已停滞"，与仿真状态严格一致。
 */
export function getActiveSimCycle(): number {
  return activeCycle
}

/**
 * 仿真是否在跑（会话存活；扫描循环可能被调试/暂停停着——那不算「没在跑」，
 * 调试入口据此判断可用性）。
 */
export function isSimScanRunning(): boolean {
  return activeRunning && activeSession !== null
}

/**
 * 暂停扫描循环（幂等；调试 start 与 ⏹ 暂停共用）。false = 无仿真会话。
 */
export function pauseSimScan(): Promise<boolean> {
  if (!isSimScanRunning()) {
    return Promise.resolve(false)
  }
  activeLoop?.pause()
  return Promise.resolve(true)
}

/**
 * 恢复扫描循环（幂等；completed 自动恢复与 ⏩ 恢复共用）。false = 无仿真会话。
 */
export function resumeSimScan(): Promise<boolean> {
  if (!isSimScanRunning()) {
    return Promise.resolve(false)
  }
  activeLoop?.resume()
  return Promise.resolve(true)
}

/** 测试注入口。 */
export interface WebSimulatorAdapterDeps {
  createSession?: (options: CreateWasmSessionOptions) => Promise<WasmSession>
  /** 当前打开工程的入口程序与扫描周期；无工程/无任务时对应字段为 null。 */
  getProjectContext?: () => { entry: string | null; cycleTimeMs: number | null } | null
}

function hexOf(bytes: number[]): string {
  return bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(valueHex: string): number[] {
  const clean = valueHex.replace(/\s+/g, '')
  const bytes: number[] = []
  for (let i = 0; i + 1 < clean.length; i += 2) {
    bytes.push(Number.parseInt(clean.slice(i, i + 2), 16))
  }
  return bytes
}

export function createWebSimulatorAdapter(deps: WebSimulatorAdapterDeps = {}): SimulatorPort {
  const createSession = deps.createSession ?? createWasmSession

  let session: WasmSession | null = null
  let running = false
  let loadedSource: string | null = null
  let table: VariableTable | null = null
  let latestValues = new Map<string, string>()
  let cycle = 0
  let loop: ScanLoop | null = null

  const logListeners = new Set<(line: string, stream: 'stdout' | 'stderr') => void>()
  const stopListeners = new Set<() => void>()

  // 闭包判定而非 `this.isRunning()`：端口方法可能被解构后调用。
  const isRunningNow = (): boolean => running && session !== null

  // 本适配器拥有模块级「当前仿真」句柄时才释放（多实例并存不误伤他人）。
  const releaseActiveIfOwned = (): void => {
    if (activeSession === session || activeLoop === loop) {
      setActive(null, null, false)
    }
  }

  const emitLog = (line: string, stream: 'stdout' | 'stderr'): void => {
    for (const listener of logListeners) listener(line, stream)
  }

  const die = (error: Error): void => {
    // 程序崩溃语义：推 stderr、停循环、销毁会话、广播停止。
    emitLog(error.message, 'stderr')
    releaseActiveIfOwned()
    loop?.stop()
    loop = null
    running = false
    const dead = session
    session = null
    table = null
    latestValues = new Map()
    void dead?.destroy().catch(() => undefined)
    for (const listener of stopListeners) listener()
    notifySimStopped()
  }

  const notifySimStopped = (): void => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('uplc-sim-stopped'))
    }
  }

  async function ensureTable(): Promise<VariableTable | null> {
    if (!session || loadedSource === null) {
      return null
    }
    if (table) {
      return table
    }
    try {
      const snapshot = await session.snapshot()
      const built = new VariableTable(parseDeclaredTypes(loadedSource))
      built.sync(new Map(Object.entries(snapshot)))
      table = built
      latestValues = new Map(Object.entries(snapshot))
      return table
    } catch {
      return null
    }
  }

  return {
    async loadFirmware(firmware: string): Promise<{ success: boolean; error?: string }> {
      if (!firmware || firmware.trim().length === 0) {
        return { success: false, error: t('simulator.emptySource') }
      }
      // 已有会话：先干净地停下（桌面语义：一次只跑一个固件）。
      if (session) {
        releaseActiveIfOwned()
        loop?.stop()
        const previous = session
        session = null
        await previous.destroy().catch(() => undefined)
      }

      const context = deps.getProjectContext?.() ?? null
      const cycleMs = context?.cycleTimeMs ?? DEFAULT_SCAN_PERIOD_MS
      try {
        const created = await createSession({
          source: firmware,
          entry: context?.entry ?? null,
          cycleTimeMs: cycleMs,
        })
        session = created
        loadedSource = firmware
        cycle = 0
        activeCycle = 0
        await ensureTable()
      } catch (error) {
        session = null
        loadedSource = null
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }

      const active = session
      loop = createScanLoop({
        periodMs: cycleMs,
        step: () => active.step(),
        onResult: (result) => {
          cycle = result.cycle
          activeCycle = result.cycle
          latestValues = new Map(result.variables.map((variable) => [variable.name, normalizeStepValue(variable.value)]))
          if (table) {
            table.sync(latestValues)
          }
        },
        onError: (error) => {
          die(error)
        },
      })
      running = true
      loop.start()
      setActive(session, loop, true)
      // 调试待命接管的通知：监听器（debug-session）同步暂停循环——
      // 事件在本任务内派发，首 tick（interval ≥ 周期毫秒）尚未到，零自由周期。
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('uplc-sim-started'))
      }
      return { success: true }
    },

    async preparePython(): Promise<void> {
      // 浏览器没有 Python 块运行时——保持 no-op，调用方无感。
    },

    onLog(callback: (line: string, stream: 'stdout' | 'stderr') => void): Unsubscribe {
      logListeners.add(callback)
      return () => logListeners.delete(callback)
    },

    async stop(): Promise<{ success: boolean }> {
      releaseActiveIfOwned()
      loop?.stop()
      loop = null
      const current = session
      session = null
      running = false
      table = null
      latestValues = new Map()
      await current?.destroy().catch(() => undefined)
      for (const listener of stopListeners) listener()
      notifySimStopped()
      return { success: true }
    },

    isRunning(): boolean {
      return isRunningNow()
    },

    onStopped(callback: () => void): Unsubscribe {
      stopListeners.add(callback)
      return () => stopListeners.delete(callback)
    },

    async connectDebugger(): Promise<void> {
      // 预建索引表（快照 → name→index），让随后的批量读零等待。
      await ensureTable()
    },

    disconnectDebugger(): void {
      // 会话照跑（桌面语义：断开调试不动仿真器）；索引表留着供再次连接。
    },

    getDebugMd5Hash(): Promise<string> {
      if (loadedSource === null) {
        return Promise.reject(new Error(t('simulator.notRunning')))
      }
      // 非加密稳定指纹：校验"调试器看到的程序 == 正在跑的这份源"。
      return Promise.resolve(fnv1aHex(loadedSource))
    },

    async getDebugVariablesList(indexes: number[]): Promise<SimulatorDebugResult> {
      if (!isRunningNow()) {
        return { success: false, error: t('simulator.notRunning') }
      }
      const activeTable = (await ensureTable()) ?? table
      if (!activeTable) {
        return { success: false, error: t('simulator.notRunning') }
      }
      // 循环停着（理论上 isRunning 已挡）或首帧前：值缓存可能为空，编码为空字节。
      const { bytes, processed } = activeTable.encode(indexes)
      return {
        success: true,
        tick: cycle,
        lastIndex: processed > 0 ? processed - 1 : undefined,
        data: hexOf(bytes),
      }
    },

    async setDebugVariable(
      index: number,
      force: boolean,
      valueHex?: string,
    ): Promise<{ success: boolean; error?: string }> {
      if (!isRunningNow() || !session) {
        return { success: false, error: t('simulator.notRunning') }
      }
      const activeTable = (await ensureTable()) ?? table
      const entry = activeTable?.entryAt(index)
      if (!activeTable || !entry) {
        return { success: false, error: t('simulator.unknownVariable', { index }) }
      }
      if (valueHex === undefined) {
        // 无值 = 解除强置（桌面 setDebugVariable(index, false) 语义）；
        // rbcpp 事实源没有解除接口，明确报错而不是静默成功。
        return { success: false, error: t('debugger.releaseUnsupported') }
      }
      const text = decodeValueBufferToText(entry.type, new Uint8Array(hexToBytes(valueHex)))
      if (text === null) {
        return { success: false, error: t('simulator.valueDecodeFailed', { index, type: entry.type }) }
      }
      try {
        // force=true：排队、下一周期开始应用——扫描循环的下一 tick 兑现；
        // force=false：普通写。
        await (force ? session.force(entry.name, text) : session.write(entry.name, text))
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}