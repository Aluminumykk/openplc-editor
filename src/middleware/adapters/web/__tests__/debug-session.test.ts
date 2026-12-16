/**
 * debug-session 单测（工位 W1，共用会话架构版）。
 *
 * 假仿真句柄（SimSessionAccess）+ 假会话注入。覆盖：开始需仿真在跑 /
 * 暂停+debugBegin / 单步推进 / 步过 / 步出 / completed 链式跨周期（断点间
 * 续跑、⏹ epoch 打断、当前文件无可生效断点才退出调试态）/ ⏹ 只暂停不销毁 /
 * 会话死清理 / 断点（无会话记录 + start 补同步、当前文件生效、跨文件只记录、
 * 停点文件变化重同步）/ 行映射与坐标换算（手写源 + 真实转译器输出）/
 * evaluate / stop / 订阅退订。
 */

import type { PLCProjectData } from '../../../shared/ports/types'
import { createWebDebugSession, getWebDebugSession } from '../debug-session'
import type { SimSessionAccess, StatementDebugState, WebDebugSession } from '../debug-session'
import { resolveProjectContext } from '../plc-project-context'
import type { ProjectSessionContext } from '../plc-project-context'
import type { DebugStepResult, WasmSession } from '../wasm'
import { WasmSessionError } from '../wasm'

// ---------------------------------------------------------------------------
// 假会话
// ---------------------------------------------------------------------------

interface FakeSession {
  session: WasmSession
  /** 调用日志（断言顺序/序列）。 */
  calls: string[]
  /** debugAddBreakpoint 收到的拼接源行号。 */
  added: number[]
  queue(result: DebugStepResult): void
  /** 下一个步进类调用（step/stepOver/stepOut/continue）抛此错误。 */
  failNextStep(error: Error): void
  /** debugBegin 抛此错误。 */
  failBegin(error: Error): void
  /** 下一个步进类调用挂起，直到返回的 resolve 被调用（链式中断测试用）。 */
  deferNextStep(): { resolve: (result: DebugStepResult) => void }
  setEvaluate(value: unknown): void
  failEvaluate(error: Error): void
  isDestroyed(): boolean
}

function createFakeSession(): FakeSession {
  const calls: string[] = []
  const added: number[] = []
  const stepQueue: DebugStepResult[] = []
  let nextStepError: Error | null = null
  let beginError: Error | null = null
  let evaluateValue: unknown = null
  let nextEvaluateError: Error | null = null
  let destroyed = false
  let deferred: { resolve: (result: DebugStepResult) => void } | null = null

  const takeStep = (): DebugStepResult | Promise<DebugStepResult> => {
    if (nextStepError !== null) {
      const error = nextStepError
      nextStepError = null
      throw error
    }
    const queued = stepQueue.shift()
    if (queued !== undefined) {
      return queued
    }
    if (deferred !== null) {
      const pending = deferred
      deferred = null
      return new Promise<DebugStepResult>((resolve) => {
        pending.resolve = resolve
      })
    }
    return { cycle: 0, line: null, column: null, completed: false }
  }

  const session: WasmSession = {
    isWasm: true,
    async step() {
      throw new Error('step 不应被调试会话调用')
    },
    async stepTraced() {
      throw new Error('stepTraced 不应被调试会话调用')
    },
    async snapshot() {
      throw new Error('snapshot 不应被调试会话调用')
    },
    async read() {
      throw new Error('read 不应被调试会话调用')
    },
    async write() {
      throw new Error('write 不应被调试会话调用')
    },
    async force() {
      throw new Error('force 不应被调试会话调用')
    },
    async debugBegin() {
      calls.push('debugBegin')
      if (beginError !== null) {
        const error = beginError
        beginError = null
        throw error
      }
    },
    async debugStep() {
      calls.push('debugStep')
      return takeStep()
    },
    async debugStepOver() {
      calls.push('debugStepOver')
      return takeStep()
    },
    async debugStepOut() {
      calls.push('debugStepOut')
      return takeStep()
    },
    async debugContinue() {
      calls.push('debugContinue')
      return takeStep()
    },
    async debugAddBreakpoint(line: number) {
      calls.push(`debugAddBreakpoint:${line}`)
      added.push(line)
    },
    async debugClearBreakpoints() {
      calls.push('debugClearBreakpoints')
    },
    async debugEvaluate() {
      calls.push('debugEvaluate')
      if (nextEvaluateError !== null) {
        const error = nextEvaluateError
        nextEvaluateError = null
        throw error
      }
      return evaluateValue
    },
    async destroy() {
      calls.push('destroy')
      destroyed = true
    },
  }

  return {
    session,
    calls,
    added,
    queue: (result) => stepQueue.push(result),
    deferNextStep: () => {
      const gate: { resolve: (result: DebugStepResult) => void } = { resolve: () => undefined }
      deferred = gate
      // takeStep 里 new Promise 的 executor 同步执行，返回前 resolve 已就位。
      return gate
    },
    failNextStep: (error) => {
      nextStepError = error
    },
    failBegin: (error) => {
      beginError = error
    },
    setEvaluate: (value) => {
      evaluateValue = value
    },
    failEvaluate: (error) => {
      nextEvaluateError = error
    },
    isDestroyed: () => destroyed,
  }
}

