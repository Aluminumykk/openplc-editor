/**
 * 调试工具栏（W3，左侧栏竖排改版）渲染测试：假 session 覆盖 W1 冻结 API
 * （WebDebugSession），decorations/i18n 用真实模块（纯逻辑，jsdom 可跑）。
 *
 * 覆盖：按钮禁用矩阵（未激活+仿真在跑 / 仿真未运行 / 激活运行中 / 激活停止）、
 * 求值回车（信封，经 ƒx 弹层）、断点字形点击切换与徽标（会话清单为事实源）、
 * 当前行高亮接线、状态点 title（stopped@file:line / error）。
 */

import { act, fireEvent, render, screen } from '@testing-library/react'

import { t } from '../../i18n-web'
import { DebugToolbar } from '../toolbar'

// ---- 假 session（W1 冻结 API 的 jest mock；mock 前缀满足 hoist 规则）----

const mockStart = jest.fn()
const mockStop = jest.fn()
const mockStep = jest.fn()
const mockStepOver = jest.fn()
const mockStepOut = jest.fn()
const mockResume = jest.fn()
const mockEvaluate = jest.fn()
const mockToggleBreakpoint = jest.fn()
const mockGetBreakpoints = jest.fn()
const mockGetState = jest.fn()
const mockOnStateChange = jest.fn()
const mockIsSimRunning = jest.fn()

jest.mock('../../debug-session', () => ({
  getWebDebugSession: () => ({
    getState: mockGetState,
    start: mockStart,
    stop: mockStop,
    step: mockStep,
    stepOver: mockStepOver,
    stepOut: mockStepOut,
    resume: mockResume,
    toggleBreakpoint: mockToggleBreakpoint,
    getBreakpoints: mockGetBreakpoints,
    clearAllBreakpoints: jest.fn(),
    evaluate: mockEvaluate,
    onStateChange: mockOnStateChange,
  }),
}))

jest.mock('../../simulator-adapter', () => ({
  // 箭头函数延迟引用：mock 工厂在 import 期执行，那时 const 还没初始化（TDZ）。
  isSimScanRunning: () => mockIsSimRunning(),
}))

// ---- 假编辑器（与 W2 decorations 测试同构：结构鸭子，不 import monaco）----

interface FakeMouseDownEvent {
  target: { type: number; position: { lineNumber: number; column: number } | null } | null
}

interface FakeDecoration {
  range: { startLineNumber: number }
  options: { isWholeLine?: boolean; glyphMarginClassName?: string }
}

function createFakeEditor(authority: string, path: string) {
  const deltaCalls: Array<{ oldDecorations: string[]; newDecorations: FakeDecoration[] }> = []
  let mouseDownListener: ((event: FakeMouseDownEvent) => void) | null = null
  let decorationCounter = 0

  const editor = {
    updateOptions: () => undefined,
    onMouseDown: (listener: (event: FakeMouseDownEvent) => void) => {
      mouseDownListener = listener
      return { dispose: () => undefined }
    },
    deltaDecorations: (oldDecorations: string[], newDecorations: FakeDecoration[]) => {
      deltaCalls.push({ oldDecorations, newDecorations })
      return newDecorations.map(() => `deco-${decorationCounter++}`)
    },
    getModel: () => ({ uri: { authority, path } }),
  }

  return {
    editor,
    deltaCalls,
    fireGutterClick: (lineNumber: number) => {
      mouseDownListener?.({ target: { type: 2, position: { lineNumber, column: 1 } } })
    },
  }
}

/** ST 源码编辑器：pouUri 铸的合成 URI（authority=pou，path=/名字.st）。 */
function createStEditor(pouName: string) {
  return createFakeEditor('pou', `/${pouName}.st`)
}

function dispatchEditorEvent(editor: unknown): void {
  window.dispatchEvent(new CustomEvent('uplc-monaco-editor', { detail: editor }))
}

// ---- 状态驱动 ----

type FakeDebugState = {
  active: boolean
  stopped: boolean
  waiting?: boolean
  line: number | null
  file: string | null
  cycle: number
  error?: string
}

let stateListener: ((state: FakeDebugState) => void) | null = null

function pushState(state: FakeDebugState): void {
  act(() => {
    stateListener?.(state)
  })
}

