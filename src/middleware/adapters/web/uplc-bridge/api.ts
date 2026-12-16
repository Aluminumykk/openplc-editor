/**
 * UPLC AI 桥 — 页内 `window.uplc` API（契约：docs/AI_BRIDGE.md）。
 *
 * 同步风格对象、异步方法返回 Promise；内部全部走 `invoke(method, params)`
 * 的 JSON-RPC 式分发（ws-client 复用同一入口）。数据来源全部是现有端口：
 *
 *   - 工程读写：ProjectPort（readProjectFiles / saveProject）+ store 的
 *     sharedWorkspaceActions（打开/关闭/写后刷新）；
 *   - check.run：CompilerPort.compileProgram 试编译（rbcpp wasm），
 *     CompileProgressEvent 里的 StructuredCompileError 收编为诊断；
 *   - sim.*：SimulatorPort（loadFirmware / stop / isRunning）；cycle 取
 *     仿真器自身会话的 getDebugVariablesList([]).tick；msElapsed 为墙钟；
 *   - vars.*：DebuggerPort 会话（sim.start 尽力建立；snapshot 只读出口
 *     见 debugger-adapter.ts 的 getActiveSessionSnapshot），写入走
 *     setVariable（索引来自 readDebugFile 合成的 debug-map）；
 *   - debug.*：语句级调试（WebDebugSession，与调试条同一状态机）——
 *     start/stop/step/stepOver/stepOut/continue/addBreakpoint/clearBreakpoints/
 *     evaluate；断点同样回写工程持久化；状态返回 {active, stopped, file,
 *     line（编辑器坐标）, cycle, error?}；
 *   - logs.read：store 的 console slice（state.logs）。
 */

import { parseRawProjectFiles } from '@root/backend/shared/utils/parse-project-files'
import type { OpenProjectResponseData } from '@root/frontend/store/slices/shared/types'

import pkg from '../../../../../package.json'
import type { CompileProgramArgs } from '../../../shared/ports/compiler-port'
import type { CompilerPort } from '../../../shared/ports/compiler-port'
import type { DebuggerPort } from '../../../shared/ports/debugger-port'
import type { ProjectPort } from '../../../shared/ports/project-port'
import type { SimulatorPort } from '../../../shared/ports/simulator-port'
import type { PLCProjectData } from '../../../shared/ports/types'
import { getWebDebugSession, type StatementDebugState } from '../debug-session'
import { encodeValueToBytes, inferTypeFromValueText, parseDeclaredTypes } from '../debug-variable-table'
import { resolveProjectContext } from '../plc-project-context'

// ---------------------------------------------------------------------------
// 错误码（契约 docs/AI_BRIDGE.md「错误码」表）
// ---------------------------------------------------------------------------

export const BRIDGE_ERROR = {
  /** 无打开的工程 */
  NO_PROJECT: -32001,
  /** 仿真/调试会话未运行 */
  NOT_RUNNING: -32002,
  /** 参数非法（字段校验失败详情在 data） */
  INVALID_PARAMS: -32003,
  /** 会话/桥已断开 */
  DISCONNECTED: -32004,
  /** 内部错误（wasm 崩溃等） */
  INTERNAL: -32603,
  /** 方法不存在（JSON-RPC 标准码，契约表未列，见报告） */
  METHOD_NOT_FOUND: -32601,
} as const

export class BridgeError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

// ---------------------------------------------------------------------------
// 对外形状
// ---------------------------------------------------------------------------

export interface BridgeDiagnostic {
  message: string
  severity: 'error' | 'warning'
  file?: string
  line?: number
}

export type BridgeEvent =
  | { kind: 'diagnostics'; diagnostics: BridgeDiagnostic[] }
  | { kind: 'simState'; running: boolean }

export interface UplcApi {
  /** JSON-RPC 式分发；失败抛 BridgeError。 */
  invoke(method: string, params?: unknown): Promise<unknown>
  /** 订阅桥→页事件（ws-client 转发为 uplc.event 通知）。返回退订函数。 */
  onEvent(listener: (event: BridgeEvent) => void): () => void
}

/** store 侧的最小只读切面（RootState 结构兼容）。 */
export interface UplcBridgeStoreState {
  project: {
    meta: { name: string; path: string }
    data: PLCProjectData | null
  }
  logs: ReadonlyArray<{ level?: 'debug' | 'info' | 'warning' | 'error'; message: string; tstamp?: Date }>
}

