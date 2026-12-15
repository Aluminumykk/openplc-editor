/**
 * Web DebuggerPort — 独立浏览器模式实装（工位 C 改线）。
 *
 * 没有 PLC 可连，但 rbcpp 会话就是"目标"：connect() 从当前打开工程拼出
 * 全量 ST、建会话、按 snapshot 建变量索引表，然后**适配层自持扫描循环**
 * （周期 = 任务 interval，缺省 20ms）——桌面侧由固件执行线程干的事，这里
 * 由 setInterval 代劳；UI 轮询（useDebugPolling → getVariablesList）读的是
 * 循环缓存的最新值，编码成桌面 debugger 线路同构的定长字节流。
 *
 * RUN/STOP：connect 后默认 RUNNING（循环在跑）；setPlcState('STOPPED')
 * 停循环（会话与缓存值保留，写入/强置仍可用）；'RUNNING' 重起循环。
 *
 * 会话死（超时/崩溃/主动 disconnect 后的残留调用）：循环停、置断连、
 * 广播 onDisconnected；此后 getVariablesList 带 needsReconnect=true，
 * UI 据此重连（重连 = 再走一次 connect，全新会话）。
 *
 * MD5 系：桌面校验编译产物的 MD5；web 独立模式以全量 ST 文本为校验对象，
 * FNV-1a（非加密）稳定指纹。readDebugFile 没有 .dbg 文件可读，就地建一个
 * **探针会话**（与 connect 的正会话同源：同 source/entry → rbcpp 对同一程序
 * 的快照枚举序确定一致），按 VariableTable 的枚举序合成 debug-map v2 返回
 * ——共享面的 parseDebugMap/buildDebugVariableTreeMap/useDebugPolling 因此
 * 原样工作：叶子 packed index（arrayIdx=0, elemIdx=表内下标）即本适配层
 * getVariablesList 的索引。
 */

import { PlcRuntimeState } from '@root/backend/shared/simulator/types'
import type { DebugMap } from '@root/frontend/utils/debug-parser'
import { getTypeSizeByName } from '@root/frontend/utils/variable-sizes'

import type { PlcControlResult } from '../../../backend/shared/debug/types'
import type { DebuggerPort } from '../../shared/ports/debugger-port'
import type { DebugSetResult, DebugVariableResult, Md5VerifyResult, Unsubscribe } from '../../shared/ports/types'
import {
  decodeValueBufferToText,
  normalizeStepValue,
  parseDeclaredTypes,
  VariableTable,
} from './debug-variable-table'
import { t } from './i18n-web'
import type { ProjectSessionContext } from './plc-project-context'
import type { ScanLoop } from './session-scan-loop'
import { createScanLoop, DEFAULT_SCAN_PERIOD_MS } from './session-scan-loop'
import { fnv1aHex } from './stable-hash'
import type { CreateWasmSessionOptions, WasmSession } from './wasm'
import { createWasmSession } from './wasm'

/** 测试注入口。 */
export interface WebDebuggerAdapterDeps {
  createSession?: (options: CreateWasmSessionOptions) => Promise<WasmSession>
  /** 当前打开工程 → 会话上下文；返回 null 或 source=null 即不可用。 */
  resolveContext?: () => ProjectSessionContext | null
}

