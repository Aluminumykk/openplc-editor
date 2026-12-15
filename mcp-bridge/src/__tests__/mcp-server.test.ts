import { WsHub } from '../ws-hub';
import { callToolByName, createMcpServer } from '../mcp-server';
import { TOOL_DEFS } from '../tools';
import { FakeSocket } from './fake-socket';

/** docs/AI_BRIDGE.md 方法面全集（25 个）。 */
const CONTRACT_METHODS = [
  'state.get',
  'project.list',
  'project.open',
  'project.create',
  'project.read',
  'project.write',
  'project.close',
  'check.run',
  'sim.start',
  'sim.stop',
  'sim.status',
  'vars.list',
  'vars.read',
  'vars.write',
  'vars.force',
  'debug.start',
  'debug.stop',
  'debug.step',
  'debug.stepOver',
  'debug.stepOut',
  'debug.continue',
  'debug.addBreakpoint',
  'debug.clearBreakpoints',
  'debug.evaluate',
  'logs.read',
];

function setup(): { hub: WsHub; page: FakeSocket } {
  const hub = new WsHub({ token: 'TEST1234' });
  const page = new FakeSocket();
  hub.attach(page, '/uplc?token=TEST1234');
  return { hub, page };
}

describe('工具面与契约的一致性', () => {
  it('25 个工具，method 集合与契约方法面完全一致', () => {
    expect(TOOL_DEFS).toHaveLength(25);
    const methods = TOOL_DEFS.map((t) => t.method).sort();
    expect(methods).toEqual([...CONTRACT_METHODS].sort());
  });

  it('工具名唯一且带 uplc_ 前缀', () => {
    const names = TOOL_DEFS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^uplc_/);
  });

  it('project.write 标注 destructiveHint 且说明破坏性', () => {
    const def = TOOL_DEFS.find((t) => t.method === 'project.write');
    expect(def?.annotations?.destructiveHint).toBe(true);
    expect(def?.description).toContain('破坏性');
    // 其余工具不得误标破坏性
    for (const t of TOOL_DEFS) {
      if (t.method !== 'project.write') expect(t.annotations?.destructiveHint).toBeFalsy();
    }
  });
});

describe('MCP 工具往返（假页面）', () => {
  it('state.get：成功回包转成文本内容', async () => {
    const { hub, page } = setup();
    const p = callToolByName(hub, 'uplc_state_get', {});
    expect(page.lastRequest().method).toBe('state.get');
    page.respond({
      project: { name: 'Demo', path: '/demo', open: true },
      sim: { running: false },
      wasm: true,
      version: '1.0.0',
    });
    const res = await p;
    expect(res.isError).toBeFalsy();
    const text = (res.content[0] as { type: string; text: string }).text;
    expect(text).toContain('"name": "Demo"');
    expect(text).toContain('"wasm": true');
  });

  it('project.write：破坏性写成功往返', async () => {
    const { hub, page } = setup();
    const files = [{ path: 'pous/programs/main.st', content: 'PROGRAM main VAR END_VAR END_PROGRAM' }];
    const p = callToolByName(hub, 'uplc_project_write', { files });
    const req = page.lastRequest();
    expect(req.method).toBe('project.write');
    expect(req.params).toEqual({ files });
    page.respond({ ok: true });
    const res = await p;
    expect(res.isError).toBeFalsy();
    expect((res.content[0] as { text: string }).text).toContain('"ok": true');
  });

  it('check.run：页面错误码/消息原样透传（isError）', async () => {
    const { hub, page } = setup();
    const p = callToolByName(hub, 'uplc_check_run', {});
    expect(page.lastRequest().method).toBe('check.run');
    page.respondError(-32001, '无打开的工程');
    const res = await p;
    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain('[-32001]');
    expect(text).toContain('无打开的工程');
  });

  it('无页面连接 → 友好错误提示先开编辑器页', async () => {
    const hub = new WsHub({ token: 'TEST1234' });
    const res = await callToolByName(hub, 'uplc_state_get', {});
    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain('编辑器页面未连接');
    expect(text).toContain('UPLC Web 编辑器');
  });

  it('未知工具名 → isError', async () => {
    const { hub } = setup();
    const res = await callToolByName(hub, 'uplc_not_a_tool', {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain('未知工具');
  });
});

describe('页面事件 → MCP logging notification', () => {
  it('按 kind 映射日志级别，显式 level 优先', async () => {
    const { hub, page } = setup();
    const server = createMcpServer(hub);
    const spy = jest.spyOn(server, 'sendLoggingMessage').mockResolvedValue(undefined);

    page.pushEvent({ kind: 'log', message: 'a' });
    page.pushEvent({ kind: 'diagnostics', diagnostics: [] });
    page.pushEvent({ kind: 'simState', running: true });
    page.pushEvent({ kind: 'log', level: 'error', message: 'b' });
    // hub 的 emit 是同步的，但 sendLoggingMessage 调用在事件回调内同步发出
    await Promise.resolve();

    expect(spy).toHaveBeenCalledTimes(4);
    const levels = spy.mock.calls.map((c) => (c[0] as { level: string }).level);
    expect(levels).toEqual(['info', 'warning', 'debug', 'error']);
    for (const call of spy.mock.calls) {
      expect((call[0] as { logger: string }).logger).toBe('uplc');
    }
  });
});