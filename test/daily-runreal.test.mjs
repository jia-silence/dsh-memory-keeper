// 端到端（隔离沙箱）：假的四个维护脚本、假会话控制器、假官方 dsh-soul-md 0.18.x 包 + configEditor。
// 走真实 runReal → confirmCuration → finalizePendingReceipt、registerTools / apply 注入。不碰真实记忆、不唤醒真实模型。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { resolveConfig, saveStateFile, loadStateFile, readManifest, VERSION } from '../core.js';
import { appendDailyEntry, listDailyStore } from '../daily-store.js';
import { _internals, apply } from '../index.js';

const { runReal, finalizePendingReceipt, confirmCuration, registerTools } = _internals;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-daily-e2e-'));
let passed = 0;
const results = [];
const check = (name, fn) => { fn(); passed++; results.push('PASS ' + name); };

function writeStub(name, body) {
  const p = path.join(sandbox, name);
  fs.writeFileSync(p, body, 'utf8');
  return p;
}

function makeWorld(label, { entries, officialBroken = null } = {}) {
  const root = path.join(sandbox, label);
  const mem = path.join(root, 'official-memory');
  const globalDir = path.join(mem, 'global');
  fs.mkdirSync(path.join(globalDir, 'topics'), { recursive: true });
  const corePath = path.join(globalDir, 'core.md');
  fs.writeFileSync(corePath, '# core\n\n## 常驻\n旧长期记忆\n', 'utf8');

  // 假官方包与活动 profile
  const profile = path.join(root, 'profile');
  const pkgDir = path.join(profile, 'node_modules', 'dsh-soul-md');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'fake-profile', private: true }), 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-soul-md', version: officialBroken === 'old' ? '0.19.0' : '0.18.4' }), 'utf8');
  const officialEntry = { options: { name: 'dsh-soul-md', disabled: false, config: { memory: { dir: mem } } }, fiber: {} };
  let officialEntries = entries === undefined ? [officialEntry] : entries;
  if (officialBroken === 'disabled') officialEntry.options.disabled = true;

  const manifestFile = path.join(root, 'MANIFEST.json');
  const manifestTemplate = JSON.stringify({ files: 1, bytes: 10, failedItems: [], syncedAt: '__SYNCED_AT__' });
  // 假备份也必须像真备份一样在“运行时”刷新 syncedAt，否则验证新鲜度的逻辑会把它判成旧清单。
  const backupScript = writeStub(`${label}-backup.ps1`,
    `$m = '${manifestTemplate.replace(/'/g, "''")}'.Replace('__SYNCED_AT__', (Get-Date).ToUniversalTime().ToString('o'))\n` +
    `Set-Content -LiteralPath '${manifestFile.replace(/'/g, "''")}' -Value $m -Encoding UTF8\n`);
  const indexScript = writeStub(`${label}-index.mjs`, "console.log('index rebuilt: 3 sections');\n");
  const dailyCheckScript = writeStub(`${label}-daily-check.mjs`, "console.log('[stub] 每日自检 OK');\n");
  const scanScript = writeStub(`${label}-scan.mjs`, [
    "import fs from 'node:fs';",
    "const out = (process.argv.find((a) => a.startsWith('--out=')) || '').slice(6);",
    "if (out) fs.writeFileSync(out, '# stub scan with zero text events\\n', 'utf8');",
    "console.log('scanned sessions=2 textEvents=0 lines=0 -> ' + out);",
    '',
  ].join('\n'));
  const scanOut = path.join(root, 'scan-out.txt');
  const options = {
    workspace: root,
    stateDir: path.join(root, 'state'),
    reportsDir: path.join(root, 'reports'),
    hour: 23, minute: 30,
    corePath, topicsDir: path.join(globalDir, 'topics'),
    backupScript, indexScript, dailyCheckScript, scanScript, scanOut,
    manifestFile, nodePath: process.execPath, powershellPath: 'powershell.exe',
  };
  const env = { USERPROFILE: root, DSH_WORKSPACE: root, DSH_HOME: path.join(root, '.dsh') };
  const cfg = resolveConfig(options, env);
  saveStateFile(cfg.stateFile, { lastHandledSlot: '2026-12-24 23:30', retry: null, sessionId: 'sess-fake' });
  const fake = { busy: false, prompts: [], listCalls: 0, registered: [], sections: [], cleanups: [] };
  const ctx = {
    get(name) {
      if (name === 'configEditor') return { documentPath: path.join(profile, 'cordis.yml'), entries: () => officialEntries };
      if (name !== 'sessionController') return undefined;
      return {
        list: async () => { fake.listCalls++; return { items: [{ sessionId: 'sess-fake' }] }; },
        state: async () => ({ running: fake.busy, queue: [] }),
        prompt: async (req) => { fake.prompts.push(req); fake.busy = true; },
      };
    },
    tools: { register: (t) => fake.registered.push(t) },
    systemPrompt: { section: (opts) => { fake.sections.push(opts); return () => { opts.disposed = true; }; } },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') fake.cleanups.push(d); },
  };
  return { root, cfg, options, env, fake, ctx, profile, mem, globalDir, corePath, manifestFile, setEntries: (v) => { officialEntries = v; } };
}