// ---------------------------------------------------------------------------
// 假仿真句柄
// ---------------------------------------------------------------------------

interface FakeSim {
  running: boolean
  session: WasmSession | null
  pauseCount: number
  resumeCount: number
}

function createFakeSim(session: WasmSession | null): { sim: FakeSim; access: SimSessionAccess } {
  const sim: FakeSim = { running: session !== null, session, pauseCount: 0, resumeCount: 0 }
  const access: SimSessionAccess = {
    isScanRunning: () => sim.running && sim.session !== null,
    pauseScan: async () => {
      if (!(sim.running && sim.session !== null)) {
        return false
      }
      sim.pauseCount += 1
      return true
    },
    resumeScan: async () => {
      if (sim.session === null) {
        return false
      }
      sim.resumeCount += 1
      return true
    },
    getActiveSession: () => sim.session,
  }
  return { sim, access }
}

// ---------------------------------------------------------------------------
// 工程上下文夹具
// ---------------------------------------------------------------------------

/**
 * 手写拼接源（与转译器输出同构），POU 带 VAR 块（编辑器模型只含 body，
 * PROGRAM 头/VAR 块不在编辑器里）：
 *
 *   1 TYPE / 2 成员 / 3 END_TYPE / 4 空行（分隔，归 Types 节）
 *   5 PROGRAM Helper / 6-8 VAR 块 / 9 空行 / 10 H := 1; / 11 END_PROGRAM / 12 空行
 *   13 PROGRAM Main / 14-17 VAR 块 / 18 空行 / 19 X := X + 1; / 20 Y := 2; / 21 END_PROGRAM / 22 空行
 *   23 CONFIGURATION Config0 / 24 END_CONFIGURATION
 *
 * 节与 bodyOffset：Types(1-4, bodyOffset 1)、Helper(5-12, END_VAR@8 → body@10,
 * bodyOffset 5)、Main(13-22, END_VAR@17 → body@19, bodyOffset 6)、
 * Configuration(23-24, 空 body → null)。
 */
const SOURCE = [
  'TYPE',
  '  T : INT;',
  'END_TYPE',
  '',
  'PROGRAM Helper',
  '  VAR',
  '    H : INT;',
  '  END_VAR',
  '',
  '  H := 1;',
  'END_PROGRAM',
  '',
  'PROGRAM Main',
  '  VAR',
  '    X : INT;',
  '    Y : INT;',
  '  END_VAR',
  '',
  '  X := X + 1;',
  '  Y := 2;',
  'END_PROGRAM',
  '',
  'CONFIGURATION Config0',
  'END_CONFIGURATION',
].join('\n')

function contextFixture(overrides: Partial<ProjectSessionContext> = {}): ProjectSessionContext {
  return {
    source: SOURCE,
    errors: [],
    entry: 'Main',
    cycleTimeMs: 20,
    instanceName: 'MainInstance',
    ...overrides,
  }
}

