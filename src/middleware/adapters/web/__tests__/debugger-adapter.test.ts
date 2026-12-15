/**
 * web debugger-adapter 单测：会话调试 + 自持扫描循环 + RUN/STOP + 断连语义。
 *
 * 循环用 jest 假定时器驱动；resolveContext/createSession 全注入。
 */

import { PlcRuntimeState } from '@root/backend/shared/simulator/types'
import { packDebugAddr, parseDebugMap } from '@root/frontend/utils/debug-parser'

import type { DebuggerPort } from '../../../shared/ports/debugger-port'
import type { CreateWasmSessionOptions, WasmSession } from '../wasm'
import { WasmSessionError } from '../wasm'
import { createWebDebuggerAdapter } from '../debugger-adapter'
import type { ProjectSessionContext } from '../plc-project-context'
import { t } from '../i18n-web'

const SOURCE = 'PROGRAM Main VAR Flag : BOOL; Counter : INT; END_VAR Flag := NOT Flag; END_PROGRAM'

const CONTEXT: ProjectSessionContext = {
  source: SOURCE,
  errors: [],
  entry: 'Main',
  cycleTimeMs: 20,
  instanceName: 'INSTANCE0',
}

interface FakeSession extends WasmSession {
  stepCount: number
  forceCalls: Array<[string, string]>
  writeCalls: Array<[string, string]>
  destroyed: boolean
  failNextStep: boolean
  /** 设定后 step 返回这组变量（测变量集变化 → 索引表重建）。 */
  variablesOverride: Array<[string, string]> | null
}

function fakeSession(initial: Array<[string, string]> = [['FLAG', 'false'], ['COUNT', '42']]): FakeSession {
  const values = new Map(initial)
  const pendingForces = new Map<string, string>()
  const session: FakeSession = {
    isWasm: true,
    stepCount: 0,
    forceCalls: [],
    writeCalls: [],
    destroyed: false,
    failNextStep: false,
    variablesOverride: null,
    async step() {
      if (session.failNextStep) {
        session.failNextStep = false
        throw new WasmSessionError('worker 崩溃：oom', 'rpc')
      }
      session.stepCount += 1
      for (const [name, value] of pendingForces) {
        values.set(name, value)
      }
      pendingForces.clear()
      const entries = session.variablesOverride ?? [...values.entries()]
      return { cycle: session.stepCount, variables: entries.map(([name, value]) => ({ name, value })) }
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

function makeAdapter(
  session: FakeSession,
  options: { context?: ProjectSessionContext | null } = {},
): { adapter: DebuggerPort; seen: CreateWasmSessionOptions[]; resolveContext: jest.Mock } {
  const seen: CreateWasmSessionOptions[] = []
  const resolveContext = jest.fn(() => (options.context === undefined ? CONTEXT : options.context))
  const adapter = createWebDebuggerAdapter({
    createSession: async (opts) => {
      seen.push(opts)
      return session
    },
    resolveContext,
  })
  return { adapter, seen, resolveContext }
}

describe('connect / disconnect / isConnected', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('connect：建会话（源/入口/周期）+ 建索引表 + 循环启动（默认 RUNNING）', async () => {
    const session = fakeSession()
    const { adapter, seen } = makeAdapter(session)

    const result = await adapter.connect()

    expect(result.success).toBe(true)
    expect(seen[0].source).toBe(SOURCE)
    expect(seen[0].entry).toBe('Main')
    expect(seen[0].cycleTimeMs).toBe(20)
    expect(adapter.isConnected()).toBe(true)

    await jest.advanceTimersByTimeAsync(60)
    expect(session.stepCount).toBeGreaterThanOrEqual(2)
  })

  it('项目不可用 → connect 明确报错', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session, { context: null })
    const result = await adapter.connect()
    expect(result.success).toBe(false)
    expect(result.error).toBe(t('debugger.projectUnavailable'))
    expect(adapter.isConnected()).toBe(false)
  })

  it('disconnect：停循环、销毁会话、广播 onDisconnected', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const disconnected: number[] = []
    adapter.onDisconnected(() => disconnected.push(1))

    await adapter.connect()
    const result = await adapter.disconnect()

    expect(result.success).toBe(true)
    expect(adapter.isConnected()).toBe(false)
    expect(session.destroyed).toBe(true)
    expect(disconnected).toHaveLength(1)
  })

  it('readDebugFile 缓存上下文；connect 消费缓存不二次转译', async () => {
    const session = fakeSession()
    const { adapter, resolveContext } = makeAdapter(session)

    const debugFile = await adapter.readDebugFile('/p', '')
    expect(debugFile.success).toBe(true)
    expect(parseDebugMap(debugFile.content ?? '')).toBeDefined()

    await adapter.connect()
    // readDebugFile 1 次 + connect 0 次（吃缓存）。
    expect(resolveContext).toHaveBeenCalledTimes(1)
  })
})

