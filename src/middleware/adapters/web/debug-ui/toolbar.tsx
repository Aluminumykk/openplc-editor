/**
 * Web 语句级调试工具栏（W3）。
 *
 * 覆盖层形态：编辑器区域顶部中央，语句调试激活时常显，未激活时 hover 可见
 * （CSS 见 debug-ui.css 的 wdb- 段；挂载入口 mount.ts）。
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
 * - 求值：输入框回车 → `session.evaluate(expr)`（信封 {ok, value?, error?}），
 *   结果显示在 title（成功取 value，失败取 error）。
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

export function DebugToolbar(): JSX.Element {
  const [state, setState] = useState<StatementDebugState | null>(null)
  const [breakpointCount, setBreakpointCount] = useState(0)
  const [evalTitle, setEvalTitle] = useState('')
  const evalInputRef = useRef<HTMLInputElement | null>(null)

  // 初始状态 + 订阅：刷新按钮/状态行，并同步当前行高亮（未停止 → null 清除）。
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
    // 求值仅在停止态可用（与输入框禁用一致；fireEvent 等绕过禁用的路径也拦住）。
    if (!stopped) return
    const expression = evalInputRef.current?.value.trim() ?? ''
    if (expression === '') return
    void getWebDebugSession()
      .evaluate(expression)
      .then((result) => {
        setEvalTitle(result.ok ? formatEvalResult(result.value) : (result.error ?? 'evaluate failed'))
      })
      .catch((err: unknown) => {
        setEvalTitle(err instanceof Error ? err.message : String(err))
      })
  }, [stopped])

  let statusNode: JSX.Element
  if (error !== null && error !== '') {
    statusNode = <span className="wdb-error">{error}</span>
  } else if (stopped) {
    const file = state?.file ?? null
    const line = state?.line ?? null
    statusNode = (
      <span className="wdb-stopped">
        {t('debug.stateStopped')}
        {file !== null && line !== null ? ` @ ${file}:${line}` : ''}
      </span>
    )
  } else if (active) {
    statusNode = <span className="wdb-running">{t('debug.stateRunning')}</span>
  } else {
    statusNode = <span className="wdb-idle">{t('debug.stateIdle')}</span>
  }

  return (
    <div className={`wdb-toolbar${active ? ' wdb-active' : ''}`}>
      <div className="wdb-buttons">
        <button type="button" className="wdb-btn wdb-btn-start" disabled={active} onClick={() => invoke((s) => s.start())}>
          {t('debug.start')}
        </button>
        <button type="button" className="wdb-btn" disabled={!active || !stopped} onClick={() => invoke((s) => s.step())}>
          {t('debug.step')}
        </button>
        <button type="button" className="wdb-btn" disabled={!active || !stopped} onClick={() => invoke((s) => s.stepOver())}>
          {t('debug.stepOver')}
        </button>
        <button type="button" className="wdb-btn" disabled={!active || !stopped} onClick={() => invoke((s) => s.stepOut())}>
          {t('debug.stepOut')}
        </button>
        <button type="button" className="wdb-btn" disabled={!active} onClick={() => invoke((s) => s.resume())}>
          {t('debug.resume')}
        </button>
        <button type="button" className="wdb-btn wdb-btn-stop" disabled={!active} onClick={() => invoke((s) => s.stop())}>
          {t('debug.stop')}
        </button>
      </div>
      <span className="wdb-badge">{breakpointCount}</span>
      <input
        ref={evalInputRef}
        type="text"
        className="wdb-eval"
        placeholder={t('debug.evaluatePlaceholder')}
        disabled={!stopped}
        title={evalTitle}
        onKeyDown={(event) => {
          if (event.key === 'Enter') evaluate()
        }}
      />
      <div className="wdb-status">{statusNode}</div>
    </div>
  )
}