const IDLE: FakeDebugState = { active: false, stopped: false, line: null, file: null, cycle: 0 }
const RUNNING: FakeDebugState = { active: true, stopped: false, line: null, file: null, cycle: 3 }
const STOPPED: FakeDebugState = { active: true, stopped: true, line: 12, file: 'Main', cycle: 3 }

/** 假断点清单：toggleBreakpoint 增删、getBreakpoints 返回副本（W1 语义）。 */
function createFakeBreakpointStore() {
  const store: Array<{ file: string; line: number }> = []
  return {
    store,
    toggle(line: number, file: string): boolean {
      // W1 守卫：非法行号或空文件名不记录（非 ST 编辑器点击走这里）。
      if (!Number.isInteger(line) || line < 1 || file.length === 0) {
        return store.some((entry) => entry.file === file && entry.line === line)
      }
      const index = store.findIndex((entry) => entry.file === file && entry.line === line)
      if (index >= 0) {
        store.splice(index, 1)
        return false
      }
      store.push({ file, line })
      return true
    },
    list: () => store.map((entry) => ({ ...entry })),
  }
}

/** 竖排按钮以 title 为可访问标识（图标为字形，不作文本名）。 */
function button(label: string): HTMLButtonElement {
  return screen.getByTitle(label) as HTMLButtonElement
}

/** 状态点（圆点），title 即状态全文。 */
function statusDot(): HTMLElement {
  return document.querySelector('.wdb-strip-status') as HTMLElement
}

/** 断点徽标文本：0 断点显示 '·'。 */
function badgeText(): string {
  return (document.querySelector('.wdb-strip-badge') as HTMLElement).textContent ?? ''
}

/** 打开 ƒx 求值弹层并返回输入框（需停止态，否则按钮禁用打不开）。 */
function openEvalAndGetInput(): HTMLInputElement {
  fireEvent.click(button(t('debug.evaluate')))
  return screen.getByPlaceholderText(t('debug.evaluatePlaceholder')) as HTMLInputElement
}

let breakpoints: ReturnType<typeof createFakeBreakpointStore>

beforeEach(() => {
  jest.clearAllMocks()
  stateListener = null
  breakpoints = createFakeBreakpointStore()

  mockIsSimRunning.mockReturnValue(true)
  mockGetState.mockReturnValue(IDLE)
  mockGetBreakpoints.mockImplementation(() => breakpoints.list())
  mockToggleBreakpoint.mockImplementation((line: number, file: string) => breakpoints.toggle(line, file))
  mockOnStateChange.mockImplementation((listener: (state: FakeDebugState) => void) => {
    stateListener = listener
    return () => {
      stateListener = null
    }
  })
})

