/**
 * Web 侧语句级调试会话后端（工位 W1）。
 *
 * 架构（用户反馈重构）：语句调试与仿真运行共用同一个 wasm 会话——会话唯一
 * 且归仿真器所有（simulator-adapter 的扫描循环驱动它），不再有独立调试会话；
 * 会话销毁唯一入口 = 仿真停止。调试 = 暂停扫描循环后在同一会话上做语句级
 * 操作（debugBegin / Step / StepOver / StepOut / Continue / 断点 / 求值）。
 *
 * 状态机：
 * - ▶ start()：进入调试态。**不要求仿真在跑**——仿真已在跑则立即暂停扫描
 *   循环 + 同一会话 debugBegin（停在扫描入口）；仿真未跑则进「待命」态
 *   （waiting=true），仿真启动广播 uplc-sim-started 时在任何自由 tick 之前
 *   同步接管——第一周期的第一条语句起就在调试控制之下（早期周期可调试）。
 * - 单步族 / ⏩：debugStep / debugStepOver / debugStepOut / debugContinue；
 *   completed=true（本周期语句跑完）**不退出调试态**——链式续跑下一周期
 *   （rbcpp debug_run 周期完成后自动进入下一周期），直到断点停住、用户 ⏹
 *   （epoch 中止）、会话死；仅 ⏩ 且当前文件无可生效断点时才退出调试态恢复
 *   连续扫描（无可停之处）。链式期间呈运行态（stopped=false，⏹ 可打断）。
 * - ⏹ stop()（语义=暂停，方法名保留少改工具栏）：只暂停扫描循环，会话保留，
 *   退出调试态；非调试态下暂停后可再 ▶（重新 debugBegin）或 ⏩（恢复扫描）。
 * - 会话死（仿真被停 / 超时）：调试态自动清（active=false + error）。
 *
 * 其余接线：
 * - 行映射源码与编译同源：`resolveProjectContext`（plc-project-context.ts）
 *   ——拼接源就是试编译/仿真喂的同一份文本，行号天然同源。
 * - 行到文件映射：拼接源按序由若干「节」组成（TYPE 块 / 各 POU 节 /
 *   CONFIGURATION 块，节间以空行分隔）。`buildSourceMap` 扫描列 0 的节起始
 *   关键字（转译器保证正文缩进 ≥2 空格，列 0 关键字只可能是节边界；
 *   CONFIGURATION 内部的 `    PROGRAM …` 实例行带缩进，不会误判），
 *   `locateLine` 对节起始行二分定位，返回 {file, line}（line 为节内行号）。
 * - 坐标系约定：编辑器 POU 模型只含函数体（PROGRAM 头/VAR 块由编辑器的
 *   变量表另行渲染），所以对外暴露的行号（state.line、toggleBreakpoint 的
 *   line、getBreakpoints 的 line）一律是「编辑器行号」（body 首行 = 1）。
 *   每节记录 bodyOffset（body 起始行距节起始行的距离，节起始行 = 0），
 *   编辑器行号 ↔ 节行号 ↔ 拼接源行号（rbcpp 坐标）经 bodyOffset 在边界
 *   互换；后两个坐标空间不对外暴露。
 * - 断点：清单记录 {file, 编辑器行号}；每次 toggle 后全清重加（wasm
 *   会话只有全清/单加接口），下发时换算成拼接源行号。无会话时只记录，
 *   会话建立（start）后补同步。全文件下发——跨文件断点同样生效，执行
 *   停到该文件时 UI 自动切页（wdb 的 uplc-debug-open-pou 事件）。断点随
 *   工程持久化（project.data.debugBreakpoints）。
 */

import type { ProjectSessionContext } from './plc-project-context'
import { resolveProjectContext } from './plc-project-context'
import {
  getActiveSimSession,
  isSimScanRunning,
  pauseSimScan,
  resumeSimScan,
} from './simulator-adapter'
import type { DebugStepResult, WasmSession } from './wasm'

// ---------------------------------------------------------------------------
// 冻结契约（W2/W3 依赖以下导出，签名勿改）
// ---------------------------------------------------------------------------