export interface UplcBridgeDeps {
  getState: () => UplcBridgeStoreState
  /** 打开/刷新工程进 store（= sharedWorkspaceActions.handleOpenProjectResponse）。 */
  openProjectData: (data: OpenProjectResponseData) => void
  /** 关闭工程（= sharedWorkspaceActions.clearStatesOnCloseProject）。 */
  closeProject: () => void
  projectPort: Pick<ProjectPort, 'getRecentProjects' | 'openProjectByPath' | 'createProject' | 'readProjectFiles' | 'saveProject'>
  compilerPort: Pick<CompilerPort, 'compileProgram'>
  simulatorPort: Pick<SimulatorPort, 'loadFirmware' | 'stop' | 'isRunning' | 'getDebugVariablesList'>
  debuggerPort: Pick<DebuggerPort, 'connect' | 'disconnect' | 'isConnected' | 'readDebugFile' | 'setVariable'>
  /** debugger-adapter 的只读会话快照出口；缺省视为无会话。 */
  getActiveSessionSnapshot?: () => Promise<Record<string, string> | null>
  /** 最近一次 wasm 会话是否落在真实运行时（state.get.wasm）。 */
  isWasmLive?: () => boolean
  /** 写控制台日志（selftest 的逐步入账；缺省静默丢弃）。 */
  addLog?: (log: { level?: 'debug' | 'info' | 'warning' | 'error'; message: string }) => void
}

// ---------------------------------------------------------------------------
// 路径校验（契约：工程内相对路径，拒绝 '..'）
// ---------------------------------------------------------------------------

function validateRelPath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `${field} 必须是非空字符串`, { field })
  }
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value) || value.includes('\\')) {
    throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `${field} 必须是工程内相对路径: ${value}`, { field, path: value })
  }
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `${field} 含非法路径段: ${value}`, { field, path: value })
  }
  return value
}

// ---------------------------------------------------------------------------
// project.write 的文件分桶（相对路径 → WriteProjectFiles 字段）
// ---------------------------------------------------------------------------

interface WriteBuckets {
  projectJson: string
  deviceConfig?: string
  pinMapping?: string
  libraryManifest?: string
  pouFiles: Array<{ relativePath: string; content: string }>
  serverFiles: Array<{ relativePath: string; content: string }>
  remoteDeviceFiles: Array<{ relativePath: string; content: string }>
  dataTypeFiles: Array<{ relativePath: string; content: string }>
  hmiFiles: Array<{ relativePath: string; content: string }>
}

function bucketOf(rel: string): keyof Omit<WriteBuckets, 'projectJson'> | 'projectJson' | null {
  if (rel === 'project.json') return 'projectJson'
  if (rel === 'devices/configuration.json') return 'deviceConfig'
  if (rel === 'devices/pin-mapping.json') return 'pinMapping'
  if (rel === 'library.json') return 'libraryManifest'
  if (rel.startsWith('pous/')) return 'pouFiles'
  if (rel.startsWith('devices/servers/')) return 'serverFiles'
  if (rel.startsWith('devices/remote/')) return 'remoteDeviceFiles'
  if (rel.startsWith('datatypes/')) return 'dataTypeFiles'
  if (rel.startsWith('hmi/')) return 'hmiFiles'
  return null
}

// ---------------------------------------------------------------------------
// debug-map 叶子（vars.write 的索引来源）
// ---------------------------------------------------------------------------