const SLOT = '2026-12-25 23:30';
const FAKE_NOW = Date.parse('2026-12-25T23:30:05-05:00');
const runtime = { busy: false, lastError: '', signal: null };
const asAgent = (id) => ({ agent: { session: { id } } });

try {
  const w = makeWorld('with-daily');
  // 12-25 白天两条，用 keeper 自己的暂存工具（真实函数）写入自有库
  const a1 = appendDailyEntry(w.cfg, { now: Date.parse('2026-12-25T09:00:00-05:00'), content: '白天记下的偏好：喜欢先看结论。', section: '偏好', topic: 'style', sessionId: 'sess-owner' });
  const a2 = appendDailyEntry(w.cfg, { now: Date.parse('2026-12-25T14:00:00-05:00'), content: '午饭吃了面，流水账一条。', section: '流水', sessionId: 'sess-owner' });
  const beforeBytes = fs.readFileSync(a1.file);
  assert.ok(a2.file === a1.file);
  const r1 = await runReal(w.ctx, w.cfg, runtime, { trigger: 'manual', slot: SLOT, now: FAKE_NOW }, undefined);
  check('stub 备份清单可被 readManifest 读取', () => assert.equal(readManifest(w.manifestFile)?.files, 1));
  check('扫描 0 条但 keeper 自有库有已收口暂存：真实 runReal 仍然投递（官方联动检查通过）', () => {
    assert.equal(runtime.lastError, ''); assert.equal(r1.ok, true, r1.text); assert.equal(r1.delivered, true, r1.text);
    assert.equal(w.fake.prompts.length, 1); assert.ok(r1.text.includes('1 个暂存日 / 2 条'), r1.text); assert.ok(!r1.text.includes('不唤醒模型'));
  });
  check('投递提示：官方 memory_* 写长期记忆、暂存编号/批次/确认门控/原文路径齐全', () => {
    const text = w.fake.prompts[0].content[0].text;
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.pendingReceipt.confirmedAt, null); assert.match(st.pendingReceipt.batchId, /^mb-202612252330-[0-9a-f]{8}$/);
    assert.ok(text.includes('白天原始暂存｜待整理')); assert.ok(text.includes(st.pendingReceipt.batchId)); assert.ok(text.includes(a1.id) && text.includes(a2.id));
    assert.ok(text.includes('memory_daily_append') && text.includes('memory_daily_read')); assert.ok(text.includes('confirm-curation')); assert.ok(text.includes(w.cfg.dailyDir));
  });
  check('投递后只记账不归档：自有库原文逐字节未动、官方目录没有 daily/archive', () => {
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.lastRun.status, 'delivered'); assert.equal(st.lastRun.dailyPending.files.length, 1); assert.deepEqual(st.pendingReceipt.dailyFiles.map((f) => f.name), ['2026-12-25.md']);
    assert.equal(st.lastHandledSlot, SLOT); assert.ok(fs.readFileSync(a1.file).equals(beforeBytes)); assert.ok(!fs.existsSync(w.cfg.dailyArchiveDir)); assert.ok(!fs.existsSync(path.join(w.globalDir, 'daily')));
  });

  w.fake.busy = false;
  const unconfirmed = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined);
  check('模型停了但没调 confirm-curation：不归档、不写完成回执、pending 保留', () => {
    assert.equal(unconfirmed, null); assert.ok(fs.readFileSync(a1.file).equals(beforeBytes)); assert.ok(loadStateFile(w.cfg.stateFile).state.pendingReceipt);
    assert.equal(loadStateFile(w.cfg.stateFile).state.lastReceipt, undefined); assert.ok(!fs.existsSync(w.cfg.dailyArchiveDir));
  });

  const batchId = loadStateFile(w.cfg.stateFile).state.pendingReceipt.batchId;
  const refused = await confirmCuration(w.ctx, w.cfg, runtime, { batchId, slot: SLOT, summary: '冒充' }, asAgent('sess-intruder'));
  check('别的会话拿正确批次号也不能确认', () => { assert.equal(refused.ok, false); assert.ok(refused.text.includes('只有发起本次整理的会话')); assert.equal(loadStateFile(w.cfg.stateFile).state.pendingReceipt.confirmedAt, null); });

  w.fake.busy = true;
  const confirmed = await confirmCuration(w.ctx, w.cfg, runtime, { action: 'confirm-curation', batchId, slot: SLOT, summary: '合并偏好；午饭流水没留。' }, asAgent('sess-fake'));
  const whileBusy = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined);
  check('发起会话显式确认（模型仍忙）：盖章但绝不提前归档', () => {
    assert.equal(confirmed.ok, true, confirmed.text); assert.ok(confirmed.text.includes('2 条'));
    const st = loadStateFile(w.cfg.stateFile).state; assert.equal(st.pendingReceipt.confirmedAt !== null, true); assert.equal(st.pendingReceipt.confirmationSummary, '合并偏好；午饭流水没留。');
    assert.equal(whileBusy, null); assert.ok(fs.existsSync(a1.file)); assert.ok(!fs.existsSync(w.cfg.dailyArchiveDir)); assert.equal(loadStateFile(w.cfg.stateFile).state.lastReceipt, undefined);
  });

  w.fake.busy = false;
  fs.appendFileSync(w.corePath, '\n## 长期偏好\n喜欢先看结论。\n', 'utf8');
  const receipt = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined);
  check('确认且空闲：原文逐字节移入 keeper 自己的 archive，写带确认信息的完成回执', () => {
    assert.equal(runtime.lastError, ''); assert.ok(receipt, 'receipt should exist');
    assert.equal(receipt.kind, 'curation-receipt'); assert.equal(receipt.batchId, batchId); assert.equal(receipt.curation.confirmedBy, 'sess-fake'); assert.ok(receipt.curation.summary.includes('午饭流水没留'));
    assert.equal(receipt.dailyArchived.length, 1); assert.equal(receipt.dailyArchived[0].action, 'renamed'); assert.equal(receipt.dailyArchived[0].sha256, createHash('sha256').update(beforeBytes).digest('hex'));
    assert.ok(!fs.existsSync(a1.file)); assert.ok(fs.readFileSync(path.join(w.cfg.dailyArchiveDir, '2026-12-25.md')).equals(beforeBytes));
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.pendingReceipt, undefined); assert.equal(st.lastReceipt.curation.batchId, batchId); assert.equal(st.lastReceipt.dailyArchived.length, 1);
    assert.equal(st.lastRun.dailyPending.files.length, 1); // 运行时的旧快照只当历史，不再影响次日重试
    const md = fs.readFileSync(receipt.mdFile, 'utf8'); assert.ok(md.includes('## 白天暂存（keeper 自有库 → archive）')); assert.ok(md.includes('整理会话确认')); assert.ok(md.includes('午饭流水没留')); assert.ok(md.includes('修改 core.md'));
    const listed = listDailyStore(w.cfg, { now: Date.now() }); assert.deepEqual(listed.files, []); assert.equal(listed.error, '');
  });
  const again = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined);
  check('收尾幂等：不会重复归档、不会重写回执', () => { assert.equal(again, null); assert.equal(loadStateFile(w.cfg.stateFile).state.lastReceipt.report.md, receipt.mdFile); });

  // 工具注册 + system prompt 注入（registerTools 直接挂到假 ctx）
  const tw = makeWorld('tools');
  const truntime = { busy: false, lastError: '', signal: null };
  registerTools(tw.ctx, tw.cfg, truntime);
  const byName = Object.fromEntries(tw.fake.registered.map((t) => [t.name, t]));
  const todayEntry = await byName.memory_daily_append.execute({ content: '白天用工具记：周五去列治文山图书馆。', section: '随手记', topic: 'life' }, asAgent('sess-call'));
  const readAll = await byName.memory_daily_read.execute({}, {});
  const badDate = await byName.memory_daily_read.execute({ date: '../etc/passwd' }, {});
  const empty = await byName.memory_daily_append.execute({ content: '   ' }, {});
  const status = await byName.memory_keeper.execute({ action: 'status' }, {});
  check('注册三个工具：memory_keeper（含 confirm-curation）、memory_daily_append、memory_daily_read', () => {
    assert.deepEqual(Object.keys(byName).sort(), ['memory_daily_append', 'memory_daily_read', 'memory_keeper']);
    assert.ok(byName.memory_keeper.parameters.properties.action.enum.includes('confirm-curation'));
    assert.equal(byName.memory_keeper.parameters.properties.action.enum.includes('reset'), false);
  });
  check('memory_daily_append：真实写入 keeper 自有热稿，带编号/日期/说明；空正文拒绝', () => {
    assert.equal(todayEntry.ok, true, todayEntry.text); assert.match(todayEntry.id, /^kd-\d{8}-\d{6}-[0-9a-f]{6}$/); assert.match(todayEntry.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(todayEntry.text.includes('不是长期记忆')); assert.equal(empty.ok, false); assert.ok(fs.existsSync(tw.cfg.dailyDir));
    const list = listDailyStore(tw.cfg, { now: Date.now() }); assert.equal(list.active.pendingCount, 1);
  });
  check('memory_daily_read：读得到刚追加的原文；非法日期拒绝且不抛异常', () => {
    assert.equal(readAll.ok, true); assert.equal(readAll.found, true); assert.ok(readAll.text.includes('白天用工具记：周五去列治文山图书馆。')); assert.ok(readAll.text.includes(todayEntry.id));
    assert.equal(badDate.ok, false); assert.ok(badDate.text.includes('YYYY-MM-DD'));
  });
  check('memory_keeper status：报版本、官方联动正常、自有暂存库与注入开关', () => {
    assert.equal(status.ok, true); assert.ok(status.text.includes(`v${VERSION}`)); assert.ok(status.text.includes('官方联动：正常')); assert.ok(status.text.includes(tw.cfg.dailyDir));
    assert.ok(status.text.includes('注入：开')); assert.equal(truntime.lastError, '');
  });

  // apply：注入区 + 工具一起装上，真实 lifecycle disposer 不报错
  const aw = makeWorld('apply-wired');
  const aruntime = { busy: false, lastError: '', signal: null };
  appendDailyEntry(aw.cfg, { now: Date.now() - 60000, content: '注入测试：白天暂存里的临时偏好。', section: '偏好' });
  let thrown = null;
  try { apply(aw.ctx, aw.options); } catch (err) { thrown = err; }
  check('apply：两处 ctx.effect 与工具注册都挂上，不抛异常', () => { assert.equal(thrown, null); assert.equal(aw.fake.sections.length, 1); assert.equal(aw.fake.registered.length, 3); assert.equal(aw.fake.cleanups.length, 2); });
  check('system prompt 注入：动态读到当天暂存原文，含说明与读取工具，不写 core/topics', () => {
    const sec = aw.fake.sections[0]; assert.equal(sec.name, 'memory-keeper-daily-staging'); assert.equal(sec.order, aw.cfg.dailyInjectOrder); assert.equal(sec.interpolate, false);
    const text = sec.text(); assert.ok(text.includes('dsh-memory-keeper 自有库')); assert.ok(text.includes('memory_daily_append')); assert.ok(text.includes('注入测试：白天暂存里的临时偏好。'));
    const before = fs.readFileSync(aw.corePath, 'utf8'); assert.ok(sec.text().includes('注入测试：白天暂存里的临时偏好。')); assert.equal(fs.readFileSync(aw.corePath, 'utf8'), before); // 动态读，不改长期记忆
  });
  aw.setEntries([]);
  check('官方插件不在时注入自动静默为空且不抛', () => { assert.equal(aw.fake.sections[0].text(), ''); });
  for (const c of aw.fake.cleanups) { try { c(); } catch { /* ignore */ } }

  // 无材料：扫描 0 条 + 自有库无已收口暂存 → 不叫模型
  const quiet = makeWorld('quiet');
  const quietRuntime = { busy: false, lastError: '', signal: null };
  const r2 = await runReal(quiet.ctx, quiet.cfg, quietRuntime, { trigger: 'manual', slot: SLOT, now: FAKE_NOW }, undefined);
  check('扫描 0 条且无待整理：不叫模型、不建 pending、零额度', () => {
    assert.equal(r2.ok, true, r2.text); assert.equal(r2.delivered, false, r2.text); assert.equal(quiet.fake.prompts.length, 0);
    const st = loadStateFile(quiet.cfg.stateFile).state; assert.equal(st.lastRun.status, 'no-new-material'); assert.equal(st.pendingReceipt, undefined); assert.equal(st.lastHandledSlot, SLOT);
  });

  // 官方联动不满足：MISSING / DISABLED / 版本不符 → 不跑脚本、不推进水位线、零唤醒
  for (const [label, opts] of [['official-missing', { entries: [] }], ['official-disabled', { officialBroken: 'disabled' }], ['official-old', { officialBroken: 'old' }]]) {
    const bad = makeWorld(label, opts);
    const br = { busy: false, lastError: '', signal: null };
    const beforeCore = fs.readFileSync(bad.corePath, 'utf8');
    const result = await runReal(bad.ctx, bad.cfg, br, { trigger: 'manual', slot: SLOT, now: FAKE_NOW }, undefined);
    check(`官方联动不满足（${label}）：停手说明原因、不跑脚本不叫模型、水位线不动`, () => {
      assert.equal(result.ok, false); assert.ok(result.text.includes('联动检查未通过'), result.text); assert.ok(!fs.existsSync(bad.cfg.scanOut)); assert.equal(bad.fake.prompts.length, 0);
      const st = loadStateFile(bad.cfg.stateFile).state; assert.equal(st.lastHandledSlot, '2026-12-24 23:30'); assert.equal(st.lastRun.status, 'failed'); assert.equal(st.retry.attempts, 1); assert.ok(st.pendingReceipt === undefined);
      assert.equal(fs.readFileSync(bad.corePath, 'utf8'), beforeCore);
    });
  }
  // 顺带验证 w（已归档回执）的状态文本
  const sw = await byName.memory_keeper.execute({ action: 'receipt' }, {});
  check('receipt：无回执时只给提示，不编造', () => { assert.equal(sw.ok, true); assert.ok(sw.text.includes('还没有已完成的整理回执')); });

  console.log(results.join('\n'));
  console.log('ALL PASS: ' + passed);
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