/** 调试会话状态快照。line/file 为编辑器坐标（见文件头「坐标系约定」）。 */
export interface StatementDebugState {
  /** 调试态生效（start 成功后 true；stop / 会话死后 false；completed 不退出）。 */
  active: boolean
  /** 停在语句边界等待指令（链式跨周期运行中为 false）。 */
  stopped: boolean
  /**
   * 待命：调试已启用但仿真未启动——不 reject，仿真一起动即在扫描入口停住
   * （零自由周期，早期语句可调试）。仅该态为 true，其余情况字段缺省。
   */
  waiting?: boolean
  /** 当前停点：编辑器行号（state.file 的 POU 模型内行号，body 首行 = 1）；未停点或定位不到为 null。 */
  line: number | null
  /** 当前停点所在节（文件）名；未停点或定位不到为 null。 */
  file: string | null
  /** rbcpp 报告的扫描周期数。 */
  cycle: number
  /** 最近一次失败原因（start 失败 / 会话死时置位；成功启动即清除）。 */
  error?: string
}

/** 语句级调试会话（骑在仿真会话上，见文件头状态机）。 */
export interface WebDebugSession {
  getState(): StatementDebugState
  /**
   * 进入调试态：仿真已在跑 → 立即暂停扫描循环 + debugBegin（停在扫描入口）；
   * 仿真未跑 → 待命（waiting=true），仿真启动时零自由周期接管。
   */
  start(): Promise<void>
  /** 暂停/退出调试态（含取消待命）；只停扫描循环，会话保留（销毁唯一入口 = 仿真停止）。 */
  stop(): Promise<void>
  step(): Promise<StatementDebugState>
  stepOver(): Promise<StatementDebugState>
  stepOut(): Promise<StatementDebugState>
  /** 调试态 = debugContinue（断点间链式跨周期运行，直到停住或 ⏹）；非调试态 = 恢复扫描循环。 */
  resume(): Promise<StatementDebugState>
  /** 增/删断点（同 file+line 再 toggle 即删）；line 为编辑器行号；返回增删后的「已设置」状态。 */
  toggleBreakpoint(line: number, file: string): boolean
  /** 断点清单（line 为编辑器行号）。 */
  getBreakpoints(): Array<{ file: string; line: number }>
  /** 某文件某行是否已设断点（加载持久化断点时幂等应用用）。 */
  isBreakpointSet(file: string, line: number): boolean
  clearAllBreakpoints(): Promise<void>
  /** 编辑器行号 → 会话（拼接源）行号；null = 无 bodyOffset 信息 / 越界。 */
  editorLineToSessionLine(file: string, editorLine: number): number | null
  /** 会话（拼接源）行号 → 编辑器行号；null = 无 bodyOffset 信息 / 越界。 */
  sessionLineToEditorLine(file: string, sessionLine: number): number | null
  evaluate(expr: string): Promise<{ ok: boolean; value?: unknown; error?: string }>
  /** 订阅状态变化；返回退订函数。 */
  onStateChange(cb: (s: StatementDebugState) => void): () => void
}

// ---------------------------------------------------------------------------
// 节映射：拼接源 → 行号换算
// ---------------------------------------------------------------------------

/** 拼接源的一个节：TYPE 块 / 一个 POU / CONFIGURATION 块。 */
interface SourceSection {
  /** 节名：POU 取 POU 名；TYPE 块为 'Types'；CONFIGURATION 块为 'Configuration'。 */
  file: string
  /** 节起始行（1 起，拼接源坐标）。 */
  startLine: number
  /** 节结束行（1 起，拼接源坐标；= 下一节起始行 - 1，或源末行）。 */
  endLine: number
  /**
   * body 起始行距节起始行的距离（节起始行 = 0）；null = 无 body（空 body
   * 或无法定位）。规则：最后一个 END_VAR（不区分大小写、行首可选空白）之后
   * 的首个非空行；节内无 END_VAR（POU 无变量声明）时退到签名行（节起始行）
   * 之后的首个非空行；该行已是节结束标记（END_* 等）或不存在 → null。
   */
  bodyOffset: number | null
}