interface DebugMapLeaf {
  arrayIdx: number
  elemIdx: number
  path: string
  type: string
  size: number
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

export function createUplcApi(deps: UplcBridgeDeps): UplcApi {
  const eventListeners = new Set<(event: BridgeEvent) => void>()
  const emit = (event: BridgeEvent): void => {
    for (const listener of eventListeners) {
      try {
        listener(event)
      } catch {
        // 监听器异常不拖垮桥。
      }
    }
  }

  /** 当前打开工程；无工程抛 -32001。 */
  const requireProject = (): { meta: { name: string; path: string }; data: PLCProjectData } => {
    const { project } = deps.getState()
    if (!project.meta.path || !project.data) {
      throw new BridgeError(BRIDGE_ERROR.NO_PROJECT, '没有打开的工程')
    }
    return { meta: project.meta, data: project.data }
  }

  /** 当前工程源码（转译失败/无工程返回 null）。 */
  const currentSource = (): string | null => {
    const { project } = deps.getState()
    if (!project.data) return null
    try {
      const context = resolveProjectContext(project.data)
      return context.source
    } catch {
      return null
    }
  }

  // -- 检查 ------------------------------------------------------------------

  // 契约 severity 只有 error/warning：info 归 warning（非错误），缺省/其他按 error。
  const mapSeverity = (severity: string | undefined): 'error' | 'warning' =>
    severity === 'warning' || severity === 'info' ? 'warning' : 'error'

  async function runCheck(): Promise<{ ok: boolean; diagnostics: BridgeDiagnostic[] }> {
    const { meta, data } = requireProject()
    const diagnostics: BridgeDiagnostic[] = []
    const args: CompileProgramArgs = {
      projectData: data,
      boardTarget: '',
      projectPath: meta.path,
      compileOnly: true,
    }
    const result = await deps.compilerPort.compileProgram(args, (event) => {
      if (event.compileError) {
        const error = event.compileError
        diagnostics.push({
          message: error.message,
          // 契约 severity 只有 error/warning：info 归 warning，缺省按 error。
          severity: mapSeverity(error.severity),
          ...(error.file ? { file: error.file } : {}),
          ...(typeof error.line === 'number' ? { line: error.line } : {}),
        })
      } else if (event.stage === 'error' || event.level === 'error') {
        diagnostics.push({ message: event.message, severity: 'error' })
      }
    })
    if (!result.success && diagnostics.length === 0) {
      diagnostics.push({ message: result.error ?? '编译失败', severity: 'error' })
    }
    return { ok: result.success, diagnostics }
  }

  // -- 仿真 ------------------------------------------------------------------

  let simStartedAt: number | null = null
  /** 调试会话是否由桥建立（桥只断开自己建立的会话）。 */
  let bridgeOwnsDebugger = false

  async function ensureDebuggerSession(): Promise<void> {
    if (deps.debuggerPort.isConnected()) return
    try {
      const result = await deps.debuggerPort.connect()
      bridgeOwnsDebugger = result.success
    } catch {
      bridgeOwnsDebugger = false
    }
  }

  // -- 变量 ------------------------------------------------------------------

  async function requireSnapshot(): Promise<Record<string, string>> {
    const snapshot = deps.getActiveSessionSnapshot ? await deps.getActiveSessionSnapshot() : null
    if (!snapshot) {
      throw new BridgeError(BRIDGE_ERROR.NOT_RUNNING, '没有存活的仿真/调试会话')
    }
    return snapshot
  }

  /** debug-map 叶子（带源码缓存：源码变了探针会话的枚举序才可能变）。 */
  let leafCache: { source: string; leaves: DebugMapLeaf[] } | null = null
  async function debugLeaves(): Promise<DebugMapLeaf[]> {
    const source = currentSource() ?? ''
    if (leafCache && leafCache.source === source) {
      return leafCache.leaves
    }
    const result = await deps.debuggerPort.readDebugFile('', '')
    if (!result.success || !result.content) {
      throw new BridgeError(BRIDGE_ERROR.NOT_RUNNING, result.error ?? 'debug-map 不可用')
    }
    const parsed = JSON.parse(result.content) as { leaves?: DebugMapLeaf[] }
    const leaves = Array.isArray(parsed.leaves) ? parsed.leaves : []
    leafCache = { source, leaves }
    return leaves
  }

  async function writeVariable(name: unknown, value: unknown, force: boolean): Promise<{ ok: true }> {
    if (typeof name !== 'string' || name.length === 0) {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'name 必须是非空字符串', { field: 'name' })
    }
    if (typeof value !== 'string') {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'value 必须是字符串（IEC 字面量或 JSON）', { field: 'value' })
    }
    const snapshot = await requireSnapshot()
    const upperName = name.toUpperCase()
    if (!Object.keys(snapshot).some((key) => key.toUpperCase() === upperName)) {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `未知变量: ${name}`, { name })
    }
    const leaves = await debugLeaves()
    const leaf = leaves.find((candidate) => candidate.path.toUpperCase() === upperName || candidate.path.toUpperCase().endsWith(`.${upperName}`))
    if (!leaf) {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `变量不在调试索引表内: ${name}`, { name })
    }
    const bytes = encodeValueToBytes(value, leaf.type)
    if (bytes.length === 0) {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `值与类型 ${leaf.type} 不匹配: ${value}`, { name, type: leaf.type })
    }
    const result = await deps.debuggerPort.setVariable(leaf.elemIdx, force, new Uint8Array(bytes))
    if (!result.success) {
      throw new BridgeError(BRIDGE_ERROR.NOT_RUNNING, result.error ?? '写入失败')
    }
    return { ok: true }
  }

  // -- 工程 ------------------------------------------------------------------

  async function readProjectFiles(): Promise<Array<{ path: string; content: string }>> {
    const { meta } = requireProject()
    const raw = await deps.projectPort.readProjectFiles(meta.path)
    if (!raw.success || !raw.data) {
      throw new BridgeError(BRIDGE_ERROR.INTERNAL, raw.error?.description ?? '读取工程文件失败')
    }
    const data = raw.data
    const files: Array<{ path: string; content: string }> = [
      { path: 'project.json', content: data.projectJson },
      { path: 'devices/configuration.json', content: data.deviceConfig },
      { path: 'devices/pin-mapping.json', content: data.pinMapping },
    ]
    if (data.libraryManifest) files.push({ path: 'library.json', content: data.libraryManifest })
    for (const group of [data.pouFiles, data.serverFiles, data.remoteDeviceFiles, data.dataTypeFiles, data.hmiFiles]) {
      for (const file of group) files.push({ path: file.relativePath, content: file.content })
    }
    return files
  }

  async function writeProject(filesParam: unknown): Promise<{ ok: true }> {
    const { meta } = requireProject()
    if (!Array.isArray(filesParam) || filesParam.length === 0) {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'files 必须是非空数组', { field: 'files' })
    }
    const buckets: WriteBuckets = {
      projectJson: '',
      pouFiles: [],
      serverFiles: [],
      remoteDeviceFiles: [],
      dataTypeFiles: [],
      hmiFiles: [],
    }
    const writtenPaths = new Set<string>()
    for (const entry of filesParam as Array<unknown>) {
      if (typeof entry !== 'object' || entry === null) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'files 项必须是 {path, content} 对象', { field: 'files' })
      }
      const { path, content } = entry as { path?: unknown; content?: unknown }
      const rel = validateRelPath(path, 'files[].path')
      if (typeof content !== 'string') {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `files[].content 必须是字符串: ${rel}`, { path: rel })
      }
      writtenPaths.add(rel)
      const bucket = bucketOf(rel)
      if (bucket === null) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `无法识别的工程文件: ${rel}`, { path: rel })
      }
      if (bucket === 'projectJson') buckets.projectJson = content
      else if (bucket === 'deviceConfig') buckets.deviceConfig = content
      else if (bucket === 'pinMapping') buckets.pinMapping = content
      else if (bucket === 'libraryManifest') buckets.libraryManifest = content
      else buckets[bucket].push({ relativePath: rel, content })
    }
    if (!buckets.projectJson) {
      throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'files 必须包含 project.json', { field: 'files' })
    }

    // 整文件替换语义：旧文件集里没被新文件集覆盖的 → deletions。
    let deletions: string[] = []
    try {
      const old = await deps.projectPort.readProjectFiles(meta.path)
      if (old.success && old.data) {
        const oldPaths = [
          'project.json',
          'devices/configuration.json',
          'devices/pin-mapping.json',
          ...(old.data.libraryManifest ? ['library.json'] : []),
          ...[...old.data.pouFiles, ...old.data.serverFiles, ...old.data.remoteDeviceFiles, ...old.data.dataTypeFiles, ...old.data.hmiFiles].map((file) => file.relativePath),
        ]
        deletions = oldPaths.filter((path) => !writtenPaths.has(path))
      }
    } catch {
      // 旧文件集读不出来就不删（宁可留孤儿文件，不误删）。
    }

    const result = await deps.projectPort.saveProject({
      projectPath: meta.path,
      projectJson: buckets.projectJson,
      ...(buckets.deviceConfig !== undefined ? { deviceConfig: buckets.deviceConfig } : {}),
      ...(buckets.pinMapping !== undefined ? { pinMapping: buckets.pinMapping } : {}),
      ...(buckets.libraryManifest !== undefined ? { libraryManifest: buckets.libraryManifest } : {}),
      pouFiles: buckets.pouFiles,
      serverFiles: buckets.serverFiles,
      remoteDeviceFiles: buckets.remoteDeviceFiles,
      dataTypeFiles: buckets.dataTypeFiles,
      hmiFiles: buckets.hmiFiles,
      deletions,
    })
    if (!result.success) {
      throw new BridgeError(BRIDGE_ERROR.INTERNAL, result.error ?? '保存失败')
    }

    // 刷新 store（重读 + 解析 + 重载），让 check.run/仿真看到新内容。
    try {
      const raw = await deps.projectPort.readProjectFiles(meta.path)
      if (raw.success && raw.data) {
        const parsed = parseRawProjectFiles(raw.data)
        deps.openProjectData({ ...parsed, rawLoadedFiles: raw.data.rawLoadedFiles })
      }
    } catch (error) {
      emit({
        kind: 'diagnostics',
        diagnostics: [{ message: `工程已写入但重新解析失败: ${error instanceof Error ? error.message : String(error)}`, severity: 'error' }],
      })
    }

    // 契约：write 后自动跑一次 check.run，诊断经 uplc.event 推送。
    // 写已落盘，check 阶段失败不翻整笔 write 的成败——转为诊断事件。
    try {
      const check = await runCheck()
      emit({ kind: 'diagnostics', diagnostics: check.diagnostics })
    } catch (error) {
      emit({
        kind: 'diagnostics',
        diagnostics: [{ message: `check.run 失败: ${error instanceof Error ? error.message : String(error)}`, severity: 'error' }],
      })
    }
    return { ok: true }
  }

  // -- 方法表 ----------------------------------------------------------------

  const debugStatePayload = (state: StatementDebugState) => ({
    active: state.active,
    stopped: state.stopped,
    waiting: state.waiting === true,
    file: state.file,
    line: state.line,
    cycle: state.cycle,
    ...(state.error !== undefined && state.error !== '' ? { error: state.error } : {}),
  })

  /** 断点回写工程持久化（与调试条同一去向）；无 composition root（单测）则跳过。 */
  const persistDebugBreakpoints = (): void => {
    try {
      const session = getWebDebugSession()
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const store = (require('@root/composition-root.web') as typeof import('@root/composition-root.web')).appStore
      const byFile: Record<string, number[]> = {}
      for (const breakpoint of session.getBreakpoints()) {
        const lines = byFile[breakpoint.file] ?? []
        if (!lines.includes(breakpoint.line)) {
          lines.push(breakpoint.line)
        }
        byFile[breakpoint.file] = lines
      }
      for (const lines of Object.values(byFile)) {
        lines.sort((a, b) => a - b)
      }
      store.getState().projectActions.setDebugBreakpoints(byFile)
    } catch {
      // 无 composition root（单测环境）：跳过持久化。
    }
  }

  const stepKind = async (
    kind: 'step' | 'stepOver' | 'stepOut' | 'continue',
  ): Promise<ReturnType<typeof debugStatePayload>> => {
    const session = getWebDebugSession()
    const state =
      kind === 'step'
        ? await session.step()
        : kind === 'stepOver'
          ? await session.stepOver()
          : kind === 'stepOut'
            ? await session.stepOut()
            : await session.resume()
    return debugStatePayload(state)
  }

  const startDebug = async (): Promise<{ ok: true }> => {
    try {
      await getWebDebugSession().start()
      return { ok: true }
    } catch (error) {
      throw new BridgeError(BRIDGE_ERROR.NOT_RUNNING, error instanceof Error ? error.message : String(error))
    }
  }

  // 同步/异步皆可（invoke 统一 await）；纯同步的方法不标 async，免 require-await。
  const handlers: Record<string, (params: unknown) => unknown> = {
    'state.get': () => {
      const { project } = deps.getState()
      return {
        project: { name: project.meta.name, path: project.meta.path, open: project.meta.path !== '' },
        sim: { running: deps.simulatorPort.isRunning() },
        wasm: deps.isWasmLive?.() ?? false,
        debug: debugStatePayload(getWebDebugSession().getState()),
        version: pkg.version,
      }
    },

    'project.list': async () => {
      const recent = await deps.projectPort.getRecentProjects()
      return recent.map((entry) => ({ name: entry.name, path: entry.path }))
    },

    'project.open': async (params) => {
      const { path } = (params ?? {}) as { path?: unknown }
      if (typeof path !== 'string' || path.length === 0) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'path 必须是非空字符串', { field: 'path' })
      }
      const result = await deps.projectPort.openProjectByPath(path)
      if (!result.success || !result.data) {
        throw new BridgeError(BRIDGE_ERROR.INTERNAL, result.error?.description ?? result.error?.title ?? '打开工程失败', { path })
      }
      deps.openProjectData(result.data)
      return { ok: true }
    },

    'project.create': async (params) => {
      const { name, language } = (params ?? {}) as { name?: unknown; language?: unknown }
      if (typeof name !== 'string' || name.length === 0) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'name 必须是非空字符串', { field: 'name' })
      }
      const languages = ['st', 'ld', 'fbd', 'il', 'sfc']
      if (language !== undefined && (typeof language !== 'string' || !languages.includes(language))) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, `language 必须是 ${languages.join('|')} 之一`, { field: 'language' })
      }
      const result = await deps.projectPort.createProject({
        name,
        type: 'plc-project',
        ...(language !== undefined ? { language: language as 'st' | 'ld' | 'fbd' | 'il' | 'sfc' } : {}),
      })
      if (!result.success || !result.data) {
        throw new BridgeError(BRIDGE_ERROR.INTERNAL, '创建工程失败')
      }
      deps.openProjectData(result.data)
      return { path: result.data.meta.path }
    },

    'project.read': async () => {
      const files = await readProjectFiles()
      return { files }
    },

    'project.write': async (params) => {
      const { files } = (params ?? {}) as { files?: unknown }
      return writeProject(files)
    },

    'project.close': () => {
      deps.closeProject()
      return { ok: true }
    },

    'check.run': async () => runCheck(),

    'sim.start': async () => {
      const { data } = requireProject()
      let source: string | null = null
      try {
        source = resolveProjectContext(data).source
      } catch {
        source = null
      }
      if (source === null) {
        return { ok: false, error: '工程转译失败，无法启动仿真' }
      }
      const result = await deps.simulatorPort.loadFirmware(source)
      if (!result.success) {
        return { ok: false, error: result.error ?? '仿真启动失败' }
      }
      simStartedAt = Date.now()
      // 尽力为 vars.* 建立调试会话（已有会话则不动用户的）。
      await ensureDebuggerSession()
      emit({ kind: 'simState', running: true })
      return { ok: true }
    },

    'sim.stop': async () => {
      const result = await deps.simulatorPort.stop()
      if (bridgeOwnsDebugger) {
        bridgeOwnsDebugger = false
        try {
          await deps.debuggerPort.disconnect()
        } catch {
          // 断开失败不影响停止结果。
        }
      }
      simStartedAt = null
      emit({ kind: 'simState', running: false })
      return { ok: result.success }
    },

    'sim.status': async () => {
      const running = deps.simulatorPort.isRunning()
      if (!running) {
        return { running: false, cycle: 0, msElapsed: 0 }
      }
      // cycle 取仿真器自身会话的扫描计数（getDebugVariablesList 的 tick）。
      let cycle = 0
      try {
        const result = await deps.simulatorPort.getDebugVariablesList([])
        if (result.success && typeof result.tick === 'number') {
          cycle = result.tick
        }
      } catch {
        // tick 拿不到按 0 报。
      }
      return { running: true, cycle, msElapsed: simStartedAt === null ? 0 : Date.now() - simStartedAt }
    },

    'vars.list': async () => {
      const snapshot = await requireSnapshot()
      const declared = declaredTypes()
      return Object.entries(snapshot).map(([name, value]) => ({
        name,
        type: declared.get(name.toUpperCase()) ?? inferTypeFromValueText(value) ?? 'UNKNOWN',
        value,
      }))
    },

    'vars.read': async (params) => {
      const { names } = (params ?? {}) as { names?: unknown }
      if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'names 必须是字符串数组', { field: 'names' })
      }
      const snapshot = await requireSnapshot()
      const upper = new Map(Object.keys(snapshot).map((key) => [key.toUpperCase(), key]))
      const values: Record<string, string | null> = {}
      for (const name of names as string[]) {
        const key = upper.get(name.toUpperCase())
        values[name] = key === undefined ? null : snapshot[key]
      }
      return { values }
    },

    'vars.write': async (params) => {
      const { name, value } = (params ?? {}) as { name?: unknown; value?: unknown }
      return writeVariable(name, value, false)
    },

    'vars.force': async (params) => {
      const { name, value } = (params ?? {}) as { name?: unknown; value?: unknown }
      return writeVariable(name, value, true)
    },

    'debug.start': () => startDebug(),
    'debug.stop': async () => {
      await getWebDebugSession().stop()
      return { ok: true as const }
    },
    'debug.step': () => stepKind('step'),
    'debug.stepOver': () => stepKind('stepOver'),
    'debug.stepOut': () => stepKind('stepOut'),
    'debug.continue': () => stepKind('continue'),
    'debug.addBreakpoint': (params) => {
      const { file, line, condition } = (params ?? {}) as { file?: unknown; line?: unknown; condition?: unknown }
      if (typeof file !== 'string' || file.length === 0) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'file 必须是非空字符串（POU 名）', { field: 'file' })
      }
      if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'line 必须是正整数（编辑器行号，body 首行 = 1）', { field: 'line' })
      }
      if (condition !== undefined && condition !== null) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, '条件断点暂未开放（UI 未接线）', { field: 'condition' })
      }
      const session = getWebDebugSession()
      if (!session.isBreakpointSet(file, line)) {
        session.toggleBreakpoint(line, file)
      }
      persistDebugBreakpoints()
      return { ok: true as const, breakpoints: session.getBreakpoints() }
    },
    'debug.removeBreakpoint': (params) => {
      const { file, line } = (params ?? {}) as { file?: unknown; line?: unknown }
      if (typeof file !== 'string' || typeof line !== 'number') {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'file/line 必填', { field: 'file' })
      }
      const session = getWebDebugSession()
      if (session.isBreakpointSet(file, line)) {
        session.toggleBreakpoint(line, file)
      }
      persistDebugBreakpoints()
      return { ok: true as const, breakpoints: session.getBreakpoints() }
    },
    'debug.clearBreakpoints': async () => {
      await getWebDebugSession().clearAllBreakpoints()
      persistDebugBreakpoints()
      return { ok: true as const }
    },
    'debug.evaluate': async (params) => {
      const { expression } = (params ?? {}) as { expression?: unknown }
      if (typeof expression !== 'string' || expression.trim() === '') {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, 'expression 必须是非空字符串', { field: 'expression' })
      }
      return getWebDebugSession().evaluate(expression)
    },

    /**
     * 快速自测（临时测试 API；⚡ 按钮 / ?uplc-autotest=1 驱动）：
     * 开仿真（已在跑则复用）→ debug.start → 载入工程持久化断点 → cycles 次
     * continue（记录每次停点）→ 逐个求值 expressions → debug.stop。
     * 返回 {ok, wasm, trace:[...]}——trace 每步一条，供断言/肉眼核对。
     */
    'debug.selftest': async (params) => {
      const { cycles, expressions } = (params ?? {}) as { cycles?: unknown; expressions?: unknown }
      const maxCycles = typeof cycles === 'number' && Number.isFinite(cycles) && cycles > 0 ? Math.floor(cycles) : 5
      const exprs = Array.isArray(expressions) ? (expressions as unknown[]).filter((e): e is string => typeof e === 'string') : []
      const trace: Array<Record<string, unknown>> = []
      /** 每步入账：trace（返回值）+ 控制台日志（时间戳可核对"停住期间数据是否冻结"）。 */
      const mark = (entry: Record<string, unknown>): void => {
        trace.push(entry)
        deps.addLog?.({ level: 'info', message: `[selftest] ${JSON.stringify(entry)}` })
      }
      try {
        if (!deps.simulatorPort.isRunning()) {
          const started = (await handlers['sim.start'](undefined)) as { ok: boolean; error?: string }
          mark({ step: 'sim.start', ...started })
          if (!started.ok) return { ok: false, wasm: false, trace }
        } else {
          mark({ step: 'sim.start', skipped: 'already-running' })
        }

        try {
          await startDebug()
          mark({ step: 'debug.start', ok: true })
        } catch (error) {
          mark({ step: 'debug.start', ok: false, error: error instanceof Error ? error.message : String(error) })
          return { ok: false, wasm: deps.isWasmLive?.() ?? false, trace }
        }

        // 工程持久化断点（project.data.debugBreakpoints）→ 会话清单。
        const session = getWebDebugSession()
        const persisted = deps.getState().project.data?.debugBreakpoints ?? {}
        let loaded = 0
        for (const [file, lines] of Object.entries(persisted)) {
          for (const line of lines) {
            if (!session.isBreakpointSet(file, line)) {
              session.toggleBreakpoint(line, file)
            }
            loaded += 1
          }
        }
        mark({ step: 'breakpoints.load', count: loaded, persisted })

        for (let i = 0; i < maxCycles; i += 1) {
          const state = await stepKind('continue')
          mark({ step: `continue#${i + 1}`, ...state })
          if (state.error !== undefined) break
        }

        for (const expression of exprs) {
          const result = await getWebDebugSession().evaluate(expression)
          mark({ step: `evaluate:${expression}`, ...result })
        }

        await getWebDebugSession().stop()
        mark({ step: 'debug.stop', ok: true })
        return { ok: true, wasm: deps.isWasmLive?.() ?? false, trace }
      } catch (error) {
        mark({ step: 'failed', error: error instanceof Error ? error.message : String(error) })
        return { ok: false, wasm: deps.isWasmLive?.() ?? false, trace }
      }
    },

    'logs.read': (params) => {
      const { limit } = (params ?? {}) as { limit?: unknown }
      const max = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100
      const logs = deps.getState().logs.slice(-max)
      return {
        lines: logs.map((log) => ({
          time: (log.tstamp ?? new Date(0)).toISOString(),
          level: log.level ?? 'info',
          message: log.message,
        })),
      }
    },
  }

  /** 声明类型表（源码转译失败/无工程 → 空表，vars.list 退到值推断）。 */
  function declaredTypes(): Map<string, string> {
    const source = currentSource()
    if (source === null) return new Map()
    try {
      return parseDeclaredTypes(source)
    } catch {
      return new Map()
    }
  }

  const invoke = async (method: string, params?: unknown): Promise<unknown> => {
    const handler = handlers[method]
    if (!handler) {
      throw new BridgeError(BRIDGE_ERROR.METHOD_NOT_FOUND, `未知方法: ${method}`, { method })
    }
    try {
      return await handler(params)
    } catch (error) {
      if (error instanceof BridgeError) throw error
      throw new BridgeError(BRIDGE_ERROR.INTERNAL, error instanceof Error ? error.message : String(error))
    }
  }

  return {
    invoke,
    onEvent(listener) {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
  }
}

