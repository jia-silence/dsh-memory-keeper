// 手动更新 / 手动更新记录 / 次日自动整理只处理未记录暂存的端到端沙箱测试。
// 全部在临时目录里跑假脚本、假会话控制器与假官方包，不碰真实记忆、不唤醒真实模型。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveConfig, saveStateFile, loadStateFile, readManifest } from '../core.js';
import { appendDailyEntry, listDailyStore, loadDailyLedger } from '../daily-store.js';
import { _internals } from '../index.js';

const { runReal, finalizePendingReceipt, confirmCuration, readPendingDaily, guiStatus, latestDueSlot } = _internals;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-manual-'));
let passed = 0;
const results = [];
const check = (name, fn) => { fn(); passed++; results.push('PASS ' + name); };

function writeStub(name, body) {
  const p = path.join(sandbox, name);
  fs.writeFileSync(p, body, 'utf8');
  return p;
}

function makeWorld(label) {
  const root = path.join(sandbox, label);
  const mem = path.join(root, 'official-memory');
  const globalDir = path.join(mem, 'global');
  fs.mkdirSync(path.join(globalDir, 'topics'), { recursive: true });
  const corePath = path.join(globalDir, 'core.md');
  fs.writeFileSync(corePath, '# core\n\n## 常驻\n旧长期记忆\n', 'utf8');

  const profile = path.join(root, 'profile');
  const pkgDir = path.join(profile, 'node_modules', 'dsh-soul-md');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'fake-profile', private: true }), 'utf8');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-soul-md', version: '0.18.4' }), 'utf8');
  const officialEntry = { options: { name: 'dsh-soul-md', disabled: false, config: { memory: { dir: mem } } }, fiber: {} };

  const manifestFile = path.join(root, 'MANIFEST.json');
  const manifestTemplate = JSON.stringify({ files: 1, bytes: 10, failedItems: [], syncedAt: '__SYNCED_AT__' });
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
  const options = {
    workspace: root,
    stateDir: path.join(root, 'state'),
    reportsDir: path.join(root, 'reports'),
    hour: 23, minute: 30,
    corePath, topicsDir: path.join(globalDir, 'topics'),
    backupScript, indexScript, dailyCheckScript, scanScript, scanOut: path.join(root, 'scan-out.txt'),
    manifestFile, nodePath: process.execPath, powershellPath: 'powershell.exe',
  };
  const env = { USERPROFILE: root, DSH_WORKSPACE: root, DSH_HOME: path.join(root, '.dsh') };
  const cfg = resolveConfig(options, env);
  saveStateFile(cfg.stateFile, { lastHandledSlot: '2026-12-24 23:30', retry: null, sessionId: 'sess-fake' });
  const fake = { busy: false, prompts: [] };
  const ctx = {
    get(name) {
      if (name === 'configEditor') return { documentPath: path.join(profile, 'cordis.yml'), entries: () => [officialEntry] };
      if (name !== 'sessionController') return undefined;
      return {
        list: async () => ({ items: [{ sessionId: 'sess-fake' }] }),
        state: async () => ({ running: fake.busy, queue: [] }),
        prompt: async (req) => { fake.prompts.push(req); fake.busy = true; },
      };
    },
  };
  return { root, cfg, fake, ctx };
}

const asAgent = (id) => ({ agent: { session: { id } } });
const t = (s) => Date.parse(s);

