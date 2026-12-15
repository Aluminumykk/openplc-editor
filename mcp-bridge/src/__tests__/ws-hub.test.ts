import { WsHub, generateToken, BridgeError, CODE_DISCONNECTED } from '../ws-hub';
import { FakeSocket } from './fake-socket';

const TOKEN = 'TEST1234';

function makeHub(opts: { token?: string; requestTimeoutMs?: number } = {}): WsHub {
  return new WsHub({ token: opts.token ?? TOKEN, requestTimeoutMs: opts.requestTimeoutMs });
}

function attachPage(hub: WsHub, token: string = TOKEN): FakeSocket {
  const fake = new FakeSocket();
  hub.attach(fake, `/uplc?token=${token}`);
  return fake;
}

describe('generateToken', () => {
  it('生成 8 位、无易混字符的配对码', () => {
    const t = generateToken();
    expect(t).toHaveLength(8);
    expect(t).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    expect(generateToken()).not.toBe(t); // 随机性
  });
});

describe('WsHub 握手', () => {
  it('token 正确 → 登记为页面', () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    expect(hub.pageCount).toBe(1);
    expect(hub.currentPage).toBe(fake);
    expect(fake.closed).toHaveLength(0); // 未被拒
  });

  it('token 错误 → 拒绝连接（1008），不登记', async () => {
    const hub = makeHub();
    const fake = new FakeSocket();
    const authfail = new Promise<void>((resolve) => hub.once('authfail', () => resolve()));
    hub.attach(fake, '/uplc?token=WRONGTOKEN');
    expect(fake.closed).toEqual([[1008, 'token mismatch']]);
    expect(hub.pageCount).toBe(0);
    expect(hub.currentPage).toBeNull();
    await authfail;
  });

  it('缺少 token → 拒绝', () => {
    const hub = makeHub();
    const fake = new FakeSocket();
    hub.attach(fake, '/uplc');
    expect(fake.closed).toHaveLength(1);
    expect(hub.pageCount).toBe(0);
  });

  it('路径不对 → 拒绝', () => {
    const hub = makeHub();
    const fake = new FakeSocket();
    hub.attach(fake, `/other?token=${TOKEN}`);
    expect(fake.closed).toEqual([[1008, 'invalid path']]);
    expect(hub.pageCount).toBe(0);
  });
});

describe('WsHub 多页面', () => {
  it('当前页面 = 最新连接；最新断开后回退到前一页；全部断开后清空', () => {
    const hub = makeHub();
    const f1 = attachPage(hub);
    const f2 = attachPage(hub);
    expect(hub.pageCount).toBe(2);
    expect(hub.currentPage).toBe(f2);

    f2.fireClose();
    expect(hub.pageCount).toBe(1);
    expect(hub.currentPage).toBe(f1);

    f1.fireClose();
    expect(hub.pageCount).toBe(0);
    expect(hub.currentPage).toBeNull();
  });
});

describe('WsHub JSON-RPC 路由', () => {
  it('请求帧格式正确且回包按 id 解析', async () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    const p = hub.request('state.get', {});
    const frame = fake.lastRequest();
    expect(frame.jsonrpc).toBe('2.0');
    expect(frame.method).toBe('state.get');
    expect(frame.params).toEqual({});
    expect(typeof frame.id).toBe('string');
    fake.respond({ project: { name: 'P', path: '/p', open: true }, sim: { running: false }, wasm: true, version: '1.0' });
    await expect(p).resolves.toMatchObject({ project: { name: 'P' } });
  });

  it('页面错误码原样透传为 BridgeError', async () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    const p = hub.request('check.run');
    fake.respondError(-32001, '无打开的工程', { hint: 'x' });
    const err = (await p.catch((e: unknown) => e)) as BridgeError;
    expect(err).toBeInstanceOf(BridgeError);
    expect(err).toMatchObject({ code: -32001, message: '无打开的工程', data: { hint: 'x' } });
  });

  it('无页面连接 → -32004', async () => {
    const hub = makeHub();
    await expect(hub.request('state.get')).rejects.toMatchObject({ code: CODE_DISCONNECTED });
  });

  it('超时 → -32004', async () => {
    const hub = makeHub({ requestTimeoutMs: 30 });
    attachPage(hub);
    await expect(hub.request('state.get')).rejects.toMatchObject({ code: CODE_DISCONNECTED });
  });

  it('页面断开时在途请求以 -32004 失败', async () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    const p = hub.request('state.get');
    fake.fireClose();
    await expect(p).rejects.toMatchObject({ code: CODE_DISCONNECTED });
  });

  it('未知/过期 id 的回包被忽略，不影响后续请求', async () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    fake.deliver(JSON.stringify({ jsonrpc: '2.0', id: 'stale-id', result: { junk: true } }));
    const p = hub.request('state.get');
    fake.respond({ ok: true });
    await expect(p).resolves.toEqual({ ok: true });
  });
});

describe('WsHub 事件', () => {
  it('uplc.event 帧转成 event 发射', () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    const seen: unknown[] = [];
    hub.on('event', (params) => seen.push(params));
    fake.pushEvent({ kind: 'log', level: 'info', message: 'hello' });
    expect(seen).toEqual([{ kind: 'log', level: 'info', message: 'hello' }]);
  });

  it('非 JSON 帧被忽略（protocol-error）', () => {
    const hub = makeHub();
    const fake = attachPage(hub);
    const errs: unknown[] = [];
    hub.on('protocol-error', (m) => errs.push(m));
    fake.deliver('not json{{');
    expect(errs).toHaveLength(1);
  });
});