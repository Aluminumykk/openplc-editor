/**
 * uplc-bridge api 单测：注入假端口/假 store，覆盖契约方法面与错误码。
 *
 * resolveProjectContext / parseRawProjectFiles 被 mock（工程转译与解析
 * 各有自己的测试，这里只验桥的分发、错误码与事件）。
 */

import type { PLCProjectData } from '../../../../shared/ports/types'
import { BRIDGE_ERROR, BridgeError, createUplcApi, type UplcBridgeDeps, type UplcBridgeStoreState } from '../api'

jest.mock('../../plc-project-context', () => ({
  resolveProjectContext: jest.fn(),
}))
jest.mock('@root/backend/shared/utils/parse-project-files', () => ({
  parseRawProjectFiles: jest.fn(() => ({ meta: { name: 'P', type: 'plc-project', path: '/webdir/x' }, projectData: {} })),
}))

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveProjectContext } = jest.requireMock('../../plc-project-context') as {
  resolveProjectContext: jest.Mock
}

const PROJECT_DATA = { dataTypes: [], pous: [], configurations: { resource: { tasks: [], instances: [], globalVariables: [] } } } as PLCProjectData

function makeState(overrides: Partial<UplcBridgeStoreState['project']> = {}): UplcBridgeStoreState {
  return {
    project: { meta: { name: '', path: '' }, data: null, ...overrides },
    logs: [],
  }
}

function makeDeps(overrides: Partial<UplcBridgeDeps> = {}, state?: UplcBridgeStoreState): UplcBridgeDeps & { state: UplcBridgeStoreState } {
  const current = state ?? makeState()
  const deps: UplcBridgeDeps = {
    getState: () => current,
    openProjectData: jest.fn(),
    closeProject: jest.fn(),
    projectPort: {
      getRecentProjects: jest.fn().mockResolvedValue([]),
      openProjectByPath: jest.fn(),
      createProject: jest.fn(),
      readProjectFiles: jest.fn(),
      saveProject: jest.fn(),
    },
    compilerPort: { compileProgram: jest.fn() },
    simulatorPort: {
      loadFirmware: jest.fn().mockResolvedValue({ success: true }),
      stop: jest.fn().mockResolvedValue({ success: true }),
      isRunning: jest.fn().mockReturnValue(false),
      getDebugVariablesList: jest.fn().mockResolvedValue({ success: true, tick: 0 }),
    },
    debuggerPort: {
      connect: jest.fn().mockResolvedValue({ success: true }),
      disconnect: jest.fn().mockResolvedValue({ success: true }),
      isConnected: jest.fn().mockReturnValue(false),
      readDebugFile: jest.fn(),
      setVariable: jest.fn().mockResolvedValue({ success: true }),
    },
    getActiveSessionSnapshot: jest.fn().mockResolvedValue(null),
    isWasmLive: jest.fn().mockReturnValue(false),
    ...overrides,
  }
  return Object.assign(deps, { state: current })
}

const expectBridgeError = async (promise: Promise<unknown>, code: number): Promise<BridgeError> => {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError)
    expect((error as BridgeError).code).toBe(code)
    return error as BridgeError
  }
  throw new Error('期望抛出 BridgeError，实际正常返回')
}

beforeEach(() => {
  jest.clearAllMocks()
  resolveProjectContext.mockReturnValue({ source: 'PROGRAM Main END_PROGRAM', errors: [], entry: 'Main', cycleTimeMs: 20, instanceName: 'Main' })
})

