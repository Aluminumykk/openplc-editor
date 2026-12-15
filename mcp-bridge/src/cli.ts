#!/usr/bin/env node
/**
 * uplc-mcp-bridge 入口：起 ws-hub（页面侧）+ MCP server（AI 客户端侧）。
 *
 * 用法：node dist/cli.js [--port 62714] [--http] [--mcp-port 62715] [--token XXXX]
 * 所有提示输出走 stderr（stdout 留给 stdio MCP 协议）。
 */
import { WsHub, generateToken, DEFAULT_PORT } from './ws-hub';
import { createMcpServer, startHttpMcpServer, MCP_SERVER_INFO } from './mcp-server';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const DEFAULT_MCP_HTTP_PORT = 62715;

const USAGE = `用法: uplc-mcp-bridge [选项]

选项:
  --port <n>      页面侧 ws hub 端口（默认 ${DEFAULT_PORT}）
  --http          同时起 Streamable HTTP MCP 端点（调试用）
  --mcp-port <n>  HTTP MCP 端口（默认 ${DEFAULT_MCP_HTTP_PORT}，仅 --http 时）
  --token <t>     配对码（默认随机 8 位；也可用环境变量 UPLC_TOKEN）
  -h, --help      本帮助

启动后把「配对码」告诉浏览器里的编辑器页面（或让页面带 ?token= 连接）。`;

function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function parsePort(raw: string | undefined, flag: string): number {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n <= 0 || n > 65535) {
    fail(`${flag} 需要 1-65535 的整数端口，收到: ${raw ?? '(空)'}`);
  }
  return n;
}

interface Args {
  port: number;
  http: boolean;
  httpPort: number;
  token?: string;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { port: DEFAULT_PORT, http: false, httpPort: DEFAULT_MCP_HTTP_PORT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--port':
        out.port = parsePort(argv[++i], '--port');
        break;
      case '--mcp-port':
        out.httpPort = parsePort(argv[++i], '--mcp-port');
        break;
      case '--token':
        out.token = argv[++i] || fail('--token 需要一个值');
        break;
      case '--http':
        out.http = true;
        break;
      case '-h':
      case '--help':
        process.stderr.write(`${USAGE}\n`);
        process.exit(0);
        break;
      default:
        fail(`未知参数: ${a}（--help 查看用法）`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const token = args.token ?? process.env.UPLC_TOKEN ?? generateToken();
  const log = (msg: string): void => {
    process.stderr.write(`[uplc-mcp-bridge] ${msg}\n`);
  };

  const hub = new WsHub({ port: args.port, token, log });
  try {
    await hub.start();
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      fail(`端口 ${args.port} 已被占用——可能已有一个桥在运行，或别的程序占了该端口。`);
    }
    fail(`ws hub 启动失败: ${e.message}`);
  }

  process.stderr.write(
    [
      `${MCP_SERVER_INFO.name} v${MCP_SERVER_INFO.version} 已启动`,
      `  WS hub   : ws://127.0.0.1:${args.port}/uplc`,
      `  配对码: ${token}`,
      `  页面连接 : ws://127.0.0.1:${args.port}/uplc?token=${token}（env UPLC_TOKEN 可覆盖）`,
      `  MCP stdio: 本进程的 stdin/stdout（Claude Desktop / Cline / Kimi Code 直连）`,
      args.http ? `  MCP HTTP : http://127.0.0.1:${args.httpPort}/mcp（调试用，无状态）` : `  MCP HTTP : 未启用（--http 开启，端口 ${DEFAULT_MCP_HTTP_PORT}）`,
      '',
    ].join('\n'),
  );

  hub.on('pagecount', (n: number) => {
    log(n > 0 ? `编辑器页面已连接（当前 ${n} 个页面，使用最新连接的）` : '所有编辑器页面已断开');
  });
  hub.on('authfail', () => log('拒绝了一次 token 不匹配的页面连接'));
  hub.on('protocol-error', (msg: string) => log(`协议错误: ${msg}`));

  // ---- stdio MCP ----
  const server = createMcpServer(hub);
  server.onclose = () => {
    log('stdio 客户端已断开，退出');
    void shutdown(0);
  };
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // ---- 可选 HTTP MCP ----
  let httpServer: ReturnType<typeof startHttpMcpServer> | null = null;
  if (args.http) {
    httpServer = startHttpMcpServer(hub, { port: args.httpPort });
    httpServer.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        log(`HTTP MCP 端口 ${args.httpPort} 已被占用`);
      } else {
        log(`HTTP MCP 启动失败: ${err.message}`);
      }
      void shutdown(1);
    });
  }

  let shuttingDown = false;
  async function shutdown(code: number): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    try {
      await hub.close();
    } catch {
      /* ignore */
    }
    process.exit(code);
  }

  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('uncaughtException', (err) => {
    log(`未捕获异常: ${err.stack ?? err.message}`);
    void shutdown(1);
  });
}

main().catch((err) => {
  process.stderr.write(`[uplc-mcp-bridge] 启动失败: ${err?.stack ?? err}\n`);
  process.exit(1);
});