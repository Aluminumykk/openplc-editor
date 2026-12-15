import { createWasmSession, isWasmRuntimeLive } from '../client'
import { createMockSession, extractInitialVariables } from '../mock'
import { WasmSessionError } from '../types'
import type { ClientMessage, WorkerMessage } from '../types'

// ---------------------------------------------------------------------------
// 假 worker：模拟 worker.ts 的握手与 RPC 行为
// ---------------------------------------------------------------------------

interface FakeWorkerBehavior {
  /** init 握手应答：live=正常；unavailable=胶水缺失；error=源码级错误。 */
  handshake?: 'live' | 'unavailable' | 'error'
  /** true：call 一律不应答（测超时）。 */
  hangOnCall?: boolean
  /** true：init 不应答（测握手超时）。 */
  hangOnInit?: boolean
  /** call 应答前的自定义处理；返回 undefined 走默认应答。 */
  onCall?: (message: Extract<ClientMessage, { kind: 'call' }>) => void
}

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  terminated = false
  readonly sent: ClientMessage[] = []

  constructor(private readonly behavior: FakeWorkerBehavior = {}) {}

  postMessage(message: ClientMessage): void {
    this.sent.push(message)
    setTimeout(() => this.deliver(message), 0)
  }

  terminate(): void {
    this.terminated = true
  }

  emit(message: WorkerMessage): void {
    this.onmessage?.(new MessageEvent('message', { data: message }))
  }

  private deliver(message: ClientMessage): void {
    if (this.terminated) {
      return
    }
    if (message.kind === 'init') {
      if (this.behavior.hangOnInit) {
        return
      }
      const status = this.behavior.handshake ?? 'live'
      this.emit({ kind: 'ready', id: message.id, status, message: status === 'error' ? '语法错误：第 3 行' : undefined })
      return
    }
    if (message.kind === 'call') {
      if (this.behavior.hangOnCall) {
        return
      }
      if (this.behavior.onCall) {
        // onCall 全权接管该 call 的应答（自定义 value / 不应答）。
        this.behavior.onCall(message)
        return
      }
      this.emit({ kind: 'result', id: message.id, value: '{"ok":true}' })
    }
  }
}

function fakeWorker(behavior: FakeWorkerBehavior = {}): FakeWorker {
  return new FakeWorker(behavior)
}

const SOURCE = [
  'PROGRAM Main',
  'VAR',
  '  MotorRun : BOOL;',
  '  Counter : INT := 0;',
  'END_VAR',
  '  MotorRun := Counter > 10;',
  'END_PROGRAM',
].join('\n')

// ---------------------------------------------------------------------------
// 降级路径：worker 报 unavailable → mock
// ---------------------------------------------------------------------------

describe('createWasmSession 降级', () => {
  it('worker 报 unavailable 时降级为 mock 会话', async () => {
    const fake = fakeWorker({ handshake: 'unavailable' })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })

    expect(session.isWasm).toBe(false)
    expect(isWasmRuntimeLive()).toBe(false)
    expect(fake.terminated).toBe(true)

    const result = await session.step()
    expect(result.cycle).toBe(1)
  })

  it('worker 脚本加载失败（onerror）时降级为 mock 会话', async () => {
    const fake = fakeWorker({ hangOnInit: true })
    const session = await createWasmSession(
      { source: SOURCE, timeoutMs: 30 },
      {
        createWorker: () => {
          setTimeout(() => {
            fake.onerror?.(new ErrorEvent('error', { message: '404' }))
          }, 5)
          return fake as unknown as Worker
        },
      },
    )
    expect(session.isWasm).toBe(false)
    expect(fake.terminated).toBe(true)
  })

  it('Worker 构造失败时降级为 mock 会话', async () => {
    const session = await createWasmSession(
      { source: SOURCE },
      {
        createWorker: () => {
          throw new Error('Worker is not defined')
        },
      },
    )
    expect(session.isWasm).toBe(false)
    const result = await session.step()
    expect(result.cycle).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// 源码级错误：不降级，直接 reject
// ---------------------------------------------------------------------------

describe('createWasmSession 源码级错误', () => {
  it('握手报 error（解析失败）时 reject 且不降级 mock', async () => {
    const fake = fakeWorker({ handshake: 'error' })
    await expect(
      createWasmSession({ source: 'PROGRAM broken' }, { createWorker: () => fake as unknown as Worker }),
    ).rejects.toThrow(WasmSessionError)
    expect(fake.terminated).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 真实路径：RPC 契约
// ---------------------------------------------------------------------------

describe('createWasmSession 真实会话', () => {
  it('step 解析 cycle/variables，isWasm=true 且 isWasmRuntimeLive=true', async () => {
    const fake = fakeWorker({
      onCall: (message) => {
        if (message.method === 'step') {
          setTimeout(
            () =>
              fake.emit({
                kind: 'result',
                id: message.id,
                value: '{"cycle":1,"variables":[{"name":"MotorRun","value":"false"}]}',
              }),
            0,
          )
        }
      },
    })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })

    expect(session.isWasm).toBe(true)
    expect(isWasmRuntimeLive()).toBe(true)

    const result = await session.step()
    expect(result).toEqual({ cycle: 1, variables: [{ name: 'MotorRun', value: 'false' }], trace: undefined })
  })

  it('snapshot 返回 Record<string,string>', async () => {
    const fake = fakeWorker({
      onCall: (message) => {
        if (message.method === 'snapshot') {
          setTimeout(() => fake.emit({ kind: 'result', id: message.id, value: '{"MotorRun":"false","Counter":"0"}' }), 0)
        }
      },
    })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })
    await expect(session.snapshot()).resolves.toEqual({ MotorRun: 'false', Counter: '0' })
  })

  it('wasm 返回 {"error":..} 时 reject 并携带错误文本', async () => {
    const fake = fakeWorker({
      onCall: (message) => {
        if (message.method === 'step') {
          setTimeout(() => fake.emit({ kind: 'result', id: message.id, value: '{"error":"INT 溢出"}' }), 0)
        }
      },
    })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })
    await expect(session.step()).rejects.toThrow('INT 溢出')
  })

  it('read：未知变量（"null"）返回 null，其余返回 JSON 文本', async () => {
    const fake = fakeWorker({
      onCall: (message) => {
        if (message.method === 'read') {
          const [name] = message.args as string[]
          const value = name === 'Counter' ? '0' : 'null'
          setTimeout(() => fake.emit({ kind: 'result', id: message.id, value }), 0)
        }
      },
    })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })
    await expect(session.read('Counter')).resolves.toBe('0')
    await expect(session.read('Nope')).resolves.toBeNull()
  })

  it('write/force/debugAddBreakpoint 按协议透传参数', async () => {
    const fake = fakeWorker()
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })

    await session.write('MotorRun', 'true')
    await session.force('Counter', '5')
    await session.debugAddBreakpoint(10, 'Counter > 3')
    await session.debugClearBreakpoints()

    const calls = fake.sent.filter((message) => message.kind === 'call')
    expect(calls).toHaveLength(4)
    expect(calls[0]).toMatchObject({ kind: 'call', method: 'write', args: ['MotorRun', 'true'] })
    expect(calls[1]).toMatchObject({ kind: 'call', method: 'force', args: ['Counter', '5'] })
    expect(calls[2]).toMatchObject({ kind: 'call', method: 'debug_add_breakpoint', args: [10, 'Counter > 3'] })
    expect(calls[3]).toMatchObject({ kind: 'call', method: 'debug_clear_breakpoints', args: [] })
  })

  it('debug 步进方法解析 DebugStepResult', async () => {
    const fake = fakeWorker({
      onCall: (message) => {
        if (message.method === 'debug_step') {
          setTimeout(
            () => fake.emit({ kind: 'result', id: message.id, value: '{"cycle":0,"line":3,"column":2,"completed":false}' }),
            0,
          )
        }
      },
    })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })
    await expect(session.debugStep()).resolves.toEqual({ cycle: 0, line: 3, column: 2, completed: false })
  })
})

