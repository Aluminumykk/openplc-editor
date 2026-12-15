/**
 * 假页面 socket：实现 ws-hub 的 HubSocket 接口，记录发出的 JSON-RPC，
 * 可主动回包 / 回错 / 断连，用于驱动 WsHub 与 MCP 工具层。
 */
import type { HubSocket } from '../ws-hub';

export interface RpcRequest {
  jsonrpc: string;
  id: string;
  method: string;
  params: unknown;
}

export class FakeSocket implements HubSocket {
  /** 桥发出的所有帧（JSON 字符串）。 */
  readonly sent: string[] = [];
  /** close() 调用记录：[code, reason]。 */
  readonly closed: Array<[number | undefined, string | undefined]> = [];
  private msgHandlers: Array<(data: unknown) => void> = [];
  private closeHandlers: Array<(code?: number) => void> = [];
  private errHandlers: Array<(err: Error) => void> = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed.push([code, reason]);
    this.fireClose();
  }

  on(event: 'message', listener: (data: unknown) => void): void;
  on(event: 'close', listener: (code?: number, reason?: unknown) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: string, listener: (...args: any[]) => void): void {
    if (event === 'message') this.msgHandlers.push(listener);
    else if (event === 'close') this.closeHandlers.push(listener);
    else if (event === 'error') this.errHandlers.push(listener);
  }

  // ---- 测试驱动 ----

  /** 模拟页面发来一帧文本。 */
  deliver(text: string): void {
    for (const h of this.msgHandlers) h(text);
  }

  /** 模拟页面断开（不经过 close()，如网络断）。 */
  fireClose(): void {
    for (const h of this.closeHandlers) h();
  }

  /** 最近一帧桥→页请求。 */
  lastRequest(): RpcRequest {
    if (this.sent.length === 0) throw new Error('FakeSocket: 尚未收到任何请求');
    return JSON.parse(this.sent[this.sent.length - 1]) as RpcRequest;
  }

  /** 对最近一帧请求回 result。 */
  respond(result: unknown): void {
    const { id } = this.lastRequest();
    this.deliver(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  /** 对最近一帧请求回 error。 */
  respondError(code: number, message: string, data?: unknown): void {
    const { id } = this.lastRequest();
    this.deliver(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } }));
  }

  /** 模拟页面推送 uplc.event。 */
  pushEvent(params: Record<string, unknown>): void {
    this.deliver(JSON.stringify({ jsonrpc: '2.0', method: 'uplc.event', params }));
  }
}