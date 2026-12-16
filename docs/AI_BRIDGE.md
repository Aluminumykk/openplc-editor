# UPLC 编辑器 AI 桥契约（window.uplc / uplc-mcp-bridge 共用）

> 版本：v1（2026-12-15）。页内 API（`window.uplc`）、WS 传输、MCP 桥三方的唯一事实源。
> 设计原则：方法面 = 对用户 AI 的完整操作面（工程/检查/仿真/变量/调试/日志）；
> 与 UE 嵌入桥（`window.ue`）同构，将来直接复用。

## 传输

- 页面启动后尝试连接 `ws://127.0.0.1:62714/uplc?token=<用户粘贴或自动握手>`；连不上静默（桥未启动是常态）。
- 消息 = JSON-RPC 2.0：桥→页 `{jsonrpc:'2.0', id, method, params}`；页→桥 `{jsonrpc:'2.0', id, result}` 或 `{jsonrpc:'2.0', id, error:{code,message,data?}}`。
- 页→桥事件（无需 id）：`{jsonrpc:'2.0', method:'uplc.event', params:{kind:'log'|'simState'|'diagnostics', ...}}`。
- 配对：桥启动生成 token 并打印；页面首次连接弹确认（"允许 AI 助手连接？"，localStorage 记忆）。token 不匹配 → 桥拒绝握手。

## 方法面（method = 下表名，全小驼峰）

### 工程
| method | params | result |
|---|---|---|
| `state.get` | – | `{ project: {name, path, open:boolean}, sim: {running:boolean}, wasm: boolean, version: string }` |
| `project.list` | – | `[{name, path}]` |
| `project.open` | `{path}` | `{ok:true}`（path 为 project.list 的值） |
| `project.create` | `{name, language?: 'st'\|'ld'\|'fbd'\|'il'\|'sfc'}` | `{path}` |
| `project.read` | – | `{files:[{path, content}]}`（全量工程文件，含 project.json） |
| `project.write` | `{files:[{path, content}]}` | `{ok:true}`（整文件替换语义；随后自动跑一次 `check.run`，诊断经 `uplc.event` 推送） |
| `project.close` | – | `{ok:true}` |

### 检查（rbcpp 权威诊断）
| method | params | result |
|---|---|---|
| `check.run` | – | `{ok, diagnostics:[{message, severity:'error'\|'warning', file?, line?}]}` |

### 仿真
| method | params | result |
|---|---|---|
| `sim.start` | – | `{ok, error?}` |
| `sim.stop` | – | `{ok}` |
| `sim.status` | – | `{running, cycle, msElapsed}` |

### 变量（仿真/调试会话存活时可用）
| method | params | result |
|---|---|---|
| `vars.list` | – | `[{name, type, value}]`（value 为 JSON 文本） |
| `vars.read` | `{names:string[]}` | `{values: Record<name, JSON文本\|null>}` |
| `vars.write` | `{name, value}`（value=IEC 字面量或 JSON） | `{ok}` |
| `vars.force` | `{name, value}` | `{ok}`（排队强置，下周期生效） |

### 调试（语句级；需先 `debug.start`，隐式停扫描；与调试条同一状态机）
| method | params | result |
|---|---|---|
| `debug.start` | – | `{ok}`（进入调试扫描） |
| `debug.stop` | – | `{ok}`（暂停扫描循环 + 退出调试态，会话保留） |
| `debug.step` | – | `{active, stopped, file, line, cycle, error?}`（file/line 为编辑器坐标：POU 名 + body 行号） |
| `debug.stepOver` | – | 同上 |
| `debug.stepOut` | – | 同上 |
| `debug.continue` | – | 同上（断点间链式跨周期运行，直到停住；无断点才退出调试态） |
| `debug.addBreakpoint` | `{file, line}` | `{ok, breakpoints:[{file, line}]}`（幂等；同样回写工程持久化） |
| `debug.removeBreakpoint` | `{file, line}` | `{ok, breakpoints}` |
| `debug.clearBreakpoints` | – | `{ok}` |
| `debug.evaluate` | `{expression}` | `{ok, value}`（JSON）或 `{ok:false, error}`；需停在语句上 |

`state.get` 额外携带 `debug: {active, stopped, file, line, cycle, error?}` 调试态快照。

### 日志
| method | params | result |
|---|---|---|
| `logs.read` | `{limit?:number}` | `{lines:[{time, level, message}]}` |

## 错误码

| code | 含义 |
|---|---|
| -32001 | 无打开的工程 |
| -32002 | 仿真/调试会话未运行 |
| -32003 | 参数非法（字段校验失败详情在 data） |
| -32004 | 会话/桥已断开 |
| -32603 | 内部错误（wasm 崩溃等） |

## 边界

- 所有方法幂等性或安全失败；`project.write` 是唯一破坏性写（整文件替换）。
- 浏览器 tab 关闭 = 桥收到 close，MCP 工具调用返回 -32004。
- 文件路径一律工程内相对路径（`project.json`、`pous/programs/main.st`…）；拒绝 `..`。
- wasm 未加载（胶水缺失走 mock）时 `check.run`/`sim.*` 返回明确错误，不冒充成功。
