/**
 * Web 侧语句级调试会话后端（工位 W1）。
 *
 * 把 rbcpp WASM 会话的语句级调试（debugBegin / Step / StepOver / StepOut /
 * Continue / 断点 / 求值）接到 web 编辑器的调试 UI（W2 装饰、W3 工具栏）：
 *
 * - 源码/入口/扫描周期与编译、仿真同源：`resolveProjectContext`
 *   （plc-project-context.ts）——喂给会话的全量 ST 文本就是试编译与仿真器
 *   跑的同一份，行号天然同源。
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
 * - 断点（v1）：清单记录 {file, 编辑器行号}；每次 toggle 后全清重加（wasm
 *   会话只有全清/单加接口），下发时换算成拼接源行号。仅当前调试文件
 *   （state.file）的断点真正下发；
 *   跨文件断点只记录（getBreakpoints 可见），会话停到该文件时随重同步
 *   自动生效——全文件断点同时生效留待 v2。
 * - 前置独占：start 前仿真在跑先停、调试端口已连先断（默认实现取
 *   composition-root.web 的 editorPorts）。
 */

import type { ProjectSessionContext } from './plc-project-context'
import { resolveProjectContext } from './plc-project-context'
import type { CreateWasmSessionOptions, DebugStepResult, WasmSession } from './wasm'
import { createWasmSession } from './wasm'

// ---------------------------------------------------------------------------
// 冻结契约（W2/W3 依赖以下导出，签名勿改）
// ---------------------------------------------------------------------------

/** 调试会话状态快照。line/file 为节内坐标（见文件头「坐标系约定」）。 */
export interface StatementDebugState {
  /** 会话存活（start 成功后 true；stop / 会话死后 false）。 */
  active: boolean
  /** 停在语句边界等待指令（周期跑完 completed 后 false）。 */
  stopped: boolean
  /** 当前停点：编辑器行号（state.file 的 POU 模型内行号，body 首行 = 1）；未停点或定位不到为 null。 */
  line: number | null
  /** 当前停点所在节（文件）名；未停点或定位不到为 null。 */
  file: string | null
  /** rbcpp 报告的扫描周期数。 */
  cycle: number
  /** 最近一次失败原因（start 失败 / 会话死时置位；成功启动即清除）。 */
  error?: string
}