describe('readDebugFile（探针会话合成 debug-map v2）', () => {
  it('返回 version:2 合法 map：叶子按快照枚举序，path=实例.变量（大写），packed index==elemIdx', async () => {
    const session = fakeSession([['FLAG', 'true'], ['COUNT', '7']])
    const { adapter } = makeAdapter(session)

    const result = await adapter.readDebugFile('/p', '')
    expect(result.success).toBe(true)
    const map = parseDebugMap(result.content ?? '')
    expect(map).toBeDefined()
    expect(map!.version).toBe(2)
    expect(map!.md5).toMatch(/^[0-9a-f]{8}$/)
    expect(map!.arrays).toEqual([{ index: 0, count: 2 }])
    expect(map!.leaves).toEqual([
      { arrayIdx: 0, elemIdx: 0, path: 'INSTANCE0.FLAG', type: 'BOOL', size: 1 },
      { arrayIdx: 0, elemIdx: 1, path: 'INSTANCE0.COUNT', type: 'INT', size: 2 },
    ])
    // typeTags：每型一个稳定编号（首见序）。
    expect(map!.typeTags).toEqual({ BOOL: 0, INT: 1 })
    // packed index（arrayIdx<<16|elemIdx）== elemIdx == 索引表下标。
    for (const leaf of map!.leaves) {
      expect(packDebugAddr(leaf)).toBe(leaf.elemIdx)
    }
  })

  it('类型/尺寸表：BOOL 1 / INT 2 / DINT 4 / REAL 4 / TIME 8 / STRING 127', async () => {
    const source =
      'PROGRAM Main VAR B : BOOL; I : INT; D : DINT; R : REAL; T : TIME; S : STRING; END_VAR END_PROGRAM'
    const session = fakeSession([
      ['B', 'true'],
      ['I', '5'],
      ['D', '70000'],
      ['R', '1.5'],
      ['T', 'T#100ms'],
      ['S', "'hi'"],
    ])
    const adapter = createWebDebuggerAdapter({
      createSession: async () => session,
      resolveContext: () => ({ source, errors: [], entry: 'Main', cycleTimeMs: 20, instanceName: 'INSTANCE0' }),
    })

    const map = parseDebugMap((await adapter.readDebugFile('/p', '')).content ?? '')
    expect(map!.leaves.map((leaf) => [leaf.type, leaf.size])).toEqual([
      ['BOOL', 1],
      ['INT', 2],
      ['DINT', 4],
      ['REAL', 4],
      ['TIME', 8],
      ['STRING', 127],
    ])
  })

  it('探针会话用完即销毁；connect 另建会话', async () => {
    const probe = fakeSession()
    const main = fakeSession()
    const created: FakeSession[] = []
    const adapter = createWebDebuggerAdapter({
      createSession: async () => {
        const session = created.length === 0 ? probe : main
        created.push(session)
        return session
      },
      resolveContext: () => CONTEXT,
    })

    await adapter.readDebugFile('/p', '')
    expect(probe.destroyed).toBe(true)
    expect(main.destroyed).toBe(false)

    await adapter.connect()
    expect(created).toHaveLength(2)
    expect(main.destroyed).toBe(false)
  })

  it('坏源码（会话创建失败）→ success:false + 原因', async () => {
    const adapter = createWebDebuggerAdapter({
      createSession: async () => {
        throw new Error('rbcpp: 解析失败 line 3')
      },
      resolveContext: () => CONTEXT,
    })

    const result = await adapter.readDebugFile('/p', '')
    expect(result.success).toBe(false)
    expect(result.error).toContain('rbcpp: 解析失败 line 3')
  })

  it('packed index 与 connect 索引表对拍：逐叶子读回的字节长度==leaf.size、值与快照一致', async () => {
    const session = fakeSession([
      ['B', 'true'],
      ['I', '5'],
      ['D', '70000'],
      ['R', '1.5'],
      ['T', 'T#100ms'],
      ['S', "'hi'"],
    ])
    const { adapter } = makeAdapter(session, {
      context: {
        source: 'PROGRAM Main VAR B : BOOL; I : INT; D : DINT; R : REAL; T : TIME; S : STRING; END_VAR END_PROGRAM',
        errors: [],
        entry: 'Main',
        cycleTimeMs: 20,
        instanceName: 'INSTANCE0',
      },
    })

    const map = parseDebugMap((await adapter.readDebugFile('/p', '')).content ?? '')!
    await adapter.connect()

    for (const leaf of map.leaves) {
      const packed = packDebugAddr(leaf)
      const result = await adapter.getVariablesList([packed])
      expect(result.success).toBe(true)
      expect(result.data!.length).toBe(leaf.size)
    }

    // 值抽查：BOOL 1、INT 5（2B LE）、STRING 'hi'（长度字节 + 内容）。
    const bool = await adapter.getVariablesList([packDebugAddr(map.leaves[0])])
    expect(bool.data).toEqual([1])
    const int = await adapter.getVariablesList([packDebugAddr(map.leaves[1])])
    expect(int.data!.slice(0, 2)).toEqual([5, 0])
    const str = await adapter.getVariablesList([packDebugAddr(map.leaves[5])])
    expect(str.data![0]).toBe(2)
    expect(String.fromCharCode(...str.data!.slice(1, 3))).toBe('hi')
  })
})

