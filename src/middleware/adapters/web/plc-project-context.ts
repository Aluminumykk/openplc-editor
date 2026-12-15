/**
 * 打开中的 OpenPLC 工程（PLCProjectData）→ rbcpp 会话上下文。
 *
 * rbcpp 会话吃的是"全量 ST 文本"：TYPE 块 + 各 POU + 尾随 CONFIGURATION，
 * 与桌面编译管线喂给运行时的 `programSt` 同源——共享转译器
 * `transpileToSt`（纯函数，浏览器可跑）就是这条路的唯一实现，web 适配层
 * 只做包装，不再造第二套转译。
 *
 * 入口与扫描周期从工程数据推（与 UE 侧 PLCProjectDirectory 的解析同构）：
 * `configurations.resource.instances[0].program` 为入口程序，其 `task`
 * 命中的任务（无 task 字段或无命中时退到 tasks[0]）的 `interval` 解析
 * `T#<数值><单位>` 得每周期毫秒数。
 */

import { transpileToSt } from '@root/backend/shared/transpilers/st-transpiler'
import { fromPortShape } from '@root/backend/shared/transpilers/transpile-from-port'

import type { PLCInstance, PLCProjectData, PLCTask } from '../../shared/ports/types'

/** 一次会话所需的全部工程侧输入。 */
export interface ProjectSessionContext {
  /** 全量 ST 文本；null = 转译失败（errors 带原因）。 */
  source: string | null
  /** 转译错误（programSt 为空或 errors 非空时非空）。 */
  errors: string[]
  /** 入口程序名（instances[0].program）；无实例时 null（rbcpp 取第一个 PROGRAM）。 */
  entry: string | null
  /** 每周期毫秒数（任务 interval）；无任务/解析失败时 null（rbcpp 按 1ms，调用方自定缺省）。 */
  cycleTimeMs: number | null
}

/** 解析 `T#20ms` / `T#1.5s` / `T#500us` / `T#2m` / `T#1h` → 毫秒；不识别返回 null。 */
export function parseTaskIntervalMs(literal: string | undefined): number | null {
  if (!literal) {
    return null
  }
  const text = literal.trim()
  if (!/^t#/i.test(text)) {
    return null
  }
  // 单位后缀先长后短：'ms'/'us' 都以 's' 结尾，必须先匹配双字符单位。
  const body = text.slice(2).toLowerCase()
  let scale = 1
  let digits = body
  if (body.endsWith('us')) {
    scale = 0.001
    digits = body.slice(0, -2)
  } else if (body.endsWith('ms')) {
    scale = 1
    digits = body.slice(0, -2)
  } else if (body.endsWith('s')) {
    scale = 1000
    digits = body.slice(0, -1)
  } else if (body.endsWith('m')) {
    scale = 60_000
    digits = body.slice(0, -1)
  } else if (body.endsWith('h')) {
    scale = 3_600_000
    digits = body.slice(0, -1)
  }
  const value = Number(digits)
  if (!Number.isFinite(value) || value <= 0) {
    return null
  }
  return Math.max(1, Math.round(value * scale))
}

function firstTaskInterval(instances: PLCInstance[], tasks: PLCTask[]): number | null {
  const taskName = instances[0]?.task
  const task =
    (taskName ? tasks.find((candidate) => candidate.name.toLowerCase() === taskName.toLowerCase()) : undefined) ??
    tasks[0]
  return task ? parseTaskIntervalMs(task.interval) : null
}

/** 只要入口与扫描周期（不做转译）——仿真器 loadFirmware 已拿到源文本时用。 */
export function deriveEntryAndCycle(projectData: PLCProjectData): { entry: string | null; cycleTimeMs: number | null } {
  const instances = projectData.configurations?.resource?.instances ?? []
  const tasks = projectData.configurations?.resource?.tasks ?? []
  return { entry: instances[0]?.program ?? null, cycleTimeMs: firstTaskInterval(instances, tasks) }
}

/**
 * 工程数据 → 会话上下文。转译失败不抛：`source` 为 null、`errors` 带原因，
 * 由调用方决定报什么错。
 */
export function resolveProjectContext(projectData: PLCProjectData): ProjectSessionContext {
  const { entry, cycleTimeMs } = deriveEntryAndCycle(projectData)

  let result
  try {
    result = transpileToSt(fromPortShape(projectData))
  } catch (error) {
    return { source: null, errors: [error instanceof Error ? error.message : String(error)], entry, cycleTimeMs }
  }
  return {
    source: result.programSt,
    errors: result.errors,
    entry,
    cycleTimeMs,
  }
}