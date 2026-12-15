/**
 * 调试工具栏（W3）渲染测试：假 session 覆盖 W1 冻结 API（WebDebugSession），
 * decorations/i18n 用真实模块（纯逻辑，jsdom 可跑）。
 *
 * 覆盖：按钮禁用矩阵（未激活 / 激活运行中 / 激活停止）、求值回车（信封）、
 * 断点字形点击切换与徽标（会话清单为事实源）、当前行高亮接线、
 * 状态行（stopped@file:line / 红字 error）。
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

function button(label: string): HTMLButtonElement {
  return screen.getByRole('button', { name: label }) as HTMLButtonElement
}

function evalInput(): HTMLInputElement {
  return screen.getByPlaceholderText(t('debug.evaluatePlaceholder')) as HTMLInputElement
}

let breakpoints: ReturnType<typeof createFakeBreakpointStore>

beforeEach(() => {
  jest.clearAllMocks()
  stateListener = null
  breakpoints = createFakeBreakpointStore()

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
  it('未激活：仅"开始"可用，其余按钮与求值框禁用', () => {
    render(<DebugToolbar />)

    expect(button(t('debug.start')).disabled).toBe(false)
    for (const label of [t('debug.step'), t('debug.stepOver'), t('debug.stepOut'), t('debug.resume'), t('debug.stop')]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(evalInput().disabled).toBe(true)
  })

  it('激活且运行中（stopped=false）：仅"继续/停止"可用', () => {
    render(<DebugToolbar />)
    pushState(RUNNING)

    expect(button(t('debug.start')).disabled).toBe(true)
    for (const label of [t('debug.step'), t('debug.stepOver'), t('debug.stepOut')]) {
      expect(button(label).disabled).toBe(true)
    }
    expect(button(t('debug.resume')).disabled).toBe(false)
    expect(button(t('debug.stop')).disabled).toBe(false)
    expect(evalInput().disabled).toBe(true)
  })

  it('激活且停止：单步族/继续/停止/求值可用，"开始"禁用', () => {
    render(<DebugToolbar />)
    pushState(STOPPED)

    expect(button(t('debug.start')).disabled).toBe(true)
    for (const label of [t('debug.step'), t('debug.stepOver'), t('debug.stepOut'), t('debug.resume'), t('debug.stop')]) {
      expect(button(label).disabled).toBe(false)
    }
    expect(evalInput().disabled).toBe(false)
  })

  it('初始状态取 getState()（HMR 重挂载后会话可能仍活着）', () => {
    mockGetState.mockReturnValue({ ...RUNNING })
    render(<DebugToolbar />)

    expect(button(t('debug.start')).disabled).toBe(true)
    expect(button(t('debug.resume')).disabled).toBe(false)
    expect(button(t('debug.step')).disabled).toBe(true)
  })

  it('按钮点击转发到会话（开始/单步/停止）', () => {
    render(<DebugToolbar />)
    fireEvent.click(button(t('debug.start')))
    expect(mockStart).toHaveBeenCalledTimes(1)

    pushState(STOPPED)
    fireEvent.click(button(t('debug.step')))
    fireEvent.click(button(t('debug.stop')))
    expect(mockStep).toHaveBeenCalledTimes(1)
    expect(mockStop).toHaveBeenCalledTimes(1)
  })
})

describe('状态行', () => {
  it('未激活显示 idle 文案', () => {
    render(<DebugToolbar />)
    expect(screen.getByText(t('debug.stateIdle'))).toBeTruthy()
  })

  it('运行中显示 running 文案', () => {
    render(<DebugToolbar />)
    pushState(RUNNING)
    expect(screen.getByText(t('debug.stateRunning'))).toBeTruthy()
  })

  it('停止显示 stopped@file:line（file 为 W1 的节名）', () => {
    render(<DebugToolbar />)
    pushState(STOPPED)
    expect(screen.getByText(`${t('debug.stateStopped')} @ Main:12`)).toBeTruthy()
  })

  it('停止但定位不到（line=null）只显示 stopped 文案', () => {
    render(<DebugToolbar />)
    pushState({ ...STOPPED, line: null, file: null })
    expect(screen.getByText(t('debug.stateStopped'))).toBeTruthy()
  })

  it('error 显示红字（wdb-error）', () => {
    render(<DebugToolbar />)
    pushState({ ...IDLE, error: 'boom' })
    const node = screen.getByText('boom')
    expect(node.classList.contains('wdb-error')).toBe(true)
  })
})

describe('表达式求值', () => {
  it('回车求值：ok 信封的 value 写入 title，表达式去首尾空白', async () => {
    mockEvaluate.mockResolvedValue({ ok: true, value: 'ok' })
    render(<DebugToolbar />)
    pushState(STOPPED)

    fireEvent.change(evalInput(), { target: { value: '  counter  ' } })
    await act(async () => {
      fireEvent.keyDown(evalInput(), { key: 'Enter' })
    })

    expect(mockEvaluate).toHaveBeenCalledWith('counter')
    expect(evalInput().title).toBe('ok')
  })

  it('非字符串值 JSON 化；失败信封取 error', async () => {
    mockEvaluate.mockResolvedValueOnce({ ok: true, value: 42 })
    render(<DebugToolbar />)
    pushState(STOPPED)

    fireEvent.change(evalInput(), { target: { value: 'x' } })
    fireEvent.keyDown(evalInput(), { key: 'Enter' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(evalInput().title).toBe('42')

    mockEvaluate.mockResolvedValueOnce({ ok: false, error: 'eval failed' })
    fireEvent.change(evalInput(), { target: { value: 'y' } })
    fireEvent.keyDown(evalInput(), { key: 'Enter' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(evalInput().title).toBe('eval failed')
  })

  it('非停止态回车不求值', () => {
    render(<DebugToolbar />)
    pushState(RUNNING)
    fireEvent.keyDown(evalInput(), { key: 'Enter' })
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
    expect(screen.getByText('1')).toBeTruthy()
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
    expect(screen.getByText('0')).toBeTruthy()
  })

  it('非 ST 编辑器（pouvars/file）点击：不记断点、徽标不动', () => {
    const fake = createFakeEditor('pouvars', '/Main.st')
    render(<DebugToolbar />)
    dispatchEditorEvent(fake.editor)

    act(() => {
      fake.fireGutterClick(3)
    })
    expect(mockToggleBreakpoint).toHaveBeenCalledWith(3, '')
    expect(screen.getByText('0')).toBeTruthy()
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