describe('state.get', () => {
  it('无工程：open=false，wasm 缺省 false，带版本号', async () => {
    const api = createUplcApi(makeDeps())
    const result = (await api.invoke('state.get')) as { project: { open: boolean }; sim: { running: boolean }; wasm: boolean; version: string }
    expect(result.project.open).toBe(false)
    expect(result.sim.running).toBe(false)
    expect(result.wasm).toBe(false)
    expect(typeof result.version).toBe('string')
    expect(result.version.length).toBeGreaterThan(0)
  })

  it('有工程 + 仿真运行中', async () => {
    const deps = makeDeps(
      {
        simulatorPort: {
          loadFirmware: jest.fn(),
          stop: jest.fn(),
          isRunning: jest.fn().mockReturnValue(true),
          getDebugVariablesList: jest.fn(),
        },
        isWasmLive: jest.fn().mockReturnValue(true),
      },
      makeState({ meta: { name: 'P', path: '/webdir/x' }, data: PROJECT_DATA }),
    )
    const api = createUplcApi(deps)
    const result = (await api.invoke('state.get')) as { project: { open: boolean; name: string }; sim: { running: boolean }; wasm: boolean }
    expect(result.project.open).toBe(true)
    expect(result.project.name).toBe('P')
    expect(result.sim.running).toBe(true)
    expect(result.wasm).toBe(true)
  })
})

