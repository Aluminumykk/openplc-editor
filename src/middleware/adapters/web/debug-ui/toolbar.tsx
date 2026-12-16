/**
 * Web 语句级调试工具栏（W3，用户反馈改版）。
 *
 * 形态：**左侧活动栏竖排**（workspace-activity-bar 的 Debugger 按钮之下，
 * 共享面插槽 `data-uplc-debug-controls`，mount.ts 渲染本组件进去）——
 * 原"编辑器顶部浮窗"形态废弃（用户反馈：浮窗压界面突兀，控制应与
 * 运行/调试入口同列）。
 *
 * 接线（冻结 API）：
 * - 会话：`getWebDebugSession()`（W1 debug-session.ts）。按钮按状态 + 仿真
 *   运行禁用：▶ 开始 / ⏹ 暂停需「仿真在跑且非调试态」（⏹ 语义=暂停：只停
 *   扫描循环，会话保留）；调试态停止时单步族/⏩ 继续/求值可用；⏩ 在非调试
 *   态也可用（恢复扫描循环）。初始状态取 `getState()`（HMR 重挂载后会话
 *   可能仍活着）；仿真运行态无订阅机制，500ms 轮询。
 * - 断点：`registerBreakpointHandler`（W2 decorations.ts）收到字形边距点击后
 *   `toggleBreakpoint(line, 当前文件)`，字形与徽标都以会话 `getBreakpoints()`
 *   清单为事实源重刷（文件 = 编辑器 model URI 的节名，见 fileOfEditor）。
 * - 当前行：`uplc-monaco-editor` 事件缓存最近编辑器实例（W2 在编辑器创建路径广播），
 *   状态变更时 `showCurrentLine(实例, 行)`；未停止传 null 清除高亮。
 * - 求值：「ƒx」按钮弹出侧栏旁小面板，回车求值（信封 {ok, value?, error?}）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { getWebDebugSession, type StatementDebugState, type WebDebugSession } from '../debug-session'
import { t } from '../i18n-web'
import { isSimScanRunning } from '../simulator-adapter'
import { isWasmRuntimeLive } from '../wasm'
import { registerBreakpointHandler, setBreakpointGlyphs, showCurrentLine } from './decorations'

/** 最近一次广播的 monaco 编辑器实例（showCurrentLine 的目标）。 */
let latestEditor: unknown = null

type CompositionRootModule = typeof import('@root/composition-root.web')

/** 懒取 composition root（顶层 import 会在 jsdom 单测里炸 matchMedia，同 debug-session）。 */
function appStore(): CompositionRootModule['appStore'] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require('@root/composition-root.web') as CompositionRootModule).appStore
}

/**
 * 断点清单回写工程持久化。best-effort：jsdom 单测等无 composition root
 * 的环境静默跳过（会话内断点不受影响）。
 */
function persistBreakpoints(session: WebDebugSession): void {
  try {
    appStore().getState().projectActions.setDebugBreakpoints(serializeBreakpoints(session))
  } catch {
    // 无 composition root（单测环境）：跳过持久化。
  }
}

/** 断点清单 → 工程持久化形态（POU 名 → 去重排序的编辑器行号）。 */
function serializeBreakpoints(session: WebDebugSession): Record<string, number[]> {
  const byFile = new Map<string, number[]>()
  for (const breakpoint of session.getBreakpoints()) {
    const lines = byFile.get(breakpoint.file) ?? []
    if (!lines.includes(breakpoint.line)) {
      lines.push(breakpoint.line)
    }
    byFile.set(breakpoint.file, lines)
  }
  return Object.fromEntries([...byFile.entries()].map(([file, lines]) => [file, lines.sort((a, b) => a - b)]))
}