// ---------------------------------------------------------------------------
// window.uplc（同步风格外观；方法体即 invoke 的薄包装）
// ---------------------------------------------------------------------------

export interface WindowUplc {
  state: { get(): Promise<unknown> }
  project: {
    list(): Promise<unknown>
    open(path: string): Promise<unknown>
    create(name: string, language?: 'st' | 'ld' | 'fbd' | 'il' | 'sfc'): Promise<unknown>
    read(): Promise<unknown>
    write(files: Array<{ path: string; content: string }>): Promise<unknown>
    close(): Promise<unknown>
  }
  check: { run(): Promise<unknown> }
  sim: { start(): Promise<unknown>; stop(): Promise<unknown>; status(): Promise<unknown> }
  vars: {
    list(): Promise<unknown>
    read(names: string[]): Promise<unknown>
    write(name: string, value: string): Promise<unknown>
    force(name: string, value: string): Promise<unknown>
  }
  debug: {
    start(): Promise<unknown>
    stop(): Promise<unknown>
    step(): Promise<unknown>
    stepOver(): Promise<unknown>
    stepOut(): Promise<unknown>
    continue(): Promise<unknown>
    addBreakpoint(file: string, line: number): Promise<unknown>
    removeBreakpoint(file: string, line: number): Promise<unknown>
    clearBreakpoints(): Promise<unknown>
    evaluate(expression: string): Promise<unknown>
  }
  logs: { read(limit?: number): Promise<unknown> }
  /** 原始 JSON-RPC 式分发（ws-client 与高级用法）。 */
  invoke(method: string, params?: unknown): Promise<unknown>
}