describe('RUN/STOP 循环启停', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('STOPPED 停循环（会话与缓存保留），RUNNING 重起且沿用原周期', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    await adapter.connect()
    await jest.advanceTimersByTimeAsync(40)
    const stepsBeforeStop = session.stepCount
    expect(stepsBeforeStop).toBeGreaterThan(0)

    const stopped = await adapter.setPlcState?.('STOPPED')
    expect(stopped).toEqual({ success: true, state: PlcRuntimeState.STOPPED })

    await jest.advanceTimersByTimeAsync(100)
    expect(session.stepCount).toBe(stepsBeforeStop)
    // STOPPED 下 isConnected 仍 true（会话活着，写入/强置可用）。
    expect(adapter.isConnected()).toBe(true)

    const running = await adapter.setPlcState?.('RUNNING')
    expect(running).toEqual({ success: true, state: PlcRuntimeState.RUNNING })
    await jest.advanceTimersByTimeAsync(40)
    expect(session.stepCount).toBeGreaterThan(stepsBeforeStop)
  })
})

describe('getVariablesList / 索引表重建', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('按索引表编码：BOOL 1B + INT 2B 小端，tick 增长', async () => {
    const session = fakeSession([['FLAG', 'true'], ['COUNT', '7']])
    const { adapter } = makeAdapter(session)
    await adapter.connect()
    await jest.advanceTimersByTimeAsync(20)

    const result = await adapter.getVariablesList([0, 1])
    expect(result.success).toBe(true)
    expect(result.data).toEqual([1, 7, 0])
    expect(result.lastIndex).toBe(1)
    expect(result.tick).toBeGreaterThanOrEqual(1)
  })

  it('变量集变化（tick 驱动）→ 整表重建，新索引立即可读', async () => {
    const session = fakeSession([['FLAG', 'false']])
    const { adapter } = makeAdapter(session)
    await adapter.connect()

    // 第一个周期后变量集扩成 FLAG+COUNT。
    session.variablesOverride = [['FLAG', 'true'], ['COUNT', '9']]
    await jest.advanceTimersByTimeAsync(20)

    const result = await adapter.getVariablesList([1])
    expect(result.success).toBe(true)
    // COUNT 重建后索引 1，INT 7→9：[9, 0]。
    expect(result.data).toEqual([9, 0])
  })

  it('未连接 → needsReconnect=true', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const result = await adapter.getVariablesList([0])
    expect(result).toEqual({ success: false, error: t('debugger.notConnected'), needsReconnect: true })
  })
})