describe('project.*', () => {
  it('list：映射最近工程', async () => {
    const deps = makeDeps()
    ;(deps.projectPort.getRecentProjects as jest.Mock).mockResolvedValue([
      { name: 'A', path: '/webdir/a', lastOpenedAt: '', createdAt: '' },
    ])
    const api = createUplcApi(deps)
    expect(await api.invoke('project.list')).toEqual([{ name: 'A', path: '/webdir/a' }])
  })

  it('open：成功后把工程数据灌进 store', async () => {
    const deps = makeDeps()
    const data = { meta: { name: 'A', type: 'plc-project' as const, path: '/webdir/a' }, projectData: PROJECT_DATA }
    ;(deps.projectPort.openProjectByPath as jest.Mock).mockResolvedValue({ success: true, data })
    const api = createUplcApi(deps)
    expect(await api.invoke('project.open', { path: '/webdir/a' })).toEqual({ ok: true })
    expect(deps.openProjectData).toHaveBeenCalledWith(data)
  })

  it('open：失败 → -32603', async () => {
    const deps = makeDeps()
    ;(deps.projectPort.openProjectByPath as jest.Mock).mockResolvedValue({ success: false, error: { title: 't', description: '坏了' } })
    const api = createUplcApi(deps)
    await expectBridgeError(api.invoke('project.open', { path: '/x' }), BRIDGE_ERROR.INTERNAL)
  })

  it('open：path 缺失 → -32003', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('project.open', {}), BRIDGE_ERROR.INVALID_PARAMS)
  })

  it('create：成功后回 path 并灌 store', async () => {
    const deps = makeDeps()
    const data = { meta: { name: 'N', type: 'plc-project' as const, path: '/webdir/n' }, projectData: PROJECT_DATA }
    ;(deps.projectPort.createProject as jest.Mock).mockResolvedValue({ success: true, data })
    const api = createUplcApi(deps)
    expect(await api.invoke('project.create', { name: 'N', language: 'st' })).toEqual({ path: '/webdir/n' })
    expect(deps.openProjectData).toHaveBeenCalled()
  })

  it('create：非法 language → -32003', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('project.create', { name: 'N', language: 'brainfuck' }), BRIDGE_ERROR.INVALID_PARAMS)
  })

  it('read：无工程 → -32001', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('project.read'), BRIDGE_ERROR.NO_PROJECT)
  })

  it('read：汇总全量文件', async () => {
    const deps = makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))
    ;(deps.projectPort.readProjectFiles as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        projectPath: '/webdir/p',
        projectJson: '{"name":"P"}',
        deviceConfig: '{}',
        pinMapping: '[]',
        libraryManifest: '',
        pouFiles: [{ relativePath: 'pous/programs/main.st', content: 'PROGRAM Main END_PROGRAM' }],
        serverFiles: [],
        remoteDeviceFiles: [],
        dataTypeFiles: [{ relativePath: 'datatypes/T.dt', content: 'TYPE T : INT; END_TYPE' }],
        hmiFiles: [],
      },
    })
    const api = createUplcApi(deps)
    const result = (await api.invoke('project.read')) as { files: Array<{ path: string }> }
    const paths = result.files.map((file) => file.path)
    expect(paths).toContain('project.json')
    expect(paths).toContain('devices/configuration.json')
    expect(paths).toContain('pous/programs/main.st')
    expect(paths).toContain('datatypes/T.dt')
    expect(paths).not.toContain('library.json')
  })

  it('write：路径含 .. → -32003', async () => {
    const api = createUplcApi(makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA })))
    await expectBridgeError(
      api.invoke('project.write', { files: [{ path: '../evil.st', content: 'x' }] }),
      BRIDGE_ERROR.INVALID_PARAMS,
    )
  })

  it('write：缺 project.json → -32003', async () => {
    const api = createUplcApi(makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA })))
    await expectBridgeError(
      api.invoke('project.write', { files: [{ path: 'pous/programs/main.st', content: 'x' }] }),
      BRIDGE_ERROR.INVALID_PARAMS,
    )
  })

  it('write：未识别路径 → -32003', async () => {
    const api = createUplcApi(makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA })))
    await expectBridgeError(
      api.invoke('project.write', { files: [{ path: 'project.json', content: '{}' }, { path: 'weird/x.txt', content: 'x' }] }),
      BRIDGE_ERROR.INVALID_PARAMS,
    )
  })

  it('write：整文件替换（deletions=旧集-新集）+ 写后刷新 + 自动 check + 推诊断事件', async () => {
    const deps = makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))
    ;(deps.projectPort.readProjectFiles as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        projectPath: '/webdir/p',
        projectJson: '{}',
        deviceConfig: '{}',
        pinMapping: '[]',
        libraryManifest: '',
        pouFiles: [
          { relativePath: 'pous/programs/main.st', content: 'old' },
          { relativePath: 'pous/programs/gone.st', content: 'old' },
        ],
        serverFiles: [],
        remoteDeviceFiles: [],
        dataTypeFiles: [],
        hmiFiles: [],
      },
    })
    ;(deps.projectPort.saveProject as jest.Mock).mockResolvedValue({ success: true })
    ;(deps.compilerPort.compileProgram as jest.Mock).mockImplementation(async (_args, onProgress) => {
      onProgress({ stage: 'error', message: '坏语句', compileError: { message: '坏语句', line: 3, column: 1, severity: 'error' } })
      return { success: false, error: '坏语句' }
    })
    const events: unknown[] = []
    const api = createUplcApi(deps)
    api.onEvent((event) => events.push(event))

    expect(
      await api.invoke('project.write', {
        files: [
          { path: 'project.json', content: '{"name":"P"}' },
          { path: 'devices/configuration.json', content: '{}' },
          { path: 'devices/pin-mapping.json', content: '[]' },
          { path: 'pous/programs/main.st', content: 'new' },
        ],
      }),
    ).toEqual({ ok: true })

    const saveArgs = (deps.projectPort.saveProject as jest.Mock).mock.calls[0][0]
    expect(saveArgs.projectJson).toBe('{"name":"P"}')
    expect(saveArgs.pouFiles).toEqual([{ relativePath: 'pous/programs/main.st', content: 'new' }])
    expect(saveArgs.deletions).toEqual(['pous/programs/gone.st'])
    expect(deps.openProjectData).toHaveBeenCalled()
    expect(deps.compilerPort.compileProgram).toHaveBeenCalled()
    expect(events).toEqual([{ kind: 'diagnostics', diagnostics: [{ message: '坏语句', severity: 'error', line: 3 }] }])
  })
})

