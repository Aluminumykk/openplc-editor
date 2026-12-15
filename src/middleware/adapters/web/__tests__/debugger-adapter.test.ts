/**
 * web debugger-adapter 单测：代理模型——监视视图挂靠仿真器的活动会话，
 * 不自建会话/循环。
 *
 * 假 sim 句柄模拟 simulator-adapter 的模块级状态；driveScan 模拟仿真
 * 扫描循环的一跳（step + 周期推进，同 simulator-adapter 循环 onResult）。
 */

import { PlcRuntimeState } from '@root/backend/shared/simulator/types'
import { packDebugAddr, parseDebugMap } from '@root/frontend/utils/debug-parser'

import type { DebuggerPort } from '../../../shared/ports/debugger-port'
import type { CreateWasmSessionOptions, WasmSession } from '../wasm'
import { createWebDebuggerAdapter, type WebDebuggerSimAccess } from '../debugger-adapter'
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
    variablesOverride: null,
    async step() {
      session.stepCount += 1
      for (const [name, value] of pendingForces) {
        values.set(name, value)
      }
      pendingForces.clear()
      const entries = session.variablesOverride ?? [...values.entries()]
      // 仿真循环一跳 = 运行态落地：快照视图同步看到这组值（适配层按快照重同步）。
      values.clear()
      for (const [name, value] of entries) {
        values.set(name, value)
      }
      return { cycle: session.stepCount, variables: entries.map(([name, value]) => ({ name, value })) }
    },
    async stepTraced() {
      return { cycle: session.stepCount, variables: [], trace: [] }
    },
    async snapshot() {
      return Object.fromEntries(values.entries())
    },
    async read(name) {
      return values.get(name) ?? null
    },
    async write(name, value) {
      session.writeCalls.push([name, value])
      values.set(name, value)
    },
    async force(name, value) {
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

/** 假仿真句柄：等价 simulator-adapter 的模块级 sim 状态。 */
interface FakeSim {
  session: WasmSession | null
  cycle: number
  paused: boolean
  pauseCalls: number
  resumeCalls: number
}

function fakeSim(session: WasmSession | null): FakeSim {
  return { session, cycle: 0, paused: false, pauseCalls: 0, resumeCalls: 0 }
}

function simAccess(state: FakeSim): WebDebuggerSimAccess {
  return {
    getActiveSession: () => state.session,
    getCycle: () => state.cycle,
    pauseScan: async () => {
      state.paused = true
      state.pauseCalls += 1
      return state.session !== null
    },
    resumeScan: async () => {
      state.paused = false
      state.resumeCalls += 1
      return state.session !== null
    },
  }
}

/** 模拟仿真扫描循环的一跳：step 并把周期写回（同 simulator-adapter onResult）。 */
async function driveScan(state: FakeSim, session: FakeSession, steps = 1): Promise<void> {
  for (let i = 0; i < steps; i += 1) {
    const result = await session.step()
    state.cycle = result.cycle
  }
}

function makeAdapter(
  session: FakeSession,
  options: { context?: ProjectSessionContext | null } = {},
): { adapter: DebuggerPort; seen: CreateWasmSessionOptions[]; resolveContext: jest.Mock; sim: FakeSim } {
  const seen: CreateWasmSessionOptions[] = []
  const resolveContext = jest.fn(() => (options.context === undefined ? CONTEXT : options.context))
  const sim = fakeSim(session)
  const adapter = createWebDebuggerAdapter({
    createSession: async (opts) => {
      seen.push(opts)
      return session
    },
    resolveContext,
    sim: simAccess(sim),
  })
  return { adapter, seen, resolveContext, sim }
}

describe('connect / disconnect / isConnected', () => {
  it('connect：仿真在跑 → 建索引表（快照来自仿真会话），不另建会话', async () => {
    const session = fakeSession()
    const { adapter, seen } = makeAdapter(session)

    const result = await adapter.connect()

    expect(result.success).toBe(true)
    expect(adapter.isConnected()).toBe(true)
    // 单一事实源：connect 不再建自己的会话（createSession 只服务探针）。
    expect(seen).toHaveLength(0)
    expect(session.destroyed).toBe(false)
  })

  it('仿真未跑 → connect 明确报错（不偷偷建会话假跑）', async () => {
    const session = fakeSession()
    const { adapter, seen } = makeAdapter(session)
    const sim = fakeSim(null)
    const standalone = createWebDebuggerAdapter({
      createSession: async (opts) => {
        seen.push(opts)
        return session
      },
      resolveContext: () => CONTEXT,
      sim: simAccess(sim),
    })

    const result = await standalone.connect()
    expect(result.success).toBe(false)
    expect(result.error).toBe(t('simulator.notRunning'))
    expect(standalone.isConnected()).toBe(false)
    expect(seen).toHaveLength(0)
  })

  it('项目不可用 → connect 明确报错', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session, { context: null })
    const result = await adapter.connect()
    expect(result.success).toBe(false)
    expect(result.error).toBe(t('debugger.projectUnavailable'))
    expect(adapter.isConnected()).toBe(false)
  })

  it('disconnect：只断视图——不销毁仿真会话、广播 onDisconnected', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const disconnected: number[] = []
    adapter.onDisconnected(() => disconnected.push(1))

    await adapter.connect()
    const result = await adapter.disconnect()

    expect(result.success).toBe(true)
    expect(adapter.isConnected()).toBe(false)
    // 仿真会话归仿真器所有，disconnect 不动它。
    expect(session.destroyed).toBe(false)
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
    const sim = fakeSim(session)
    const adapter = createWebDebuggerAdapter({
      createSession: async () => session,
      resolveContext: () => ({ source, errors: [], entry: 'Main', cycleTimeMs: 20, instanceName: 'INSTANCE0' }),
      sim: simAccess(sim),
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

  it('探针会话用完即销毁；connect 复用仿真会话，不另建', async () => {
    const probe = fakeSession()
    const main = fakeSession()
    const created: FakeSession[] = []
    const sim = fakeSim(main)
    const adapter = createWebDebuggerAdapter({
      createSession: async () => {
        const session = created.length === 0 ? probe : main
        created.push(session)
        return session
      },
      resolveContext: () => CONTEXT,
      sim: simAccess(sim),
    })

    await adapter.readDebugFile('/p', '')
    expect(probe.destroyed).toBe(true)
    expect(main.destroyed).toBe(false)

    await adapter.connect()
    // connect 不再建会话：只有探针那一次。
    expect(created).toHaveLength(1)
    expect(main.destroyed).toBe(false)
    expect(adapter.isConnected()).toBe(true)
  })

  it('坏源码（探针会话创建失败）→ success:false + 原因', async () => {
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

describe('RUN/STOP 代理到仿真循环', () => {
  it('STOPPED → pauseSimScan；RUNNING → resumeSimScan；会话归仿真器不动', async () => {
    const session = fakeSession()
    const { adapter, sim } = makeAdapter(session)
    await adapter.connect()

    const stopped = await adapter.setPlcState?.('STOPPED')
    expect(stopped).toEqual({ success: true, state: PlcRuntimeState.STOPPED })
    expect(sim.paused).toBe(true)
    expect(sim.pauseCalls).toBe(1)
    // STOPPED 下 isConnected 仍 true（会话活着，写入/强置可用）。
    expect(adapter.isConnected()).toBe(true)

    const running = await adapter.setPlcState?.('RUNNING')
    expect(running).toEqual({ success: true, state: PlcRuntimeState.RUNNING })
    expect(sim.paused).toBe(false)
    expect(sim.resumeCalls).toBe(1)
  })
})

describe('getVariablesList / 索引表重建', () => {
  it('按索引表编码：BOOL 1B + INT 2B 小端，tick 随仿真周期推进', async () => {
    const session = fakeSession([['FLAG', 'true'], ['COUNT', '7']])
    const { adapter, sim } = makeAdapter(session)
    await adapter.connect()
    await driveScan(sim, session, 2)

    const result = await adapter.getVariablesList([0, 1])
    expect(result.success).toBe(true)
    expect(result.data).toEqual([1, 7, 0])
    expect(result.lastIndex).toBe(1)
    expect(result.tick).toBe(2)
  })

  it('调试暂停（周期冻结）→ 值冻结，tick 不前进', async () => {
    const session = fakeSession([['FLAG', 'true'], ['COUNT', '7']])
    const { adapter, sim } = makeAdapter(session)
    await adapter.connect()
    await driveScan(sim, session, 1)

    // 语句级调试暂停扫描循环：周期不再推进。
    const before = await adapter.getVariablesList([1])
    expect(before.tick).toBe(1)
    const again = await adapter.getVariablesList([1])
    expect(again.tick).toBe(1)
    expect(again.data).toEqual(before.data)
  })

  it('变量集变化（新周期快照驱动）→ 整表重建，新索引立即可读', async () => {
    const session = fakeSession([['FLAG', 'false']])
    const { adapter, sim } = makeAdapter(session)
    await adapter.connect()

    // 下一周期后变量集扩成 FLAG+COUNT。
    session.variablesOverride = [['FLAG', 'true'], ['COUNT', '9']]
    await driveScan(sim, session, 1)

    const result = await adapter.getVariablesList([1])
    expect(result.success).toBe(true)
    // COUNT 重建后索引 1，INT 9：[9, 0]。
    expect(result.data).toEqual([9, 0])
  })

  it('会话被仿真热重载替换 → 强制重同步，值来自新会话', async () => {
    const first = fakeSession([['COUNT', '1']])
    const second = fakeSession([['COUNT', '2']])
    const sim = fakeSim(first)
    const adapter = createWebDebuggerAdapter({
      createSession: async () => first,
      resolveContext: () => CONTEXT,
      sim: simAccess(sim),
    })
    await adapter.connect()
    await driveScan(sim, first, 1)
    expect((await adapter.getVariablesList([0])).data).toEqual([1, 0])

    // 仿真 reload：新会话接管，周期计数归零。
    sim.session = second
    sim.cycle = 0
    await driveScan(sim, second, 1)
    expect((await adapter.getVariablesList([0])).data).toEqual([2, 0])
  })

  it('未连接 → needsReconnect=true', async () => {
    const session = fakeSession()
    const { adapter } = makeAdapter(session)
    const result = await adapter.getVariablesList([0])
    expect(result).toEqual({ success: false, error: t('debugger.notConnected'), needsReconnect: true })
  })
})

describe('setVariable（写/强置，直达仿真会话）', () => {
  it('force：字节解码成 IEC 字面量 → session.force（排队，下周期生效）', async () => {
    const session = fakeSession([['FLAG', 'false']])
    const { adapter, sim } = makeAdapter(session)
    await adapter.connect()

    const result = await adapter.setVariable(0, true, new Uint8Array([1]))
    expect(result.success).toBe(true)
    expect(session.forceCalls).toEqual([['FLAG', 'TRUE']])

    // 下一扫描周期应用强置。
    await driveScan(sim, session, 1)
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

describe('仿真会话消失 → needsReconnect / onDisconnected', () => {
  it('仿真被停（会话消失）：广播断连、isConnected=false、读写拒绝', async () => {
    const session = fakeSession()
    const { adapter, sim } = makeAdapter(session)
    const disconnected: number[] = []
    adapter.onDisconnected(() => disconnected.push(1))

    await adapter.connect()
    // 仿真停止（红方块）= 会话销毁。断连是惰性检测：下一次端口调用时发现。
    sim.session = null

    expect(adapter.isConnected()).toBe(false)

    const result = await adapter.getVariablesList([0])
    expect(disconnected).toHaveLength(1)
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
