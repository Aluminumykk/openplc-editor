/**
 * ws-hub：浏览器编辑器页面 ↔ MCP 桥之间的 WebSocket 集线器。
 *
 * - 固定端口 62714（可覆盖），路径 /uplc，握手校验 token（查询参数 ?token=）。
 * - 维护已连接页面列表；"当前页面" = 最新连接的那个。
 * - 桥→页：JSON-RPC 请求（{jsonrpc:'2.0', id, method, params}），按 id 路由回包，30s 超时。
 * - 页→桥：JSON-RPC 回包（result/error）与事件（method:'uplc.event'，无 id）。
 *
 * 契约：docs/AI_BRIDGE.md（唯一事实源）。
 */
import { randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

export const DEFAULT_PORT = 62714;
export const WS_PATH = '/uplc';
/** 无页面 / 页面断开 / 超时 的统一错误码（契约 -32004：会话/桥已断开）。 */
export const CODE_DISCONNECTED = -32004;

/** 桥侧错误：携带契约错误码，供 MCP 工具层透传给客户端。 */
export class BridgeError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

/**
 * 最小 socket 接口：真实 ws.WebSocket 结构兼容，测试可注入假对象。
 * 只暴露 hub 用到的成员。
 */
export interface HubSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: (code?: number, reason?: unknown) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

export interface WsHubOptions {
  port?: number;
  /** 配对 token；缺省随机生成 8 位。 */
  token?: string;
  path?: string;
  /** 单次 JSON-RPC 等待回包的毫秒数，默认 30000。 */
  requestTimeoutMs?: number;
  log?: (msg: string) => void;
}

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (err: BridgeError) => void;
  timer: ReturnType<typeof setTimeout>;
  socket: HubSocket;
}

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O/1/I 等易混字符

/** 生成 8 位配对码。 */
export function generateToken(len = 8): string {
  let s = '';
  for (let i = 0; i < len; i++) s += TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)];
  return s;
}

export class WsHub extends EventEmitter {
  readonly token: string;
  readonly port: number;
  readonly path: string;
  private readonly timeoutMs: number;
  private readonly log: (msg: string) => void;
  private wss: WebSocketServer | null = null;
  /** 已连接页面，按连接顺序；末尾 = 当前页面（最新）。 */
  private pages: HubSocket[] = [];
  private pending = new Map<string, PendingCall>();
  private nextId = 1;
  private started = false;

  constructor(opts: WsHubOptions = {}) {
    super();
    this.token = opts.token ?? generateToken();
    this.port = opts.port ?? DEFAULT_PORT;
    this.path = opts.path ?? WS_PATH;
    this.timeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.log = opts.log ?? (() => undefined);
  }

  /** 当前页面（最新连接）；无连接时 null。 */
  get currentPage(): HubSocket | null {
    return this.pages.length > 0 ? this.pages[this.pages.length - 1] : null;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  /** 启动 ws 服务器；端口被占等错误以 rejection 抛出。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const wss = new WebSocketServer({ port: this.port, path: this.path });
    this.wss = wss;
    wss.on('connection', (socket, req) => {
      this.attach(socket as unknown as HubSocket, req.url ?? '');
    });
    wss.on('error', (err) => {
      this.log(`ws server error: ${err.message}`);
    });
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        wss.off('listening', onListening);
        wss.off('error', onError);
      };
      wss.once('listening', onListening);
      wss.once('error', onError);
    });
  }

  /**
   * 处理一条连接：校验路径与 token，通过则登记为页面。
   * 单独抽出以便测试用假 socket 直接驱动。
   */
  attach(socket: HubSocket, url: string): void {
    let parsed: URL;
    try {
      parsed = new URL(url, 'http://127.0.0.1');
    } catch {
      this.rejectSocket(socket, 1008, 'bad request url');
      return;
    }
    if (parsed.pathname !== this.path) {
      this.rejectSocket(socket, 1008, 'invalid path');
      return;
    }
    const token = parsed.searchParams.get('token');
    if (token !== this.token) {
      this.emit('authfail');
      this.rejectSocket(socket, 1008, 'token mismatch');
      return;
    }
    this.pages.push(socket);
    this.log(`page connected (${this.pages.length} total)`);
    this.emit('pagecount', this.pages.length);

    socket.on('message', (data) => this.onMessage(socket, data));
    socket.on('close', () => this.onClose(socket));
    socket.on('error', () => {
      /* close 事件随后到达，统一在 onClose 清理 */
    });
  }

  /**
   * 向当前页面发一次 JSON-RPC 请求并等回包。
   * 无页面 / 超时 / 页面断开 → reject(BridgeError(-32004, …))；
   * 页面回 error → reject(BridgeError(页面错误码, …))。
   */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const page = this.currentPage;
    if (!page) {
      return Promise.reject(
        new BridgeError(CODE_DISCONNECTED, '无编辑器页面连接（请先在浏览器打开 UPLC Web 编辑器并允许 AI 桥连接）'),
      );
    }
    const id = `req-${this.nextId++}`;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(CODE_DISCONNECTED, `页面在 ${this.timeoutMs}ms 内未回包（${method}）`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
        timer,
        socket: page,
      });
      try {
        page.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BridgeError(CODE_DISCONNECTED, `发送失败：${(err as Error).message}`));
      }
    });
  }

  /** 关闭全部连接与服务器（cli 退出时调用）。 */
  async close(): Promise<void> {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new BridgeError(CODE_DISCONNECTED, '桥正在关闭'));
    }
    this.pending.clear();
    for (const p of [...this.pages]) {
      try {
        p.close(1001, 'bridge shutting down');
      } catch {
        /* ignore */
      }
    }
    this.pages = [];
    const wss = this.wss;
    this.wss = null;
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }

  // ---- 内部 ----

  private rejectSocket(socket: HubSocket, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  private onMessage(socket: HubSocket, data: unknown): void {
    let text: string | null = null;
    if (typeof data === 'string') text = data;
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
    if (text === null) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      this.emit('protocol-error', 'ignored non-JSON frame');
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const m = msg as { method?: unknown; id?: unknown; params?: unknown; result?: unknown; error?: unknown };
    // 页→桥事件（无 id）
    if (m.method === 'uplc.event' && m.id === undefined) {
      this.emit('event', (m.params ?? {}) as Record<string, unknown>);
      return;
    }
    // 桥→页请求的回包
    if (m.id === undefined || m.id === null) return;
    const key = String(m.id);
    const entry = this.pending.get(key);
    if (!entry) return; // 过期/未知 id，忽略
    this.pending.delete(key);
    clearTimeout(entry.timer);
    if (m.error && typeof m.error === 'object') {
      const e = m.error as { code?: unknown; message?: unknown; data?: unknown };
      const code = typeof e.code === 'number' ? e.code : -32603;
      const message = typeof e.message === 'string' ? e.message : '页面返回错误';
      entry.reject(new BridgeError(code, message, e.data));
    } else {
      entry.resolve(m.result);
    }
  }

  private onClose(socket: HubSocket): void {
    const idx = this.pages.indexOf(socket);
    if (idx >= 0) this.pages.splice(idx, 1);
    // 该页面上在途的请求全部以 -32004 失败
    for (const [id, entry] of [...this.pending]) {
      if (entry.socket === socket) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new BridgeError(CODE_DISCONNECTED, '页面已断开'));
      }
    }
    this.emit('pagecount', this.pages.length);
  }
}