/**
 * Web DebuggerPort — 独立浏览器模式实装（工位 C 改线）。
 *
 * 单一事实源原则：web 独立模式只有一个真实 rbcpp 会话，归仿真器
 * （simulator-adapter）所有。调试器端口是**监视/写入视图**，全部代理到
 * 仿真器的活动会话与扫描循环，不自建会话、不自持循环——历史上两份会话
 * 双跑同一程序，语句级调试暂停的只是一份，监视值却由另一份继续推进，
 * "停在断点但变量还在跑"的假象即由此而来。
 *
 * - connect()：需仿真在跑（getActiveSimSession() 非空）；只建变量索引表
 *   （快照取自仿真会话）。仿真未跑时明确报错，UI 据 needsReconnect 重试。
 * - 值同步：getVariablesList 按 (会话句柄, 扫描周期数) 惰性重取快照——
 *   周期由仿真循环推进，调试暂停扫描循环时周期冻结、值随之冻结，
 *   面板"已停滞"与仿真状态严格一致；周期推进（或会话被热替换）即重同步。
 * - setVariable：经仿真会话 write/force——写进的就是正在跑的那份程序。
 * - RUN/STOP：代理 resumeSimScan/pauseSimScan（会话与缓存归仿真器管）。
 * - disconnect()：只断视图，不动仿真会话（仿真停止 = 红方块，唯一销毁口）。
 * - 仿真停止/会话消失：getVariablesList 检测 → 广播 onDisconnected +
 *   needsReconnect，UI 据此重连（重连 = 仿真在跑时再 connect）。
 *
 * MD5 系：桌面校验编译产物的 MD5；web 独立模式以全量 ST 文本为校验对象，
 * FNV-1a（非加密）稳定指纹。readDebugFile 没有 .dbg 文件可读，就地建一个
 * **探针会话**（用完即毁，不参与执行：与正会话同源——同 source/entry →
 * rbcpp 对同一程序的快照枚举序确定一致），按 VariableTable 的枚举序合成
 * debug-map v2 返回——共享面的 parseDebugMap/buildDebugVariableTreeMap/
 * useDebugPolling 因此原样工作：叶子 packed index（arrayIdx=0, elemIdx=表内
 * 下标）即本适配层 getVariablesList 的索引。
 */

import { PlcRuntimeState } from '@root/backend/shared/simulator/types'
import type { DebugMap } from '@root/frontend/utils/debug-parser'
import { getTypeSizeByName } from '@root/frontend/utils/variable-sizes'

import type { PlcControlResult } from '../../../backend/shared/debug/types'
import type { DebuggerPort } from '../../shared/ports/debugger-port'
import type { DebugSetResult, DebugVariableResult, Md5VerifyResult, Unsubscribe } from '../../shared/ports/types'
import {
  decodeValueBufferToText,
  parseDeclaredTypes,
  VariableTable,
} from './debug-variable-table'
import { t } from './i18n-web'
import type { ProjectSessionContext } from './plc-project-context'
import { DEFAULT_SCAN_PERIOD_MS } from './session-scan-loop'
import { getActiveSimCycle, getActiveSimSession, pauseSimScan, resumeSimScan } from './simulator-adapter'
import { fnv1aHex } from './stable-hash'
import type { CreateWasmSessionOptions, WasmSession } from './wasm'
import { createWasmSession } from './wasm'

/** 仿真会话/循环的访问面（调试器代理目标）；默认 simulator-adapter 模块级句柄。 */
export interface WebDebuggerSimAccess {
  getActiveSession(): WasmSession | null
  /** 仿真扫描周期计数（调试暂停时冻结）。 */
  getCycle(): number
  pauseScan(): Promise<boolean>
  resumeScan(): Promise<boolean>
}

/** 测试注入口。 */
export interface WebDebuggerAdapterDeps {
  /** 仅供 readDebugFile 的探针会话使用。 */
  createSession?: (options: CreateWasmSessionOptions) => Promise<WasmSession>
  /** 当前打开工程 → 会话上下文；返回 null 或 source=null 即不可用。 */
  resolveContext?: () => ProjectSessionContext | null
  /** 仿真会话/循环访问；缺省接 simulator-adapter 模块级句柄。 */
  sim?: WebDebuggerSimAccess
}

