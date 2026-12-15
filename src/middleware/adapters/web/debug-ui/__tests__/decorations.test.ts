/**
 * decorations.ts 单测（W2）：事件桥 / 断点字形 / 当前行高亮 / 样式注入。
 *
 * monaco 用最小假对象（updateOptions / onMouseDown / deltaDecorations 记录调用），
 * 不 import monaco-editor——decorations.ts 本身按结构类型鸭子判定。
 */

import { installDebugUiStyles, registerBreakpointHandler, setBreakpointGlyphs, showCurrentLine } from '../decorations'

type MouseDownEvent = {
  target: { type: number; position: { lineNumber: number; column: number } | null } | null
}

interface RecordedDecoration {
  range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }
  options: { isWholeLine?: boolean; className?: string; glyphMarginClassName?: string }
}

function createFakeEditor() {
  const updateOptionsCalls: Array<{ glyphMargin?: boolean }> = []
  const deltaDecorationsCalls: Array<{ oldDecorations: string[]; newDecorations: RecordedDecoration[] }> = []
  let mouseDownListener: ((event: MouseDownEvent) => void) | null = null
  let decorationIdCounter = 0

  const editor = {
    updateOptions: (options: { glyphMargin?: boolean }) => {
      updateOptionsCalls.push(options)
    },
    onMouseDown: (listener: (event: MouseDownEvent) => void) => {
      mouseDownListener = listener
      return { dispose: () => undefined }
    },
    deltaDecorations: (oldDecorations: string[], newDecorations: RecordedDecoration[]) => {
      deltaDecorationsCalls.push({ oldDecorations, newDecorations })
      return newDecorations.map(() => `deco-${decorationIdCounter++}`)
    },
  }

  return {
    editor,
    updateOptionsCalls,
    deltaDecorationsCalls,
    fireMouseDown: (event: MouseDownEvent) => {
      mouseDownListener?.(event)
    },
    hasMouseDownListener: () => mouseDownListener !== null,
  }
}

function dispatchEditorEvent(editor: unknown): void {
  window.dispatchEvent(new CustomEvent('uplc-monaco-editor', { detail: editor }))
}

function gutterClick(lineNumber: number): MouseDownEvent {
  return { target: { type: 2, position: { lineNumber, column: 1 } } }
}

describe('uplc-monaco-editor 事件桥', () => {
  it('编辑器实例到达：开启字形边距并挂 onMouseDown', () => {
    const fake = createFakeEditor()
    dispatchEditorEvent(fake.editor)
    expect(fake.updateOptionsCalls).toEqual([{ glyphMargin: true }])
    expect(fake.hasMouseDownListener()).toBe(true)
  })

  it('同一实例重复派发：只开启一次、只挂一次', () => {
    const fake = createFakeEditor()
    dispatchEditorEvent(fake.editor)
    dispatchEditorEvent(fake.editor)
    expect(fake.updateOptionsCalls).toEqual([{ glyphMargin: true }])
  })

  it('detail 不是编辑器对象时忽略、不抛错', () => {
    expect(() => dispatchEditorEvent(null)).not.toThrow()
    expect(() => dispatchEditorEvent(42)).not.toThrow()
    expect(() => dispatchEditorEvent({ updateOptions: null })).not.toThrow()
  })

  it('点击字形边距：回调已注册 handler(editor, lineNumber)', () => {
    const fake = createFakeEditor()
    const handler = jest.fn()
    registerBreakpointHandler(handler)
    dispatchEditorEvent(fake.editor)
    fake.fireMouseDown(gutterClick(7))
    expect(handler).toHaveBeenCalledWith(fake.editor, 7)
  })

  it('非字形边距区域 / 无 position 的点击不回调', () => {
    const fake = createFakeEditor()
    const handler = jest.fn()
    registerBreakpointHandler(handler)
    dispatchEditorEvent(fake.editor)
    // 行号区（GUTTER_LINE_NUMBERS = 3）
    fake.fireMouseDown({ target: { type: 3, position: { lineNumber: 7, column: 1 } } })
    // 字形边距但 position 为空
    fake.fireMouseDown({ target: { type: 2, position: null } })
    // target 整体缺失
    fake.fireMouseDown({ target: null })
    expect(handler).not.toHaveBeenCalled()
  })

  it('未注册 handler 时点击不抛错', () => {
    // 模块级 handler 可能来自先前用例，这里只断言安全无操作。
    const fake = createFakeEditor()
    dispatchEditorEvent(fake.editor)
    expect(() => fake.fireMouseDown(gutterClick(1))).not.toThrow()
  })
})

