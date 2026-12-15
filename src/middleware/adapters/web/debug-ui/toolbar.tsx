/**
 * Web 语句级调试工具栏（W3，用户反馈改版）。
 *
 * 形态：**左侧活动栏竖排**（workspace-activity-bar 的 Debugger 按钮之下，
 * 共享面插槽 `data-uplc-debug-controls`，mount.ts 渲染本组件进去）——
 * 原"编辑器顶部浮窗"形态废弃（用户反馈：浮窗压界面突兀，控制应与
 * 运行/调试入口同列）。
 *
 * 接线（冻结 API）：
 * - 会话：`getWebDebugSession()`（W1 debug-session.ts）。按钮按状态禁用：
 *   未激活仅"开始"可用；激活且未停止仅"继续/停止"可用；停止时单步族/继续/停止/求值可用。
 *   初始状态取 `getState()`（HMR 重挂载后会话可能仍活着）。
 * - 断点：`registerBreakpointHandler`（W2 decorations.ts）收到字形边距点击后
 *   `toggleBreakpoint(line, 当前文件)`，字形与徽标都以会话 `getBreakpoints()`
 *   清单为事实源重刷（文件 = 编辑器 model URI 的节名，见 fileOfEditor）。
 * - 当前行：`uplc-monaco-editor` 事件缓存最近编辑器实例（W2 在编辑器创建路径广播），
 *   状态变更时 `showCurrentLine(实例, 行)`；未停止传 null 清除高亮。
 * - 求值：「ƒx」按钮弹出侧栏旁小面板，回车求值（信封 {ok, value?, error?}）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { getWebDebugSession, type StatementDebugState } from '../debug-session'
import { t } from '../i18n-web'
import { registerBreakpointHandler, setBreakpointGlyphs, showCurrentLine } from './decorations'

/** 最近一次广播的 monaco 编辑器实例（showCurrentLine 的目标）。 */
let latestEditor: unknown = null

if (typeof window !== 'undefined') {
  window.addEventListener('uplc-monaco-editor', (event) => {
    latestEditor = (event as CustomEvent).detail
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
  disabled: (active: boolean, stopped: boolean) => boolean
  run: (session: ReturnType<typeof getWebDebugSession>) => unknown
}

const CONTROLS: ControlDef[] = [
  { key: 'start', glyph: '▶', label: 'debug.start', disabled: (a) => a, run: (s) => s.start() },
  { key: 'step', glyph: '↧', label: 'debug.step', disabled: (a, s) => !a || !s, run: (s) => s.step() },
  { key: 'stepOver', glyph: '⤳', label: 'debug.stepOver', disabled: (a, s) => !a || !s, run: (s) => s.stepOver() },
  { key: 'stepOut', glyph: '↥', label: 'debug.stepOut', disabled: (a, s) => !a || !s, run: (s) => s.stepOut() },
  { key: 'resume', glyph: '⏩', label: 'debug.resume', disabled: (a) => !a, run: (s) => s.resume() },
  { key: 'stop', glyph: '⏹', label: 'debug.stop', disabled: (a) => !a, run: (s) => s.stop() },
]

export function DebugToolbar(): JSX.Element {
  const [state, setState] = useState<StatementDebugState | null>(null)
  const [breakpointCount, setBreakpointCount] = useState(0)
  const [evalOpen, setEvalOpen] = useState(false)
  const [evalResult, setEvalResult] = useState('')
  const evalInputRef = useRef<HTMLInputElement | null>(null)

  // 初始状态 + 订阅：刷新按钮/状态点，并同步当前行高亮（未停止 → null 清除）。
  useEffect(() => {
    const session = getWebDebugSession()
    setState(session.getState())
    setBreakpointCount(session.getBreakpoints().length)
    const unsubscribe = session.onStateChange((next: StatementDebugState) => {
      setState(next)
      const line = next.stopped && typeof next.line === 'number' ? next.line : null
      showCurrentLine(latestEditor, line)
    })
    return unsubscribe
  }, [])

  // 断点：字形边距点击 → 会话切换；字形与徽标按会话清单全量重刷。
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
    })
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

  // 状态文本（状态点的 title）：error 优先 → 已停止 @ file:line → 运行中 → 就绪。
  let statusText: string
  let statusKind: 'error' | 'stopped' | 'running' | 'idle'
  if (error !== null && error !== '') {
    statusText = error
    statusKind = 'error'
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
          disabled={control.disabled(active, stopped)}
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
      <button
        type='button'
        className='wdb-strip-btn wdb-strip-eval'
        disabled={!stopped}
        title={t('debug.evaluate')}
        onClick={() => setEvalOpen((open) => !open)}
      >
        ƒx
      </button>
      <span className={`wdb-strip-status wdb-strip-status-${statusKind}`} title={statusText} />
      {evalOpen ? (
        <div className='wdb-eval-pop'>
          <input
            ref={evalInputRef}
            type='text'
            autoFocus
            placeholder={t('debug.evaluatePlaceholder')}
            disabled={!stopped}
            onKeyDown={(event) => {
              if (event.key === 'Enter') evaluate()
            }}
          />
          {evalResult !== '' ? <div className='wdb-eval-result'>{evalResult}</div> : null}
        </div>
      ) : null}
    </div>
  )
}
