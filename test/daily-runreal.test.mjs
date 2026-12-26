// 端到端（隔离沙箱）：用假的四个维护脚本和假会话控制器走真实 runReal / finalizePendingReceipt。
// 不调用任何真实记忆文件、不唤醒真实模型；只为证明「扫描 0 条但 daily 有已收口暂存 → 投递 → 空闲后归档」整条线接通。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveConfig, saveStateFile, loadStateFile, readManifest } from '../core.js';
import { _internals } from '../index.js';

const { runReal, finalizePendingReceipt } = _internals;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-daily-e2e-'));
let passed = 0;
const results = [];
const check = (name, fn) => { fn(); passed++; results.push('PASS ' + name); };

function writeStub(name, body) {
  const p = path.join(sandbox, name);
  fs.writeFileSync(p, body, 'utf8');
  return p;
}

function makeWorld(label, { daily }) {
  const root = path.join(sandbox, label);
  const mem = path.join(root, 'memory', 'global');
  const dailyDir = path.join(mem, 'daily');
  const archiveDir = path.join(mem, 'archive');
  fs.mkdirSync(path.join(mem, 'topics'), { recursive: true });
  fs.mkdirSync(dailyDir, { recursive: true });
  const corePath = path.join(mem, 'core.md');
  fs.writeFileSync(corePath, '# core\n\n## 常驻\n旧长期记忆\n', 'utf8');
  if (daily) fs.writeFileSync(path.join(dailyDir, '2026-12-25.md'), daily, 'utf8');

  const manifestFile = path.join(root, 'MANIFEST.json');
  const manifest = JSON.stringify({ files: 1, bytes: 10, failedItems: [], syncedAt: 'stub' });
  const backupScript = writeStub(`${label}-backup.ps1`, `Set-Content -LiteralPath '${manifestFile.replace(/'/g, "''")}' -Value '${manifest.replace(/'/g, "''")}' -Encoding UTF8\n`);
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
  const cfg = resolveConfig({
    workspace: root,
    stateDir: path.join(root, 'state'),
    reportsDir: path.join(root, 'reports'),
    corePath, topicsDir: path.join(mem, 'topics'), dailyDir, dailyArchiveDir: archiveDir,
    backupScript, indexScript, dailyCheckScript, scanScript, scanOut,
    manifestFile, nodePath: process.execPath, powershellPath: 'powershell.exe',
  }, { USERPROFILE: root, DSH_WORKSPACE: root });
  saveStateFile(cfg.stateFile, { lastHandledSlot: '2026-12-24 23:30', retry: null, sessionId: 'sess-fake' });
  const fake = { busy: false, prompts: [], listCalls: 0 };
  const ctx = {
    get(name) {
      if (name !== 'sessionController') return undefined;
      return {
        list: async () => { fake.listCalls++; return { items: [{ sessionId: 'sess-fake' }] }; },
        state: async () => ({ running: fake.busy, queue: [] }),
        prompt: async (req) => { fake.prompts.push(req); fake.busy = true; },
      };
    },
  };
  return { root, cfg, fake, ctx, dailyDir, archiveDir, corePath, manifestFile };
}

