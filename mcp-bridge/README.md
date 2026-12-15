# uplc-mcp-bridge — UPLC 编辑器 AI 桥（本地 MCP server）

让任意 MCP 客户端（Claude Desktop / Kimi Code / Cline / …）直接操作浏览器里打开的
UPLC Web 编辑器（openplc-editor fork 的纯静态 web 版）：读工程、改 ST、跑 rbcpp 检查、
起仿真、变量读写、语句级调试。

```
MCP 客户端 ⇄ (stdio / HTTP) ⇄ uplc-mcp-bridge ⇄ (ws://127.0.0.1:62714/uplc) ⇄ 编辑器页面
```

- 方法面 / JSON-RPC / 错误码 / 配对规则的唯一事实源：仓库根 `docs/AI_BRIDGE.md`。
- 本包是独立 npm 包（自有 `package.json` 与 `node_modules`），不并入编辑器 workspace，
  不进 release/web 产物。

## 安装与构建

```bash
cd mcp-bridge
npm_config_engine_strict=false npm install   # 首次；engine-strict 报错时保留该前缀
npm run build                               # tsc → dist/
```

## 启动

```bash
# 方式一（仓库根目录）：
npm_config_engine_strict=false npx .\mcp-bridge
# 方式二：
node mcp-bridge/dist/cli.js
```

可选参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port <n>` | 62714 | 页面侧 ws hub 端口 |
| `--http` | 关 | 同时起 Streamable HTTP MCP 端点（调试用） |
| `--mcp-port <n>` | 62715 | HTTP MCP 端口（仅 `--http` 时） |
| `--token <t>` | 随机 8 位 | 配对码；也可用环境变量 `UPLC_TOKEN` |

启动后终端（stderr）打印：

```
uplc-mcp-bridge v0.1.0 已启动
  WS hub   : ws://127.0.0.1:62714/uplc
  配对码: XXXXXXXX
  页面连接 : ws://127.0.0.1:62714/uplc?token=XXXXXXXX（env UPLC_TOKEN 可覆盖）
  ...
```

## 配对

1. 启动桥，记下终端里的**配对码**。
2. 在浏览器打开 UPLC Web 编辑器（须是带 AI 桥的 web 版，页面会自动尝试连接
   `ws://127.0.0.1:62714/uplc`；连不上时静默，属正常）。
3. 页面首次连接会弹确认（"允许 AI 助手连接？"，localStorage 记忆）；若页面实现为
   手动粘贴 token，把配对码填进去。token 不匹配时桥拒绝握手（close 1008）。
4. 桥终端出现「编辑器页面已连接」即配对完成。多个页面同时连接时，**最新连接的**
   页面生效；全部断开后工具调用返回"页面未连接"的友好错误。

## MCP 客户端配置

三个客户端的配置片段都是同一种 `mcpServers` JSON（stdio 型：`command` + `args`）。
把 `D:/KimiCode/UPLC/openplc-editor` 换成你的实际仓库路径。

**Claude Desktop**（`%APPDATA%\Claude\claude_desktop_config.json`）：

```json
{
  "mcpServers": {
    "uplc": {
      "command": "node",
      "args": ["D:/KimiCode/UPLC/openplc-editor/mcp-bridge/dist/cli.js"]
    }
  }
}
```

**Kimi Code**（用户级 `~/.kimi-code/mcp.json`，或仓库级 `.kimi-code/mcp.json`；
也可在 TUI 里 `/mcp-config` 交互添加）：

```json
{
  "mcpServers": {
    "uplc": {
      "command": "node",
      "args": ["D:/KimiCode/UPLC/openplc-editor/mcp-bridge/dist/cli.js"]
    }
  }
}
```

**Cline**（VS Code 扩展；MCP 设置面板添加，或编辑 `cline_mcp_settings.json`）：

```json
{
  "mcpServers": {
    "uplc": {
      "command": "node",
      "args": ["D:/KimiCode/UPLC/openplc-editor/mcp-bridge/dist/cli.js"],
      "disabled": false,
      "alwaysAllow": []
    }
  }
}
```

> 固定配对码的客户端可加环境变量：`"env": {"UPLC_TOKEN": "你自己的8位码"}`，
> 这样页面侧只需配对一次。

## 工具清单（25 个，与契约方法面一一对应）