describe('setVariable（写/强置）', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('force：字节解码成 IEC 字面量 → session.force（排队，下周期生效）', async () => {
    const session = fakeSession([['FLAG', 'false']])
    const { adapter } = makeAdapter(session)
    await adapter.connect()

    const result = await adapter.setVariable(0, true, new Uint8Array([1]))
    expect(result.success).toBe(true)
    expect(session.forceCalls).toEqual([['FLAG', 'TRUE']])

    // 下一 tick 应用强置。
    await jest.advanceTimersByTimeAsync(20)
    const values = await adapter.getVariablesList([0])
    expect(values.data).toEqual([1])
  })

  it('非强置写 → session.write', async () => {
    const session = fakeSession([['COUNT', '42']])
    const { adapter } = makeAdapter(session)
    await adapter.connect()

    // INT 43 → 2B LE [43, 0]。
    const result = await adapter.setVariable(0, false, new Uint8Array([43, 0]))
    expect(result.success).toBe(true)
    expect(session.writeCalls).toEqual([['COUNT', '43']])
  })

  it('解除强置（force=false 无缓冲）→ 明确报错', async () => {
    const session = fakeSession([['FLAG', 'false']])
    const { adapter } = makeAdapter(session)
    await adapter.connect()

    expect(await adapter.setVariable(0, false)).toEqual({
      success: false,
      error: t('debugger.releaseUnsupported'),
    })
  })

  it('未知索引 / 解码失败 → 明确报错', async () => {
    const session = fakeSession([['COUNT', '42']])
    const { adapter } = makeAdapter(session)
    await adapter.connect()

    expect(await adapter.setVariable(9, true, new Uint8Array([1]))).toEqual({
      success: false,
      error: t('debugger.unknownVariable', { index: 9 }),
    })
    // COUNT 是 INT（2B）；1 字节缓冲解码失败。
    expect(await adapter.setVariable(0, true, new Uint8Array([1]))).toEqual({
      success: false,
      error: t('debugger.valueDecodeFailed', { index: 0, type: 'INT' }),
    })
  })
})

describe('会话死 → needsReconnect / onDisconnected', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('step 崩溃：广播断连、isConnected=false、getVariablesList 带 needsReconnect', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const disconnected: number[] = []
    adapter.onDisconnected(() => disconnected.push(1))

    await adapter.connect()
    session.failNextStep = true
    await jest.advanceTimersByTimeAsync(20)

    expect(disconnected).toHaveLength(1)
    expect(adapter.isConnected()).toBe(false)
    expect(session.destroyed).toBe(true)

    const result = await adapter.getVariablesList([0])
    expect(result.success).toBe(false)
    expect(result.needsReconnect).toBe(true)

    // 死后的写入也拒绝。
    expect(await adapter.setVariable(0, true, new Uint8Array([1]))).toEqual({
      success: false,
      error: t('debugger.notConnected'),
    })
  })
})

describe('MD5 系（FNV-1a 非加密指纹）', () => {
  it('readProgramMd5 → 8 位 hex；verifyMd5 匹配/不匹配', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)

    const md5 = await adapter.readProgramMd5('/p', '')
    expect(md5.success).toBe(true)
    expect(md5.md5).toMatch(/^[0-9a-f]{8}$/)

    const match = await adapter.verifyMd5(md5.md5 ?? '')
    expect(match).toEqual({ success: true, match: true, targetMd5: md5.md5 })

    const mismatch = await adapter.verifyMd5('deadbeef')
    expect(mismatch.success).toBe(true)
    expect(mismatch.match).toBe(false)
  })

  it('项目不可用 → readProgramMd5/verifyMd5 明确报错', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session, { context: null })
    expect((await adapter.readProgramMd5('/p', '')).success).toBe(false)
    expect((await adapter.verifyMd5('x')).success).toBe(false)
  })
})