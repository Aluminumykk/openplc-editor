/**
 * UPLC AI 桥 — WebSocket 客户端（契约：docs/AI_BRIDGE.md「传输」）。
 *
 * 启动后静默连 ws://127.0.0.1:62714/uplc（桥未启动是常态：连不上不报错）；
 * token 走 URL 查询参数（桥 hub 校验，不匹配 close 1008）：页面 URL 带
 * ?uplc-token= 时自动记住（localStorage），之后每次连接都附上。
 * 连上后发 hello 握手，随后按 JSON-RPC 2.0 把桥的请求分发给 window.uplc
 * （经注入的 api.invoke），回包 result/error。页→桥事件（uplc.event）由
 * api.onEvent 转发。断线重试：10s × 3 次后停止；手动断开/重连由指示点驱动。
 *
 * project.write 的确认门禁：首次写入前 window.confirm 一次，localStorage
 * （'uplc-bridge-allowed'）记忆；拒绝 → -32003（data.reason='write-denied'）。
 */

import pkg from '../../../../../package.json'
import { BRIDGE_ERROR, BridgeError } from './api'

export const DEFAULT_WS_URL = 'ws://127.0.0.1:62714/uplc'
const ALLOWED_STORAGE_KEY = 'uplc-bridge-allowed'
const TOKEN_STORAGE_KEY = 'uplc-bridge-token'
/** 桥启动时打印带此参数的 URL；页面打开即记住 token（契约「用户粘贴或自动握手」的自动路径）。 */
const TOKEN_URL_PARAM = 'uplc-token'

/** 测试注入口：最小 WebSocket 形状（jsdom/Node 无原生 Worker 场景）。 */
export interface WebSocketLike {
  send(data: string): void
  close(): void
  onopen: ((event?: unknown) => void) | null
  onmessage: ((event: { data: string }) => void) | null
  onerror: ((event?: unknown) => void) | null
  onclose: ((event?: unknown) => void) | null
}

export type WebSocketFactory = (url: string) => WebSocketLike

export type WsStatus = 'idle' | 'connecting' | 'connected'

export interface WsClientOptions {
  url?: string
  createWebSocket?: WebSocketFactory
  /** window.uplc 的分发面（invoke + 事件订阅）。 */
  api: {
    invoke(method: string, params?: unknown): Promise<unknown>
    onEvent(listener: (event: unknown) => void): () => void
  }
  onStatus?: (status: WsStatus) => void
  /** project.write 门禁；缺省 = localStorage 记忆 + window.confirm。 */
  confirmWrite?: () => boolean
  /** 初始连接失败后的重试次数（缺省 3）。 */
  maxRetries?: number
  /** 重试间隔 ms（缺省 10_000）。 */
  retryDelayMs?: number
}

export interface WsClient {
  /** 发起连接（已在连接/已连接时为空操作）。 */
  start(): void
  /** 手动断开：关闭当前连接且不再自动重试。 */
  stop(): void
  /** 手动重连：重置重试计数后 start。 */
  reconnect(): void
  getStatus(): WsStatus
}

/** 缺省门禁：localStorage 记忆 + 一次性 window.confirm。 */
function defaultConfirmWrite(): boolean {
  try {
    if (window.localStorage.getItem(ALLOWED_STORAGE_KEY) === '1') {
      return true
    }
  } catch {
    // 隐私模式等场景读不了，走 confirm。
  }
  const ok = typeof window.confirm === 'function' ? window.confirm('允许 AI 助手连接并写入当前工程？') : false
  if (ok) {
    try {
      window.localStorage.setItem(ALLOWED_STORAGE_KEY, '1')
    } catch {
      // 写不了记忆下次再问，不阻塞。
    }
  }
  return ok
}

function readToken(): string | undefined {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? undefined
  } catch {
    return undefined
  }
}

/** 自动握手：页面 URL 带 ?uplc-token=<配对码> 时记住它（桥 CLI 打印的 URL 直接打开即连）。 */
function captureTokenFromUrl(): void {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get(TOKEN_URL_PARAM)
    if (fromUrl) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, fromUrl)
    }
  } catch {
    // 无 location 的环境（SSR/单测未注入）忽略。
  }
}

/** 契约：token 走 URL 查询参数（桥 hub 在连接握手时校验，不匹配 close 1008）。 */
function withToken(url: string, token: string | undefined): string {
  if (!token) return url
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
}

