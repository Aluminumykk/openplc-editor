/**
 * web compiler-adapter 单测：试编译 → rbcpp 诊断回指。
 *
 * 会话工厂全部注入（jsdom 无 Worker）：真会话用 isWasm=true 的假会话，
 * mock 降级用 createMockSession（isWasm=false）直接验证"不拿 mock 冒充
 * 编译通过"的门禁。
 */

import type { CompileProgressEvent, PLCProjectData } from '../../../shared/ports/types'
import type { CreateWasmSessionOptions, WasmSession } from '../wasm'
import { createMockSession } from '../wasm'
import { createWebCompilerAdapter } from '../compiler-adapter'
import { t } from '../i18n-web'

// ---------------------------------------------------------------------------
// 工程夹具：一个最小 ST 工程（Main 程序 + 20ms 任务 + 实例）
// ---------------------------------------------------------------------------

function projectData(): PLCProjectData {
  return {
    dataTypes: [],
    pous: [
      {
        name: 'Main',
        pouType: 'program',
        interface: {
          variables: [
            { name: 'Counter', type: { definition: 'base-type', value: 'INT' }, location: '', documentation: '' },
          ],
        },
        body: { language: 'st', value: 'Counter := Counter + 1;' },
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
}

/** 转译必失败的工程：Interrupt 任务信号源为空 → 配置段抛错（确定性失败点）。 */
function brokenProjectData(): PLCProjectData {
  return {
    ...projectData(),
    configurations: {
      resource: {
        tasks: [{ name: 'Odd', triggering: 'Interrupt', interval: '', priority: 0 }],
        instances: [],
        globalVariables: [],
      },
    },
  }
}

function fakeSession(overrides: Partial<WasmSession> = {}): WasmSession {
  return {
    isWasm: true,
    step: async () => ({ cycle: 1, variables: [] }),
    stepTraced: async () => ({ cycle: 1, variables: [], trace: [] }),
    snapshot: async () => ({}),
    read: async () => null,
    write: async () => undefined,
    force: async () => undefined,
    debugBegin: async () => undefined,
    debugStep: async () => ({ cycle: 0, line: null, column: null, completed: true }),
    debugStepOver: async () => ({ cycle: 0, line: null, column: null, completed: true }),
    debugStepOut: async () => ({ cycle: 0, line: null, column: null, completed: true }),
    debugContinue: async () => ({ cycle: 0, line: null, column: null, completed: true }),
    debugAddBreakpoint: async () => undefined,
    debugClearBreakpoints: async () => undefined,
    debugEvaluate: async () => null,
    destroy: async () => undefined,
    ...overrides,
  }
}

function collectEvents(): { events: CompileProgressEvent[]; onProgress: (event: CompileProgressEvent) => void } {
  const events: CompileProgressEvent[] = []
  return { events, onProgress: (event) => events.push(event) }
}

describe('compileProgram（wasm 可用）', () => {
  it('试编译成功 → done 事件 + {success:true, programSt=全量 ST}', async () => {
    const seen: CreateWasmSessionOptions[] = []
    const adapter = createWebCompilerAdapter({
      createSession: async (options) => {
        seen.push(options)
        return fakeSession()
      },
    })
    const { events, onProgress } = collectEvents()

    const result = await adapter.compileProgram!(
      { projectData: projectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(true)
    expect(result.programSt).toContain('PROGRAM Main')
    expect(events.some((event) => event.stage === 'done')).toBe(true)
    // 会话入参：入口 = instances[0].program，时钟 = 任务 interval。
    expect(seen[0].entry).toBe('Main')
    expect(seen[0].cycleTimeMs).toBe(20)
  })

  it('rbcpp 构造失败 → 逐条诊断进 error 事件（带 compileError），返回 success:false', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async () => {
        throw new Error('parse failed: expected END_PROGRAM; unknown type NOSUCHTYPE')
      },
    })
    const { events, onProgress } = collectEvents()

    const result = await adapter.compileProgram!(
      { projectData: projectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(false)
    expect(result.error).toContain('parse failed')
    const errorEvents = events.filter((event) => event.stage === 'error')
    expect(errorEvents).toHaveLength(2)
    expect(errorEvents[0].compileError?.message).toBe('expected END_PROGRAM')
    expect(errorEvents[1].compileError?.message).toBe('unknown type NOSUCHTYPE')
    // 当前 rbcpp 错误文本不带 span：line/column 落 0（不造假行号）。
    expect(errorEvents[0].compileError?.line).toBe(0)
    expect(errorEvents[0].compileError?.severity).toBe('error')
  })

  it('错误文本若带 render() span（--> source:line:col）→ 行号列号被提取', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async () => {
        throw new Error('check failed: unknown type NOSUCHTYPE\n  --> <memory>:3:12')
      },
    })
    const { events, onProgress } = collectEvents()

    await adapter.compileProgram!({ projectData: projectData(), boardTarget: '', projectPath: '/p' }, onProgress)

    const compileError = events.find((event) => event.compileError)?.compileError
    expect(compileError?.line).toBe(3)
    expect(compileError?.column).toBe(12)
  })

  it('非诊断类失败（超时/传输错）→ 单条 error 事件、无 compileError', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async () => {
        throw new Error('调用 step 超时（10000ms），worker 已终止')
      },
    })
    const { events, onProgress } = collectEvents()

    const result = await adapter.compileProgram!(
      { projectData: projectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(false)
    const errorEvents = events.filter((event) => event.stage === 'error')
    expect(errorEvents).toHaveLength(1)
    expect(errorEvents[0].compileError).toBeUndefined()
  })
})

describe('compileProgram（wasm 不可用 / 转译失败）', () => {
  it('mock 降级会话（isWasm=false）→ 维持明确报错，不拿 mock 冒充通过', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async (options) => createMockSession(options),
    })
    const { events, onProgress } = collectEvents()

    const result = await adapter.compileProgram!(
      { projectData: projectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(false)
    expect(result.error).toBe(t('compiler.notAvailable'))
    expect(events.some((event) => event.stage === 'error')).toBe(true)
  })

  it('转译失败 → st 阶段 error 事件 + success:false', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async () => fakeSession(),
    })
    const { events, onProgress } = collectEvents()

    const result = await adapter.compileProgram!(
      { projectData: brokenProjectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(false)
    const stError = events.find((event) => event.stage === 'st' && event.level === 'error')
    expect(stError).toBeDefined()
  })
})

describe('compileForDebug / compileToWasm', () => {
  it('compileForDebug 成功 → md5（FNV-1a 8 位 hex）', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async () => fakeSession(),
    })
    const { onProgress } = collectEvents()

    const result = await adapter.compileForDebug!(
      { projectData: projectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(true)
    expect(result.md5).toMatch(/^[0-9a-f]{8}$/)
  })

  it('compileForDebug 失败 → success:false + error 事件', async () => {
    const adapter = createWebCompilerAdapter({
      createSession: async () => {
        throw new Error('check failed: bad')
      },
    })
    const { events, onProgress } = collectEvents()

    const result = await adapter.compileForDebug!(
      { projectData: projectData(), boardTarget: '', projectPath: '/p' },
      onProgress,
    )

    expect(result.success).toBe(false)
    expect(events.some((event) => event.stage === 'error')).toBe(true)
  })

  it('compileToWasm 维持不支持', async () => {
    const adapter = createWebCompilerAdapter()
    const result = await adapter.compileToWasm!({} as never)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBe(t('compiler.notAvailable'))
    }
  })
})