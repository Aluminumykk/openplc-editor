/**
 * uplc-bridge ws-client 单测：注入假 WebSocket 工厂，覆盖 JSON-RPC 往返、
 * 写入确认门禁、断线重试（10s×3）与手动断开/重连。
 */

import { BRIDGE_ERROR, BridgeError } from '../api'
import { createWsClient, type WsClientOptions, type WebSocketLike } from '../ws-client'

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = []
  sent: string[] = []
  closed = false
  onopen: ((event?: unknown) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: ((event?: unknown) => void) | null = null
  onclose: ((event?: unknown) => void) | null = null

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.onclose?.({})
  }

  /** 测试驱动：连接建立。 */
  accept(): void {
    this.onopen?.({})
  }

  /** 测试驱动：收到一条 JSON-RPC 消息。 */
  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  /** 测试驱动：收到一条原始文本（坏 JSON 等）。 */
  receiveRaw(data: string): void {
    this.onmessage?.({ data })
  }

  /** 测试驱动：意外断线（触发重试逻辑）。 */
  drop(): void {
    this.onclose?.({})
  }

  lastSent(): Record<string, unknown> {
    return JSON.parse(this.sent[this.sent.length - 1]) as Record<string, unknown>
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

function makeOptions(overrides: Partial<WsClientOptions> = {}): WsClientOptions {
  return {
    createWebSocket: (url) => new FakeWebSocket(url),
    api: {
      invoke: jest.fn().mockResolvedValue({ ok: true }),
      onEvent: jest.fn().mockReturnValue(() => undefined),
    },
    confirmWrite: jest.fn().mockReturnValue(true),
    retryDelayMs: 10_000,
    ...overrides,
  }
}

beforeEach(() => {
  FakeWebSocket.instances = []
  jest.clearAllMocks()
})

describe('连接与握手', () => {
  it('start 连默认地址；onopen 后发 hello（带版本与协议号）', () => {
    const client = createWsClient(makeOptions())
    client.start()
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(FakeWebSocket.instances[0].url).toBe('ws://127.0.0.1:62714/uplc')
    expect(client.getStatus()).toBe('connecting')

    FakeWebSocket.instances[0].accept()
    expect(client.getStatus()).toBe('connected')
    const hello = FakeWebSocket.instances[0].lastSent()
    expect(hello.method).toBe('uplc.hello')
    expect((hello.params as Record<string, unknown>).protocol).toBe(1)
    expect(typeof (hello.params as Record<string, unknown>).version).toBe('string')
  })

  it('自定义 url 生效', () => {
    const client = createWsClient(makeOptions({ url: 'ws://127.0.0.1:1/x' }))
    client.start()
    expect(FakeWebSocket.instances[0].url).toBe('ws://127.0.0.1:1/x')
  })

  it('token（localStorage）附在连接 URL 上（桥 hub 按 ?token= 校验）', () => {
    window.localStorage.setItem('uplc-bridge-token', 'abc123')
    const client = createWsClient(makeOptions())
    client.start()
    expect(FakeWebSocket.instances[0].url).toBe('ws://127.0.0.1:62714/uplc?token=abc123')
    window.localStorage.removeItem('uplc-bridge-token')
  })

  it('自动握手：页面 URL 的 ?uplc-token= 被记住并用于连接', () => {
    window.history.replaceState({}, '', '/?uplc-token=zzz9')
    try {
      const client = createWsClient(makeOptions())
      expect(window.localStorage.getItem('uplc-bridge-token')).toBe('zzz9')
      client.start()
      expect(FakeWebSocket.instances[0].url).toBe('ws://127.0.0.1:62714/uplc?token=zzz9')
    } finally {
      window.history.replaceState({}, '', '/')
      window.localStorage.removeItem('uplc-bridge-token')
    }
  })
})

describe('JSON-RPC 往返', () => {
  it('请求 → invoke → result 回包', async () => {
    const options = makeOptions()
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    ws.receive({ jsonrpc: '2.0', id: 7, method: 'state.get' })
    await flush()
    expect(options.api.invoke).toHaveBeenCalledWith('state.get', undefined)
    expect(ws.lastSent()).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } })
  })

  it('BridgeError → error 回包（带 data）', async () => {
    const options = makeOptions()
    ;(options.api.invoke as jest.Mock).mockRejectedValue(new BridgeError(BRIDGE_ERROR.NO_PROJECT, '没有工程', { hint: 1 }))
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    ws.receive({ jsonrpc: '2.0', id: 'a', method: 'project.read' })
    await flush()
    expect(ws.lastSent()).toEqual({
      jsonrpc: '2.0',
      id: 'a',
      error: { code: -32001, message: '没有工程', data: { hint: 1 } },
    })
  })

  it('普通异常 → -32603', async () => {
    const options = makeOptions()
    ;(options.api.invoke as jest.Mock).mockRejectedValue(new Error('wasm 崩了'))
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    ws.receive({ jsonrpc: '2.0', id: 2, method: 'check.run' })
    await flush()
    const response = ws.lastSent()
    expect((response.error as Record<string, unknown>).code).toBe(-32603)
    expect((response.error as Record<string, unknown>).message).toBe('wasm 崩了')
  })

  it('坏 JSON / 无 id 的通知 → 忽略，不回包', async () => {
    const options = makeOptions()
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()
    const sentBefore = ws.sent.length

    ws.receiveRaw('{not json')
    ws.receive({ jsonrpc: '2.0', method: 'uplc.event', params: {} })
    await flush()
    expect(ws.sent.length).toBe(sentBefore)
    expect(options.api.invoke).not.toHaveBeenCalled()
  })
})