/** 语句级调试会话。 */
export interface WebDebugSession {
  getState(): StatementDebugState
  start(): Promise<void>
  stop(): Promise<void>
  step(): Promise<StatementDebugState>
  stepOver(): Promise<StatementDebugState>
  stepOut(): Promise<StatementDebugState>
  resume(): Promise<StatementDebugState>
  /** 增/删断点（同 file+line 再 toggle 即删）；line 为编辑器行号；返回增删后的「已设置」状态。 */
  toggleBreakpoint(line: number, file: string): boolean
  /** 断点清单（line 为编辑器行号）。 */
  getBreakpoints(): Array<{ file: string; line: number }>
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

async function destroyQuietly(target: WasmSession): Promise<void> {
  try {
    await target.destroy()
  } catch {
    // 已死无所谓。
  }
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

async function defaultReleaseExclusive(): Promise<void> {
  const { simulator, debugger: debuggerPort } = compositionRoot().editorPorts
  if (simulator.isRunning()) {
    await simulator.stop()
  }
  if (debuggerPort.isConnected()) {
    await debuggerPort.disconnect()
  }
}

// ---------------------------------------------------------------------------
// 会话工厂
// ---------------------------------------------------------------------------

/** 测试注入口（与 compiler-adapter / debugger-adapter 的 deps 风格一致）。 */
export interface WebDebugSessionDeps {
  /** 会话工厂；缺省 createWasmSession。 */
  createSession?: (options: CreateWasmSessionOptions) => Promise<WasmSession>
  /** 当前工程 → 会话上下文；null = 无打开工程。缺省取 composition-root 的 store。 */
  resolveContext?: () => ProjectSessionContext | null
  /** 前置独占：停仿真 / 断调试端口。缺省操作 composition-root 的 editorPorts。 */
  releaseExclusive?: () => Promise<void>
}

export function createWebDebugSession(deps: WebDebugSessionDeps = {}): WebDebugSession {
  const createSession = deps.createSession ?? createWasmSession
  const resolveContext = deps.resolveContext ?? defaultResolveContext
  const releaseExclusive = deps.releaseExclusive ?? defaultReleaseExclusive

  let state: StatementDebugState = { active: false, stopped: false, line: null, file: null, cycle: 0 }
  let session: WasmSession | null = null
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
   * v1：仅当前调试文件（state.file）的断点真正下发；跨文件断点只记录在
   * 清单里（getBreakpoints 可见），会话停到该文件时随重同步生效。
   * 下发失败（会话死等）静默：清单仍是事实源，下次 toggle/start 重同步。
   */
  async function syncBreakpoints(): Promise<void> {
    const current = session
    if (current === null || !state.active) {
      return
    }
    try {
      await current.debugClearBreakpoints()
      for (const breakpoint of breakpoints) {
        if (breakpoint.file !== state.file) {
          continue
        }
        const combined = toCombinedLine(breakpoint.file, breakpoint.line)
        if (combined === null) {
          continue
        }
        await current.debugAddBreakpoint(combined)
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
      setState(idleState())
      try {
        await releaseExclusive()
      } catch (error) {
        throw failAndReject(errorMessage(error))
      }
      const context = resolveContext()
      if (context === null) {
        throw failAndReject('无打开的工程，无法开始调试')
      }
      if (context.source === null) {
        throw failAndReject(context.errors.join('; ') || '工程转译失败')
      }
      let created: WasmSession
      try {
        created = await createSession({
          source: context.source,
          entry: context.entry,
          cycleTimeMs: context.cycleTimeMs,
        })
      } catch (error) {
        throw failAndReject(errorMessage(error))
      }
      try {
        await created.debugBegin()
      } catch (error) {
        await destroyQuietly(created)
        throw failAndReject(errorMessage(error))
      }
      session = created
      sections = buildSourceMap(context.source)
      totalLines = context.source.split('\n').length
      setState({
        active: true,
        stopped: true,
        line: null,
        file: context.entry === null ? null : sectionFileOf(context.entry),
        cycle: 0,
      })
      await syncBreakpoints()
    } finally {
      starting = false
    }
  }

  const sectionFileOf = (name: string): string | null =>
    sections.some((section) => section.file === name) ? name : null

  async function stop(): Promise<void> {
    const current = session
    session = null
    if (current !== null) {
      try {
        await current.destroy()
      } catch {
        // 销毁失败（会话已死等）不影响状态复位。
      }
    }
    setState(idleState())
  }

  type StepKind = 'step' | 'stepOver' | 'stepOut' | 'resume'

  async function runStep(kind: StepKind): Promise<StatementDebugState> {
    const current = session
    if (!state.active || current === null) {
      // 未启动（或已死）：原样返回当前状态，不视为错误。
      return { ...state }
    }
    let result: DebugStepResult
    try {
      const pending =
        kind === 'step'
          ? current.debugStep()
          : kind === 'stepOver'
            ? current.debugStepOver()
            : kind === 'stepOut'
              ? current.debugStepOut()
              : current.debugContinue()
      result = await pending
    } catch (error) {
      // 会话死（WasmSessionError 等）：active=false + error，清掉会话引用。
      session = null
      return setState({ ...idleState(), error: errorMessage(error) })
    }
    const located = locateLine(sections, totalLines, result.line ?? 0)
    const editorLine =
      located.file !== null && located.line !== null ? toEditorLine(located.file, located.line) : null
    const previousFile = state.file
    setState({
      active: true,
      // completed=true：周期跑完（rbcpp 此时 line=null），stopped=false，
      // 可再 resume 或 stop；下一次步进会自动开始新扫描周期。
      stopped: !result.completed,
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
    const current = session
    if (current !== null && state.active) {
      try {
        await current.debugClearBreakpoints()
      } catch {
        // 会话死等：清单已清，下次 start 重同步。
      }
    }
  }

  async function evaluate(expr: string): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const current = session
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
 * 全局会话单例。缺省依赖接 composition-root.web：工程上下文取 appStore 当前
 * 打开的工程，前置独占操作 editorPorts 的 simulator / debugger。
 */
export function getWebDebugSession(): WebDebugSession {
  if (singleton === null) {
    singleton = createWebDebugSession()
  }
  return singleton
}