export function createWsClient(options: WsClientOptions): WsClient {
  captureTokenFromUrl()
  const url = options.url ?? DEFAULT_WS_URL
  const createWebSocket = options.createWebSocket ?? ((target: string) => new WebSocket(target) as unknown as WebSocketLike)
  const confirmWrite = options.confirmWrite ?? defaultConfirmWrite
  const maxRetries = options.maxRetries ?? 3
  const retryDelayMs = options.retryDelayMs ?? 10_000

  let status: WsStatus = 'idle'
  let socket: WebSocketLike | null = null
  let socketOpen = false
  /** 用户手动断开：onclose 不再触发自动重试。 */
  let stoppedManually = false
  let retriesUsed = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  const setStatus = (next: WsStatus): void => {
    status = next
    options.onStatus?.(next)
  }

  const send = (payload: unknown): void => {
    if (socket && socketOpen) {
      socket.send(JSON.stringify(payload))
    }
  }

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  async function dispatchRequest(message: { id: string | number; method: string; params?: unknown }): Promise<void> {
    let response: Record<string, unknown>
    try {
      if (message.method === 'project.write' && !confirmWrite()) {
        throw new BridgeError(BRIDGE_ERROR.INVALID_PARAMS, '用户拒绝了写入', { reason: 'write-denied' })
      }
      const result = await options.api.invoke(message.method, message.params)
      response = { jsonrpc: '2.0', id: message.id, result }
    } catch (error) {
      const bridgeError = error instanceof BridgeError ? error : null
      response = {
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: bridgeError?.code ?? BRIDGE_ERROR.INTERNAL,
          message: bridgeError?.message ?? (error instanceof Error ? error.message : String(error)),
          ...(bridgeError?.data !== undefined ? { data: bridgeError.data } : {}),
        },
      }
    }
    send(response)
  }

  const handleMessage = (raw: string): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null) return
    const message = parsed as { id?: unknown; method?: unknown; params?: unknown }
    if (typeof message.method !== 'string' || message.id === undefined) {
      // 桥→页的通知/回包 v1 不处理（页不主动发请求）。
      return
    }
    void dispatchRequest({ id: message.id as string | number, method: message.method, params: message.params })
  }

  const scheduleRetry = (): void => {
    if (stoppedManually || retriesUsed >= maxRetries) {
      setStatus('idle')
      return
    }
    retriesUsed += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, retryDelayMs)
  }

  const connect = (): void => {
    if (status === 'connecting' || status === 'connected') return
    stoppedManually = false
    setStatus('connecting')
    let ws: WebSocketLike
    try {
      ws = createWebSocket(withToken(url, readToken()))
    } catch {
      setStatus('idle')
      scheduleRetry()
      return
    }
    socket = ws
    ws.onopen = () => {
      socketOpen = true
      retriesUsed = 0
      setStatus('connected')
      const token = readToken()
      send({
        jsonrpc: '2.0',
        method: 'uplc.hello',
        params: { version: pkg.version, protocol: 1, ...(token !== undefined ? { token } : {}) },
      })
    }
    ws.onmessage = (event) => handleMessage(event.data)
    ws.onerror = () => {
      // 错误后浏览器必发 onclose，重试在 onclose 里统一处理。
    }
    ws.onclose = () => {
      socketOpen = false
      if (socket === ws) socket = null
      if (stoppedManually) {
        setStatus('idle')
        return
      }
      setStatus('idle')
      scheduleRetry()
    }
  }

  const stop = (): void => {
    stoppedManually = true
    clearRetryTimer()
    const current = socket
    socket = null
    socketOpen = false
    if (current) {
      current.onclose = null
      current.onmessage = null
      current.onopen = null
      current.onerror = null
      try {
        current.close()
      } catch {
        // 已关闭无所谓。
      }
    }
    setStatus('idle')
  }

  const start = (): void => {
    if (status === 'connecting' || status === 'connected') return
    clearRetryTimer()
    stoppedManually = false
    connect()
  }

  const reconnect = (): void => {
    stop()
    retriesUsed = 0
    start()
  }

  // 事件转发：api → 桥（uplc.event 通知）。订阅随页面存活；未连接时
  // send() 因 socketOpen=false 自然丢弃，重连后恢复推送。
  options.api.onEvent((event) => {
    send({ jsonrpc: '2.0', method: 'uplc.event', params: event })
  })

  return {
    start,
    stop,
    reconnect,
    getStatus: () => status,
  }
}