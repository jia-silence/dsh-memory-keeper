// official.js 单测：只读探测官方 dsh-soul-md；全是临时沙箱里的假 profile / 假包，不碰真实 .dsh。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectOfficial, isSupportedOfficialVersion, OFFICIAL_PLUGIN_NAME, SUPPORTED_OFFICIAL_RANGE } from '../official.js';
import { resolveConfig } from '../core.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-official-test-'));
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log('PASS ' + name); };

function makeWorld(label, { version = '0.18.4', configuredDir = '', env = {}, wrongCore = false, wrongTopics = false, missingPkg = false } = {}) {
  const root = path.join(sandbox, label);
  const profile = path.join(root, 'profile');
  const pkgDir = path.join(profile, 'node_modules', OFFICIAL_PLUGIN_NAME);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'fake-profile', private: true }), 'utf8');
  if (!missingPkg) fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: OFFICIAL_PLUGIN_NAME, version }), 'utf8');
  const dshHome = path.join(root, '.dsh');
  const mem = configuredDir && path.isAbsolute(configuredDir) ? configuredDir : path.join(dshHome, 'soul-md', 'memory');
  const cfg = resolveConfig({
    workspace: root, stateDir: path.join(root, 'state'), reportsDir: path.join(root, 'reports'),
    corePath: wrongCore ? path.join(root, 'elsewhere', 'global', 'core.md') : path.join(mem, 'global', 'core.md'),
    topicsDir: wrongTopics ? path.join(root, 'elsewhere', 'global', 'topics') : path.join(mem, 'global', 'topics'),
  }, { USERPROFILE: root, DSH_WORKSPACE: root });
  const entry = { options: { name: OFFICIAL_PLUGIN_NAME, disabled: false, config: configuredDir ? { memory: { dir: configuredDir } } : {} }, fiber: {} };
  const state = { entry, entries: [entry], documentPath: path.join(profile, 'cordis.yml'), available: true };
  const ctx = { get: (name) => name === 'configEditor' && state.available ? { documentPath: state.documentPath, entries: () => state.entries } : undefined };
  const runEnv = { DSH_HOME: dshHome, USERPROFILE: root, ...env };
  return { root, profile, mem, dshHome, cfg, entry, state, ctx, runEnv };
}

check('版本范围只认已适配的 0.18.x', () => {
  for (const v of ['0.18.0', '0.18.4', '0.18.99', '0.18.4-beta.1']) assert.equal(isSupportedOfficialVersion(v), true, v);
  for (const v of ['0.17.9', '0.19.0', '0.19.0-beta.1', '1.0.0', 'v0.18.4', '', null, '0.18']) assert.equal(isSupportedOfficialVersion(v), false, String(v));
  assert.ok(SUPPORTED_OFFICIAL_RANGE.includes('0.18'));
});

