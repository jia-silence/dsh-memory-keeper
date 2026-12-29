import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  SETTINGS_PATH, SETTINGS_GLOBAL, SETTINGS_TOKEN_HEADER,
  publicConfig, validatePatch, applyConfigPatch, diffSettings, createSettingsServer,
} from '../settings.js';
import { _internals } from '../index.js';
import { VERSION } from '../core.js';

const BASE_CONFIG = { timezone: 'America/Toronto', hour: 23, minute: 30, scanHours: 24, dailyInjectMaxChars: 3200 };

class FakeRes {
  constructor() { this.statusCode = 0; this.headers = {}; this.body = ''; this.writableEnded = false; this.headersSent = false; }
  writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; this.headersSent = true; }
  end(body) { if (body) this.body += String(body); this.writableEnded = true; if (this.onEnd) this.onEnd(); }
}

function fakeReq({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.destroy = () => {};
  const emit = () => {
    if (body !== undefined) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      req.emit('data', buf);
    }
    req.emit('end');
  };
  queueMicrotask(emit);
  return req;
}

async function invoke(handler, opts) {
  const res = new FakeRes();
  const done = new Promise((resolve) => { res.onEnd = resolve; });
  await handler(fakeReq(opts), res);
  await done;
  let json = null;
  try { json = res.body ? JSON.parse(res.body) : null; } catch { json = null; }
  return { status: res.statusCode, headers: res.headers, json, raw: res.body };
}

function mount({ editor, config = { ...BASE_CONFIG }, status = { ok: true, version: VERSION }, log, onManualRun } = {}) {
  let registered = null;
  let injectTable = null;
  let offIndex = 0;
  const handler = null;
  const webServer = {
    port: 4321,
    getOrigin: () => 'http://127.0.0.1:4321',
    register(route) { registered = route; return () => { route.disposed = true; }; },
  };
  const pluginCtx = {
    get: (name) => (name === 'configEditor' ? (editor === undefined ? { entries: () => [], documentPath: '' } : editor) : null),
    fiber: { entry: { options: { name: 'memory-keeper', config: { ...BASE_CONFIG } } } },
  };
  const ctx = {
    get: (name) => (name === 'webServer' ? webServer : null),
    on: (event, cb) => {
      if (event === 'webserver/index-inject') {
        injectTable = [];
        cb(injectTable);
        return () => { offIndex += 1; };
      }
      return null;
    },
  };
  let configState = { ...config };
  const server = createSettingsServer({
    ctx, pluginCtx, getConfig: () => publicConfig(configState), getStatus: () => status, log, onManualRun,
  });
  return {
    server, webServer, pluginCtx, get route() { return registered; }, get injectTable() { return injectTable; }, get offIndex() { return offIndex; },
    setConfig: (c) => { configState = c; },
  };
}

function tokenFrom(server) {
  const m = /[?&]token=([a-f0-9]+)/.exec(server.url);
  assert.ok(m, '入口 URL 应带 token');
  return m[1];
}

test('publicConfig 只返回白名单设置并填默认值', () => {
  const visible = publicConfig({ ...BASE_CONFIG, secret: 's', scripts: { backup: 'x' }, workspace: 'D:\\private' });
  assert.deepEqual(visible, BASE_CONFIG);
  assert.equal(Object.keys(visible).length, 5);
  assert.equal(publicConfig({}).timezone, 'America/Toronto');
  assert.equal(publicConfig({}).hour, 3);
  assert.equal(publicConfig({}).minute, 0);
  assert.equal(publicConfig({}).scanHours, 24);
  assert.equal(publicConfig({}).dailyInjectMaxChars, 3200);
});