export function createWebDebuggerAdapter(deps: WebDebuggerAdapterDeps = {}): DebuggerPort {
  const createSession = deps.createSession ?? createWasmSession

  /**
   * 探针会话合成 debug-map v2（readDebugFile 用，connect 之前执行）。
   *
   * 与 connect 的正会话同源（同 source/entry/cycleTime）→ rbcpp 对同一程序
   * 的快照枚举序确定一致，探针里 VariableTable 的枚举序即正会话索引表的序。
   * 叶子只收标量（VariableTable 的过滤语义），elemIdx = 表内下标；
   * arrayIdx 恒 0，packed index（arrayIdx<<16|elemIdx）即表内下标本身，
   * getVariablesList 直接按它索引。探针失败（坏源码等）向上抛，调用方转
   * { success:false }。
   */
  const synthesizeDebugMap = async (
    source: string,
    entry: string | null,
    cycleTimeMs: number | null,
    instanceName: string | null,
  ): Promise<DebugMap> => {
    const probe = await createSession({
      source,
      entry,
      cycleTimeMs: cycleTimeMs ?? DEFAULT_SCAN_PERIOD_MS,
    })
    try {
      const snapshot = await probe.snapshot()
      const table = new VariableTable(parseDeclaredTypes(source))
      table.sync(new Map(Object.entries(snapshot)))
      const instance = (instanceName ?? 'INSTANCE0').toUpperCase()
      const typeTags: Record<string, number> = {}
      const leaves = table.list().map((entry_, elemIdx) => {
        if (typeTags[entry_.type] === undefined) {
          typeTags[entry_.type] = Object.keys(typeTags).length
        }
        return {
          arrayIdx: 0,
          elemIdx,
          path: `${instance}.${entry_.name}`.toUpperCase(),
          type: entry_.type,
          size: getTypeSizeByName(entry_.type),
        }
      })
      return {
        version: 2,
        md5: fnv1aHex(source),
        typeTags,
        arrays: [{ index: 0, count: leaves.length }],
        leaves,
      }
    } finally {
      await probe.destroy().catch(() => undefined)
    }
  }

  let session: WasmSession | null = null
  let table: VariableTable | null = null
  let cycle = 0
  let connected = false
  let loop: ScanLoop | null = null
  /** 本会话的扫描周期（connect 时定下；RUN/STOP 重起循环沿用）。 */
  let scanPeriodMs = DEFAULT_SCAN_PERIOD_MS
  /** readDebugFile 缓存的上下文：connect() 优先消费，避免二次转译。 */
  let pendingContext: ProjectSessionContext | null = null

  const disconnectListeners = new Set<() => void>()

  const isDeadNow = (): boolean => !connected || session === null

  /** 会话死：停循环、清状态、广播断连（UI 据此重连）。 */
  const die = (): void => {
    loop?.stop()
    loop = null
    const dead = session
    session = null
    table = null
    connected = false
    void dead?.destroy().catch(() => undefined)
    for (const listener of disconnectListeners) listener()
  }

  const startLoopIfRunning = (): void => {
    const active = session
    if (!active) {
      return
    }
    if (!loop) {
      loop = createScanLoop({
        periodMs: scanPeriodMs,
        step: () => active.step(),
        onResult: (result) => {
          cycle = result.cycle
          if (table) {
            // tick 变化检测：变量集变了就整表重建（索引重排）。
            table.sync(new Map(result.variables.map((variable) => [variable.name, normalizeStepValue(variable.value)])))
          }
        },
        onError: () => {
          die()
        },
      })
    }
    loop.start()
  }

  activeSnapshot = () => (session ? session.snapshot() : Promise.resolve(null))
  return {
    async connect(): Promise<{ success: boolean; error?: string }> {
      if (session) {
        // 已有会话：先干净地断掉（重连语义 = 全新会话）。
        loop?.stop()
        const previous = session
        session = null
        await previous.destroy().catch(() => undefined)
      }

      const context = pendingContext ?? deps.resolveContext?.() ?? null
      pendingContext = null
      if (!context || context.source === null) {
        const error = context?.errors?.join('; ') || t('debugger.projectUnavailable')
        return { success: false, error }
      }

      const cycleMs = context.cycleTimeMs ?? DEFAULT_SCAN_PERIOD_MS
      try {
        const created = await createSession({
          source: context.source,
          entry: context.entry,
          cycleTimeMs: cycleMs,
        })
        session = created
        cycle = 0
        scanPeriodMs = cycleMs
        const built = new VariableTable(parseDeclaredTypes(context.source))
        const snapshot = await created.snapshot()
        built.sync(new Map(Object.entries(snapshot)))
        table = built
      } catch (error) {
        session = null
        table = null
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }

      connected = true
      startLoopIfRunning()
      return { success: true }
    },

    async disconnect(): Promise<{ success: boolean }> {
      loop?.stop()
      loop = null
      const current = session
      session = null
      table = null
      connected = false
      await current?.destroy().catch(() => undefined)
      for (const listener of disconnectListeners) listener()
      return { success: true }
    },

    // 编码是纯本地计算（值来自循环缓存），同步算完按端口契约回 Promise。
    getVariablesList(indexes: number[]): Promise<DebugVariableResult> {
      if (isDeadNow() || !table) {
        return Promise.resolve({ success: false, error: t('debugger.notConnected'), needsReconnect: true })
      }
      const { bytes, processed } = table.encode(indexes)
      return Promise.resolve({
        success: true,
        tick: cycle,
        lastIndex: processed > 0 ? processed - 1 : undefined,
        data: bytes,
      })
    },

    async setVariable(index: number, force: boolean, valueBuffer?: Uint8Array): Promise<DebugSetResult> {
      if (isDeadNow() || !session || !table) {
        return { success: false, error: t('debugger.notConnected') }
      }
      const entry = table.entryAt(index)
      if (!entry) {
        return { success: false, error: t('debugger.unknownVariable', { index }) }
      }
      if (!valueBuffer) {
        // 无值缓冲 = 解除强置（桌面 setVariable(index, false) 语义）；
        // rbcpp 事实源没有解除接口，明确报错而不是静默成功。
        return { success: false, error: t('debugger.releaseUnsupported') }
      }
      const text = decodeValueBufferToText(entry.type, valueBuffer)
      if (text === null) {
        return { success: false, error: t('debugger.valueDecodeFailed', { index, type: entry.type }) }
      }
      try {
        // force=true：排队强置、下一周期生效（RUNNING 循环的下一 tick 兑现）；
        // force=false：普通写，两个周期之间生效。
        await (force ? session.force(entry.name, text) : session.write(entry.name, text))
        return { success: true }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    },

    verifyMd5(expectedMd5: string): Promise<Md5VerifyResult> {
      const context = deps.resolveContext?.() ?? null
      if (!context || context.source === null) {
        return Promise.resolve({ success: false, error: context?.errors?.join('; ') || t('debugger.projectUnavailable') })
      }
      const targetMd5 = fnv1aHex(context.source)
      return Promise.resolve({ success: true, match: targetMd5 === expectedMd5, targetMd5 })
    },

    readProgramMd5(_projectPath: string, _boardTarget: string): Promise<{ success: boolean; md5?: string; error?: string }> {
      const context = deps.resolveContext?.() ?? null
      if (!context || context.source === null) {
        return Promise.resolve({ success: false, error: context?.errors?.join('; ') || t('debugger.projectUnavailable') })
      }
      return Promise.resolve({ success: true, md5: fnv1aHex(context.source) })
    },

    readDebugFile(
      _projectPath: string,
      _boardTarget: string,
    ): Promise<{ success: boolean; content?: string; error?: string }> {
      // 没有 .dbg/debug-map.json 文件：建探针会话现场合成 v2 map，并缓存工程
      // 上下文给 connect() 消费（桌面 useDebugSession 的调用序是
      // readDebugFile → connect）。
      const context = deps.resolveContext?.() ?? null
      if (!context || context.source === null) {
        return Promise.resolve({ success: false, error: context?.errors?.join('; ') || t('debugger.projectUnavailable') })
      }
      pendingContext = context
      return synthesizeDebugMap(context.source, context.entry, context.cycleTimeMs, context.instanceName)
        .then((map) => ({ success: true, content: JSON.stringify(map) }))
        .catch((error) => ({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        }))
    },

    onDisconnected(callback: () => void): Unsubscribe {
      disconnectListeners.add(callback)
      return () => disconnectListeners.delete(callback)
    },

    setPlcState(state: 'RUNNING' | 'STOPPED'): Promise<PlcControlResult> {
      if (isDeadNow()) {
        return Promise.resolve({ success: false, error: t('debugger.notConnected') })
      }
      if (state === 'RUNNING') {
        startLoopIfRunning()
        return Promise.resolve({ success: true, state: PlcRuntimeState.RUNNING })
      }
      // STOPPED：停循环但保留会话与缓存值（写入/强置仍可用，桌面语义）。
      loop?.stop()
      return Promise.resolve({ success: true, state: PlcRuntimeState.STOPPED })
    },

    isConnected(): boolean {
      return !isDeadNow()
    },
  }
}
// AI 桥（uplc-bridge）只读出口：最近一个适配器实例的活会话快照（名→值文本）。
let activeSnapshot: (() => Promise<Record<string, string> | null>) | null = null
export const getActiveSessionSnapshot = (): Promise<Record<string, string> | null> =>
  activeSnapshot ? activeSnapshot() : Promise.resolve(null)