| MCP tool | 契约 method | 用途 | 参数 |
|---|---|---|---|
| `uplc_state_get` | `state.get` | 编辑器状态（工程/仿真/wasm/版本） | – |
| `uplc_project_list` | `project.list` | 工程列表 | – |
| `uplc_project_open` | `project.open` | 打开工程 | `path` |
| `uplc_project_create` | `project.create` | 新建工程 | `name`，`language?`(st/ld/fbd/il/sfc) |
| `uplc_project_read` | `project.read` | 读全部工程文件 | – |
| `uplc_project_write` | `project.write` | **写工程文件（破坏性：整文件替换）** | `files:[{path,content}]` |
| `uplc_project_close` | `project.close` | 关闭工程 | – |
| `uplc_check_run` | `check.run` | rbcpp 权威诊断 | – |
| `uplc_sim_start` | `sim.start` | 起仿真 | – |
| `uplc_sim_stop` | `sim.stop` | 停仿真 | – |
| `uplc_sim_status` | `sim.status` | 仿真状态 | – |
| `uplc_vars_list` | `vars.list` | 变量表 | – |
| `uplc_vars_read` | `vars.read` | 读变量 | `names:string[]` |
| `uplc_vars_write` | `vars.write` | 写变量 | `name`,`value` |
| `uplc_vars_force` | `vars.force` | 强置变量（下周期生效） | `name`,`value` |
| `uplc_debug_start` | `debug.start` | 进入语句级调试 | – |
| `uplc_debug_stop` | `debug.stop` | 退出调试 | – |
| `uplc_debug_step` | `debug.step` | 单步 | – |
| `uplc_debug_step_over` | `debug.stepOver` | 步过 | – |
| `uplc_debug_step_out` | `debug.stepOut` | 步出 | – |
| `uplc_debug_continue` | `debug.continue` | 持续到断点/周期末 | – |
| `uplc_debug_add_breakpoint` | `debug.addBreakpoint` | 加断点 | `line`，`condition?` |
| `uplc_debug_clear_breakpoints` | `debug.clearBreakpoints` | 清断点 | – |
| `uplc_debug_evaluate` | `debug.evaluate` | 求值表达式 | `expression` |
| `uplc_logs_read` | `logs.read` | 读日志 | `limit?` |

行为约定：

- 无页面连接时所有工具返回友好错误（提示先开编辑器页），不会挂死。
- 页面返回的错误码/消息原样透传（`isError: true`，文本形如 `[-32001] 无打开的工程`）。
- 单次调用 30s 超时；页面断开时在途调用立即以 `-32004` 失败。
- `uplc_project_write` 标注 `destructiveHint: true`（契约中唯一破坏性写），
  客户端可据此要求人工确认；写入后编辑器自动跑一次 `check.run`。
- 页面 push 的 `uplc.event`（log/simState/diagnostics）转成 MCP **logging 消息**
  （logger=`uplc`；级别映射：log→info、simState→debug、diagnostics→warning，
  事件自带 `level` 时优先）。仅 stdio 传输可收到推送。

## HTTP 调试端点（可选）

`--http` 时在 `http://127.0.0.1:62715/mcp` 起 Streamable HTTP（无状态模式，
便于 curl/调试面板直接打）。限制：无会话、**收不到 logging 推送**（推送只走 stdio）。

## 故障排查

| 症状 | 原因与处理 |
|---|---|
| 工具一直返回「编辑器页面未连接」 | 浏览器没开编辑器页；或开的不是带 AI 桥的 web 版；或页面连接被拒（见下） |
| 页面连不上桥 | 桥没启动 / 端口被占（`netstat -ano \| findstr 62714`，或 `--port` 换端口）/ 企业代理或安全软件拦了 `ws://127.0.0.1`（把 127.0.0.1 加入直连白名单） |
| 桥日志「拒绝了一次 token 不匹配的页面连接」 | 页面带的 token 与配对码不一致：重启桥用新码，或设 `UPLC_TOKEN` 固定 |
| 启动报「端口已被占用」 | 已有另一个桥在跑，或别的程序占了 62714/62715 |
| Claude Desktop 看不到工具 | 配置 JSON 路径写错（用正斜杠 `/`）；改完要重启 Claude Desktop；看 Claude Desktop 的 MCP 日志 |
| 工具超时（30s） | 页面 JS 卡死或 wasm 未加载；看页面控制台 |

## 开发

```bash
npm test        # jest（ws-hub 握手/路由/多页面 + MCP 工具往返）
npm run build   # tsc → dist/
npx tsc --noEmit
```

源码：`src/ws-hub.ts`（页面侧 ws 集线器）、`src/tools.ts`（契约→工具映射表）、
`src/mcp-server.ts`（MCP server 与 HTTP 端点）、`src/cli.ts`（入口）。