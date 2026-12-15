/**
 * Web 调试 UI —— Monaco 断点与当前行装饰桥（W2）。
 *
 * 契约（与 UE 侧 UPLCDebugPanel 的语句级调试对齐）：
 * - 编辑器创建路径（frontend .../editor/monaco/index.tsx 的 handleEditorDidMount）
 *   广播 `uplc-monaco-editor` CustomEvent，detail 为 monaco 编辑器实例。
 *   本模块在浏览器环境下导入即监听该事件，对每个新实例：
 *   1) 打开字形边距 updateOptions({ glyphMargin: true })（断点圆点的载体）；
 *   2) 挂 onMouseDown——点击落在字形边距（MouseTargetType.GUTTER_GLYPH_MARGIN）
 *      且 position 有值时，以 (编辑器实例, 行号) 回调 registerBreakpointHandler
 *      注册的处理器（点击时才读取，注册顺序与挂载顺序解耦）。
 * - showCurrentLine / setBreakpointGlyphs 走 deltaDecorations 全量重刷：
 *   重复调用先清旧装饰，不叠加；当前行与断点各自独立追踪，互不覆盖。
 * - installDebugUiStyles 注入一次 <style>（建议在调试 UI 挂载入口调用，见函数注释）。
 *
 * 不 import monaco-editor：编辑器与鼠标事件按结构类型鸭子判定，
 * 中间件层对前端包零依赖，测试用最小假对象即可。
 */

/** monaco IEditorMouseEvent.target 的结构子集（monaco-editor 0.54）。 */
interface DebugMouseTarget {
  /** MouseTargetType 枚举值；2 = GUTTER_GLYPH_MARGIN。 */
  type: number
  position: { lineNumber: number; column: number } | null
}

interface DebugEditorMouseDownEvent {
  target: DebugMouseTarget | null
}

/** monaco IStandaloneCodeEditor 中本模块用到的结构子集。 */
interface DebugEditorLike {
  updateOptions(options: { glyphMargin: boolean }): void
  onMouseDown(listener: (event: DebugEditorMouseDownEvent) => void): { dispose(): void }
  deltaDecorations(oldDecorations: string[], newDecorations: DebugDecoration[]): string[]
}

interface DebugDecoration {
  range: {
    startLineNumber: number
    startColumn: number
    endLineNumber: number
    endColumn: number
  }
  options: {
    isWholeLine?: boolean
    className?: string
    glyphMarginClassName?: string
  }
}

/** monaco MouseTargetType.GUTTER_GLYPH_MARGIN 的字面值（monaco-editor 0.54 monaco.d.ts）。 */
const GUTTER_GLYPH_MARGIN_TARGET = 2

const CURRENT_LINE_CLASS = 'uplc-debug-current-line'
const BREAKPOINT_GLYPH_CLASS = 'uplc-debug-breakpoint'

const EDITOR_EVENT_NAME = 'uplc-monaco-editor'

type BreakpointHandler = (editor: unknown, line: number) => void

let breakpointHandler: BreakpointHandler | null = null

/** 注册断点切换处理器；重复注册以最后一次为准。 */
export function registerBreakpointHandler(handler: BreakpointHandler): void {
  breakpointHandler = handler
}

function asDebugEditor(value: unknown): DebugEditorLike | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as Partial<DebugEditorLike>
  if (typeof candidate.updateOptions !== 'function') return null
  if (typeof candidate.onMouseDown !== 'function') return null
  if (typeof candidate.deltaDecorations !== 'function') return null
  return value as DebugEditorLike
}

interface DecorationIds {
  currentLine: string[]
  breakpoints: string[]
}

/** 每编辑器一套装饰 ID 追踪：当前行与断点各自独立全量重刷，互不覆盖。 */
const decorationIds = new WeakMap<object, DecorationIds>()

function getDecorationIds(editor: DebugEditorLike): DecorationIds {
  let ids = decorationIds.get(editor)
  if (!ids) {
    ids = { currentLine: [], breakpoints: [] }
    decorationIds.set(editor, ids)
  }
  return ids
}