try {
  const ok = makeWorld('ok');
  check('正常联动：官方 0.18.x 已启用且路径对得上', () => {
    const r = inspectOfficial(ok.ctx, ok.cfg, ok.runEnv);
    assert.equal(r.ok, true, r.reason); assert.equal(r.code, 'OK'); assert.equal(r.version, '0.18.4');
    assert.equal(r.memoryRoot, ok.mem); assert.equal(r.expectedCore, ok.cfg.corePath); assert.equal(r.expectedTopics, ok.cfg.topicsDir);
    assert.equal(r.packagePath, path.join(ok.profile, 'node_modules', OFFICIAL_PLUGIN_NAME, 'package.json'));
  });

  check('MISSING：活动清单里没有官方插件', () => { const r = inspectOfficial(ok.ctx, ok.cfg, ok.runEnv); assert.equal(r.ok, true); ok.state.entries = []; const m = inspectOfficial(ok.ctx, ok.cfg, ok.runEnv); assert.equal(m.ok, false); assert.equal(m.code, 'MISSING'); assert.ok(m.reason.includes('dsh-soul-md')); ok.state.entries = [ok.entry]; });
  check('DISABLED：官方插件被禁用或 fiber 不在', () => { ok.entry.options.disabled = true; let r = inspectOfficial(ok.ctx, ok.cfg, ok.runEnv); assert.equal(r.code, 'DISABLED'); ok.entry.options.disabled = false; ok.entry.fiber = null; r = inspectOfficial(ok.ctx, ok.cfg, ok.runEnv); assert.equal(r.code, 'DISABLED'); ok.entry.fiber = {}; });
  check('SERVICE：configEditor 不可用或 entries 抛错', () => { let r = inspectOfficial({ get: () => undefined }, ok.cfg, ok.runEnv); assert.equal(r.ok, false); assert.equal(r.code, 'SERVICE'); r = inspectOfficial({ get: () => ({ entries() { throw new Error('boom'); } }) }, ok.cfg, ok.runEnv); assert.equal(r.code, 'SERVICE'); assert.ok(r.reason.includes('boom')); });

  check('PATH_MISMATCH：core 或 topics 任一与官方 memory 根对不上就停手', () => {
    let w = makeWorld('wrong-core', { wrongCore: true }); let r = inspectOfficial(w.ctx, w.cfg, w.runEnv); assert.equal(r.code, 'PATH_MISMATCH'); assert.ok(r.reason.includes('corePath'));
    w = makeWorld('wrong-topics', { wrongTopics: true }); r = inspectOfficial(w.ctx, w.cfg, w.runEnv); assert.equal(r.code, 'PATH_MISMATCH'); assert.ok(r.reason.includes('topicsDir'));
    w = makeWorld('wrong-abs'); w.entry.options.config = { memory: { dir: path.join(sandbox, 'somewhere-else') } }; r = inspectOfficial(w.ctx, w.cfg, w.runEnv); assert.equal(r.code, 'PATH_MISMATCH');
  });
  check('相对/缺省 memory.dir：按 DSH_HOME 推导，不猜路径', () => {
    const w = makeWorld('relative', { configuredDir: 'my-memory' });
    const mem = path.join(w.dshHome, 'my-memory');
    const cfg2 = resolveConfig({ workspace: w.root, stateDir: path.join(w.root, 'state'), reportsDir: path.join(w.root, 'reports'), corePath: path.join(mem, 'global', 'core.md'), topicsDir: path.join(mem, 'global', 'topics') }, { USERPROFILE: w.root, DSH_WORKSPACE: w.root });
    const r = inspectOfficial(w.ctx, cfg2, w.runEnv);
    assert.equal(r.ok, true, r.reason); assert.equal(r.memoryRoot, mem);
    const d = makeWorld('default-dir');
    const r2 = inspectOfficial(d.ctx, d.cfg, d.runEnv); assert.equal(r2.ok, true, r2.reason); assert.equal(r2.memoryRoot, path.join(d.dshHome, 'soul-md', 'memory'));
  });
  check('VERSION_UNKNOWN：包缺失或没 version', () => { let w = makeWorld('nopkg', { missingPkg: true }); let r = inspectOfficial(w.ctx, w.cfg, w.runEnv); assert.equal(r.code, 'VERSION_UNKNOWN'); w = makeWorld('noversion', { version: '' }); r = inspectOfficial(w.ctx, w.cfg, w.runEnv); assert.equal(r.code, 'VERSION_UNKNOWN'); });
  check('INCOMPAT_VERSION：0.19.0 / 1.0.0 都拒绝并说明适配范围', () => { for (const v of ['0.19.0', '1.2.3', '0.17.0']) { const w = makeWorld('ver-' + v, { version: v }); const r = inspectOfficial(w.ctx, w.cfg, w.runEnv); assert.equal(r.ok, false); assert.equal(r.code, 'INCOMPAT_VERSION'); assert.ok(r.reason.includes(v) && r.reason.includes('0.18.x')); } });
  console.log('ALL PASS: ' + passed);
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