export function createWebDebuggerAdapter(deps: WebDebuggerAdapterDeps = {}): DebuggerPort {
  const createSession = deps.createSession ?? createWasmSession
  const sim: WebDebuggerSimAccess =
    deps.sim ?? {
      getActiveSession: getActiveSimSession,
      getCycle: getActiveSimCycle,
      pauseScan: pauseSimScan,
      resumeScan: resumeSimScan,
    }

  /**
   * 探针会话合成 debug-map v2（readDebugFile 用，connect 之前执行）。
   *
   * 与正会话同源（同 source/entry/cycleTime）→ rbcpp 对同一程序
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

  let table: VariableTable | null = null
  let connected = false
  /** readDebugFile 缓存的上下文：connect() 优先消费，避免二次转译。 */
  let pendingContext: ProjectSessionContext | null = null

  const disconnectListeners = new Set<() => void>()

  /**
   * 活会话 or null：未连接或仿真会话已消失时走死亡路径——
   * 清视图状态、广播断连（UI 据此弹重连），调用方转 needsReconnect。
   */
  const liveSessionOrDie = (): WasmSession | null => {
    const session = sim.getActiveSession()
    if (!connected || session === null) {
      connected = false
      table = null
      for (const listener of disconnectListeners) listener()
      return null
    }
    return session
  }

  /**
   * 每次读取前重取快照同步索引表（变量集变化时整表重建）。
   * 不按键期做节省：snapshot 是本地 worker RPC（亚毫秒级），而暂停/调试态下
   * 值仍会变（write 立即生效、force 下周期生效、语句级单步改变量）——
   * 漏同步会让监视值在单步后停在旧值。
   */
  const syncFromSnapshot = async (session: WasmSession): Promise<void> => {
    if (table === null) {
      return
    }
    const snapshot = await session.snapshot()
    table.sync(new Map(Object.entries(snapshot)))
  }

  return {
    async connect(): Promise<{ success: boolean; error?: string }> {
      const context = pendingContext ?? deps.resolveContext?.() ?? null
      pendingContext = null
      if (!context || context.source === null) {
        const error = context?.errors?.join('; ') || t('debugger.projectUnavailable')
        return { success: false, error }
      }
      const session = sim.getActiveSession()
      if (session === null) {
        // 单一事实源：监视的是仿真器那份会话，仿真没在跑就没什么可监视的。
        return { success: false, error: t('simulator.notRunning') }
      }
      const built = new VariableTable(parseDeclaredTypes(context.source))
      const snapshot = await session.snapshot()
      built.sync(new Map(Object.entries(snapshot)))
      table = built
      connected = true
      return { success: true }
    },

    disconnect(): Promise<{ success: boolean }> {
      // 只断视图：仿真会话归仿真器所有（停止仿真是唯一销毁口）。
      connected = false
      table = null
      for (const listener of disconnectListeners) listener()
      return Promise.resolve({ success: true })
    },

    async getVariablesList(indexes: number[]): Promise<DebugVariableResult> {
      const session = liveSessionOrDie()
      if (session === null || !table) {
        return Promise.resolve({ success: false, error: t('debugger.notConnected'), needsReconnect: true })
      }
      await syncFromSnapshot(session)
      const { bytes, processed } = table.encode(indexes)
      return {
        success: true,
        tick: sim.getCycle(),
        lastIndex: processed > 0 ? processed - 1 : undefined,
        data: bytes,
      }
    },

    async setVariable(index: number, force: boolean, valueBuffer?: Uint8Array): Promise<DebugSetResult> {
      const session = liveSessionOrDie()
      if (session === null || !table) {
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
        // force=true：排队强置、下一扫描周期开始应用（仿真循环下一 tick 兑现）；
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
      if (liveSessionOrDie() === null) {
        return Promise.resolve({ success: false, error: t('debugger.notConnected') })
      }
      if (state === 'RUNNING') {
        void sim.resumeScan()
        return Promise.resolve({ success: true, state: PlcRuntimeState.RUNNING })
      }
      // STOPPED：暂停仿真扫描循环（会话与缓存归仿真器管，写入/强置仍可用）。
      void sim.pauseScan()
      return Promise.resolve({ success: true, state: PlcRuntimeState.STOPPED })
    },

    isConnected(): boolean {
      return connected && sim.getActiveSession() !== null
    },
  }
}

// AI 桥（uplc-bridge）只读出口：仿真活动会话的快照（名→值文本）；无仿真 = null。
export const getActiveSessionSnapshot = (): Promise<Record<string, string> | null> => {
  const session = getActiveSimSession()
  return session ? session.snapshot() : Promise.resolve(null)
}
