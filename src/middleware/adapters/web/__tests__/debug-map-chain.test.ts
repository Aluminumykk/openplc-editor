/**
 * 调试链路对拍（web 适配层 ↔ 共享面）：readDebugFile 合成的 debug-map v2
 * 必须被共享面的 parseDebugMap → debugMapToEntries → buildDebugVariableTreeMap
 * → deriveVariableIndexMap 原样消费——树能建出非空叶子、轮询能按 packed
 * index 发出非空 batch、walkDebugResponse 能解出与快照一致的值。
 *
 * 这是"索引空间唯一事实源 = rbcpp 快照枚举序"的端到端证明：map 叶子序、
 * 索引表序、packed index 三者同源（探针会话与正会话同一 mock 快照）。
 */

import type { TargetEndian } from '@root/frontend/utils/endian'
import { packDebugAddr, parseDebugMap } from '@root/frontend/utils/debug-parser'
import { walkDebugResponse } from '@root/frontend/utils/debug-response-walker'
import { buildDebugVariableTreeMap, debugMapToEntries, deriveVariableIndexMap } from '@root/frontend/utils/debugger-session'

import type { PLCInstance, PLCPou, PLCVariable } from '../../../shared/ports/types'
import type { WasmSession } from '../wasm'
import { createWebDebuggerAdapter, type WebDebuggerSimAccess } from '../debugger-adapter'
import type { ProjectSessionContext } from '../plc-project-context'

const SOURCE =
  'PROGRAM Main VAR Counter : INT; Flag : BOOL; Setpoint : REAL; END_VAR Counter := Counter + 1; END_PROGRAM'

const CONTEXT: ProjectSessionContext = {
  source: SOURCE,
  errors: [],
  entry: 'Main',
  cycleTimeMs: 20,
  instanceName: 'INSTANCE0',
}

/** 与 rbcpp 快照同形态：名字大写、值为 JSON 文本。 */
const SNAPSHOT: Record<string, string> = {
  COUNTER: '7',
  FLAG: 'false',
  SETPOINT: '1.5',
}

function fakeSession(): WasmSession {
  const values = { ...SNAPSHOT }
  return {
    isWasm: true,
    async step() {
      return { cycle: 0, variables: Object.entries(values).map(([name, value]) => ({ name, value })) }
    },
    async stepTraced() {
      return { cycle: 0, variables: [], trace: [] }
    },
    async snapshot() {
      return { ...values }
    },
    async read(name) {
      return values[name] ?? null
    },
    async write(name, value) {
      values[name] = value
    },
    async force(name, value) {
      values[name] = value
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
    async destroy() {},
  }
}

function mainPou(): PLCPou {
  const base = (name: string, type: string): PLCVariable => ({
    name,
    type: { definition: 'base-type', value: type },
    location: '',
    documentation: '',
  })
  return {
    name: 'Main',
    pouType: 'program',
    interface: {
      variables: [base('Counter', 'INT'), base('Flag', 'BOOL'), base('Setpoint', 'REAL')],
    },
    body: { language: 'st', value: 'Counter := Counter + 1;' },
  }
}

/** 假仿真句柄：监视视图代理到它（等价 simulator-adapter 模块级状态）。 */
function simAccess(session: WasmSession): WebDebuggerSimAccess {
  const state = { cycle: 0 }
  return {
    getActiveSession: () => session,
    getCycle: () => state.cycle,
    pauseScan: async () => true,
    resumeScan: async () => true,
  }
}

describe('合成 debug-map → 共享面消费链路', () => {
  it('parseDebugMap 接受合成 map；树建出非空叶子且全部带 debugIndex', async () => {
    const adapter = createWebDebuggerAdapter({
      createSession: async () => fakeSession(),
      resolveContext: () => CONTEXT,
    })

    const debugFile = await adapter.readDebugFile('/p', '')
    expect(debugFile.success).toBe(true)
    const map = parseDebugMap(debugFile.content ?? '')
    expect(map).toBeDefined()

    const pou = mainPou()
    const instances: PLCInstance[] = [{ name: 'INSTANCE0', task: 'MainTask', program: 'Main' }]
    const treeResult = buildDebugVariableTreeMap(
      [pou],
      instances,
      debugMapToEntries(map!),
      { dataTypes: [], pous: [pou] },
      [],
    )

    // 三个标量变量全部成树、全部解析出地址（无 undefined debugIndex）。
    expect(treeResult.trees).toHaveLength(3)
    expect(treeResult.warnings).toEqual([])
    for (const tree of treeResult.trees) {
      expect(tree.isComplex).toBe(false)
      expect(tree.debugIndex).toBeDefined()
    }
    // 路径约定：INSTANCE0.<变量名>（大写）。
    expect(treeResult.trees.map((tree) => tree.fullPath).sort()).toEqual([
      'INSTANCE0.COUNTER',
      'INSTANCE0.FLAG',
      'INSTANCE0.SETPOINT',
    ])

    // 双键设计：3 个 compositeKey（Main:Counter…）+ 3 个原始路径回退键。
    const indexMap = deriveVariableIndexMap(treeResult.treeMap, map!)
    expect(indexMap.size).toBe(6)
    expect(indexMap.get('Main:Counter')).toBe(treeResult.trees.find((t) => t.fullPath === 'INSTANCE0.COUNTER')!.debugIndex)
  })

  it('轮询对拍：packed index 读回的字节经 walkDebugResponse 解出快照值', async () => {
    const session = fakeSession()
    const adapter = createWebDebuggerAdapter({
      createSession: async () => session,
      resolveContext: () => CONTEXT,
      sim: simAccess(session),
    })

    const map = parseDebugMap((await adapter.readDebugFile('/p', '')).content ?? '')!
    await adapter.connect()

    const leafByPacked = new Map(map.leaves.map((leaf) => [packDebugAddr(leaf), leaf]))
    const requested = map.leaves.map((leaf) => packDebugAddr(leaf))

    // 一次性批量请求（轮询的 batch 语义）。
    const result = await adapter.getVariablesList(requested)
    expect(result.success).toBe(true)
    expect(result.lastIndex).toBe(requested.length - 1)

    const decoded = new Map<string, string>()
    const walk = walkDebugResponse({
      requested,
      payload: new Uint8Array(result.data ?? []),
      lastIndex: result.lastIndex,
      endian: 'le' as TargetEndian,
      typeOf: (index) => {
        const leaf = leafByPacked.get(index)
        return leaf ? { type: leaf.type, meta: leaf } : undefined
      },
      emit: ({ index, type, value }) => {
        decoded.set(leafByPacked.get(index)!.path, `${type}=${value}`)
      },
    })
    expect(walk.reachedEnd).toBe(true)
    expect(walk.positionsConsumed).toBe(requested.length)

    expect(decoded.get('INSTANCE0.COUNTER')).toBe('INT=7')
    expect(decoded.get('INSTANCE0.FLAG')).toBe('BOOL=FALSE')
    expect(decoded.get('INSTANCE0.SETPOINT')).toBe('REAL=1.500000')
  })
})