describe('check.run', () => {
  it('无工程 → -32001', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('check.run'), BRIDGE_ERROR.NO_PROJECT)
  })

  it('收编 StructuredCompileError：info→warning、缺省→error、带 file/line', async () => {
    const deps = makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))
    ;(deps.compilerPort.compileProgram as jest.Mock).mockImplementation(async (_args, onProgress) => {
      onProgress({ stage: 'error', message: 'w', compileError: { message: 'w', line: 1, column: 1, severity: 'warning', file: 'pous/programs/main.st' } })
      onProgress({ stage: 'error', message: 'i', compileError: { message: 'i', line: 2, column: 2, severity: 'info' } })
      onProgress({ stage: 'error', message: 'd', compileError: { message: 'd', line: 3, column: 3 } as never })
      return { success: false, error: 'x' }
    })
    const api = createUplcApi(deps)
    const result = (await api.invoke('check.run')) as { ok: boolean; diagnostics: Array<{ severity: string; file?: string; line?: number }> }
    expect(result.ok).toBe(false)
    expect(result.diagnostics).toHaveLength(3)
    expect(result.diagnostics[0]).toMatchObject({ severity: 'warning', file: 'pous/programs/main.st', line: 1 })
    expect(result.diagnostics[1].severity).toBe('warning')
    expect(result.diagnostics[2].severity).toBe('error')
  })

  it('成功：ok=true 且无诊断', async () => {
    const deps = makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))
    ;(deps.compilerPort.compileProgram as jest.Mock).mockImplementation(async (_args, onProgress) => {
      onProgress({ stage: 'done', message: 'ok' })
      return { success: true }
    })
    const api = createUplcApi(deps)
    expect(await api.invoke('check.run')).toEqual({ ok: true, diagnostics: [] })
  })

  it('失败但无结构化诊断 → 用 result.error 兜底', async () => {
    const deps = makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))
    ;(deps.compilerPort.compileProgram as jest.Mock).mockResolvedValue({ success: false, error: 'wasm 挂了' })
    const api = createUplcApi(deps)
    const result = (await api.invoke('check.run')) as { ok: boolean; diagnostics: Array<{ message: string }> }
    expect(result.ok).toBe(false)
    expect(result.diagnostics[0].message).toBe('wasm 挂了')
  })
})

describe('sim.*', () => {
  const withProject = (): UplcBridgeDeps => makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))

  it('start：无工程 → -32001', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('sim.start'), BRIDGE_ERROR.NO_PROJECT)
  })

  it('start：转译失败 → {ok:false, error}', async () => {
    resolveProjectContext.mockReturnValue({ source: null, errors: ['转译炸了'], entry: null, cycleTimeMs: null, instanceName: null })
    const api = createUplcApi(withProject())
    const result = (await api.invoke('sim.start')) as { ok: boolean; error?: string }
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
  })

  it('start：成功 → loadFirmware(源码) + 尽力建调试会话 + 推 simState', async () => {
    const deps = withProject()
    const events: unknown[] = []
    const api = createUplcApi(deps)
    api.onEvent((event) => events.push(event))
    expect(await api.invoke('sim.start')).toEqual({ ok: true })
    expect(deps.simulatorPort.loadFirmware).toHaveBeenCalledWith('PROGRAM Main END_PROGRAM')
    expect(deps.debuggerPort.connect).toHaveBeenCalled()
    expect(events).toEqual([{ kind: 'simState', running: true }])
  })

  it('start：已有调试会话（用户的）→ 不重复 connect', async () => {
    const deps = withProject()
    ;(deps.debuggerPort.isConnected as jest.Mock).mockReturnValue(true)
    const api = createUplcApi(deps)
    await api.invoke('sim.start')
    expect(deps.debuggerPort.connect).not.toHaveBeenCalled()
  })

  it('stop：桥建立的会话 → 一并断开；用户的会话 → 不动', async () => {
    const deps = withProject()
    const api = createUplcApi(deps)
    await api.invoke('sim.start')
    expect(await api.invoke('sim.stop')).toEqual({ ok: true })
    expect(deps.simulatorPort.stop).toHaveBeenCalled()
    expect(deps.debuggerPort.disconnect).toHaveBeenCalled()

    const deps2 = withProject()
    ;(deps2.debuggerPort.isConnected as jest.Mock).mockReturnValue(true)
    const api2 = createUplcApi(deps2)
    await api2.invoke('sim.start')
    await api2.invoke('sim.stop')
    expect(deps2.debuggerPort.disconnect).not.toHaveBeenCalled()
  })

  it('status：未运行 → {running:false, cycle:0, msElapsed:0}', async () => {
    const api = createUplcApi(makeDeps())
    expect(await api.invoke('sim.status')).toEqual({ running: false, cycle: 0, msElapsed: 0 })
  })

  it('status：运行中 → cycle 取仿真器会话 tick', async () => {
    const deps = makeDeps({
      simulatorPort: {
        loadFirmware: jest.fn(),
        stop: jest.fn(),
        isRunning: jest.fn().mockReturnValue(true),
        getDebugVariablesList: jest.fn().mockResolvedValue({ success: true, tick: 42 }),
      },
    })
    const api = createUplcApi(deps)
    const result = (await api.invoke('sim.status')) as { running: boolean; cycle: number; msElapsed: number }
    expect(result.running).toBe(true)
    expect(result.cycle).toBe(42)
    expect(result.msElapsed).toBe(0)
    expect(deps.simulatorPort.getDebugVariablesList).toHaveBeenCalledWith([])
  })
})