export function createWindowUplc(api: UplcApi): WindowUplc {
  return {
    state: { get: () => api.invoke('state.get') },
    project: {
      list: () => api.invoke('project.list'),
      open: (path) => api.invoke('project.open', { path }),
      create: (name, language) => api.invoke('project.create', { name, language }),
      read: () => api.invoke('project.read'),
      write: (files) => api.invoke('project.write', { files }),
      close: () => api.invoke('project.close'),
    },
    check: { run: () => api.invoke('check.run') },
    sim: {
      start: () => api.invoke('sim.start'),
      stop: () => api.invoke('sim.stop'),
      status: () => api.invoke('sim.status'),
    },
    vars: {
      list: () => api.invoke('vars.list'),
      read: (names) => api.invoke('vars.read', { names }),
      write: (name, value) => api.invoke('vars.write', { name, value }),
      force: (name, value) => api.invoke('vars.force', { name, value }),
    },
    debug: {
      start: () => api.invoke('debug.start'),
      stop: () => api.invoke('debug.stop'),
      step: () => api.invoke('debug.step'),
      stepOver: () => api.invoke('debug.stepOver'),
      stepOut: () => api.invoke('debug.stepOut'),
      continue: () => api.invoke('debug.continue'),
      addBreakpoint: (file, line) => api.invoke('debug.addBreakpoint', { file, line }),
      removeBreakpoint: (file, line) => api.invoke('debug.removeBreakpoint', { file, line }),
      clearBreakpoints: () => api.invoke('debug.clearBreakpoints'),
      evaluate: (expression) => api.invoke('debug.evaluate', { expression }),
    },
    logs: { read: (limit) => api.invoke('logs.read', limit === undefined ? {} : { limit }) },
    invoke: (method, params) => api.invoke(method, params),
  }
}