try {
  const dailyBody = '## 2026-12-25 09:00 — 白天记下的偏好\n喜欢先看结论。\n\n## 2026-12-25 14:00 — 流水账\n午饭吃了面。\n';
  const w = makeWorld('with-daily', { daily: dailyBody });
  const runtime = { busy: false, lastError: '', signal: null };
  const FAKE_NOW = Date.parse('2026-12-25T23:30:05-05:00');
  const r1 = await runReal(w.ctx, w.cfg, runtime, { trigger: 'manual', slot: '2026-12-25 23:30', now: FAKE_NOW }, undefined);
  check('stub 备份清单可被 readManifest 读取', () => assert.equal(readManifest(w.manifestFile)?.files, 1));
  check('扫描 0 条文本但 daily 有已收口暂存：真实 runReal 仍然投递', () => {
    assert.equal(runtime.lastError, '');
    assert.equal(r1.ok, true, r1.text);
    assert.equal(r1.delivered, true, r1.text);
    assert.equal(w.fake.prompts.length, 1);
    assert.ok(r1.text.includes('白天暂存：1 个暂存日 / 2 条 / '), r1.text);
    assert.ok(!r1.text.includes('不唤醒模型'));
  });
  check('投递内容带 daily 原文路径与读取要求', () => {
    const text = w.fake.prompts[0].content[0].text;
    assert.ok(text.includes('白天原始暂存'));
    assert.ok(text.includes('2026-12-25.md'));
    assert.ok(text.includes('memory_daily_read'));
    assert.ok(text.includes(w.dailyDir));
  });
  check('投递后只记账不归档：daily 原件仍在、pending 记录了本拍文件', () => {
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.lastRun.status, 'delivered');
    assert.equal(st.lastRun.dailyPending.files.length, 1);
    assert.deepEqual(st.pendingReceipt.dailyFiles.map((f) => f.name), ['2026-12-25.md']);
    assert.equal(st.lastHandledSlot, '2026-12-25 23:30');
    assert.equal(fs.readFileSync(path.join(w.dailyDir, '2026-12-25.md'), 'utf8'), dailyBody);
    assert.ok(!fs.existsSync(w.archiveDir));
  });
  // finalize 的冷静期按真实 Date.now；把假时钟投递的 at 挪到 10 秒前，等价于“真实系统里已过冷静期”。
  const pendingState = loadStateFile(w.cfg.stateFile).state;
  pendingState.pendingReceipt.at = Date.now() - 10000;
  saveStateFile(w.cfg.stateFile, pendingState);
  const whileBusy = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined);
  check('模型仍在跑（running=true）：不落回执、不归档', () => {
    assert.equal(whileBusy, null);
    assert.ok(fs.existsSync(path.join(w.dailyDir, '2026-12-25.md')));
    assert.ok(loadStateFile(w.cfg.stateFile).state.pendingReceipt);
  });
  w.fake.busy = false;
  fs.writeFileSync(w.corePath, '# core\n\n## 常驻\n旧长期记忆\n\n## 长期偏好\n喜欢先看结论。\n', 'utf8');
  const receipt = await finalizePendingReceipt(w.ctx, w.cfg, runtime, undefined);
  check('模型写完并空闲：生成前后差异回执并原样归档 daily', () => {
    assert.equal(runtime.lastError, '');
    assert.ok(receipt, 'receipt should exist');
    assert.equal(receipt.dailyArchived.length, 1);
    assert.equal(receipt.dailyArchived[0].action, 'renamed');
    assert.equal(receipt.dailyArchived[0].bytes, Buffer.byteLength(dailyBody));
    assert.ok(!fs.existsSync(path.join(w.dailyDir, '2026-12-25.md')));
    assert.equal(fs.readFileSync(path.join(w.archiveDir, '2026-12-25.md'), 'utf8'), dailyBody);
    const st = loadStateFile(w.cfg.stateFile).state;
    assert.equal(st.pendingReceipt, undefined);
    assert.equal(st.lastReceipt.dailyArchived.length, 1);
    const md = fs.readFileSync(receipt.mdFile, 'utf8');
    assert.ok(md.includes('## 当日暂存（daily → archive）'));
    assert.ok(md.includes('2026-12-25.md'));
    assert.ok(md.includes('修改 core.md'));
  });

  const quiet = makeWorld('quiet', { daily: null });
  const quietRuntime = { busy: false, lastError: '', signal: null };
  const r2 = await runReal(quiet.ctx, quiet.cfg, quietRuntime, { trigger: 'manual', slot: '2026-12-25 23:30', now: FAKE_NOW }, undefined);
  check('扫描 0 条且没有已收口 daily：仍不叫模型、不建 pending、零额度', () => {
    assert.equal(r2.ok, true, r2.text);
    assert.equal(r2.delivered, false, r2.text);
    assert.equal(quiet.fake.prompts.length, 0);
    const st = loadStateFile(quiet.cfg.stateFile).state;
    assert.equal(st.lastRun.status, 'no-new-material');
    assert.equal(st.pendingReceipt, undefined);
    assert.equal(st.lastHandledSlot, '2026-12-25 23:30');
  });

  console.log(results.join('\n'));
  console.log('ALL PASS: ' + passed);
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
