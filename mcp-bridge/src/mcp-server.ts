/**
 * MCP server：把契约方法面（docs/AI_BRIDGE.md）映射为 MCP tools，
 * 经 ws-hub 与浏览器里的编辑器页面通信。
 *
 * - 传输：stdio（默认）；--http 时另起 Streamable HTTP（127.0.0.1:62715/mcp，调试用，无会话）。
 * - 页面 push 的 uplc.event 转成 MCP logging notification（仅 stdio 传输可推送）。
 */
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WsHub, BridgeError } from './ws-hub';
import { TOOL_DEFS, findToolDef } from './tools';

export const MCP_SERVER_INFO = { name: 'uplc-mcp-bridge', version: '0.1.0' } as const;

const NO_PAGE_HINT =
  '编辑器页面未连接：请先在浏览器打开 UPLC Web 编辑器（页面会自动连接 ws://127.0.0.1:62714/uplc 并弹出允许确认；配对码显示在桥进程终端），然后重试。';

const LOGGING_LEVELS = new Set([
  'debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency',
]);

function textResult(text: string, isError?: boolean): CallToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/**
 * 执行一个 MCP tool 调用：无页面 → 友好错误；否则经 ws-hub 发 JSON-RPC 等回包（30s 超时）。
 * 页面错误码/消息原样透传（isError: true）。
 */
export async function callToolByName(
  hub: WsHub,
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<CallToolResult> {
  const def = findToolDef(name);
  if (!def) {
    return textResult(`未知工具：${name}`, true);
  }
  if (hub.pageCount === 0) {
    return textResult(NO_PAGE_HINT, true);
  }
  try {
    const result = await hub.request(def.method, args ?? {});
    return textResult(JSON.stringify(result ?? null, null, 2));
  } catch (err) {
    if (err instanceof BridgeError) {
      const suffix = err.data !== undefined ? `\n${JSON.stringify(err.data)}` : '';
      return textResult(`[${err.code}] ${err.message}${suffix}`, true);
    }
    return textResult(`内部错误：${(err as Error).message}`, true);
  }
}

export interface CreateMcpServerOptions {
  /** 是否把页面 uplc.event 转成 logging notification（stdio 传输用；HTTP 无状态模式推送不可达，置 false）。默认 true。 */
  wireEvents?: boolean;
}

/** 创建一个配置好的 MCP Server（ListTools / CallTool 已注册）。 */
export function createMcpServer(hub: WsHub, opts: CreateMcpServerOptions = {}): Server {
  const server = new Server(MCP_SERVER_INFO, {
    capabilities: { tools: {}, logging: {} },
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFS.map((def) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema as Tool['inputSchema'],
      ...(def.annotations ? { annotations: def.annotations as Tool['annotations'] } : {}),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) =>
    callToolByName(hub, req.params.name, req.params.arguments as Record<string, unknown> | undefined),
  );

  if (opts.wireEvents !== false) {
    hub.on('event', (params: Record<string, unknown>) => {
      const kind = typeof params.kind === 'string' ? params.kind : 'log';
      const fallback = kind === 'diagnostics' ? 'warning' : kind === 'simState' ? 'debug' : 'info';
      const level =
        typeof params.level === 'string' && LOGGING_LEVELS.has(params.level) ? params.level : fallback;
      server
        .sendLoggingMessage({
          level: level as Parameters<typeof server.sendLoggingMessage>[0]['level'],
          logger: 'uplc',
          data: params,
        })
        .catch(() => {
          /* 客户端未就绪/已断开：忽略 */
        });
    });
  }

  return server;
}

export interface HttpMcpOptions {
  host?: string;
  port: number;
  /** 端点路径，默认 /mcp */
  path?: string;
}

/**
 * 起 Streamable HTTP 端点（调试用）。无状态模式：每个请求独立的 Server+transport，
 * 不支持会话与服务端推送（事件请走 stdio）。返回 http.Server（未 listen 错误处理由调用方接线）。
 */
export function startHttpMcpServer(hub: WsHub, opts: HttpMcpOptions): http.Server {
  const host = opts.host ?? '127.0.0.1';
  const path = opts.path ?? '/mcp';
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname !== path) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `not found; MCP endpoint is ${path}` }));
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcp = createMcpServer(hub, { wireEvents: false });
    res.on('close', () => {
      void mcp.close().catch(() => undefined);
      void transport.close().catch(() => undefined);
    });
    mcp
      .connect(transport)
      .then(() => transport.handleRequest(req, res))
      .catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
      });
  });
  server.listen(opts.port, host);
  return server;
}