interface Harness {
  session: WebDebugSession
  fake: FakeSession
  sim: FakeSim
}

function createHarness(context: ProjectSessionContext | null = contextFixture()): Harness {
  const fake = createFakeSession()
  const { sim, access } = createFakeSim(fake.session)
  const session = createWebDebugSession({
    resolveContext: () => context,
    sim: access,
  })
  return { session, fake, sim }
}

/** 冲刷 fire-and-forget 的断点同步（宏任务排干全部微任务）。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

describe('start', () => {
  it('仿真未运行：进入待命态（不 reject），仿真启动即零自由周期接管', async () => {
    const { session, sim } = createHarness()
    sim.running = false
    await session.start()
    // 待命：调试已启用，等仿真。
    expect(session.getState()).toMatchObject({ active: true, waiting: true, stopped: false })
    expect(sim.pauseCount).toBe(0)

    // 仿真启动（广播事件）→ 同步暂停 + debugBegin + 停在扫描入口。
    sim.running = true
    window.dispatchEvent(new CustomEvent('uplc-sim-started'))
    await flush()
    expect(sim.pauseCount).toBe(1)
    expect(session.getState()).toEqual({ active: true, stopped: true, line: null, file: 'Main', cycle: 0 })
  })

  it('待命中途 ⏹：取消待命；之后的仿真启动不再接管', async () => {
    const { session, sim } = createHarness()
    sim.running = false
    await session.start()
    expect(session.getState().waiting).toBe(true)

    await session.stop()
    expect(session.getState()).toMatchObject({ active: false })

    sim.running = true
    window.dispatchEvent(new CustomEvent('uplc-sim-started'))
    await flush()
    expect(sim.pauseCount).toBe(0)
    expect(session.getState().active).toBe(false)
  })

  it('附着调试中仿真停止：自动退出调试（只剩重开），待命态不受影响', async () => {
    const { session, sim } = createHarness()
    await session.start()
    expect(session.getState().active).toBe(true)

    // 仿真停止（红方块/崩溃）= 会话死。
    sim.running = false
    sim.session = null
    window.dispatchEvent(new CustomEvent('uplc-sim-stopped'))
    expect(session.getState()).toMatchObject({ active: false, error: '仿真已停止，调试已退出' })
  })

  it('附着调试中仿真被重启：旧会话已销毁，自动退出调试', async () => {
    const { session, sim } = createHarness()
    await session.start()
    expect(session.getState().active).toBe(true)

    // Play 重按：loadFirmware 换新会话前先发 started 事件。
    window.dispatchEvent(new CustomEvent('uplc-sim-started'))
    expect(session.getState()).toMatchObject({ active: false, error: '仿真已重启，调试已退出' })
    expect(sim.pauseCount).toBe(1)
  })

  it('待命态步进/继续：无会话可驱动，原样返回保持待命', async () => {
    const { session, fake, sim } = createHarness()
    sim.running = false
    await session.start()
    fake.calls.length = 0

    const stepped = await session.step()
    expect(stepped.waiting).toBe(true)
    const resumed = await session.resume()
    expect(resumed.waiting).toBe(true)
    expect(fake.calls).toEqual([])
  })

  it('暂停扫描循环 + 同一会话 debugBegin + 进入调试态', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    expect(sim.pauseCount).toBe(1)
    expect(fake.calls).toContain('debugBegin')
    expect(session.getState()).toEqual({ active: true, stopped: true, line: null, file: 'Main', cycle: 0 })
  })

  it('debugBegin 失败：reject，会话不销毁（归仿真器所有）', async () => {
    const fake = createFakeSession()
    fake.failBegin(new WasmSessionError('no PROGRAM POU found', 'rpc'))
    const { sim, access } = createFakeSim(fake.session)
    const session = createWebDebugSession({
      resolveContext: () => contextFixture(),
      sim: access,
    })
    await expect(session.start()).rejects.toThrow('no PROGRAM POU found')
    expect(fake.isDestroyed()).toBe(false)
    expect(session.getState()).toMatchObject({ active: false, error: 'no PROGRAM POU found' })
  })

  it('无工程上下文：行映射降级（file null），调试仍可进入', async () => {
    const { session } = createHarness(null)
    await session.start()
    expect(session.getState()).toMatchObject({ active: true, stopped: true, file: null })
  })

  it('入口为 null 时 state.file 为 null（rbcpp 自取第一个 PROGRAM，无法定位节）', async () => {
    const { session } = createHarness(contextFixture({ entry: null }))
    await session.start()
    expect(session.getState().file).toBeNull()
  })

  it('入口不在节映射里 → file null', async () => {
    const { session } = createHarness(contextFixture({ entry: 'Ghost' }))
    await session.start()
    expect(session.getState().file).toBeNull()
  })

  it('重复 start 拒绝', async () => {
    const { session } = createHarness()
    await session.start()
    await expect(session.start()).rejects.toThrow('调试会话已在运行')
  })

  it('并发 start 拒绝', async () => {
    const { session } = createHarness()
    const first = session.start()
    await expect(session.start()).rejects.toThrow('正在启动')
    await first
  })
})

// ---------------------------------------------------------------------------
// 步进（state.line 为编辑器坐标；completed 链式跨周期直到断点停住/⏹/会话死）
// ---------------------------------------------------------------------------

describe('步进', () => {
  it('单步推进：拼接 19 行（Main body 首行）→ 编辑器 1 行', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.queue({ cycle: 1, line: 19, column: 3, completed: false })
    const state = await session.step()
    expect(state).toEqual({ active: true, stopped: true, line: 1, file: 'Main', cycle: 1 })
  })

  it('步过调 debugStepOver：拼接 10 行（Helper body 首行）→ 编辑器 1 行', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.queue({ cycle: 2, line: 10, column: 1, completed: false })
    const state = await session.stepOver()
    expect(fake.calls).toContain('debugStepOver')
    expect(state).toMatchObject({ stopped: true, line: 1, file: 'Helper', cycle: 2 })
  })

  it('步出调 debugStepOut：拼接 20 行（Main body 第 2 行）→ 编辑器 2 行', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.queue({ cycle: 3, line: 20, column: 1, completed: false })
    const state = await session.stepOut()
    expect(fake.calls).toContain('debugStepOut')
    expect(state).toMatchObject({ stopped: true, line: 2, file: 'Main', cycle: 3 })
  })

  it('继续到 completed：自动恢复扫描循环并退出调试态', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    fake.queue({ cycle: 4, line: null, column: null, completed: true })
    const state = await session.resume()
    expect(fake.calls).toContain('debugContinue')
    expect(sim.resumeCount).toBe(1)
    expect(state).toEqual({ active: false, stopped: false, line: null, file: null, cycle: 4 })
  })

  it('继续停在断点：stopped=true，不恢复扫描', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    fake.queue({ cycle: 5, line: 19, column: 3, completed: false })
    const state = await session.resume()
    expect(sim.resumeCount).toBe(0)
    expect(state).toMatchObject({ stopped: true, line: 1, file: 'Main', cycle: 5 })
  })

  it('⏩ 断点间链式跨周期：completed 后续跑下一周期直到断点停住', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    // 当前文件有断点 → resume 的 completed 必须链下去。
    session.toggleBreakpoint(1, 'Main')
    // 第一周期跑完（completed），第二周期停在断点（拼接 19 行 = Main body 首行）。
    fake.queue({ cycle: 6, line: null, column: null, completed: true })
    fake.queue({ cycle: 7, line: 19, column: 3, completed: false })

    const state = await session.resume()

    expect(fake.calls.filter((call) => call === 'debugContinue')).toHaveLength(2)
    expect(sim.resumeCount).toBe(0)
    expect(state).toMatchObject({ active: true, stopped: true, line: 1, file: 'Main', cycle: 7 })
  })

  it('⏩ 链式中被 ⏹ 打断：epoch 中止，退出调试态，不再下发步进', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    session.toggleBreakpoint(1, 'Main')
    // 第一周期 completed；第二周期的 continue 挂起，期间用户按 ⏹。
    fake.queue({ cycle: 8, line: null, column: null, completed: true })
    const gate = fake.deferNextStep()

    const pending = session.resume()
    // 等链式循环发出第二次 continue（挂起中）。
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.calls.filter((call) => call === 'debugContinue')).toHaveLength(2)

    await session.stop()
    gate.resolve({ cycle: 9, line: 19, column: 3, completed: false })
    const state = await pending

    expect(state.active).toBe(false)
    expect(sim.resumeCount).toBe(0)
    // ⏹ 之后再无步进调用。
    expect(fake.calls.filter((call) => call === 'debugContinue')).toHaveLength(2)
  })

  it('⏩ 链式中仿真被停（会话死）：链中止，清调试态报 error', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    session.toggleBreakpoint(1, 'Main')
    fake.queue({ cycle: 10, line: null, column: null, completed: true })
    const gate = fake.deferNextStep()

    const pending = session.resume()
    await new Promise((resolve) => setTimeout(resolve, 0))
    sim.session = null
    gate.resolve({ cycle: 11, line: 19, column: 3, completed: false })
    const state = await pending

    expect(state.active).toBe(false)
  })

  it('单步跨周期：completed 后链一步，停在下周期首语句', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.queue({ cycle: 12, line: null, column: null, completed: true })
    fake.queue({ cycle: 13, line: 19, column: 3, completed: false })

    const state = await session.step()

    expect(fake.calls.filter((call) => call === 'debugStep')).toHaveLength(2)
    expect(state).toMatchObject({ active: true, stopped: true, line: 1, file: 'Main', cycle: 13 })
  })

  it('顶层步出跨周期：跑满本周期后链单步，落在下周期首语句（不空转）', async () => {
    const { session, fake } = createHarness()
    await session.start()
    // Out 在顶层永远跑满周期（completed）；链式应降级为 step 一步停住。
    fake.queue({ cycle: 20, line: null, column: null, completed: true })
    fake.queue({ cycle: 21, line: 19, column: 3, completed: false })

    const state = await session.stepOut()

    expect(fake.calls.filter((call) => call === 'debugStepOut')).toHaveLength(1)
    expect(fake.calls.filter((call) => call === 'debugStep')).toHaveLength(1)
    expect(state).toMatchObject({ active: true, stopped: true, line: 1, file: 'Main', cycle: 21 })
  })

  it('completed 退出后再步进：非调试态 no-op（不驱动会话）', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.queue({ cycle: 6, line: null, column: null, completed: true })
    await session.resume()
    fake.calls.length = 0
    const state = await session.step()
    expect(state).toMatchObject({ active: false })
    expect(fake.calls).not.toContain('debugStep')
  })

  it('未启动时步进：原样返回当前状态', async () => {
    const { session } = createHarness()
    const state = await session.step()
    expect(state).toMatchObject({ active: false, stopped: false })
  })

  it('停点行越界：file/line 置 null', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.queue({ cycle: 8, line: 999, column: null, completed: false })
    const state = await session.step()
    expect(state).toEqual({ active: true, stopped: true, line: null, file: null, cycle: 8 })
  })

  it('调试中仿真被停（会话消失）：会话死清理', async () => {
    const { session, sim } = createHarness()
    await session.start()
    sim.session = null
    const state = await session.step()
    expect(state).toMatchObject({ active: false, stopped: false, error: '仿真会话已不存在' })
  })
})

// ---------------------------------------------------------------------------
// 断点（对外编辑器坐标；下发换算成拼接源行号）
// ---------------------------------------------------------------------------

describe('断点', () => {
  it('toggle 增/删并返回新状态；下发的是换算后的拼接源行（编辑器 1 行 → 拼接 19 行）', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.calls.length = 0

    expect(session.toggleBreakpoint(1, 'Main')).toBe(true)
    await flush()
    expect(fake.added).toEqual([19])
    expect(fake.calls).toEqual(['debugClearBreakpoints', 'debugAddBreakpoint:19'])

    expect(session.toggleBreakpoint(1, 'Main')).toBe(false)
    await flush()
    expect(fake.calls.slice(-1)).toEqual(['debugClearBreakpoints'])
    expect(session.getBreakpoints()).toEqual([])
  })

  it('getBreakpoints 返回编辑器坐标', async () => {
    const { session } = createHarness()
    await session.start()
    session.toggleBreakpoint(2, 'Main')
    expect(session.getBreakpoints()).toEqual([{ file: 'Main', line: 2 }])
  })

  it('无会话时断点只记录，start（会话建立）后补同步', async () => {
    const fake = createFakeSession()
    const { sim, access } = createFakeSim(null)
    const session = createWebDebugSession({
      resolveContext: () => contextFixture(),
      sim: access,
    })
    expect(session.toggleBreakpoint(1, 'Main')).toBe(true)
    await flush()
    expect(fake.added).toEqual([])

    // 仿真起来（会话建立）→ start 补同步。
    sim.session = fake.session
    sim.running = true
    await session.start()
    expect(fake.added).toEqual([19])
  })

  it('跨文件断点同样下发（全文件同步）：Helper 断点换算拼接 10 行', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.calls.length = 0

    expect(session.toggleBreakpoint(1, 'Helper')).toBe(true)
    await flush()
    expect(fake.added).toEqual([10])
    expect(session.getBreakpoints()).toEqual([{ file: 'Helper', line: 1 }])
  })

  it('跨文件断点同样拦住链式 continue：completed 后续跑直到断点停住', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    // 断点在 Helper（非入口文件）——全文件下发后同样生效。
    session.toggleBreakpoint(1, 'Helper')
    fake.queue({ cycle: 15, line: null, column: null, completed: true })
    fake.queue({ cycle: 16, line: 10, column: 1, completed: false })

    const state = await session.resume()

    expect(fake.calls.filter((call) => call === 'debugContinue')).toHaveLength(2)
    expect(sim.resumeCount).toBe(0)
    expect(state).toMatchObject({ active: true, stopped: true, line: 1, file: 'Helper', cycle: 16 })
  })

  it('非法入参不入清单', () => {
    const { session } = createHarness()
    expect(session.toggleBreakpoint(0, 'Main')).toBe(false)
    expect(session.toggleBreakpoint(1.5, 'Main')).toBe(false)
    expect(session.toggleBreakpoint(2, '')).toBe(false)
    expect(session.getBreakpoints()).toEqual([])
  })

  it('clearAllBreakpoints：清清单并清会话断点', async () => {
    const { session, fake } = createHarness()
    await session.start()
    session.toggleBreakpoint(1, 'Main')
    await flush()
    await session.clearAllBreakpoints()
    expect(session.getBreakpoints()).toEqual([])
    expect(fake.calls[fake.calls.length - 1]).toBe('debugClearBreakpoints')
  })

  it('断点跨 stop/start 保留：start 时重同步', async () => {
    const { session, fake } = createHarness()
    session.toggleBreakpoint(1, 'Main')
    await session.start()
    expect(fake.added).toEqual([19])
    await session.stop()
    await session.start()
    expect(fake.added).toEqual([19, 19])
  })
})

// ---------------------------------------------------------------------------
// 坐标换算（编辑器 ↔ 会话/拼接源）
// ---------------------------------------------------------------------------

describe('坐标换算', () => {
  it('正反换算：Main body（拼接 19-20）↔ 编辑器 1-2；Helper body（拼接 10）↔ 编辑器 1', async () => {
    const { session } = createHarness()
    await session.start()
    expect(session.editorLineToSessionLine('Main', 1)).toBe(19)
    expect(session.editorLineToSessionLine('Main', 2)).toBe(20)
    expect(session.editorLineToSessionLine('Helper', 1)).toBe(10)
    expect(session.sessionLineToEditorLine('Main', 19)).toBe(1)
    expect(session.sessionLineToEditorLine('Main', 20)).toBe(2)
    expect(session.sessionLineToEditorLine('Helper', 10)).toBe(1)
  })

  it('签名/VAR 区与节外行号 → null', async () => {
    const { session } = createHarness()
    await session.start()
    // Main 节 13-22：13=PROGRAM 头、17=END_VAR、18=空行，都在 body 之前。
    expect(session.sessionLineToEditorLine('Main', 13)).toBeNull()
    expect(session.sessionLineToEditorLine('Main', 17)).toBeNull()
    expect(session.sessionLineToEditorLine('Main', 18)).toBeNull()
    // 节外：12 属 Helper 节、23 属 Configuration 节。
    expect(session.sessionLineToEditorLine('Main', 12)).toBeNull()
    expect(session.sessionLineToEditorLine('Main', 23)).toBeNull()
  })

  it('编辑器行号越界 / 非法 → null', async () => {
    const { session } = createHarness()
    await session.start()
    expect(session.editorLineToSessionLine('Main', 0)).toBeNull()
    expect(session.editorLineToSessionLine('Main', -1)).toBeNull()
    expect(session.editorLineToSessionLine('Main', 1.5)).toBeNull()
    // 13+6+99-1=117 越过节末（22），不得落进别的节。
    expect(session.editorLineToSessionLine('Main', 99)).toBeNull()
  })

  it('无 bodyOffset 的节（空 body 的 Configuration / 未知文件）→ null', async () => {
    const { session } = createHarness()
    await session.start()
    expect(session.editorLineToSessionLine('Configuration', 1)).toBeNull()
    expect(session.sessionLineToEditorLine('Configuration', 23)).toBeNull()
    expect(session.editorLineToSessionLine('Ghost', 1)).toBeNull()
    expect(session.sessionLineToEditorLine('Ghost', 19)).toBeNull()
  })

  it('未启动（无节映射）→ null', () => {
    const { session } = createHarness()
    expect(session.editorLineToSessionLine('Main', 1)).toBeNull()
    expect(session.sessionLineToEditorLine('Main', 19)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 行映射（真实转译器输出）
// ---------------------------------------------------------------------------

describe('行映射', () => {
  it('与 resolveProjectContext 的真实输出对齐：POU 体行 → 正确节与编辑器行号', async () => {
    const projectData: PLCProjectData = {
      dataTypes: [],
      pous: [
        {
          name: 'Helper',
          pouType: 'function-block',
          interface: {
            variables: [
              { name: 'Counter', type: { definition: 'base-type', value: 'INT' }, location: '', documentation: '' },
            ],
          },
          body: { language: 'st', value: 'Counter := Counter + 1;' },
        },
        {
          name: 'Main',
          pouType: 'program',
          interface: {
            variables: [{ name: 'X', type: { definition: 'base-type', value: 'INT' }, location: '', documentation: '' }],
          },
          body: { language: 'st', value: 'X := X + 1;' },
        },
      ],
      configurations: {
        resource: {
          tasks: [{ name: 'MainTask', triggering: 'Cyclic', interval: 'T#20ms', priority: 1 }],
          instances: [{ name: 'MainInstance', task: 'MainTask', program: 'Main' }],
          globalVariables: [],
        },
      },
    }
    const context = resolveProjectContext(projectData)
    expect(context.errors).toEqual([])
    const lines = (context.source ?? '').split('\n')
    const mainStart = lines.findIndex((line) => line.startsWith('PROGRAM Main')) + 1
    const helperStart = lines.findIndex((line) => line.startsWith('FUNCTION_BLOCK Helper')) + 1
    const mainBody = lines.findIndex((line) => line.includes('X := X + 1')) + 1
    const helperBody = lines.findIndex((line) => line.includes('Counter := Counter + 1')) + 1
    expect(mainStart).toBeGreaterThan(0)
    expect(helperStart).toBeGreaterThan(0)

    const fake = createFakeSession()
    const { access } = createFakeSim(fake.session)
    const session = createWebDebugSession({
      resolveContext: () => context,
      sim: access,
    })
    await session.start()
    expect(session.getState().file).toBe('Main')

    // body 首行（两个 POU 的 body 都只有一行）→ 编辑器行号恒为 1。
    fake.queue({ cycle: 1, line: mainBody, column: 1, completed: false })
    expect(await session.step()).toMatchObject({ file: 'Main', line: 1 })

    fake.queue({ cycle: 2, line: helperBody, column: 1, completed: false })
    expect(await session.step()).toMatchObject({ file: 'Helper', line: 1 })

    // 换算函数与真实节映射自洽：编辑器 1 行 ↔ body 首行。
    expect(session.editorLineToSessionLine('Main', 1)).toBe(mainBody)
    expect(session.sessionLineToEditorLine('Helper', helperBody)).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 会话死清理
// ---------------------------------------------------------------------------

describe('会话死', () => {
  it('步进遇 WasmSessionError：active=false + error，后续调用原样返回', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.failNextStep(new WasmSessionError('worker 崩溃', 'rpc'))
    const state = await session.step()
    expect(state).toEqual({ active: false, stopped: false, line: null, file: null, cycle: 0, error: 'worker 崩溃' })
    const again = await session.step()
    expect(again).toEqual(state)
  })

  it('resume 遇会话死同样清理', async () => {
    const { session, fake } = createHarness()
    await session.start()
    fake.failNextStep(new WasmSessionError('调用 debug_continue 超时（10000ms），worker 已终止', 'timeout'))
    const state = await session.resume()
    expect(state.active).toBe(false)
    expect(state.error).toContain('超时')
  })
})

// ---------------------------------------------------------------------------
// 非调试态 resume / evaluate / stop / 订阅
// ---------------------------------------------------------------------------

describe('非调试态 resume', () => {
  it('⏹ 暂停后 ⏩ 恢复扫描循环，状态不变', async () => {
    const { session, sim } = createHarness()
    await session.stop()
    expect(sim.pauseCount).toBe(1)
    const state = await session.resume()
    expect(sim.resumeCount).toBe(1)
    expect(state).toMatchObject({ active: false, stopped: false })
  })
})

describe('evaluate', () => {
  it('成功返回值；失败返回 error；未启动拒绝', async () => {
    const { session, fake } = createHarness()
    expect(await session.evaluate('X')).toEqual({ ok: false, error: '调试会话未启动' })

    await session.start()
    fake.setEvaluate(42)
    expect(await session.evaluate('X')).toEqual({ ok: true, value: 42 })

    fake.failEvaluate(new Error('未知变量'))
    expect(await session.evaluate('ZZZ')).toEqual({ ok: false, error: '未知变量' })
  })
})

describe('stop', () => {
  it('⏹ = 暂停：不销毁会话、退出调试态、幂等', async () => {
    const { session, fake, sim } = createHarness()
    await session.start()
    await session.stop()
    expect(fake.isDestroyed()).toBe(false)
    expect(sim.pauseCount).toBe(2)
    expect(session.getState()).toEqual({ active: false, stopped: false, line: null, file: null, cycle: 0 })
    await session.stop()
    expect(session.getState().active).toBe(false)
  })

  it('非调试态 stop 也暂停扫描循环', async () => {
    const { session, sim } = createHarness()
    await session.stop()
    expect(sim.pauseCount).toBe(1)
    expect(session.getState().active).toBe(false)
  })
})

describe('onStateChange', () => {
  it('状态变化通知；退订后静默', async () => {
    const { session } = createHarness()
    const seen: StatementDebugState[] = []
    const unsubscribe = session.onStateChange((state) => seen.push(state))
    await session.start()
    expect(seen.some((state) => state.active && state.file === 'Main')).toBe(true)
    unsubscribe()
    const count = seen.length
    await session.stop()
    expect(seen).toHaveLength(count)
  })
})

describe('getWebDebugSession', () => {
  it('单例：多次调用同一实例（缺省依赖惰性接线，构造不触网）', () => {
    const first = getWebDebugSession()
    const second = getWebDebugSession()
    expect(first).toBe(second)
    expect(first.getState().active).toBe(false)
  })
})