describe('vars.*', () => {
  const snapshot = { COUNTER: '42', FLAG: 'true' }

  it('list：无会话 → -32002', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('vars.list'), BRIDGE_ERROR.NOT_RUNNING)
  })

  it('list：声明类型优先，值推断兜底', async () => {
    resolveProjectContext.mockReturnValue({
      source: 'PROGRAM Main VAR Counter : INT; END_VAR END_PROGRAM',
      errors: [],
      entry: 'Main',
      cycleTimeMs: 20,
      instanceName: 'Main',
    })
    const deps = makeDeps({ getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot) })
    const api = createUplcApi(deps)
    const result = (await api.invoke('vars.list')) as Array<{ name: string; type: string; value: string }>
    expect(result).toEqual([
      { name: 'COUNTER', type: 'INT', value: '42' },
      { name: 'FLAG', type: 'BOOL', value: 'true' },
    ])
  })

  it('read：命中/未命中/大小写不敏感', async () => {
    const deps = makeDeps({ getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot) })
    const api = createUplcApi(deps)
    expect(await api.invoke('vars.read', { names: ['counter', 'NOPE'] })).toEqual({
      values: { counter: '42', NOPE: null },
    })
  })

  it('read：names 非字符串数组 → -32003', async () => {
    const deps = makeDeps({ getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot) })
    const api = createUplcApi(deps)
    await expectBridgeError(api.invoke('vars.read', { names: [1] }), BRIDGE_ERROR.INVALID_PARAMS)
  })

  it('write：无会话 → -32002', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('vars.write', { name: 'COUNTER', value: '1' }), BRIDGE_ERROR.NOT_RUNNING)
  })

  it('write：按 debug-map 索引编码写入（force=false）', async () => {
    const deps = makeDeps({
      getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot),
      debuggerPort: {
        connect: jest.fn(),
        disconnect: jest.fn(),
        isConnected: jest.fn(),
        readDebugFile: jest.fn().mockResolvedValue({
          success: true,
          content: JSON.stringify({
            version: 2,
            md5: 'x',
            typeTags: {},
            arrays: [],
            leaves: [{ arrayIdx: 0, elemIdx: 1, path: 'INSTANCE0.COUNTER', type: 'INT', size: 2 }],
          }),
        }),
        setVariable: jest.fn().mockResolvedValue({ success: true }),
      },
    })
    const api = createUplcApi(deps)
    expect(await api.invoke('vars.write', { name: 'counter', value: '42' })).toEqual({ ok: true })
    const setArgs = (deps.debuggerPort.setVariable as jest.Mock).mock.calls[0]
    expect(setArgs[0]).toBe(1)
    expect(setArgs[1]).toBe(false)
    expect(setArgs[2]).toBeInstanceOf(Uint8Array)
    expect(setArgs[2].length).toBe(2)
  })

  it('force：force=true', async () => {
    const deps = makeDeps({
      getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot),
      debuggerPort: {
        connect: jest.fn(),
        disconnect: jest.fn(),
        isConnected: jest.fn(),
        readDebugFile: jest.fn().mockResolvedValue({
          success: true,
          content: JSON.stringify({ leaves: [{ arrayIdx: 0, elemIdx: 0, path: 'INSTANCE0.FLAG', type: 'BOOL', size: 1 }] }),
        }),
        setVariable: jest.fn().mockResolvedValue({ success: true }),
      },
    })
    const api = createUplcApi(deps)
    expect(await api.invoke('vars.force', { name: 'FLAG', value: 'TRUE' })).toEqual({ ok: true })
    expect((deps.debuggerPort.setVariable as jest.Mock).mock.calls[0][1]).toBe(true)
  })

  it('write：未知变量 → -32003', async () => {
    const deps = makeDeps({ getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot) })
    const api = createUplcApi(deps)
    await expectBridgeError(api.invoke('vars.write', { name: 'GHOST', value: '1' }), BRIDGE_ERROR.INVALID_PARAMS)
  })

  it('write：值与类型不匹配 → -32003', async () => {
    const deps = makeDeps({
      getActiveSessionSnapshot: jest.fn().mockResolvedValue(snapshot),
      debuggerPort: {
        connect: jest.fn(),
        disconnect: jest.fn(),
        isConnected: jest.fn(),
        readDebugFile: jest.fn().mockResolvedValue({
          success: true,
          content: JSON.stringify({ leaves: [{ arrayIdx: 0, elemIdx: 0, path: 'INSTANCE0.COUNTER', type: 'INT', size: 2 }] }),
        }),
        setVariable: jest.fn(),
      },
    })
    const api = createUplcApi(deps)
    await expectBridgeError(api.invoke('vars.write', { name: 'COUNTER', value: 'abc' }), BRIDGE_ERROR.INVALID_PARAMS)
    expect(deps.debuggerPort.setVariable).not.toHaveBeenCalled()
  })
})