test('validatePatch 接受合法值并去掉时区首尾空格', () => {
  assert.deepEqual(validatePatch({ timezone: '  Asia/Shanghai  ', hour: 0, minute: 59, scanHours: 1, dailyInjectMaxChars: 0 }), {
    timezone: 'Asia/Shanghai', hour: 0, minute: 59, scanHours: 1, dailyInjectMaxChars: 0,
  });
  assert.deepEqual(validatePatch({ hour: 23, minute: 0, scanHours: 720, dailyInjectMaxChars: 200000 }),
    { hour: 23, minute: 0, scanHours: 720, dailyInjectMaxChars: 200000 });
  assert.deepEqual(validatePatch({ timezone: 'Etc/GMT+5' }), { timezone: 'Etc/GMT+5' });
  assert.deepEqual(validatePatch({}), {});
});

test('validatePatch 拒绝未知字段、坏时区和越界值', () => {
  const bad = [
    null, [], 'x',
    { unknown: 1 }, { workspace: '/tmp' }, { scripts: { backup: 'x' } },
    { timezone: '' }, { timezone: '   ' }, { timezone: 5 }, { timezone: 'Mars/Olympus' }, { timezone: 'America/Toronto; touch x' },
    { timezone: 'x'.repeat(65) },
    { hour: -1 }, { hour: 24 }, { hour: 12.5 }, { hour: '12' }, { minute: -1 }, { minute: 60 }, { minute: 1.2 },
    { scanHours: 0 }, { scanHours: 721 }, { scanHours: 24.5 }, { dailyInjectMaxChars: -1 }, { dailyInjectMaxChars: 200001 }, { dailyInjectMaxChars: 1.5 },
  ];
  for (const patch of bad) {
    assert.throws(() => validatePatch(patch), Error, `应拒绝：${JSON.stringify(patch)}`);
  }
});

test('applyConfigPatch 保留 scripts/manifestFile 等其它字段，diffSettings 只比较白名单', () => {
  const raw = { hour: 23, scripts: { backup: 'x.ps1' }, manifestFile: 'm.json', custom: { a: 1 } };
  const next = applyConfigPatch(raw, { hour: 22 });
  assert.deepEqual(next, { hour: 22, scripts: { backup: 'x.ps1' }, manifestFile: 'm.json', custom: { a: 1 } });
  assert.deepEqual(raw, { hour: 23, scripts: { backup: 'x.ps1' }, manifestFile: 'm.json', custom: { a: 1 } }, '不应改动入参');
  assert.deepEqual(applyConfigPatch(null, { minute: 5 }), { minute: 5 });
  assert.deepEqual(diffSettings(BASE_CONFIG, { ...BASE_CONFIG, hour: 22, minute: 30 }), ['hour']);
  assert.deepEqual(diffSettings(BASE_CONFIG, { ...BASE_CONFIG }), []);
});

test('没有 webServer 时不注册设置页', () => {
  const server = createSettingsServer({ ctx: { get: () => null }, pluginCtx: {}, getConfig: () => publicConfig({}), getStatus: () => ({}) });
  assert.equal(server, null);
});

test('注册带 token 的入口、注入全局变量、dispose 清理', () => {
  const m = mount();
  assert.ok(m.server);
  assert.equal(m.route.kind, 'prefix');
  assert.equal(m.route.path, SETTINGS_PATH);
  assert.equal(typeof m.route.handler, 'function');
  const token = tokenFrom(m.server);
  assert.equal(token.length, 64);
  assert.equal(m.injectTable.length, 1);
  assert.equal(m.injectTable[0].name, SETTINGS_GLOBAL);
  assert.equal(m.injectTable[0].value.url, m.server.url);
  m.server.dispose();
  assert.equal(m.route.disposed, true);
  assert.equal(m.offIndex, 1);
});

test('token 在同一进程内跨插件重载复用：热重载后旧页面手里的 token 仍然有效', async () => {
  const first = mount();
  const tokenA = tokenFrom(first.server);
  first.server.dispose();

  const second = mount();
  const tokenB = tokenFrom(second.server);
  assert.equal(tokenB, tokenA, '重载后沿用同一进程 token');

  // 模拟 DSH Desktop 只在启动时采集过一次页面注入：客户端手里是旧 token，请求打到新实例。
  const state = await invoke(second.route.handler, {
    url: SETTINGS_PATH + '/api/state',
    headers: { [SETTINGS_TOKEN_HEADER]: tokenA },
  });
  assert.equal(state.status, 200);
  second.server.dispose();
});