describe('showCurrentLine', () => {
  it('非空行号：整行装饰 uplc-debug-current-line', () => {
    const fake = createFakeEditor()
    showCurrentLine(fake.editor, 5)
    expect(fake.deltaDecorationsCalls).toHaveLength(1)
    expect(fake.deltaDecorationsCalls[0].oldDecorations).toEqual([])
    expect(fake.deltaDecorationsCalls[0].newDecorations).toEqual([
      {
        range: { startLineNumber: 5, startColumn: 1, endLineNumber: 5, endColumn: 1 },
        options: { isWholeLine: true, className: 'uplc-debug-current-line' },
      },
    ])
  })

  it('重复调用先清旧装饰', () => {
    const fake = createFakeEditor()
    showCurrentLine(fake.editor, 5)
    showCurrentLine(fake.editor, 9)
    expect(fake.deltaDecorationsCalls).toHaveLength(2)
    expect(fake.deltaDecorationsCalls[1].oldDecorations).toEqual(['deco-0'])
    expect(fake.deltaDecorationsCalls[1].newDecorations[0].range.startLineNumber).toBe(9)
  })

  it('null 清空当前行', () => {
    const fake = createFakeEditor()
    showCurrentLine(fake.editor, 5)
    showCurrentLine(fake.editor, null)
    expect(fake.deltaDecorationsCalls).toHaveLength(2)
    expect(fake.deltaDecorationsCalls[1].oldDecorations).toEqual(['deco-0'])
    expect(fake.deltaDecorationsCalls[1].newDecorations).toEqual([])
  })

  it('编辑器不支持装饰 API 时安全无操作', () => {
    expect(() => showCurrentLine({}, 5)).not.toThrow()
    expect(() => showCurrentLine(null, 5)).not.toThrow()
  })
})

describe('setBreakpointGlyphs', () => {
  it('按行号全量重刷断点字形', () => {
    const fake = createFakeEditor()
    setBreakpointGlyphs(fake.editor, [2, 5])
    expect(fake.deltaDecorationsCalls).toHaveLength(1)
    expect(fake.deltaDecorationsCalls[0].oldDecorations).toEqual([])
    expect(fake.deltaDecorationsCalls[0].newDecorations).toEqual([
      {
        range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 },
        options: { glyphMarginClassName: 'uplc-debug-breakpoint' },
      },
      {
        range: { startLineNumber: 5, startColumn: 1, endLineNumber: 5, endColumn: 1 },
        options: { glyphMarginClassName: 'uplc-debug-breakpoint' },
      },
    ])
  })

  it('重复调用先清旧', () => {
    const fake = createFakeEditor()
    setBreakpointGlyphs(fake.editor, [2])
    setBreakpointGlyphs(fake.editor, [3, 4])
    expect(fake.deltaDecorationsCalls[1].oldDecorations).toEqual(['deco-0'])
    expect(fake.deltaDecorationsCalls[1].newDecorations).toHaveLength(2)
  })

  it('空数组清空全部断点', () => {
    const fake = createFakeEditor()
    setBreakpointGlyphs(fake.editor, [2, 3])
    setBreakpointGlyphs(fake.editor, [])
    expect(fake.deltaDecorationsCalls[1].oldDecorations).toEqual(['deco-0', 'deco-1'])
    expect(fake.deltaDecorationsCalls[1].newDecorations).toEqual([])
  })

  it('当前行与断点装饰互不覆盖', () => {
    const fake = createFakeEditor()
    showCurrentLine(fake.editor, 5) // deco-0
    setBreakpointGlyphs(fake.editor, [7]) // deco-1
    showCurrentLine(fake.editor, 6) // 只清 deco-0
    expect(fake.deltaDecorationsCalls[2].oldDecorations).toEqual(['deco-0'])
    expect(fake.deltaDecorationsCalls[2].newDecorations).toHaveLength(1)
  })
})

describe('installDebugUiStyles', () => {
  it('注入一次 style，重复调用不叠加', () => {
    installDebugUiStyles()
    installDebugUiStyles()
    const styles = document.querySelectorAll('#uplc-debug-ui-styles')
    expect(styles).toHaveLength(1)
    const css = styles[0].textContent ?? ''
    expect(css).toContain('.uplc-debug-current-line')
    expect(css).toContain('.uplc-debug-breakpoint')
    expect(css).toContain('.dark .uplc-debug-current-line')
    expect(css).toContain('.dark .uplc-debug-breakpoint')
  })
})
