/**
 * 契约方法面（docs/AI_BRIDGE.md）→ MCP tools 的一一映射。
 * schema 为手写 JSON Schema，字段照抄契约表。
 */

export interface ToolDef {
  /** MCP tool 名（uplc_ 前缀 + 契约 method 点转下划线、小驼峰转蛇形）。 */
  name: string;
  /** 契约 method 名（JSON-RPC 发给页面）。 */
  method: string;
  /** 中文说明：用途 / 参数 / 破坏性标注。 */
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

const obj = (properties: Record<string, unknown>, required?: string[]): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required && required.length > 0 ? { required } : {}),
});

const str = (description: string): Record<string, unknown> => ({ type: 'string', description });
const int = (description: string): Record<string, unknown> => ({ type: 'integer', description });

export const TOOL_DEFS: ToolDef[] = [
  // ---- 工程 ----
  {
    name: 'uplc_state_get',
    method: 'state.get',
    description:
      '读取编辑器当前状态：{ project: {name, path, open}, sim: {running}, wasm: boolean, version }。用于判断是否已打开工程、仿真是否在跑、rbcpp wasm 是否加载。无参数。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'uplc_project_list',
    method: 'project.list',
    description: '列出编辑器中的全部工程，返回 [{name, path}]。无参数。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'uplc_project_open',
    method: 'project.open',
    description: '打开一个工程。参数 path：uplc_project_list 返回的工程路径。返回 {ok:true}。',
    inputSchema: obj({ path: str('工程路径（取自 uplc_project_list 的 path 值）') }, ['path']),
  },
  {
    name: 'uplc_project_create',
    method: 'project.create',
    description:
      '新建工程。参数 name：工程名（必填）；language：语言，st|ld|fbd|il|sfc（可选，缺省 st）。返回 {path}，即新工程路径。',
    inputSchema: obj(
      {
        name: str('工程名'),
        language: {
          type: 'string',
          enum: ['st', 'ld', 'fbd', 'il', 'sfc'],
          description: 'PLC 语言（可选，缺省 st）',
        },
      },
      ['name'],
    ),
  },
  {
    name: 'uplc_project_read',
    method: 'project.read',
    description:
      '读取当前工程全部文件（含 project.json），返回 {files:[{path, content}]}。路径为工程内相对路径（如 pous/programs/main.st）。无参数。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'uplc_project_write',
    method: 'project.write',
    description:
      '【破坏性】写入工程文件：整文件替换语义（同 path 的旧内容被完全覆盖，不做增量合并），是契约中唯一破坏性写。参数 files：[{path, content}]，path 为工程内相对路径（拒绝 ..）。写入成功后编辑器自动跑一次 rbcpp 检查，诊断经 uplc.event 事件推送（MCP 侧表现为 logging 消息）。返回 {ok:true}。',
    inputSchema: obj(
      {
        files: {
          type: 'array',
          description: '要写入的文件列表（整文件替换）',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '工程内相对路径，如 pous/programs/main.st' },
              content: { type: 'string', description: '文件全文' },
            },
            required: ['path', 'content'],
          },
        },
      },
      ['files'],
    ),
    annotations: { destructiveHint: true },
  },
  {
    name: 'uplc_project_close',
    method: 'project.close',
    description: '关闭当前工程。返回 {ok:true}。无参数。',
    inputSchema: obj({}),
  },

  // ---- 检查 ----
  {
    name: 'uplc_check_run',
    method: 'check.run',
    description:
      '运行 rbcpp 编译检查（权威诊断）。返回 {ok, diagnostics:[{message, severity:"error"|"warning", file?, line?}]}。wasm 未加载时返回明确错误。无参数。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },

  // ---- 仿真 ----
  {
    name: 'uplc_sim_start',
    method: 'sim.start',
    description: '启动仿真。返回 {ok, error?}；wasm 未加载时返回明确错误。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_sim_stop',
    method: 'sim.stop',
    description: '停止仿真。返回 {ok}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_sim_status',
    method: 'sim.status',
    description: '查询仿真状态：{running, cycle, msElapsed}。无参数。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },

  // ---- 变量 ----
  {
    name: 'uplc_vars_list',
    method: 'vars.list',
    description:
      '列出全部变量 [{name, type, value}]（value 为 JSON 文本）。需仿真/调试会话存活，否则返回 -32002。无参数。',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'uplc_vars_read',
    method: 'vars.read',
    description:
      '读取指定变量的值。参数 names：变量名数组。返回 {values: {变量名: JSON文本|null}}（不存在为 null）。需仿真/调试会话存活。',
    inputSchema: obj(
      {
        names: {
          type: 'array',
          description: '要读取的变量名',
          items: { type: 'string' },
        },
      },
      ['names'],
    ),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'uplc_vars_write',
    method: 'vars.write',
    description:
      '写入变量值。参数 name：变量名；value：IEC 字面量或 JSON（字符串形式，如 "1"、"TRUE"、"{...}"）。返回 {ok}。需仿真/调试会话存活。',
    inputSchema: obj(
      {
        name: str('变量名'),
        value: str('IEC 字面量或 JSON 文本'),
      },
      ['name', 'value'],
    ),
  },
  {
    name: 'uplc_vars_force',
    method: 'vars.force',
    description:
      '强置变量（排队，下一个扫描周期生效）。参数 name：变量名；value：IEC 字面量或 JSON 文本。返回 {ok}。需仿真/调试会话存活。',
    inputSchema: obj(
      {
        name: str('变量名'),
        value: str('IEC 字面量或 JSON 文本'),
      },
      ['name', 'value'],
    ),
  },

  // ---- 调试（语句级；需先 debug.start，隐式停扫描） ----
  {
    name: 'uplc_debug_start',
    method: 'debug.start',
    description:
      '进入语句级调试扫描（隐式停止常规扫描）。后续 step/breakpoint/evaluate 均须先调用本工具。返回 {ok}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_stop',
    method: 'debug.stop',
    description: '退出调试，返回 {ok}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_step',
    method: 'debug.step',
    description: '单步执行一条语句。返回 {cycle, line, column, completed}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_step_over',
    method: 'debug.stepOver',
    description: '步过（执行当前语句，不进入子调用/FB 体）。返回 {cycle, line, column, completed}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_step_out',
    method: 'debug.stepOut',
    description: '步出（执行到当前过程/块返回）。返回 {cycle, line, column, completed}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_continue',
    method: 'debug.continue',
    description: '连续执行到断点或周期末。返回 {cycle, line, column, completed}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_add_breakpoint',
    method: 'debug.addBreakpoint',
    description:
      '添加断点。参数 line：行号（必填）；condition：条件断点表达式（可选，仅当为真时停）。返回 {ok}。',
    inputSchema: obj(
      {
        line: int('断点行号'),
        condition: str('条件断点表达式（可选）'),
      },
      ['line'],
    ),
  },
  {
    name: 'uplc_debug_clear_breakpoints',
    method: 'debug.clearBreakpoints',
    description: '清除全部断点。返回 {ok}。无参数。',
    inputSchema: obj({}),
  },
  {
    name: 'uplc_debug_evaluate',
    method: 'debug.evaluate',
    description: '在调试会话中求值表达式。参数 expression：表达式文本。返回 {value}（JSON）；求值失败返回错误。',
    inputSchema: obj({ expression: str('要计算的表达式') }, ['expression']),
    annotations: { readOnlyHint: true },
  },

  // ---- 日志 ----
  {
    name: 'uplc_logs_read',
    method: 'logs.read',
    description: '读取编辑器日志。参数 limit：最多读取条数（可选）。返回 {lines:[{time, level, message}]}。',
    inputSchema: obj({ limit: int('最多返回的日志条数（可选）') }),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
];

const byName = new Map(TOOL_DEFS.map((t) => [t.name, t]));

export function findToolDef(name: string): ToolDef | undefined {
  return byName.get(name);
}