// ---------------------------------------------------------------------------
// 超时 / 致命错误 / 销毁
// ---------------------------------------------------------------------------

describe('createWasmSession 超时与销毁', () => {
  it('RPC 超时：reject(kind=timeout) 并终止 worker，后续调用 rejected(destroyed)', async () => {
    const fake = fakeWorker({ hangOnCall: true })
    const session = await createWasmSession(
      { source: SOURCE, timeoutMs: 30 },
      { createWorker: () => fake as unknown as Worker },
    )

    const error = await session.step().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WasmSessionError)
    expect((error as WasmSessionError).kind).toBe('timeout')
    expect(fake.terminated).toBe(true)

    await expect(session.step()).rejects.toThrow(WasmSessionError)
  })

  it('worker fatal：在途调用 reject，会话判死', async () => {
    const fake = fakeWorker({ hangOnCall: true })
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })

    const stepPromise = session.step()
    setTimeout(() => fake.emit({ kind: 'fatal', error: 'out of memory' }), 5)

    await expect(stepPromise).rejects.toThrow('out of memory')
    expect(fake.terminated).toBe(true)
    await expect(session.snapshot()).rejects.toThrow(WasmSessionError)
  })

  it('destroy() 终止 worker，此后一切调用 reject(destroyed)，幂等', async () => {
    const fake = fakeWorker()
    const session = await createWasmSession({ source: SOURCE }, { createWorker: () => fake as unknown as Worker })

    await session.destroy()
    await session.destroy() // 幂等
    expect(fake.terminated).toBe(true)

    await expect(session.step()).rejects.toMatchObject({ kind: 'destroyed' })
    await expect(session.snapshot()).rejects.toMatchObject({ kind: 'destroyed' })
  })
})

// ---------------------------------------------------------------------------
// mock 会话契约
// ---------------------------------------------------------------------------

describe('mock 会话', () => {
  it('extractInitialVariables 提取 VAR 块变量与初值', () => {
    const variables = extractInitialVariables(SOURCE)
    expect(variables.get('MotorRun')).toBe('0')
    expect(variables.get('Counter')).toBe('0')
  })

  it('step 递增 cycle，变量恒为初始 snapshot', async () => {
    const session = createMockSession({ source: SOURCE })
    const first = await session.step()
    const second = await session.step()
    expect(first.cycle).toBe(1)
    expect(second.cycle).toBe(2)
    expect(second.variables).toEqual(first.variables)
    expect(second.variables).toContainEqual({ name: 'Counter', value: '0' })
  })

  it('write 更新内存表，read/snapshot 可见；未知变量 read 返回 null', async () => {
    const session = createMockSession({ source: SOURCE })
    await session.write('MotorRun', 'true')
    await expect(session.read('MotorRun')).resolves.toBe('true')
    const snapshot = await session.snapshot()
    expect(snapshot.MotorRun).toBe('true')
    await expect(session.read('Nope')).resolves.toBeNull()
  })

  it('destroy 后一切调用 reject(destroyed)', async () => {
    const session = createMockSession({ source: SOURCE })
    await session.destroy()
    await expect(session.step()).rejects.toMatchObject({ kind: 'destroyed' })
    await expect(session.snapshot()).rejects.toMatchObject({ kind: 'destroyed' })
  })

  it('isWasm=false', () => {
    expect(createMockSession({ source: SOURCE }).isWasm).toBe(false)
  })
})