const TYPES_SECTION = 'Types'
const CONFIGURATION_SECTION = 'Configuration'

/**
 * 扫描节起始行。节从起始行延伸到下一节起始行之前——节间分隔空行归前一节，
 * 与拼接（各节文本首尾相接）严格一致。只认列 0 的关键字：转译器的
 * reIndentText 保证 POU 正文非空行至少缩进 2 空格，图形走查器产出的语句
 * 同样不含列 0 的 PROGRAM/FUNCTION/TYPE/CONFIGURATION 关键字。
 */
function buildSourceMap(source: string): SourceSection[] {
  const lines = source.split('\n')
  const starts: Array<{ file: string; startLine: number }> = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const startLine = index + 1
    if (/^TYPE\s*$/.test(line)) {
      starts.push({ file: TYPES_SECTION, startLine })
    } else if (/^CONFIGURATION\s/.test(line)) {
      starts.push({ file: CONFIGURATION_SECTION, startLine })
    } else {
      const match = /^(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+(\S+)/.exec(line)
      if (match !== null) {
        starts.push({ file: match[2], startLine })
      }
    }
  }

  const sections: SourceSection[] = []
  for (let index = 0; index < starts.length; index += 1) {
    const startLine = starts[index].startLine
    const endLine = index + 1 < starts.length ? starts[index + 1].startLine - 1 : lines.length
    sections.push({
      file: starts[index].file,
      startLine,
      endLine,
      bodyOffset: computeBodyOffset(lines, startLine, endLine),
    })
  }
  return sections
}

const END_VAR_LINE_RE = /^\s*END_VAR\s*$/i
const SECTION_END_MARKER_RE = /^END_/

/**
 * body 起始行距节起始行的距离（节起始行 = 0）；null = 无 body。
 * 从后往前找最后一个 END_VAR（不区分大小写、行首可选空白）；找到则 body
 * 起始 = 其后首个非空行，没找到（POU 无变量声明）则从签名行（节起始行）
 * 的下一行起找。首个非空行已是节结束标记（END_PROGRAM 等列 0 行——正文
 * 被转译器保证缩进 ≥2 空格，列 0 的 END_* 只可能是结束标记）或不存在 →
 * 空 body，返回 null。
 */
function computeBodyOffset(lines: string[], startLine: number, endLine: number): number | null {
  let endVarLine = 0
  for (let lineNo = endLine; lineNo >= startLine; lineNo -= 1) {
    if (END_VAR_LINE_RE.test(lines[lineNo - 1])) {
      endVarLine = lineNo
      break
    }
  }
  const scanFrom = endVarLine > 0 ? endVarLine + 1 : startLine + 1
  for (let lineNo = scanFrom; lineNo <= endLine; lineNo += 1) {
    const text = lines[lineNo - 1]
    if (text.trim() === '') {
      continue
    }
    return SECTION_END_MARKER_RE.test(text) ? null : lineNo - startLine
  }
  return null
}

/**
 * 拼接源行号 → {节名, 节内行号}。对节起始行二分定位；
 * 越界（line < 1、超过总行数、或落在首个节之前）返回 {null, null}。
 */