try {
  // ── 场景 A：白天手动更新（计入今天的热稿）→ 热稿不提前归档但记入手动更新记录 → 次日 23:30 自动整理只拿剩下未记录的条目 ──
  const w = makeWorld('manual-day');
  const a1 = appendDailyEntry(w.cfg, { now: t('2026-12-25T09:00:00-05:00'), content: '手动更新前记下的偏好：先看结论。', section: '偏好', sessionId: 'sess-owner' });
  const a2 = appendDailyEntry(w.cfg, { now: t('2026-12-25T10:00:00-05:00'), content: '手动更新前记下的决定：周末复盘。', section: '决定', sessionId: 'sess-owner' });
  const beforeBytes = fs.readFileSync(a1.file);
  const MANUAL_NOW = t('2026-12-25T15:00:00-05:00');
  const SLOT = latestDueSlot(MANUAL_NOW, w.cfg.timezone, w.cfg.hour, w.cfg.minute);
  assert.equal(SLOT, '2026-12-24 23:30');
  const runtime = { busy: false, lastError: '', signal: null };
  const r1 = await runReal(w.ctx, w.cfg, runtime, { trigger: 'manual', slot: SLOT, now: MANUAL_NOW }, undefined);
  check('白天手动更新：把今天未归档的热稿纳入本批，标记 trigger=manual 并记录逐条指纹', () => {
    assert.equal(runtime.lastError, '');
    assert.equal(r1.ok, true, r1.text);
    assert.equal(r1.delivered, true, r1.text);
    assert.equal(w.fake.prompts.length, 1);
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.pendingReceipt.trigger, 'manual');
    assert.equal(st.pendingReceipt.dailyFiles.length, 1);
    assert.equal(st.pendingReceipt.dailyFiles[0].date, '2026-12-25');
    assert.deepEqual(st.pendingReceipt.dailyFiles[0].entrySpecs.map((e) => e.id), [a1.id, a2.id]);
    assert.ok(st.pendingReceipt.dailyFiles[0].entrySpecs.every((e) => /^[0-9a-f]{64}$/.test(e.sha256)));
    assert.ok(fs.readFileSync(a1.file).equals(beforeBytes), '投递不改原文');
    const promptText = w.fake.prompts[0].content[0].text;
    assert.ok(promptText.includes(a1.id) && promptText.includes(a2.id));
  });
  check('手动更新记录参与过滤：某条已记录（即使账本里仍是 pending）就不会再出现在待整理条目里', () => {
    const filtered = readPendingDaily(w.cfg, MANUAL_NOW, {
      includeHot: true,
      manualUpdates: [{ batchId: 'm-old', entries: [{ date: '2026-12-25', id: a1.id }] }],
    });
    const row = filtered.files.find((f) => f.date === '2026-12-25');
    assert.ok(row, '今天热稿应出现在 files');
    assert.deepEqual(row.pendingEntries.map((e) => e.id), [a2.id]);
    assert.equal(row.manualRecordedSkipped, 1);
    assert.equal(filtered.manualRecorded.manualRecords, 1);
    assert.equal(filtered.manualRecorded.manualSkippedEntries, 1);
  });

  const batchId = loadStateFile(w.cfg.stateFile).state.pendingReceipt.batchId;
  const confirmed = await confirmCuration(w.ctx, w.cfg, runtime, { action: 'confirm-curation', batchId, slot: SLOT, summary: '合并两条白天偏好与决定。' }, asAgent('sess-fake'));
  w.fake.busy = false;
  const FIN_NOW = t('2026-12-25T15:01:00-05:00');
  const fin = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined, { now: FIN_NOW });
  check('手动批次确认且空闲：热稿不归档、原文仍在、账本两条已确认，并写入手动更新记录', () => {
    assert.equal(confirmed.ok, true, confirmed.text);
    assert.equal(runtime.lastError, '');
    assert.ok(fin, '应生成完成回执');
    assert.equal(fin.kind, 'curation-receipt');
    assert.equal(fin.dailyArchived, undefined, '热稿不能归档');
    assert.ok(fs.existsSync(a1.file), '热稿原文必须留在当天暂存');
    assert.ok(fs.readFileSync(a1.file).equals(beforeBytes));
    const ledger = loadDailyLedger(w.cfg, '2026-12-25');
    assert.equal(ledger.error, '');
    assert.ok(ledger.ledger.entries.every((e) => e.status === 'confirmed'));
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.pendingReceipt, undefined);
    assert.equal(Array.isArray(st.manualUpdates), true);
    assert.equal(st.manualUpdates.length, 1);
    assert.equal(st.manualUpdates[0].batchId, batchId);
    assert.equal(st.manualUpdates[0].slot, SLOT);
    assert.equal(st.manualUpdates[0].files[0].entries.length, 2);
    assert.deepEqual(st.manualUpdates[0].entries.map((e) => e.id), [a1.id, a2.id]);
    assert.equal(st.manualUpdates[0].summary, '合并两条白天偏好与决定。');
    assert.equal(st.manualUpdates[0].completedAt, new Date(FIN_NOW).toISOString());
    assert.equal(st.lastManualUpdate.batchId, batchId);
    assert.ok(st.lastReceipt.manualRecord, '回执里也带手动更新记录');
    assert.ok(fs.readFileSync(fin.mdFile, 'utf8').includes('手动更新'));
  });

  const a3 = appendDailyEntry(w.cfg, { now: t('2026-12-25T16:00:00-05:00'), content: '手动更新之后新记的流水：下午去图书馆。', section: '随手记', sessionId: 'sess-owner' });
  const afterA3Bytes = fs.readFileSync(a1.file);
  const afterManual = readPendingDaily(w.cfg, t('2026-12-25T16:05:00-05:00'), { includeHot: true, manualUpdates: loadStateFile(w.cfg.stateFile).state.manualUpdates });
  check('手动更新之后新追加的条目仍待整理，不被手动记录误吞', () => {
    const row = afterManual.files.find((f) => f.date === '2026-12-25');
    assert.ok(row);
    assert.deepEqual(row.pendingEntries.map((e) => e.id), [a3.id]);
    assert.equal(afterManual.manualRecorded.manualSkippedEntries, 0);
  });

  const AUTO_NOW = t('2026-12-26T23:30:05-05:00');
  const AUTO_SLOT = latestDueSlot(AUTO_NOW, w.cfg.timezone, w.cfg.hour, w.cfg.minute);
  assert.equal(AUTO_SLOT, '2026-12-26 23:30');
  const autoRuntime = { busy: false, lastError: '', signal: null };
  const r2 = await runReal(w.ctx, w.cfg, autoRuntime, { trigger: 'auto', slot: AUTO_SLOT, now: AUTO_NOW }, undefined);
  check('次日 23:30 自动整理：先读手动更新记录，只投递剩下未记录的条目（a3），不重复投递 a1/a2', () => {
    assert.equal(autoRuntime.lastError, '');
    assert.equal(r2.ok, true, r2.text);
    assert.equal(r2.delivered, true, r2.text);
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.pendingReceipt.trigger, 'auto');
    assert.equal(st.pendingReceipt.dailyFiles.length, 1);
    assert.equal(st.pendingReceipt.dailyFiles[0].date, '2026-12-25');
    assert.deepEqual(st.pendingReceipt.dailyFiles[0].entrySpecs.map((e) => e.id), [a3.id]);
    assert.equal(st.manualUpdates.length, 1, '自动整理不会新增/改写手动更新记录');
    assert.ok(r2.text.includes('已读取 1 条手动更新记录'), r2.text);
  });
  const autoBatch = loadStateFile(w.cfg.stateFile).state.pendingReceipt.batchId;
  const autoConfirm = await confirmCuration(w.ctx, w.cfg, autoRuntime, { action: 'confirm-curation', batchId: autoBatch, slot: AUTO_SLOT, summary: '只整理了下午新记的流水。' }, asAgent('sess-fake'));
  w.fake.busy = false;
  const autoFin = await finalizePendingReceipt(w.ctx, w.cfg, autoRuntime, undefined, { now: t('2026-12-26T23:31:00-05:00') });
  check('自动批次确认收口后：整份 12-25 文件逐字节归档，回执无 manualRecord，手动记录保留', () => {
    assert.equal(autoConfirm.ok, true, autoConfirm.text);
    assert.ok(autoFin);
    assert.equal(autoFin.dailyArchived.length, 1);
    assert.equal(autoFin.dailyArchived[0].date, '2026-12-25');
    assert.equal(autoFin.manualRecord, undefined);
    assert.ok(!fs.existsSync(a1.file));
    assert.ok(fs.readFileSync(path.join(w.cfg.dailyArchiveDir, '2026-12-25.md')).equals(afterA3Bytes));
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.manualUpdates.length, 1);
    assert.equal(st.lastReceipt.manualRecord, undefined);
    assert.deepEqual(listDailyStore(w.cfg, { now: AUTO_NOW }).files, []);
  });

  // ── 场景 B：23:30 手动触发（trigger=manual）整理已收口的当天文件：归档并写手动更新记录 ──
  const w2 = makeWorld('manual-at-rollover');
  const b1 = appendDailyEntry(w2.cfg, { now: t('2026-12-25T09:00:00-05:00'), content: '23:30 手动触发前的白天暂存。', section: '偏好' });
  const r3 = await runReal(w2.ctx, w2.cfg, { busy: false, lastError: '', signal: null }, { trigger: 'manual', slot: '2026-12-25 23:30', now: t('2026-12-25T23:30:05-05:00') }, undefined);
  const st3 = loadStateFile(w2.cfg.stateFile).state;
  const bConfirmed = await confirmCuration(w2.ctx, w2.cfg, { busy: false, lastError: '', signal: null }, { action: 'confirm-curation', batchId: st3.pendingReceipt.batchId, slot: '2026-12-25 23:30', summary: '存档。' }, asAgent('sess-fake'));
  w2.fake.busy = false;
  const bFin = await finalizePendingReceipt(w2.ctx, w2.cfg, { busy: false, lastError: '', signal: null }, undefined, { now: t('2026-12-25T23:31:00-05:00') });
  check('23:30 手动触发：正常归档闭档文件，同时写入 manualUpdates / lastReceipt.manualRecord', () => {
    assert.equal(r3.ok, true, r3.text);
    assert.equal(bConfirmed.ok, true, bConfirmed.text);
    assert.ok(bFin);
    assert.equal(bFin.dailyArchived.length, 1);
    assert.equal(bFin.dailyArchived[0].date, '2026-12-25');
    assert.equal(bFin.manualRecord.entries.length, 1);
    assert.equal(bFin.manualRecord.entries[0].id, b1.id);
    const st = loadStateFile(w2.cfg.stateFile).state;
    assert.equal(st.manualUpdates.length, 1);
    assert.equal(st.manualUpdates[0].batchId, st3.pendingReceipt.batchId);
  });

  // ── 场景 C：没有手动记录时，自动整理按日常方式处理全部待整理暂存（不写 manualUpdates） ──
  const w3 = makeWorld('auto-normal');
  const c1 = appendDailyEntry(w3.cfg, { now: t('2026-12-25T11:00:00-05:00'), content: '没有手动更新时，日常整理照常处理全部暂存。', section: '偏好' });
  const c2 = appendDailyEntry(w3.cfg, { now: t('2026-12-25T12:00:00-05:00'), content: '第二条日常暂存。', section: '流水' });
  const runtime3 = { busy: false, lastError: '', signal: null };
  const r4 = await runReal(w3.ctx, w3.cfg, runtime3, { trigger: 'auto', slot: '2026-12-25 23:30', now: t('2026-12-25T23:30:05-05:00') }, undefined);
  const st4 = loadStateFile(w3.cfg.stateFile).state;
  check('无手动记录 + 自动到点：待整理包含全部条目，pendingReceipt.trigger=auto', () => {
    assert.equal(r4.ok, true, r4.text);
    assert.equal(r4.delivered, true, r4.text);
    assert.equal(st4.pendingReceipt.trigger, 'auto');
    assert.deepEqual(st4.pendingReceipt.dailyFiles[0].entrySpecs.map((e) => e.id), [c1.id, c2.id]);
    assert.equal(st4.manualUpdates, undefined);
  });
  const cConfirmed = await confirmCuration(w3.ctx, w3.cfg, runtime3, { action: 'confirm-curation', batchId: st4.pendingReceipt.batchId, slot: '2026-12-25 23:30', summary: '照常整理。' }, asAgent('sess-fake'));
  w3.fake.busy = false;
  const cFin = await finalizePendingReceipt(w3.ctx, w3.cfg, runtime3, undefined, { now: t('2026-12-25T23:31:00-05:00') });
  check('日常自动批次收口：整份归档，不写手动更新记录', () => {
    assert.equal(cConfirmed.ok, true, cConfirmed.text);
    assert.ok(cFin);
    assert.equal(cFin.dailyArchived.length, 1);
    assert.equal(cFin.manualRecord, undefined);
    const st = loadStateFile(w3.cfg.stateFile).state;
    assert.equal(st.manualUpdates, undefined);
    assert.equal(st.lastManualUpdate, undefined);
    assert.equal(st.lastReceipt.manualRecord, undefined);
  });

  // ── 场景 D：GUI 状态接口暴露手动更新记录摘要（不触发任何运行） ──
  check('guiStatus：manualUpdates 给出次数/已记录条数/最近一条，daily 状态含 manualSkippedEntries', () => {
    const st = loadStateFile(w.cfg.stateFile).state;
    const s = guiStatus({ get: () => null }, w.cfg, { busy: false, lastError: '' });
    assert.equal(s.manualUpdates.count, 1);
    assert.equal(s.manualUpdates.recordedEntries, 2);
    assert.equal(s.manualUpdates.last.batchId, st.manualUpdates[0].batchId);
    assert.equal(s.manualUpdates.last.entries, 2);
    assert.equal(typeof s.daily.manualSkippedEntries, 'number');
    assert.equal(s.daily.manualSkippedEntries, 0);
  });

  console.log(results.join('\n'));
  console.log('ALL PASS: ' + passed);
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