describe('debug.*（接线 WebDebugSession，与调试条同一状态机）', () => {
  beforeEach(async () => {
    // 会话是文件级单例、状态在用例间共享：每个用例前归位到 idle。
    await createUplcApi(makeDeps()).invoke('debug.stop')
  })

  it('无仿真：start 进入待命（ok），state.get 可见，步进族保持待命，stop 取消', async () => {
    const api = createUplcApi(makeDeps())
    expect(await api.invoke('debug.start', {})).toEqual({ ok: true })
    const armed = (await api.invoke('state.get', {})) as { debug: { active: boolean; waiting?: boolean } }
    expect(armed.debug.active).toBe(true)
    expect(armed.debug.waiting).toBe(true)
    for (const method of ['debug.step', 'debug.stepOver', 'debug.stepOut', 'debug.continue']) {
      const state = (await api.invoke(method, {})) as { active: boolean; waiting?: boolean }
      expect(state.waiting).toBe(true)
    }
    expect(await api.invoke('debug.stop', {})).toEqual({ ok: true })
    const idle = (await api.invoke('state.get', {})) as { debug: { active: boolean } }
    expect(idle.debug.active).toBe(false)
  })

  it('断点增删清 + 求值未启动拒绝', async () => {
    const api = createUplcApi(makeDeps())

    const added = (await api.invoke('debug.addBreakpoint', { file: 'Main', line: 3 })) as {
      ok: boolean
      breakpoints: Array<{ file: string; line: number }>
    }
    expect(added.ok).toBe(true)
    expect(added.breakpoints).toEqual([{ file: 'Main', line: 3 }])

    // 重复添加幂等。
    const again = (await api.invoke('debug.addBreakpoint', { file: 'Main', line: 3 })) as { breakpoints: unknown[] }
    expect(again.breakpoints).toHaveLength(1)

    // 条件断点暂未开放。
    await expectBridgeError(api.invoke('debug.addBreakpoint', { file: 'Main', line: 3, condition: 'X > 1' }), BRIDGE_ERROR.INVALID_PARAMS)

    const removed = (await api.invoke('debug.removeBreakpoint', { file: 'Main', line: 3 })) as { breakpoints: unknown[] }
    expect(removed.breakpoints).toHaveLength(0)

    await api.invoke('debug.addBreakpoint', { file: 'Main', line: 1 })
    expect(await api.invoke('debug.clearBreakpoints', {})).toEqual({ ok: true })

    const evaluated = (await api.invoke('debug.evaluate', { expression: 'X + 1' })) as { ok: boolean }
    expect(evaluated.ok).toBe(false)
  })

  it('state.get 携带调试态', async () => {
    const api = createUplcApi(makeDeps())
    const state = (await api.invoke('state.get', {})) as { debug: { active: boolean } }
    expect(state.debug.active).toBe(false)
  })
})