/** 当前执行行高亮：line 非空给该行加整行 className，null 清空。重复调用先清旧。 */
export function showCurrentLine(editor: unknown, line: number | null): void {
  const ed = asDebugEditor(editor)
  if (!ed) return
  const ids = getDecorationIds(ed)
  const newDecorations: DebugDecoration[] =
    line === null
      ? []
      : [
          {
            range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
            options: { isWholeLine: true, className: CURRENT_LINE_CLASS },
          },
        ]
  ids.currentLine = ed.deltaDecorations(ids.currentLine, newDecorations)
}

/** 断点圆点：按行号全量重刷字形边距装饰。传空数组清空全部断点。 */
export function setBreakpointGlyphs(editor: unknown, lines: number[]): void {
  const ed = asDebugEditor(editor)
  if (!ed) return
  const ids = getDecorationIds(ed)
  const newDecorations: DebugDecoration[] = lines.map((line) => ({
    range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
    options: { glyphMarginClassName: BREAKPOINT_GLYPH_CLASS },
  }))
  ids.breakpoints = ed.deltaDecorations(ids.breakpoints, newDecorations)
}

/** 已挂过桥的编辑器实例（防止重复 updateOptions / 重复挂 onMouseDown）。 */
const attachedEditors = new WeakSet<object>()

function attachToEditor(editor: unknown): void {
  if (editor === null || typeof editor !== 'object') return
  if (attachedEditors.has(editor)) return
  const ed = asDebugEditor(editor)
  if (!ed) return
  attachedEditors.add(editor)
  // 打开字形边距（断点圆点的载体）。首次见到实例即开启；不读取当前选项，
  // 避免依赖 monaco 的 EditorOption 枚举值——同值重复开启无副作用。
  ed.updateOptions({ glyphMargin: true })
  ed.onMouseDown((event) => {
    const target = event?.target ?? null
    if (target === null || target.type !== GUTTER_GLYPH_MARGIN_TARGET) return
    const position = target.position
    if (position === null) return
    // 点击时才读取处理器：注册顺序与编辑器挂载顺序解耦。
    const handler = breakpointHandler
    if (handler === null) return
    handler(editor, position.lineNumber)
  })
}

// 导入即监听（浏览器环境）：只要 import 本模块，编辑器创建路径广播的
// uplc-monaco-editor 事件就会被接管，无需调用方额外接线。
if (typeof window !== 'undefined') {
  window.addEventListener(EDITOR_EVENT_NAME, (event) => {
    attachToEditor((event as CustomEvent).detail)
  })
}

/**
 * 调试 UI 样式。运行时注入的是下面这份字符串；debug-ui.css 是同内容的
 * 可读镜像（供人读与后续直接引入），改样式时两处一起改。
 */
const DEBUG_UI_CSS = `
/* 当前执行行：整行浅蓝背景（浅色主题） */
.uplc-debug-current-line {
  background: rgba(59, 130, 246, 0.16) !important;
}
/* 当前执行行：深色主题加深一档，保证可读 */
.dark .uplc-debug-current-line {
  background: rgba(59, 130, 246, 0.3) !important;
}
/* 断点：字形边距中的红点（浅色主题） */
.uplc-debug-breakpoint {
  background-image: radial-gradient(circle 5px at 50% 50%, #ef4444 96%, transparent 100%) !important;
  cursor: pointer;
}
/* 断点：深色主题用亮一档的红 */
.dark .uplc-debug-breakpoint {
  background-image: radial-gradient(circle 5px at 50% 50%, #f87171 96%, transparent 100%) !important;
}
`

const STYLE_ELEMENT_ID = 'uplc-debug-ui-styles'
let debugUiStylesInjected = false

/**
 * 注入调试 UI 样式（幂等，只注入一次）。
 * 建议调用点：W3 的 mount.ts（调试 UI 挂载入口）开头，或应用启动处。
 */
export function installDebugUiStyles(): void {
  if (debugUiStylesInjected) return
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ELEMENT_ID) !== null) {
    debugUiStylesInjected = true
    return
  }
  const style = document.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = DEBUG_UI_CSS
  document.head.appendChild(style)
  debugUiStylesInjected = true
}