/** 工程持久化形态 → 断点清单（幂等：多余的删、缺的补，不动已一致的）。 */
function applySerializedBreakpoints(session: WebDebugSession, serialized: Record<string, number[]> | undefined): void {
  const desired = new Map<string, Set<number>>()
  for (const [file, lines] of Object.entries(serialized ?? {})) {
    desired.set(file, new Set(lines))
  }
  for (const breakpoint of session.getBreakpoints()) {
    if (!desired.get(breakpoint.file)?.has(breakpoint.line)) {
      session.toggleBreakpoint(breakpoint.line, breakpoint.file)
    }
  }
  for (const [file, lines] of desired) {
    for (const line of lines) {
      if (!session.isBreakpointSet(file, line)) {
        session.toggleBreakpoint(line, file)
      }
    }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('uplc-monaco-editor', (event) => {
    latestEditor = (event as CustomEvent).detail
    // 断点跳页后新编辑器刚挂载：补一次当前行高亮（挂载前的停点广播会错过）。
    const session = getWebDebugSession()
    const state = session.getState()
    if (state.stopped && typeof state.line === 'number') {
      showCurrentLine(latestEditor, state.line)
    }
  })
}

/**
 * 编辑器实例 → 断点清单用的文件名（W1 的"节名"）。
 * ST 源码编辑器的 model URI 是 pouUri/stubUri 铸的合成 URI：
 * `inmemory://pou/<POU名>.st`（monaco 把 authority 与 path 分开存），
 * 节名即 POU 名。其余编辑器（变量视图 pouvars、file:// 的 python/cpp 等）
 * 返回空串——toggleBreakpoint 对空文件名是 no-op，不会记入清单。
 */
function fileOfEditor(editor: unknown): string {
  const uri = (editor as { getModel?: () => { uri?: { authority?: unknown; path?: unknown } } } | null)?.getModel?.()
    ?.uri
  if (uri === undefined || uri === null) return ''
  const authority = typeof uri.authority === 'string' ? uri.authority : ''
  const path = typeof uri.path === 'string' ? uri.path : ''
  if (authority !== 'pou' && authority !== 'stub') return ''
  const match = /^\/(.+)\.st$/.exec(path)
  if (match === null) return ''
  try {
    return decodeURIComponent(match[1])
  } catch {
    return ''
  }
}

/** 求值结果 → title 文本：字符串原样，其余 JSON（循环引用等退化为 String）。 */
function formatEvalResult(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

interface ControlDef {
  key: string
  glyph: string
  label: string
  disabled: (active: boolean, stopped: boolean, waiting: boolean, simRunning: boolean) => boolean
  run: (session: ReturnType<typeof getWebDebugSession>) => unknown
}

/**
 * 禁用矩阵（simRunning = 仿真会话存活，扫描循环可能正被调试/暂停停着；
 * waiting = 调试已启用但仿真未启动）。不变式：**会话死 ⇒ 附着调试只剩
 * "退出调试"**——步进/继续一律以 simRunning 为门槛（仿真停止/重启时调试态
 * 会被事件自动清掉，这里是不信状态快照新鲜度的双保险）。
 * - ▶ 开始：非调试态即可用——不要求仿真在跑；仿真未跑时进「待命」，
 *   仿真一启动即在扫描入口停住（第一周期即可调试）。
 * - 单步族：调试态 + 停在语句上 + 仿真在跑。
 * - ⏩ 继续：调试态非待命且仿真在跑（debugContinue，断点间链式运行）；
 *   非调试态且仿真在跑 = 恢复扫描；待命/仿真停都禁用。
 * - ⏹ 暂停：调试态（含待命）或仿真在跑——仿真停止后它是调试唯一的出口。
 */
const CONTROLS: ControlDef[] = [
  { key: 'start', glyph: '▶', label: 'debug.start', disabled: (a) => a, run: (s) => s.start() },
  { key: 'step', glyph: '↧', label: 'debug.step', disabled: (a, s, _w, r) => !a || !s || !r, run: (s) => s.step() },
  { key: 'stepOver', glyph: '⤳', label: 'debug.stepOver', disabled: (a, s, _w, r) => !a || !s || !r, run: (s) => s.stepOver() },
  { key: 'stepOut', glyph: '↥', label: 'debug.stepOut', disabled: (a, s, _w, r) => !a || !s || !r, run: (s) => s.stepOut() },
  { key: 'resume', glyph: '⏩', label: 'debug.resume', disabled: (_a, _s, w, r) => !r || w, run: (s) => s.resume() },
  { key: 'stop', glyph: '⏹', label: 'debug.pause', disabled: (a, _s, _w, r) => !a && !r, run: (s) => s.stop() },
]

export function DebugToolbar(): JSX.Element {
  const [state, setState] = useState<StatementDebugState | null>(null)
  const [breakpointCount, setBreakpointCount] = useState(0)
  const [evalOpen, setEvalOpen] = useState(false)
  const [evalResult, setEvalResult] = useState('')
  const [simRunning, setSimRunning] = useState(() => isSimScanRunning())
  const [wasmLive, setWasmLive] = useState(() => isWasmRuntimeLive())
  const evalInputRef = useRef<HTMLInputElement | null>(null)

  // 仿真运行态没有订阅机制：500ms 轮询（▶ 开始 / ⏹ 暂停 / ⏩ 的禁用态依赖它）。
  // 顺带轮询运行时形态：wasm 握手静默降级 mock 时，调试/断点全部无效却无任何
  // 表面迹象——徽标让"程序在假跑"一眼可见。
  useEffect(() => {
    const timer = setInterval(() => {
      setSimRunning(isSimScanRunning())
      setWasmLive(isWasmRuntimeLive())
    }, 500)
    return () => clearInterval(timer)
  }, [])

  // 初始状态 + 订阅：刷新按钮/状态点，并同步当前行高亮（未停止 → null 清除）。
  useEffect(() => {
    const session = getWebDebugSession()
    setState(session.getState())
    setBreakpointCount(session.getBreakpoints().length)
    const unsubscribe = session.onStateChange((next: StatementDebugState) => {
      setState(next)
      const line = next.stopped && typeof next.line === 'number' ? next.line : null
      showCurrentLine(latestEditor, line)
      // 跨 POU 停点：停在非当前编辑器的文件时，请前端切到该 POU 页
      // （mount.ts 监听 uplc-debug-open-pou；同文件或无文件不动）。
      const file = next.stopped ? next.file : null
      if (file !== null && fileOfEditor(latestEditor) !== file) {
        window.dispatchEvent(new CustomEvent('uplc-debug-open-pou', { detail: { name: file, line } }))
      }
    })
    return unsubscribe
  }, [])

  // 断点：字形边距点击 → 会话切换 + 回写工程（debugBreakpoints 随工程持久化）；
  // 字形与徽标按会话清单全量重刷。
  useEffect(() => {
    registerBreakpointHandler((editor: unknown, line: number) => {
      const session = getWebDebugSession()
      const file = fileOfEditor(editor)
      session.toggleBreakpoint(line, file)
      const all = session.getBreakpoints()
      setBreakpointGlyphs(
        editor,
        all.filter((entry) => entry.file === file).map((entry) => entry.line),
      )
      setBreakpointCount(all.length)
      persistBreakpoints(session)
    })
  }, [])

  // 从工程加载断点（打开/切换工程时）；store 任意变化都回调，按签名幂等。
  // best-effort：无 composition root（单测环境）时整段跳过。
  const loadedKeyRef = useRef<string>('@none')
  const loadedSignatureRef = useRef<string>('')
  useEffect(() => {
    let unsubscribe: (() => void) | undefined
    try {
      const store = appStore()
      const syncFromProject = () => {
        const session = getWebDebugSession()
        const project = store.getState().project
        const key = project?.meta.path ?? project?.meta.name ?? '@none'
        const serialized = project?.data?.debugBreakpoints
        const signature = JSON.stringify(serialized ?? null)
        if (key === loadedKeyRef.current && signature === loadedSignatureRef.current) {
          return
        }
        loadedKeyRef.current = key
        loadedSignatureRef.current = signature
        applySerializedBreakpoints(session, serialized)
        const all = session.getBreakpoints()
        setBreakpointCount(all.length)
        const file = fileOfEditor(latestEditor)
        if (file !== '') {
          setBreakpointGlyphs(
            latestEditor,
            all.filter((entry) => entry.file === file).map((entry) => entry.line),
          )
        }
      }
      syncFromProject()
      unsubscribe = store.subscribe(syncFromProject)
    } catch {
      // 无 composition root（单测环境）：跳过工程加载。
    }
    return () => unsubscribe?.()
  }, [])

  const active = state?.active === true
  const stopped = state?.stopped === true
  const error = state?.error ?? null

  // 会话调用统一兜底：错误经 onStateChange 的 error 字段呈现，这里只防未处理 rejection。
  const invoke = useCallback((action: (session: ReturnType<typeof getWebDebugSession>) => unknown) => {
    try {
      const result = action(getWebDebugSession())
      if (result instanceof Promise) result.catch(() => undefined)
    } catch {
      // 同上：错误走会话状态。
    }
  }, [])

  const evaluate = useCallback(() => {
    if (!stopped) return
    const expression = evalInputRef.current?.value.trim() ?? ''
    if (expression === '') return
    void getWebDebugSession()
      .evaluate(expression)
      .then((result) => {
        setEvalResult(result.ok ? formatEvalResult(result.value) : (result.error ?? 'evaluate failed'))
      })
      .catch((err: unknown) => {
        setEvalResult(err instanceof Error ? err.message : String(err))
      })
  }, [stopped])

  // 状态文本（状态点的 title）：error 优先 → 待命（等仿真）→ 已停止 @ file:line → 运行中 → 就绪。
  let statusText: string
  let statusKind: 'error' | 'waiting' | 'stopped' | 'running' | 'idle'
  if (error !== null && error !== '') {
    statusText = error
    statusKind = 'error'
  } else if (active && state?.waiting === true) {
    statusText = t('debug.stateWaiting')
    statusKind = 'waiting'
  } else if (stopped) {
    const file = state?.file ?? null
    const line = state?.line ?? null
    statusText = `${t('debug.stateStopped')}${file !== null && line !== null ? ` @ ${file}:${line}` : ''}`
    statusKind = 'stopped'
  } else if (active) {
    statusText = t('debug.stateRunning')
    statusKind = 'running'
  } else {
    statusText = t('debug.stateIdle')
    statusKind = 'idle'
  }

  return (
    <div className='wdb-strip' data-testid='wdb-strip'>
      {CONTROLS.map((control) => (
        <button
          key={control.key}
          type='button'
          className={`wdb-strip-btn wdb-strip-${control.key}`}
          disabled={control.disabled(active, stopped, state?.waiting === true, simRunning)}
          title={t(control.label)}
          onClick={() => invoke(control.run)}
        >
          {control.glyph}
        </button>
      ))}
      <span
        className={`wdb-strip-badge${breakpointCount > 0 ? ' wdb-strip-badge-on' : ''}`}
        title={`${t('debug.breakpoints')}: ${breakpointCount}`}
      >
        {breakpointCount > 0 ? breakpointCount : '·'}
      </span>
      <span
        className={`wdb-strip-runtime${wasmLive ? ' wdb-strip-runtime-wasm' : ' wdb-strip-runtime-mock'}`}
        title={wasmLive ? t('debug.runtimeWasm') : t('debug.runtimeMock')}
      >
        {wasmLive ? 'WASM' : 'MOCK'}
      </span>
      <button
        type='button'
        className='wdb-strip-btn wdb-strip-eval'
        disabled={!stopped || !simRunning}
        title={t('debug.evaluate')}
        onClick={() => setEvalOpen((open) => !open)}
      >
        ƒx
      </button>
      <span className={`wdb-strip-status wdb-strip-status-${statusKind}`} title={statusText} />
      {evalOpen ? (
        <div
          className='wdb-eval-overlay'
          onMouseDown={(event) => {
            // 点背板关闭（面板自身的mousedown不外泄）。
            if (event.target === event.currentTarget) setEvalOpen(false)
          }}
        >
          <div className='wdb-eval-pop'>
            <div className='wdb-eval-head'>
              <span className='wdb-eval-title'>{t('debug.evaluate')}</span>
              <button
                type='button'
                className='wdb-eval-close'
                title={t('debug.closeEval')}
                onClick={() => setEvalOpen(false)}
              >
                ✕
              </button>
            </div>
            <input
              ref={evalInputRef}
              type='text'
              autoFocus
              placeholder={t('debug.evaluatePlaceholder')}
              disabled={!stopped}
              onKeyDown={(event) => {
                if (event.key === 'Enter') evaluate()
                if (event.key === 'Escape') setEvalOpen(false)
              }}
            />
            {evalResult !== '' ? <div className='wdb-eval-result'>{evalResult}</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
