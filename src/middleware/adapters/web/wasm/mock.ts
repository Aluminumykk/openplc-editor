/**
 * 内存 mock 会话：wasm 胶水缺失/加载失败时的降级实现。
 *
 * 语义（与真实会话对齐的最小集合）：
 * - 初始 snapshot 从 source 的 VAR..END_VAR 块轻量提取（名 : 类型 := 初值）；
 *   提取失败则为空表。
 * - step() 只递增 cycle，变量恒为当前 snapshot（mock 不模拟程序执行）。
 * - write()/force() 更新内存表，后续 snapshot/read 可见（便于工位 C 联调）。
 * - 调试类方法返回占位结果；debugEvaluate 恒 null。
 * - destroy() 后一切调用 reject（WasmSessionError kind='destroyed'）。
 */

import type {
  CreateWasmSessionOptions,
  DebugStepResult,
  StepResult,
  StepVariable,
  WasmSession,
} from './types'
import { WasmSessionError } from './types'

const VAR_BLOCK_RE = /\bVAR(?:_[A-Z_]+)?\b([\s\S]*?)\bEND_VAR\b/gi
const DECL_LINE_RE = /^\s*([A-Za-z_]\w*)\s*:\s*([^;]+);/gm

/** 从 ST 源码提取初始变量表（名字 → JSON 文本值）。 */
export function extractInitialVariables(source: string): Map<string, string> {
  const variables = new Map<string, string>()
  for (const block of source.matchAll(VAR_BLOCK_RE)) {
    for (const line of block[1].matchAll(DECL_LINE_RE)) {
      const name = line[1]
      const declaration = line[2]
      const assignIndex = declaration.indexOf(':=')
      const initialValue =
        assignIndex >= 0 ? declaration.slice(assignIndex + 2).trim() : '0'
      if (!variables.has(name)) {
        variables.set(name, initialValue)
      }
    }
  }
  return variables
}

function snapshotEntries(variables: Map<string, string>): StepVariable[] {
  return [...variables.entries()].map(([name, value]) => ({ name, value }))
}

function snapshotRecord(variables: Map<string, string>): Record<string, string> {
  return Object.fromEntries(variables.entries())
}

/** 创建 mock 会话（createWasmSession 的降级分支直接调用；单测亦直接覆盖）。 */
export function createMockSession(options: CreateWasmSessionOptions): WasmSession {
  const variables = extractInitialVariables(options.source)
  let cycle = 0
  let destroyed = false

  const requireAlive = (): void => {
    if (destroyed) {
      throw new WasmSessionError('会话已销毁（mock）', 'destroyed')
    }
  }

  const debugStepResult = (): DebugStepResult => ({ cycle, line: null, column: null, completed: true })

  return {
    isWasm: false,

    async step(): Promise<StepResult> {
      requireAlive()
      cycle += 1
      return { cycle, variables: snapshotEntries(variables) }
    },

    async stepTraced(): Promise<StepResult> {
      requireAlive()
      cycle += 1
      return { cycle, variables: snapshotEntries(variables), trace: [] }
    },

    async snapshot(): Promise<Record<string, string>> {
      requireAlive()
      return snapshotRecord(variables)
    },

    async read(name: string): Promise<string | null> {
      requireAlive()
      const direct = variables.get(name)
      if (direct !== undefined) {
        return direct
      }
      const lower = name.toLowerCase()
      for (const [key, value] of variables) {
        if (key.toLowerCase() === lower) {
          return value
        }
      }
      return null
    },

    async write(name: string, value: string): Promise<void> {
      requireAlive()
      variables.set(name, value)
    },

    async force(name: string, value: string): Promise<void> {
      requireAlive()
      variables.set(name, value)
    },

    async debugBegin(): Promise<void> {
      requireAlive()
    },

    async debugStep(): Promise<DebugStepResult> {
      requireAlive()
      return debugStepResult()
    },

    async debugStepOver(): Promise<DebugStepResult> {
      requireAlive()
      return debugStepResult()
    },

    async debugStepOut(): Promise<DebugStepResult> {
      requireAlive()
      return debugStepResult()
    },

    async debugContinue(): Promise<DebugStepResult> {
      requireAlive()
      return debugStepResult()
    },

    async debugAddBreakpoint(): Promise<void> {
      requireAlive()
    },

    async debugClearBreakpoints(): Promise<void> {
      requireAlive()
    },

    async debugEvaluate(): Promise<unknown> {
      requireAlive()
      return null
    },

    async destroy(): Promise<void> {
      destroyed = true
    },
  }
}