test('状态接口校验 token，并只返回白名单配置', async () => {
  const m = mount({ config: { ...BASE_CONFIG, secret: 'hidden', scripts: { backup: 'x' } } });
  const token = tokenFrom(m.server);
  const handler = m.route.handler;
  assert.equal((await invoke(handler, { url: SETTINGS_PATH + '/api/state' })).status, 401);
  assert.equal((await invoke(handler, { url: SETTINGS_PATH + '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: 'x'.repeat(64) } })).status, 401);
  assert.equal((await invoke(handler, { url: SETTINGS_PATH + '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: token.slice(0, 63) } })).status, 401);
  const ok = await invoke(handler, { url: SETTINGS_PATH + '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: token } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.config, BASE_CONFIG);
  assert.equal(ok.raw.includes('hidden'), false);
  assert.deepEqual(ok.json.status, { ok: true, version: VERSION });
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  // 宿主剥掉前缀的形态也可用
  const stripped = await invoke(handler, { url: '/api/state', headers: { [SETTINGS_TOKEN_HEADER]: token } });
  assert.equal(stripped.status, 200);
  assert.equal((await invoke(handler, { url: '/api/other', headers: { [SETTINGS_TOKEN_HEADER]: token } })).status, 404);
});

test('保存走 configEditor：只合并白名单字段、保留原始其它字段', async () => {
  const raw = { timezone: 'America/Toronto', hour: 23, minute: 30, scripts: { backup: 'b.ps1' }, manifestFile: 'm.json' };
  const calls = [];
  const editor = { edit: async (entry, change) => { const next = change({ ...raw }); calls.push({ entry, next }); } };
  const m = mount({ editor });
  const token = tokenFrom(m.server);
  const res = await invoke(m.route.handler, {
    method: 'POST', url: SETTINGS_PATH + '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token },
    body: { timezone: ' Asia/Shanghai ', hour: 22, minute: 15, scanHours: 48, dailyInjectMaxChars: 0 },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { changed: true, restarted: true, changedKeys: ['timezone', 'hour', 'minute', 'scanHours', 'dailyInjectMaxChars'] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].entry, m.pluginCtx.fiber.entry);
  assert.deepEqual(calls[0].next, {
    timezone: 'Asia/Shanghai', hour: 22, minute: 15, scanHours: 48, dailyInjectMaxChars: 0,
    scripts: { backup: 'b.ps1' }, manifestFile: 'm.json',
  });
  assert.deepEqual(raw, { timezone: 'America/Toronto', hour: 23, minute: 30, scripts: { backup: 'b.ps1' }, manifestFile: 'm.json' });
});

test('没有改动时不写配置，非法参数 400 且不写', async () => {
  let edits = 0;
  const editor = { edit: async () => { edits += 1; } };
  const m = mount({ editor });
  const token = tokenFrom(m.server);
  const post = (body) => invoke(m.route.handler, { method: 'POST', url: SETTINGS_PATH + '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token }, body });
  const same = await post({ ...BASE_CONFIG });
  assert.equal(same.status, 200);
  assert.deepEqual(same.json, { config: BASE_CONFIG, status: { ok: true, version: VERSION }, changed: false, restarted: false });
  assert.equal(edits, 0);
  const bad = await post({ hour: 99 });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /小时/);
  assert.equal(edits, 0);
  const unknown = await post({ evil: true });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /未知设置项/);
  const none = await invoke(m.route.handler, { method: 'POST', url: SETTINGS_PATH + '/api/config', headers: {}, body: { hour: 1 } });
  assert.equal(none.status, 401);
  assert.equal(edits, 0);
});

test('configEditor 不可用返回 503，写入抛错返回 409 并透传原因', async () => {
  const noEditor = mount({ editor: null });
  const token1 = tokenFrom(noEditor.server);
  const r1 = await invoke(noEditor.route.handler, {
    method: 'POST', url: SETTINGS_PATH + '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token1 }, body: { hour: 22 },
  });
  assert.equal(r1.status, 503);
  assert.match(r1.json.error, /configEditor/);

  const logs = [];
  const failing = mount({ editor: { edit: async () => { throw new Error('profile is read-only'); } }, log: (x) => logs.push(x) });
  const token2 = tokenFrom(failing.server);
  const r2 = await invoke(failing.route.handler, {
    method: 'POST', url: SETTINGS_PATH + '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token2 }, body: { hour: 22 },
  });
  assert.equal(r2.status, 409);
  assert.match(r2.json.error, /保存失败：profile is read-only/);
  assert.equal(logs.length, 1);
});

test('请求体过大返回 413', async () => {
  const m = mount();
  const token = tokenFrom(m.server);
  const res = await invoke(m.route.handler, {
    method: 'POST', url: SETTINGS_PATH + '/api/config', headers: { [SETTINGS_TOKEN_HEADER]: token },
    body: Buffer.alloc(20 * 1024, 97),
  });
  assert.equal(res.status, 413);
  assert.match(res.json.error, /过大/);
});

test('guiStatus 输出只读状态与自检清单（临时工作区）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-gui-'));
  try {
    for (const name of ['b.ps1', 'i.js', 'd.js', 's.js']) fs.writeFileSync(path.join(tmp, name), '// stub\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'core.md'), '# core\n', 'utf8');
    fs.mkdirSync(path.join(tmp, 'topics'), { recursive: true });
    const cfg = _internals.resolveConfig({
      workspace: tmp, scripts: { backup: 'b.ps1', index: 'i.js', dailyCheck: 'd.js', scan: 's.js' },
      stateDir: path.join(tmp, 'state'), corePath: path.join(tmp, 'core.md'), topicsDir: path.join(tmp, 'topics'),
      manifestFile: path.join(tmp, 'MANIFEST.json'),
    });
    const ctx = { get: (name) => (name === 'configEditor' ? { entries: () => [] } : null) };
    const s = _internals.guiStatus(ctx, cfg, { busy: false, lastError: '' });
    assert.equal(s.version, VERSION);
    assert.equal(s.timezone, cfg.timezone);
    assert.equal(s.schedule.hour, cfg.hour);
    assert.equal(s.schedule.minute, cfg.minute);
    assert.equal(s.official.ok, false);
    assert.equal(typeof s.schedule.due.text, 'string');
    assert.equal(typeof s.memory.summary, 'string');
    assert.equal(typeof s.daily.summary, 'string');
    assert.equal(s.injection.maxChars, 3200);
    const byId = Object.fromEntries(s.checks.map((c) => [c.id, c]));
    assert.equal(byId.official.status, 'fail');
    assert.equal(byId.workspace.status, 'ok');
    for (const id of ['script-backup', 'script-index', 'script-dailyCheck', 'script-scan']) assert.equal(byId[id].status, 'ok', id);
    assert.equal(byId.manifest.status, 'warn');
    assert.equal(byId.state.status, 'ok');
    assert.equal(byId.core.status, 'ok');
    assert.equal(s.checks.some((c) => c.id === 'runtime'), false);
    // 缺脚本、缺 core 时要明确标出来，而不是悄悄通过
    fs.rmSync(path.join(tmp, 's.js'));
    fs.rmSync(path.join(tmp, 'core.md'));
    const s2 = _internals.guiStatus(ctx, cfg, { busy: true, lastError: 'boom' });
    const byId2 = Object.fromEntries(s2.checks.map((c) => [c.id, c]));
    assert.equal(byId2['script-scan'].status, 'fail');
    assert.match(byId2['script-scan'].detail, /scripts\.scan/);
    assert.equal(byId2.core.status, 'warn');
    assert.equal(byId2.runtime.status, 'warn');
    assert.equal(s2.busy, true);
    assert.equal(s2.lastError, 'boom');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('桌面 dsh-app://app 页面：配置客户端走页面同源相对地址，不跨源直连宿主端口', async () => {
  const vm = await import('node:vm');
  const file = new URL('../client.js', import.meta.url);
  const marker = '    return module.exports;';
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes(marker), 'client factory return marker changed');
  const instrumented = source.replace(marker, `    globalThis.__probeResolveApi = resolveApi;\n${marker}`);
  let definition = null;
  const sandbox = {
    URL,
    window: {
      location: { origin: 'dsh-app://app' },
      __ModuleLoader__: { load(d) { definition = d; } },
    },
    __DSH_MEMORY_KEEPER_SETTINGS__: { url: 'http://127.0.0.1:49403/dsh-memory-keeper/settings?token=test-token' },
  };
  vm.runInNewContext(instrumented, sandbox, { filename: file.pathname });
  const fakeReact = {
    createElement() {}, useState(value) { return [value, () => {}]; }, useEffect() {},
    useRef(value) { return { current: value }; }, useCallback(fn) { return fn; },
  };
  const exports_ = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error(`unexpected require: ${name}`);
  });
  assert.equal(typeof exports_.apply, 'function');
  const api = sandbox.__probeResolveApi();
  assert.equal(api.token, 'test-token');
  assert.equal(api.base, '/dsh-memory-keeper/settings/api');
  assert.equal(
    new URL(`${api.base}/state`, sandbox.window.location.origin).href,
    'dsh-app://app/dsh-memory-keeper/settings/api/state',
  );
  assert.equal(
    new URL(`${api.base}/config`, sandbox.window.location.origin).href,
    'dsh-app://app/dsh-memory-keeper/settings/api/config',
  );
});

test('POST /api/manual-run：校验 token、回传结果与最新状态，不写配置', async () => {
  let calls = 0;
  const m = mount({
    onManualRun: async () => {
      calls += 1;
      return { ok: true, delivered: true, text: '已投递手动整理，今日 2 条待确认。' };
    },
  });
  const token = tokenFrom(m.server);
  const denied = await invoke(m.route.handler, { method: 'POST', url: '/api/manual-run', headers: {}, body: {} });
  assert.equal(denied.status, 401);
  assert.equal(calls, 0);
  const done = await invoke(m.route.handler, {
    method: 'POST', url: '/api/manual-run', headers: { [SETTINGS_TOKEN_HEADER]: token }, body: {},
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.ok, true);
  assert.equal(done.json.text, '已投递手动整理，今日 2 条待确认。');
  assert.equal(done.json.result.delivered, true);
  assert.deepEqual(done.json.status, { ok: true, version: VERSION });
  assert.equal(calls, 1);
  // 手动运行不需要也不接受配置补丁：带配置体不会触发 configEditor
  let edited = 0;
  const m2 = mount({
    editor: { entries: () => [], documentPath: '' },
    onManualRun: async () => ({ ok: false, delivered: false, text: '联动检查未通过' }),
  });
  const token2 = tokenFrom(m2.server);
  const failed = await invoke(m2.route.handler, {
    method: 'POST', url: '/api/manual-run', headers: { [SETTINGS_TOKEN_HEADER]: token2 }, body: { hour: 3 },
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.text, /联动检查未通过/);
  assert.equal(edited, 0);
});

test('POST /api/manual-run：缺执行入口 503，执行抛错 500 并说明原因', async () => {
  const m = mount();
  const token = tokenFrom(m.server);
  const noHandler = await invoke(m.route.handler, {
    method: 'POST', url: '/api/manual-run', headers: { [SETTINGS_TOKEN_HEADER]: token }, body: {},
  });
  assert.equal(noHandler.status, 503);
  assert.match(noHandler.json.error, /手动更新不可用/);
  const m2 = mount({ onManualRun: async () => { throw new Error('磁盘满了'); } });
  const token2 = tokenFrom(m2.server);
  const boom = await invoke(m2.route.handler, {
    method: 'POST', url: '/api/manual-run', headers: { [SETTINGS_TOKEN_HEADER]: token2 }, body: {},
  });
  assert.equal(boom.status, 500);
  assert.match(boom.json.error, /手动更新失败：磁盘满了/);
});