describe('logs.read', () => {
  it('映射 console slice，limit 截尾', async () => {
    const logs = Array.from({ length: 150 }, (_, i) => ({ level: 'info' as const, message: `m${i}`, tstamp: new Date(i) }))
    const state = makeState()
    state.logs = logs
    const api = createUplcApi(makeDeps({}, state))
    const result = (await api.invoke('logs.read', { limit: 5 })) as { lines: Array<{ message: string; level: string; time: string }> }
    expect(result.lines).toHaveLength(5)
    expect(result.lines[4].message).toBe('m149')
    expect(result.lines[0].level).toBe('info')
    expect(typeof result.lines[0].time).toBe('string')
  })

  it('缺省 limit=100', async () => {
    const state = makeState()
    state.logs = Array.from({ length: 150 }, (_, i) => ({ message: `m${i}` }))
    const api = createUplcApi(makeDeps({}, state))
    const result = (await api.invoke('logs.read', {})) as { lines: unknown[] }
    expect(result.lines).toHaveLength(100)
  })
})

describe('分发', () => {
  it('未知方法 → -32601', async () => {
    const api = createUplcApi(makeDeps())
    await expectBridgeError(api.invoke('nope.nope'), BRIDGE_ERROR.METHOD_NOT_FOUND)
  })

  it('onEvent 退订后不再收事件', async () => {
    const deps = makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))
    const api = createUplcApi(deps)
    const seen: unknown[] = []
    const unsubscribe = api.onEvent((event) => seen.push(event))
    await api.invoke('sim.start')
    expect(seen).toHaveLength(1)
    unsubscribe()
    await api.invoke('sim.stop')
    expect(seen).toHaveLength(1)
  })
})
describe('debug.selftest（快速自测）', () => {
  const withProject = (): UplcBridgeDeps =>
    makeDeps({}, makeState({ meta: { name: 'P', path: '/webdir/p' }, data: PROJECT_DATA }))

  beforeEach(async () => {
    // 会话是文件级单例、状态在用例间共享：每个用例前归位到 idle。
    await createUplcApi(makeDeps()).invoke('debug.stop')
  })

  it('mock 端口下：debug.start 进待命，continue 保持待命，完整 trace 收尾 ok', async () => {
    const deps = withProject()
    const api = createUplcApi(deps)
    const result = (await api.invoke('debug.selftest', { cycles: 3 })) as {
      ok: boolean
      wasm: boolean
      trace: Array<{ step: string; waiting?: boolean }>
    }
    expect(result.ok).toBe(true)
    expect(result.wasm).toBe(false)
    expect(result.trace.map((entry) => entry.step)).toEqual([
      'sim.start',
      'debug.start',
      'breakpoints.load',
      'continue#1',
      'continue#2',
      'continue#3',
      'debug.stop',
    ])
    // 仿真会话是 mock 的（模块级 sim 未起）：debug.start 进待命，continue 不驱动会话。
    expect(result.trace[3].waiting).toBe(true)
    expect(deps.simulatorPort.loadFirmware).toHaveBeenCalled()
  })

  it('sim.start 失败 → 立即收工，trace 只到 sim.start', async () => {
    const deps = withProject()
    ;(deps.simulatorPort.loadFirmware as jest.Mock).mockResolvedValue({ success: false, error: '固件坏' })
    const api = createUplcApi(deps)
    const result = (await api.invoke('debug.selftest', {})) as {
      ok: boolean
      trace: Array<{ step: string; ok?: boolean; error?: string }>
    }
    expect(result.ok).toBe(false)
    expect(result.trace).toHaveLength(1)
    expect(result.trace[0]).toMatchObject({ step: 'sim.start', ok: false })
  })
})