describe('project.write 确认门禁', () => {
  it('拒绝 → 不调用 api，回 -32003（reason=write-denied）', async () => {
    const options = makeOptions({ confirmWrite: jest.fn().mockReturnValue(false) })
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    ws.receive({ jsonrpc: '2.0', id: 1, method: 'project.write', params: { files: [] } })
    await flush()
    expect(options.api.invoke).not.toHaveBeenCalled()
    expect(ws.lastSent()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32003, message: '用户拒绝了写入', data: { reason: 'write-denied' } },
    })
  })

  it('允许 → 正常分发', async () => {
    const options = makeOptions()
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    ws.receive({ jsonrpc: '2.0', id: 1, method: 'project.write', params: { files: [] } })
    await flush()
    expect(options.api.invoke).toHaveBeenCalledWith('project.write', { files: [] })
    expect(ws.lastSent()).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } })
  })

  it('缺省门禁：confirm 拒绝 → 拒；confirm 允许 → 记忆（localStorage）后不再问', () => {
    window.localStorage.removeItem('uplc-bridge-allowed')
    const confirmSpy = jest.spyOn(window, 'confirm').mockReturnValue(false)
    // 不注入 confirmWrite → 走缺省（localStorage + window.confirm）。
    const options: WsClientOptions = { ...makeOptions(), confirmWrite: undefined }
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    ws.receive({ jsonrpc: '2.0', id: 1, method: 'project.write', params: {} })
    confirmSpy.mockReturnValue(true)
    ws.receive({ jsonrpc: '2.0', id: 2, method: 'project.write', params: {} })
    expect(confirmSpy).toHaveBeenCalledTimes(2)
    expect(window.localStorage.getItem('uplc-bridge-allowed')).toBe('1')

    // 记忆生效后：新客户端不再弹 confirm。
    const client2 = createWsClient(makeOptions())
    client2.start()
    const ws2 = FakeWebSocket.instances[1]
    ws2.accept()
    ws2.receive({ jsonrpc: '2.0', id: 3, method: 'project.write', params: {} })
    expect(confirmSpy).toHaveBeenCalledTimes(2)

    confirmSpy.mockRestore()
    window.localStorage.removeItem('uplc-bridge-allowed')
  })
})

describe('事件转发', () => {
  it('api 事件 → uplc.event 通知；未连接时丢弃', () => {
    const listeners: Array<(event: unknown) => void> = []
    const options = makeOptions({
      api: {
        invoke: jest.fn().mockResolvedValue({ ok: true }),
        onEvent: jest.fn((listener: (event: unknown) => void) => {
          listeners.push(listener)
          return () => undefined
        }),
      },
    })
    const client = createWsClient(options)
    client.start()
    const ws = FakeWebSocket.instances[0]

    // 未连接：丢弃。
    listeners[0]?.({ kind: 'simState', running: true })
    expect(ws.sent).toHaveLength(0)

    ws.accept()
    listeners[0]?.({ kind: 'simState', running: true })
    expect(ws.lastSent()).toEqual({ jsonrpc: '2.0', method: 'uplc.event', params: { kind: 'simState', running: true } })
  })
})

describe('断线重试与手动控制', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it('意外断线 → 10s 后重试；maxRetries 次后停止', () => {
    const client = createWsClient(makeOptions({ maxRetries: 2 }))
    client.start()
    expect(FakeWebSocket.instances).toHaveLength(1)

    FakeWebSocket.instances[0].drop()
    expect(client.getStatus()).toBe('idle')
    jest.advanceTimersByTime(10_000)
    expect(FakeWebSocket.instances).toHaveLength(2)

    FakeWebSocket.instances[1].drop()
    jest.advanceTimersByTime(10_000)
    expect(FakeWebSocket.instances).toHaveLength(3)

    FakeWebSocket.instances[2].drop()
    jest.advanceTimersByTime(60_000)
    expect(FakeWebSocket.instances).toHaveLength(3) // 2 次重试用完，不再连
  })

  it('重连成功后重试计数清零', () => {
    const client = createWsClient(makeOptions({ maxRetries: 1 }))
    client.start()
    FakeWebSocket.instances[0].drop()
    jest.advanceTimersByTime(10_000)
    FakeWebSocket.instances[1].accept() // 重连成功
    FakeWebSocket.instances[1].drop() // 再断
    jest.advanceTimersByTime(10_000)
    expect(FakeWebSocket.instances).toHaveLength(3) // 计数已清零，还有重试额度
  })

  it('stop 后不再自动重试；reconnect 重新连', () => {
    const client = createWsClient(makeOptions())
    client.start()
    const ws = FakeWebSocket.instances[0]
    ws.accept()

    client.stop()
    expect(ws.closed).toBe(true)
    expect(client.getStatus()).toBe('idle')
    jest.advanceTimersByTime(60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)

    client.reconnect()
    expect(FakeWebSocket.instances).toHaveLength(2)
    FakeWebSocket.instances[1].accept()
    expect(client.getStatus()).toBe('connected')
  })

  it('连接工厂抛错 → 也走重试', () => {
    let attempts = 0
    const client = createWsClient(
      makeOptions({
        createWebSocket: () => {
          attempts += 1
          if (attempts === 1) throw new Error('boom')
          return new FakeWebSocket('ws://x')
        },
      }),
    )
    client.start()
    expect(client.getStatus()).toBe('idle')
    jest.advanceTimersByTime(10_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })
})