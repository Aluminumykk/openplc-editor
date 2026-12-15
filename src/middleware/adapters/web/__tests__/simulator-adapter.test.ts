/**
 * web simulator-adapter 单测：会话仿真 + 索引表 + 强置/监视协议。
 *
 * 扫描循环用 jest 假定时器驱动；会话用可控假会话（记录 force/write、
 * 可注入 step 失败、force 排队到下一 step 生效——钉死"下周期生效"语义）。
 */

import type { SimulatorPort } from '../../../shared/ports/simulator-port'
import type { CreateWasmSessionOptions, WasmSession } from '../wasm'
import { WasmSessionError } from '../wasm'
import { createWebSimulatorAdapter } from '../simulator-adapter'
import { t } from '../i18n-web'

const SOURCE = 'PROGRAM Main VAR Counter : INT; Flag : BOOL; END_VAR Counter := Counter + 1; END_PROGRAM'

interface FakeSession extends WasmSession {
  stepCount: number
  forceCalls: Array<[string, string]>
  writeCalls: Array<[string, string]>
  destroyed: boolean
  /** true 时下一次 step 直接 reject（模拟程序崩溃）。 */
  failNextStep: boolean
}

function fakeSession(initial: Record<string, string> = { COUNTER: '0', FLAG: 'false' }): FakeSession {
  const values = new Map(Object.entries(initial))
  const pendingForces = new Map<string, string>()
  const session: FakeSession = {
    isWasm: true,
    stepCount: 0,
    forceCalls: [],
    writeCalls: [],
    destroyed: false,
    failNextStep: false,
    async step() {
      if (session.failNextStep) {
        session.failNextStep = false
        throw new WasmSessionError('INT 运行时溢出', 'rpc')
      }
      session.stepCount += 1
      for (const [name, value] of pendingForces) {
        values.set(name, value)
      }
      pendingForces.clear()
      return {
        cycle: session.stepCount,
        variables: [...values.entries()].map(([name, value]) => ({ name, value })),
      }
    },
    async stepTraced() {
      return { cycle: session.stepCount, variables: [], trace: [] }
    },
    async snapshot() {
      return Object.fromEntries(values.entries())
    },
    async read(name: string) {
      return values.get(name) ?? null
    },
    async write(name: string, value: string) {
      session.writeCalls.push([name, value])
      values.set(name, value)
    },
    async force(name: string, value: string) {
      session.forceCalls.push([name, value])
      pendingForces.set(name, value)
    },
    async debugBegin() {},
    async debugStep() {
      return { cycle: 0, line: null, column: null, completed: true }
    },
    async debugStepOver() {
      return { cycle: 0, line: null, column: null, completed: true }
    },
    async debugStepOut() {
      return { cycle: 0, line: null, column: null, completed: true }
    },
    async debugContinue() {
      return { cycle: 0, line: null, column: null, completed: true }
    },
    async debugAddBreakpoint() {},
    async debugClearBreakpoints() {},
    async debugEvaluate() {
      return null
    },
    async destroy() {
      session.destroyed = true
    },
  }
  return session
}

function hexOf(bytes: number[]): string {
  return bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function makeAdapter(
  session: FakeSession,
  options: { getProjectContext?: () => { entry: string | null; cycleTimeMs: number | null } | null } = {},
): { adapter: SimulatorPort; seen: CreateWasmSessionOptions[] } {
  const seen: CreateWasmSessionOptions[] = []
  const adapter = createWebSimulatorAdapter({
    createSession: async (opts) => {
      seen.push(opts)
      return session
    },
    getProjectContext: options.getProjectContext ?? (() => ({ entry: 'Main', cycleTimeMs: 20 })),
  })
  return { adapter, seen }
}

describe('loadFirmware / stop / isRunning', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('loadFirmware：建会话（源/入口/周期）→ isRunning=true，循环驱动 step', async () => {
    const session = fakeSession()
    const { adapter, seen } = makeAdapter(session)

    const result = await adapter.loadFirmware(SOURCE)

    expect(result.success).toBe(true)
    expect(seen[0].source).toBe(SOURCE)
    expect(seen[0].entry).toBe('Main')
    expect(seen[0].cycleTimeMs).toBe(20)
    expect(adapter.isRunning()).toBe(true)

    await jest.advanceTimersByTimeAsync(60)
    expect(session.stepCount).toBeGreaterThanOrEqual(2)
  })

  it('空源文本 → 明确报错，不建会话', async () => {
    const session = fakeSession()
    const { adapter, seen } = makeAdapter(session)
    const result = await adapter.loadFirmware('   ')
    expect(result.success).toBe(false)
    expect(result.error).toBe(t('simulator.emptySource'))
    expect(seen).toHaveLength(0)
    expect(adapter.isRunning()).toBe(false)
  })

  it('stop()：停循环、销毁会话、触发 onStopped', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const stopped: number[] = []
    adapter.onStopped(() => stopped.push(1))

    await adapter.loadFirmware(SOURCE)
    const result = await adapter.stop()

    expect(result.success).toBe(true)
    expect(adapter.isRunning()).toBe(false)
    expect(session.destroyed).toBe(true)
    expect(stopped).toHaveLength(1)

    const stepsAfterStop = session.stepCount
    await jest.advanceTimersByTimeAsync(100)
    expect(session.stepCount).toBe(stepsAfterStop)
  })

  it('step 出错 → stderr 日志 + onStopped + isRunning=false（程序崩溃语义）', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const logs: Array<[string, string]> = []
    adapter.onLog((line, stream) => logs.push([line, stream]))
    const stopped: number[] = []
    adapter.onStopped(() => stopped.push(1))

    await adapter.loadFirmware(SOURCE)
    session.failNextStep = true
    await jest.advanceTimersByTimeAsync(20)

    expect(logs.some(([line, stream]) => stream === 'stderr' && line.includes('INT 运行时溢出'))).toBe(true)
    expect(stopped).toHaveLength(1)
    expect(adapter.isRunning()).toBe(false)
    expect(session.destroyed).toBe(true)
  })

  it('未运行时 isRunning=false；监视/强置接口给明确错误', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)

    expect(adapter.isRunning()).toBe(false)
    expect(await adapter.getDebugVariablesList([0])).toEqual({ success: false, error: t('simulator.notRunning') })
    expect(await adapter.setDebugVariable(0, true, '01')).toEqual({
      success: false,
      error: t('simulator.notRunning'),
    })
    await expect(adapter.getDebugMd5Hash()).rejects.toThrow(t('simulator.notRunning'))
  })
})