describe('DebugToolbar 按钮禁用矩阵', () => {
  it('未激活 + 仿真在跑："开始"/"暂停"/"继续"可用，单步族/求值禁用', () => {
    render(<DebugToolbar />)

    expect(button(t('debug.start')).disabled).toBe(false)
    expect(button(t('debug.pause')).disabled).toBe(false)
    // ⏩ 在非调试态 = 恢复扫描循环（⏹ 暂停后用；步进中点击为幂等 no-op）。
    expect(button(t('debug.resume')).disabled).toBe(false)
    for (const label of [t('debug.step'), t('debug.stepOver'), t('debug.stepOut')]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(button(t('debug.evaluate')).disabled).toBe(true)
  })

  it('仿真未运行 + 非调试态：仅"开始"可用（点击进待命），其余全禁用', () => {
    mockIsSimRunning.mockReturnValue(false)
    render(<DebugToolbar />)

    expect(button(t('debug.start')).disabled).toBe(false)
    for (const label of [
      t('debug.pause'),
      t('debug.resume'),
      t('debug.step'),
      t('debug.stepOver'),
      t('debug.stepOut'),
    ]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(button(t('debug.evaluate')).disabled).toBe(true)
  })

  it('激活且停止 + 仿真未运行：仅"暂停"可用（会话死 ⇒ 只剩退出调试）', () => {
    mockIsSimRunning.mockReturnValue(false)
    render(<DebugToolbar />)
    pushState(STOPPED)

    expect(button(t('debug.start')).disabled).toBe(true)
    expect(button(t('debug.pause')).disabled).toBe(false)
    for (const label of [t('debug.resume'), t('debug.step'), t('debug.stepOver'), t('debug.stepOut')]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(button(t('debug.evaluate')).disabled).toBe(true)
  })

  it('激活且等待仿真（waiting）：仅"暂停"可用（取消待命）', () => {
    render(<DebugToolbar />)
    pushState({ ...STOPPED, stopped: false, waiting: true })

    expect(button(t('debug.start')).disabled).toBe(true)
    expect(button(t('debug.pause')).disabled).toBe(false)
    for (const label of [t('debug.resume'), t('debug.step'), t('debug.stepOver'), t('debug.stepOut')]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(button(t('debug.evaluate')).disabled).toBe(true)
    expect(statusDot().classList.contains('wdb-strip-status-waiting')).toBe(true)
  })

  it('激活且运行中（stopped=false）："继续"/"暂停"可用（⏹ = 打断链式执行的出口），开始/单步族/求值禁用', () => {
    render(<DebugToolbar />)
    pushState(RUNNING)

    expect(button(t('debug.start')).disabled).toBe(true)
    expect(button(t('debug.pause')).disabled).toBe(false)
    for (const label of [t('debug.step'), t('debug.stepOver'), t('debug.stepOut')]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(button(t('debug.resume')).disabled).toBe(false)
    expect(button(t('debug.evaluate')).disabled).toBe(true)
  })

  it('激活且停止：单步族/继续/求值/暂停可用，"开始"禁用', () => {
    render(<DebugToolbar />)
    pushState(STOPPED)

    expect(button(t('debug.start')).disabled).toBe(true)
    expect(button(t('debug.pause')).disabled).toBe(false)
    for (const label of [t('debug.step'), t('debug.stepOver'), t('debug.stepOut'), t('debug.resume')]) {
      expect(button(label).disabled).toBe(false)
    }
    expect(button(t('debug.evaluate')).disabled).toBe(false)
    expect(openEvalAndGetInput().disabled).toBe(false)
  })

  it('初始状态取 getState()（HMR 重挂载后会话可能仍活着）', () => {
    mockGetState.mockReturnValue({ ...RUNNING })
    render(<DebugToolbar />)

    expect(button(t('debug.start')).disabled).toBe(true)
    expect(button(t('debug.resume')).disabled).toBe(false)
    expect(button(t('debug.step')).disabled).toBe(true)
  })

  it('按钮点击转发到会话（开始/暂停/单步）', () => {
    render(<DebugToolbar />)
    fireEvent.click(button(t('debug.start')))
    fireEvent.click(button(t('debug.pause')))
    expect(mockStart).toHaveBeenCalledTimes(1)
    expect(mockStop).toHaveBeenCalledTimes(1)

    pushState(STOPPED)
    fireEvent.click(button(t('debug.step')))
    expect(mockStep).toHaveBeenCalledTimes(1)
  })
})

describe('状态点（title 携带状态全文）', () => {
  it('未激活 idle：灰点 + idle 文案 title', () => {
    render(<DebugToolbar />)
    expect(statusDot().classList.contains('wdb-strip-status-idle')).toBe(true)
    expect(statusDot().getAttribute('title')).toBe(t('debug.stateIdle'))
  })

  it('运行中：琥珀点 + running 文案', () => {
    render(<DebugToolbar />)
    pushState(RUNNING)
    expect(statusDot().classList.contains('wdb-strip-status-running')).toBe(true)
    expect(statusDot().getAttribute('title')).toBe(t('debug.stateRunning'))
  })

  it('停止：绿点 + stopped@file:line（file 为 W1 的节名）', () => {
    render(<DebugToolbar />)
    pushState(STOPPED)
    expect(statusDot().classList.contains('wdb-strip-status-stopped')).toBe(true)
    expect(statusDot().getAttribute('title')).toBe(`${t('debug.stateStopped')} @ Main:12`)
  })

  it('停止但定位不到（line=null）title 只有 stopped 文案', () => {
    render(<DebugToolbar />)
    pushState({ ...STOPPED, line: null, file: null })
    expect(statusDot().getAttribute('title')).toBe(t('debug.stateStopped'))
  })

  it('error：红点 + 错误文本 title', () => {
    render(<DebugToolbar />)
    pushState({ ...IDLE, error: 'boom' })
    expect(statusDot().classList.contains('wdb-strip-status-error')).toBe(true)
    expect(statusDot().getAttribute('title')).toBe('boom')
  })
})

describe('表达式求值（ƒx 弹层）', () => {
  it('回车求值：ok 信封的 value 写入结果行，表达式去首尾空白', async () => {
    mockEvaluate.mockResolvedValue({ ok: true, value: 'ok' })
    render(<DebugToolbar />)
    pushState(STOPPED)
    const input = openEvalAndGetInput()

    fireEvent.change(input, { target: { value: '  counter  ' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })

    expect(mockEvaluate).toHaveBeenCalledWith('counter')
    expect((document.querySelector('.wdb-eval-result') as HTMLElement).textContent).toBe('ok')
  })

  it('非字符串值 JSON 化；失败信封取 error', async () => {
    mockEvaluate.mockResolvedValueOnce({ ok: true, value: 42 })
    render(<DebugToolbar />)
    pushState(STOPPED)
    let input = openEvalAndGetInput()

    fireEvent.change(input, { target: { value: 'x' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await act(async () => {
      await Promise.resolve()
    })
    expect((document.querySelector('.wdb-eval-result') as HTMLElement).textContent).toBe('42')

    mockEvaluate.mockResolvedValueOnce({ ok: false, error: 'eval failed' })
    // 弹层仍开着，直接复用输入框。
    input = screen.getByPlaceholderText(t('debug.evaluatePlaceholder')) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'y' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await act(async () => {
      await Promise.resolve()
    })
    expect((document.querySelector('.wdb-eval-result') as HTMLElement).textContent).toBe('eval failed')
  })

  it('非停止态回车不求值', async () => {
    render(<DebugToolbar />)
    pushState(STOPPED)
    const input = openEvalAndGetInput()
    pushState(RUNNING) // 输入框随之禁用，但 keyDown 处理器仍要走 stopped 守卫

    fireEvent.change(input, { target: { value: 'x' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(mockEvaluate).not.toHaveBeenCalled()
  })
})

describe('断点与当前行接线', () => {
  it('字形边距点击：toggleBreakpoint(行, 节名) + 徽标计数 + 字形重刷', () => {
    const fake = createStEditor('Main')
    render(<DebugToolbar />)
    dispatchEditorEvent(fake.editor)

    act(() => {
      fake.fireGutterClick(5)
    })
    expect(mockToggleBreakpoint).toHaveBeenCalledWith(5, 'Main')
    expect(badgeText()).toBe('1')
    // setBreakpointGlyphs 走 deltaDecorations（断点字形，只刷本文件的行）
    expect(
      fake.deltaCalls.some((call) =>
        call.newDecorations.some((decoration) => decoration.options.glyphMarginClassName !== undefined),
      ),
    ).toBe(true)

    act(() => {
      fake.fireGutterClick(5)
    })
    expect(mockToggleBreakpoint).toHaveBeenCalledTimes(2)
    expect(badgeText()).toBe('·')
  })

  it('非 ST 编辑器（pouvars/file）点击：不记断点、徽标不动', () => {
    const fake = createFakeEditor('pouvars', '/Main.st')
    render(<DebugToolbar />)
    dispatchEditorEvent(fake.editor)

    act(() => {
      fake.fireGutterClick(3)
    })
    expect(mockToggleBreakpoint).toHaveBeenCalledWith(3, '')
    expect(badgeText()).toBe('·')
  })

  it('状态变更同步当前行高亮：stopped 给行，非 stopped 清除', () => {
    const fake = createStEditor('Main')
    render(<DebugToolbar />)
    dispatchEditorEvent(fake.editor)

    pushState(STOPPED) // line 12
    expect(
      fake.deltaCalls.some(
        (call) =>
          call.newDecorations.some(
            (decoration) => decoration.options.isWholeLine === true && decoration.range.startLineNumber === 12,
          ),
      ),
    ).toBe(true)

    fake.deltaCalls.length = 0
    pushState(RUNNING)
    expect(fake.deltaCalls.some((call) => call.newDecorations.length === 0)).toBe(true)
  })
})