function locateLine(
  sections: SourceSection[],
  totalLines: number,
  line: number,
): { file: string | null; line: number | null } {
  if (!Number.isInteger(line) || line < 1 || line > totalLines || sections.length === 0) {
    return { file: null, line: null }
  }
  let low = 0
  let high = sections.length - 1
  let found = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (sections[mid].startLine <= line) {
      found = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (found === -1) {
    return { file: null, line: null }
  }
  return { file: sections[found].file, line: line - sections[found].startLine + 1 }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// 缺省依赖接线（composition-root.web 惰性加载）
// ---------------------------------------------------------------------------

type CompositionRootModule = typeof import('@root/composition-root.web')

function compositionRoot(): CompositionRootModule {
  // 惰性 require：单测注入 deps 永不触发；顶层 import 不可行——
  // composition-root.web 模块加载即执行 createWebPorts（主题适配器等触碰
  // matchMedia），jsdom 下会直接炸。与 strucpp-runtime 的惰性加载同型。
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('@root/composition-root.web') as CompositionRootModule
}

function defaultResolveContext(): ProjectSessionContext | null {
  const data = compositionRoot().appStore.getState().project?.data ?? null
  return data === null ? null : resolveProjectContext(data)
}

// ---------------------------------------------------------------------------
// 会话工厂
// ---------------------------------------------------------------------------

/** 仿真侧句柄（会话 + 扫描循环）——调试与仿真共用同一会话。 */
export interface SimSessionAccess {
  /** 仿真在跑（会话存活；扫描循环可能被调试/暂停停着——那不算没在跑）。 */
  isScanRunning(): boolean
  /** 暂停扫描循环（幂等）；false = 无仿真会话。 */
  pauseScan(): Promise<boolean>
  /** 恢复扫描循环（幂等）；false = 无仿真会话。 */
  resumeScan(): Promise<boolean>
  /** 当前仿真会话（调试的操作对象）；null = 无仿真。 */
  getActiveSession(): WasmSession | null
}

const defaultSimAccess: SimSessionAccess = {
  isScanRunning: isSimScanRunning,
  pauseScan: pauseSimScan,
  resumeScan: resumeSimScan,
  getActiveSession: getActiveSimSession,
}

/** 测试注入口（与 compiler-adapter / debugger-adapter 的 deps 风格一致）。 */
export interface WebDebugSessionDeps {
  /** 当前工程 → 会话上下文（行映射的源码来源）；null = 无打开工程。缺省取 composition-root 的 store。 */
  resolveContext?: () => ProjectSessionContext | null
  /** 仿真侧句柄；缺省接 simulator-adapter 的模块级导出。单测注入假件。 */
  sim?: SimSessionAccess
}

export function createWebDebugSession(deps: WebDebugSessionDeps = {}): WebDebugSession {
  const resolveContext = deps.resolveContext ?? defaultResolveContext
  const sim = deps.sim ?? defaultSimAccess

  let state: StatementDebugState = { active: false, stopped: false, line: null, file: null, cycle: 0 }
  let sections: SourceSection[] = []
  let totalLines = 0
  let starting = false
  const breakpoints: Array<{ file: string; line: number }> = []
  const listeners = new Set<(s: StatementDebugState) => void>()

  const idleState = (): StatementDebugState => ({
    active: false,
    stopped: false,
    line: null,
    file: null,
    cycle: 0,
  })

  const setState = (next: StatementDebugState): StatementDebugState => {
    state = next
    for (const listener of listeners) {
      listener({ ...next })
    }
    return { ...next }
  }

  /** 置错误态并返回待抛的 Error（start 失败路径：state.error + reject 同文案）。 */
  const failAndReject = (message: string): Error => {
    setState({ ...idleState(), error: message })
    return new Error(message)
  }

  /** 编辑器行号 → 拼接源行号（会话坐标）；文件不在映射 / 无 body / 越界返回 null。 */
  const toCombinedLine = (file: string, editorLine: number): number | null => {
    const section = sections.find((candidate) => candidate.file === file)
    if (section === undefined || section.bodyOffset === null) {
      return null
    }
    if (!Number.isInteger(editorLine) || editorLine < 1) {
      return null
    }
    const combined = section.startLine + section.bodyOffset + editorLine - 1
    // 以节末为界：过大的行号不得落进下一节的地盘。
    return combined <= section.endLine ? combined : null
  }

  /** 节行号 → 编辑器行号；无 body / 节行号落在签名或 VAR 区（编辑器行号 < 1）返回 null。 */
  const toEditorLine = (file: string, sectionLine: number): number | null => {
    const section = sections.find((candidate) => candidate.file === file)
    if (section === undefined || section.bodyOffset === null) {
      return null
    }
    const editorLine = sectionLine - section.bodyOffset
    return editorLine >= 1 ? editorLine : null
  }

  /**
   * 断点全量同步：先清后逐个加（wasm 会话只有全清/单加接口）。
   * 目标 = 当前仿真会话；无会话（或不在调试态）时只记录，start 后补同步。
   * 全文件下发：跨文件断点同样换算拼接源行号下发（执行停到该文件即生效），
   * 不再限于当前调试文件——v1 的"只记录当前文件"会让跨文件断点永远等不到
   * 停点而形同虚设。
   * 下发失败（会话死等）静默：清单仍是事实源，下次 toggle/start 重同步。
   */
  async function syncBreakpoints(): Promise<void> {
    const current = sim.getActiveSession()
    if (current === null || !state.active) {
      return
    }
    try {
      await current.debugClearBreakpoints()
      const skipped: Array<{ file: string; line: number; reason: string }> = []
      for (const breakpoint of breakpoints) {
        const combined = toCombinedLine(breakpoint.file, breakpoint.line)
        if (combined === null) {
          skipped.push({ ...breakpoint, reason: '行号换算失败（无节映射/body/越界）' })
          continue
        }
        await current.debugAddBreakpoint(combined)
      }
      if (skipped.length > 0) {
        // 静默跳过曾让"断点打了却不命中"无从排查——至少留一条可搜的痕。
        console.warn('[uplc-debug] 以下断点未下发到会话：', skipped)
      }
    } catch {
      // 会话死等：清单仍是事实源。
    }
  }

  async function start(): Promise<void> {
    if (state.active) {
      throw new Error('调试会话已在运行')
    }
    if (starting) {
      throw new Error('调试会话正在启动，请稍候')
    }
    starting = true
    try {
      epoch += 1
      setState(idleState())
      if (!sim.isScanRunning()) {
        // 待命（armed）：调试先于仿真启用。不 reject——仿真启动广播
        // uplc-sim-started 时零自由周期接管（任何扫描 tick 之前同步暂停）。
        armWaiting()
        return
      }
      await beginOnActiveSession()
    } finally {
      starting = false
    }
  }

  /** 待命态：调试已启用，等仿真启动。 */
  const armWaiting = (): void => {
    setState({ active: true, stopped: false, waiting: true, line: null, file: null, cycle: 0 })
  }

  /**
   * 仿真已在跑时的开始路径：暂停扫描循环 → 同一会话 debugBegin → 停在扫描入口。
   * 调用前必须已确认 sim.isScanRunning()（takeover 路径由事件保证）。
   */
  const beginOnActiveSession = async (): Promise<void> => {
    if (!(await sim.pauseScan())) {
      throw failAndReject('仿真未运行')
    }
    const session = sim.getActiveSession()
    if (session === null) {
      throw failAndReject('仿真未运行')
    }
    const context = resolveContext()
    const source = context?.source ?? null
    sections = source === null ? [] : buildSourceMap(source)
    totalLines = source === null ? 0 : source.split('\n').length
    try {
      await session.debugBegin()
    } catch (error) {
      // 会话归仿真器所有：失败只报错，不动会话（仿真继续跑）。
      throw failAndReject(errorMessage(error))
    }
    const entry = context?.entry ?? null
    setState({
      active: true,
      stopped: true,
      line: null,
      file: entry === null ? null : sectionFileOf(entry),
      cycle: 0,
    })
    await syncBreakpoints()
  }

  /** 仿真启动广播 → 待命会话接管。beginOnActiveSession 首语句即 pauseScan
   *  调用（同步执行于本任务），首 tick（interval ≥ 周期毫秒）前扫描已停。 */
  const takeoverOnSimStarted = (): void => {
    if (!state.active || state.waiting !== true) {
      return
    }
    beginOnActiveSession().catch((error: unknown) => {
      // begin 失败（源码级错误等）：报错并保持非调试态。
      setState({ ...idleState(), error: errorMessage(error) })
    })
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('uplc-sim-started', () => {
      if (!state.active) {
        return
      }
      if (state.waiting === true) {
        takeoverOnSimStarted()
        return
      }
      // 调试附着中仿真被重启（Play 重按/loadFirmware 换了会话）：旧会话已
      // 销毁，附着失效——退出调试，只留重新开始的余地。
      epoch += 1
      setState({ ...idleState(), error: '仿真已重启，调试已退出' })
    })
    window.addEventListener('uplc-sim-stopped', () => {
      // 会话死 ⇒ 附着调试立即失效（不变式 3）。待命态没附着任何东西，保留。
      if (state.active && state.waiting !== true) {
        epoch += 1
        setState({ ...idleState(), error: '仿真已停止，调试已退出' })
      }
    })
  }

  const sectionFileOf = (name: string): string | null =>
    sections.some((section) => section.file === name) ? name : null

  async function stop(): Promise<void> {
    // 语义 = 暂停：只停扫描循环，会话保留（销毁唯一入口 = 仿真停止），退出调试态。
    // epoch +1：在途的跨周期链式执行（⏩ 断点间运行）下一步即自行中止。
    epoch += 1
    await sim.pauseScan()
    setState(idleState())
  }

  type StepKind = 'step' | 'stepOver' | 'stepOut' | 'resume'

  /** 调试用代际：⏹ 暂停 / 重新 start 后，在途的跨周期链式执行必须中止。 */
  let epoch = 0

  const callStep = (session: WasmSession, kind: StepKind): Promise<DebugStepResult> =>
    kind === 'step'
      ? session.debugStep()
      : kind === 'stepOver'
        ? session.debugStepOver()
        : kind === 'stepOut'
          ? session.debugStepOut()
          : session.debugContinue()

  /** resume 链下去是否"有可能停住"：清单里有任何断点（全文件已下发到会话）。 */
  const hasEffectiveBreakpoint = (): boolean => breakpoints.length > 0

  async function runStep(kind: StepKind): Promise<StatementDebugState> {
    if (!state.active) {
      if (kind === 'resume') {
        // 非调试态 ⏩：恢复扫描循环（⏹ 暂停后回到连续运行）。
        await sim.resumeScan()
      }
      return { ...state }
    }
    if (state.waiting === true) {
      // 待命（仿真未启动）：没有可驱动的会话，保持待命。
      return { ...state }
    }
    const myEpoch = epoch
    const current = sim.getActiveSession()
    if (current === null) {
      // 调试中仿真被停：会话死清理。
      return setState({ ...idleState(), error: '仿真会话已不存在' })
    }
    let result: DebugStepResult
    try {
      result = await callStep(current, kind)
      // 标准调试器语义：completed（本周期跑完）**不退出调试态**——接着跑下一
      // 周期（rbcpp debug_run 周期完成后自动进入下一周期），直到断点停住、用户
      // ⏹（epoch 变化）、会话死、或 resume 且当前文件无可生效断点（没必要链）。
      // 链式期间对外呈运行态（stopped=false，⏹ 可点来打断）。
      // 步出特殊：Out 的停止条件"帧深 < 进入深度"在新周期顶层永远无法满足——
      // 按原 kind 链会每周期跑满、无限空转（顶层步出曾打成 ~千周期狂奔直到撞
      // 周期上限）。链式步出降级为普通单步：落在下周期首语句（GDB 跳出 main
      // 落在调用处的语义），一步必停。
      let chainKind: StepKind = kind
      let chain = 0
      while (
        result.completed &&
        epoch === myEpoch &&
        sim.getActiveSession() !== null &&
        (kind !== 'resume' || hasEffectiveBreakpoint())
      ) {
        chain += 1
        if (chain > 10_000) {
          return setState({ ...idleState(), error: '跨周期链式执行超过上限' })
        }
        setState({ active: true, stopped: false, line: null, file: null, cycle: result.cycle })
        chainKind = chainKind === 'stepOut' ? 'step' : chainKind
        result = await callStep(current, chainKind)
      }
    } catch (error) {
      // 会话死（WasmSessionError 等）：active=false + error。
      return setState({ ...idleState(), error: errorMessage(error) })
    }
    if (epoch !== myEpoch) {
      // ⏹ 已把状态收掉：不覆盖。
      return { ...state }
    }
    if (sim.getActiveSession() === null) {
      // 链式期间仿真被停（会话死）：清调试态报 error。
      return setState({ ...idleState(), error: '仿真会话已不存在' })
    }
    if (result.completed) {
      // resume 且无可生效断点：无可停之处——退出调试态，恢复连续扫描。
      await sim.resumeScan()
      return setState({ active: false, stopped: false, line: null, file: null, cycle: result.cycle })
    }
    const located = locateLine(sections, totalLines, result.line ?? 0)
    const editorLine =
      located.file !== null && located.line !== null ? toEditorLine(located.file, located.line) : null
    const previousFile = state.file
    setState({
      active: true,
      stopped: true,
      line: editorLine,
      file: located.file,
      cycle: result.cycle,
    })
    if (state.file !== previousFile) {
      // 停点文件变化：重同步断点，让新当前文件的已记录断点生效。
      await syncBreakpoints()
    }
    return { ...state }
  }

  function toggleBreakpoint(line: number, file: string): boolean {
    if (!Number.isInteger(line) || line < 1 || file.length === 0) {
      return isBreakpointSet(file, line)
    }
    const index = breakpoints.findIndex((candidate) => candidate.file === file && candidate.line === line)
    if (index >= 0) {
      breakpoints.splice(index, 1)
    } else {
      breakpoints.push({ file, line })
    }
    // 同步是 fire-and-forget（本方法同步返回）；失败在 syncBreakpoints 内静默。
    void syncBreakpoints()
    return index < 0
  }

  const isBreakpointSet = (file: string, line: number): boolean =>
    breakpoints.some((candidate) => candidate.file === file && candidate.line === line)

  function getBreakpoints(): Array<{ file: string; line: number }> {
    return breakpoints.map((candidate) => ({ ...candidate }))
  }

  async function clearAllBreakpoints(): Promise<void> {
    breakpoints.length = 0
    const current = sim.getActiveSession()
    if (current !== null) {
      try {
        await current.debugClearBreakpoints()
      } catch {
        // 会话死等：清单已清，下次 start 重同步。
      }
    }
  }

  async function evaluate(expr: string): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const current = sim.getActiveSession()
    if (!state.active || current === null) {
      return { ok: false, error: '调试会话未启动' }
    }
    try {
      const value = await current.debugEvaluate(expr)
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  function editorLineToSessionLine(file: string, editorLine: number): number | null {
    return toCombinedLine(file, editorLine)
  }

  function sessionLineToEditorLine(file: string, sessionLine: number): number | null {
    const section = sections.find((candidate) => candidate.file === file)
    if (section === undefined || section.bodyOffset === null) {
      return null
    }
    if (!Number.isInteger(sessionLine) || sessionLine < section.startLine || sessionLine > section.endLine) {
      return null
    }
    const editorLine = sessionLine - section.startLine + 1 - section.bodyOffset
    return editorLine >= 1 ? editorLine : null
  }

  function getState(): StatementDebugState {
    return { ...state }
  }

  function onStateChange(callback: (s: StatementDebugState) => void): () => void {
    listeners.add(callback)
    return () => {
      listeners.delete(callback)
    }
  }

  return {
    getState,
    start,
    stop,
    step: () => runStep('step'),
    stepOver: () => runStep('stepOver'),
    stepOut: () => runStep('stepOut'),
    resume: () => runStep('resume'),
    toggleBreakpoint,
    getBreakpoints,
    isBreakpointSet,
    clearAllBreakpoints,
    evaluate,
    editorLineToSessionLine,
    sessionLineToEditorLine,
    onStateChange,
  }
}

// ---------------------------------------------------------------------------
// 全局单例（W3 的 UI 入口）
// ---------------------------------------------------------------------------

let singleton: WebDebugSession | null = null

/**
 * 全局会话单例。缺省依赖：行映射源码取 composition-root.web 的 appStore 当前
 * 工程；会话/扫描循环接 simulator-adapter 的模块级句柄（与仿真共用同一会话）。
 */
export function getWebDebugSession(): WebDebugSession {
  if (singleton === null) {
    singleton = createWebDebugSession()
  }
  return singleton
}