describe('监视协议（getDebugVariablesList / getDebugMd5Hash）', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('索引表来自快照：BOOL+INT 按请求序编码成 hex，tick 随循环增长', async () => {
    const session = fakeSession({ FLAG: 'false', COUNTER: '42' })
    const { adapter } = makeAdapter(session)

    await adapter.loadFirmware(SOURCE)
    await adapter.connectDebugger()
    await jest.advanceTimersByTimeAsync(20)

    // 快照序：FLAG(0, bool 1B) / COUNTER(1, int 2B LE)。
    const result = await adapter.getDebugVariablesList([0, 1])
    expect(result.success).toBe(true)
    expect(result.data).toBe(hexOf([0, 42, 0]))
    expect(result.lastIndex).toBe(1)
    expect(result.tick).toBeGreaterThanOrEqual(1)
  })

  it('强置后下一周期生效：force 排队 → 下一次 step 应用 → 监视值更新', async () => {
    const session = fakeSession({ FLAG: 'false' })
    const { adapter } = makeAdapter(session)

    await adapter.loadFirmware('PROGRAM Main VAR Flag : BOOL; END_VAR END_PROGRAM')
    await adapter.connectDebugger()
    await jest.advanceTimersByTimeAsync(20)

    // 强置 FLAG=TRUE（BOOL wire：0x01）。
    const setResult = await adapter.setDebugVariable(0, true, '01')
    expect(setResult.success).toBe(true)
    expect(session.forceCalls).toEqual([['FLAG', 'TRUE']])

    // 强置排队中：本周期值还是 false。
    const before = await adapter.getDebugVariablesList([0])
    expect(before.data).toBe(hexOf([0]))

    // 下一周期：强置应用，监视值翻成 1。
    await jest.advanceTimersByTimeAsync(20)
    const after = await adapter.getDebugVariablesList([0])
    expect(after.data).toBe(hexOf([1]))
  })

  it('解除强置（force=false）→ 明确报错（rbcpp 无解除接口）', async () => {
    const session = fakeSession({ FLAG: 'false' })
    const { adapter } = makeAdapter(session)
    await adapter.loadFirmware('PROGRAM Main VAR Flag : BOOL; END_VAR END_PROGRAM')
    await adapter.connectDebugger()

    expect(await adapter.setDebugVariable(0, false)).toEqual({
      success: false,
      error: t('debugger.releaseUnsupported'),
    })
  })

  it('未知索引 → unknownVariable；解码失败 → valueDecodeFailed', async () => {
    const session = fakeSession({ COUNTER: '42' })
    const { adapter } = makeAdapter(session)
    await adapter.loadFirmware('PROGRAM Main VAR Counter : INT; END_VAR END_PROGRAM')
    await adapter.connectDebugger()

    expect(await adapter.setDebugVariable(9, true, '01')).toEqual({
      success: false,
      error: t('simulator.unknownVariable', { index: 9 }),
    })
    // COUNTER 是 INT（2 字节）；给 1 字节缓冲 → 解码失败。
    const decodeFailure = await adapter.setDebugVariable(0, true, '2a')
    expect(decodeFailure.success).toBe(false)
    expect(decodeFailure.error).toBe(t('simulator.valueDecodeFailed', { index: 0, type: 'INT' }))
  })

  it('getDebugMd5Hash：稳定 FNV-1a hex（非加密指纹），同源自带同值', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)

    await adapter.loadFirmware(SOURCE)
    const first = await adapter.getDebugMd5Hash()
    const second = await adapter.getDebugMd5Hash()

    expect(first).toMatch(/^[0-9a-f]{8}$/)
    expect(first).toBe(second)
  })
})