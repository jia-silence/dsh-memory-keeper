import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  activeMemoryDayKey, listClosedDailyFiles, archiveDailyFiles, dailyPendingSummary,
} from '../daily-staging.js';
import {
  resolveConfig, buildCurationPrompt, loadStateFile, saveStateFile, collectMemorySnapshot, writeReport,
} from '../core.js';
import { _internals } from '../index.js';

const TZ = 'America/Toronto';
const at = (iso) => Date.parse(iso);
let passed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log('PASS ' + name); } catch (e) { console.log('FAIL ' + name + ': ' + (e?.message || e)); throw e; } };

// —— 与 dsh-soul-md 相同的 23:30 日界 ——
check('暂存日界：23:29 仍属当天', () => assert.equal(activeMemoryDayKey(at('2026-12-26T04:29:00Z'), TZ), '2026-12-25'));
check('暂存日界：23:30 起翻到次日', () => assert.equal(activeMemoryDayKey(at('2026-12-26T04:30:00Z'), TZ), '2026-12-26'));
check('暂存日界：凌晨仍属前一天 memory day', () => assert.equal(activeMemoryDayKey(at('2026-12-25T09:30:00Z'), TZ), '2026-12-25'));
check('暂存日界：跨年', () => assert.equal(activeMemoryDayKey(at('2027-01-01T04:30:00Z'), TZ), '2027-01-01'));
check('暂存日界：夏令时 EDT', () => {
  assert.equal(activeMemoryDayKey(at('2026-07-01T03:29:00Z'), TZ), '2026-06-30');
  assert.equal(activeMemoryDayKey(at('2026-07-01T03:30:00Z'), TZ), '2026-07-01');
});

const root = path.join('D:\\DSH_DATA\\tmp', 'memory-keeper-daily-test');
fs.rmSync(root, { recursive: true, force: true });
const dailyDir = path.join(root, 'memory', 'global', 'daily');
const archiveDir = path.join(root, 'memory', 'global', 'archive');
fs.mkdirSync(dailyDir, { recursive: true });
const body24 = '\n## 2026-12-24 10:00 — 旧事\n正文 A\n';
const body25 = '## 2026-12-25 04:27 — 新事一\n正文 B\n\n## 2026-12-25 05:00 — 新事二\n正文 C\n';
const body26 = '## 2026-12-26 00:10 — 新一天\n正文 D\n';
fs.writeFileSync(path.join(dailyDir, '2026-12-24.md'), body24, 'utf8');
fs.writeFileSync(path.join(dailyDir, '2026-12-25.md'), body25, 'utf8');
fs.writeFileSync(path.join(dailyDir, '2026-12-26.md'), body26, 'utf8');
fs.writeFileSync(path.join(dailyDir, 'notes.md'), 'ignored', 'utf8');
mkdirDir(path.join(dailyDir, '2026-12-23.md'));
function mkdirDir(p) { fs.mkdirSync(p, { recursive: true }); }

try {
  // 模拟 2026-12-25 23:30 之后：memory day 已翻到 12-26，12-25 及更早收口，12-26 仍在热区。
  const now = at('2026-12-26T04:30:05Z');
  const pending = listClosedDailyFiles(dailyDir, { now, tz: TZ });
  check('枚举只列出已收口 daily 文件', () => {
    assert.equal(pending.error, '');
    assert.equal(pending.activeDay, '2026-12-26');
    assert.deepEqual(pending.files.map((f) => f.name), ['2026-12-24.md', '2026-12-25.md']);
    assert.equal(pending.files[1].entries, 2);
    assert.equal(pending.files[1].bytes, Buffer.byteLength(body25));
    assert.equal(pending.files[1].sha256, createHash('sha256').update(Buffer.from(body25)).digest('hex'));
    assert.ok(dailyPendingSummary(pending).includes('2 个暂存日'));
    assert.equal(pending.active.name, '2026-12-26.md');
    assert.equal(pending.active.entries, 1);
    assert.ok(dailyPendingSummary(pending).includes('热稿累计 1 条'));
    const onlyHot = listClosedDailyFiles(dailyDir, { now: at('2026-12-25T09:30:00Z'), tz: TZ });
    assert.deepEqual(onlyHot.files.map((f) => f.name), ['2026-12-24.md']);
    assert.equal(onlyHot.active.name, '2026-12-25.md');
    assert.ok(dailyPendingSummary(onlyHot).includes('待整理'));
    const noClosed = listClosedDailyFiles(dailyDir, { now: at('2026-12-23T09:30:00Z'), tz: TZ });
    assert.deepEqual(noClosed.files, []);
    assert.equal(noClosed.active, null);
    assert.ok(dailyPendingSummary(noClosed).includes('暂无已收口待整理'));
  });

  const cfg = resolveConfig({ workspace: root, stateDir: path.join(root, 'state'), reportsDir: path.join(root, 'reports'), corePath: path.join(root, 'memory', 'global', 'core.md') }, { USERPROFILE: root, DSH_WORKSPACE: root });
  check('keeper 配置派生 daily/archive 目录', () => {
    assert.equal(cfg.dailyDir, dailyDir);
    assert.equal(cfg.dailyArchiveDir, archiveDir);
  });
  const prompt = buildCurationPrompt(cfg, '2026-12-25 23:30', { sessions: 3, textEvents: 0, lines: 0 }, null, pending);
  check('整理提示携带 daily 原文路径、读取方法与归档边界', () => {
    assert.ok(prompt.includes('白天原始暂存'));
    assert.ok(prompt.includes('2026-12-25.md'));
    assert.ok(!prompt.includes('2026-12-26.md'));
    assert.ok(prompt.includes('memory_daily_read'));
    assert.ok(prompt.includes('待整理'));
    assert.ok(prompt.includes('归档不是遗忘'));
    assert.ok(prompt.includes(archiveDir));
    assert.ok(prompt.includes('不要直接 write/edit daily 或 archive'));
  });
  check('没有暂存时提示词不出现 daily 段落', () => {
    const p = buildCurationPrompt(cfg, '2026-12-25 23:30', { sessions: 3, textEvents: 8, lines: 20 }, null, { activeDay: '2026-12-26', files: [], error: '' });
    assert.ok(!p.includes('白天原始暂存｜待整理'));
    assert.ok(p.includes('只处理过去'));
  });

  // 模拟傍晚会话仍在忙：不能提前归档。
  fs.mkdirSync(cfg.topicsDir, { recursive: true });
  fs.writeFileSync(cfg.corePath, '# core\n\n## 现行\n旧内容\n', 'utf8');
  const before = collectMemorySnapshot(cfg);
  let busy = true;
  const fakeCtx = { get: (name) => name === 'sessionController' ? { state: async () => ({ running: busy, queue: [] }) } : undefined };
  saveStateFile(cfg.stateFile, { lastHandledSlot: '2026-12-24 23:30', sessionId: 's-daily', pendingReceipt: { slot: '2026-12-25 23:30', sessionId: 's-daily', at: Date.now() - 10000, before, dailyFiles: pending.files } });
  const stillBusy = await _internals.finalizePendingReceipt(fakeCtx, cfg, {}, undefined);
  check('整理会话还忙时 daily 原件留在原地', () => {
    assert.equal(stillBusy, null);
    assert.ok(fs.existsSync(path.join(dailyDir, '2026-12-25.md')));
    assert.ok(!fs.existsSync(archiveDir));
  });

  busy = false;
  // 模拟模型已经写回长期记忆。
  fs.writeFileSync(cfg.corePath, '# core\n\n## 现行\n旧内容\n\n## 新事\n合并后的长期记忆\n', 'utf8');
  const report = await _internals.finalizePendingReceipt(fakeCtx, cfg, {}, undefined);
  check('整理会话空闲后：回执落盘、收口 daily 原样移入 archive、热区文件不动', () => {
    assert.ok(report);
    assert.equal(report.dailyArchived.length, 2);
    assert.deepEqual(report.dailyArchived.map((f) => f.action), ['renamed', 'renamed']);
    assert.ok(!fs.existsSync(path.join(dailyDir, '2026-12-24.md')));
    assert.ok(!fs.existsSync(path.join(dailyDir, '2026-12-25.md')));
    assert.equal(fs.readFileSync(path.join(archiveDir, '2026-12-24.md'), 'utf8'), body24);
    assert.equal(fs.readFileSync(path.join(archiveDir, '2026-12-25.md'), 'utf8'), body25);
    assert.equal(fs.readFileSync(path.join(dailyDir, '2026-12-26.md'), 'utf8'), body26);
    assert.equal(fs.readFileSync(path.join(dailyDir, 'notes.md'), 'utf8'), 'ignored');
    const st = loadStateFile(cfg.stateFile).state;
    assert.equal(st.pendingReceipt, undefined);
    assert.equal(st.lastReceipt.dailyArchived.length, 2);
    const md = fs.readFileSync(report.mdFile, 'utf8');
    assert.ok(md.includes('## 当日暂存（daily → archive）'));
    assert.ok(md.includes('2026-12-25.md'));
    assert.ok(md.includes('修改 core.md'));
  });

  // 归档日重复：保留旧档并把新原文追加在后面，不覆盖、不丢字节。
  const later = '## 2026-12-24 22:00 — 迟到的补充\n正文 E\n';
  fs.writeFileSync(path.join(dailyDir, '2026-12-24.md'), later, 'utf8');
  const list2 = listClosedDailyFiles(dailyDir, { now, tz: TZ });
  check('再次枚举只看到新出现的收口文件', () => assert.deepEqual(list2.files.map((f) => f.name), ['2026-12-24.md']));
  const arch2 = archiveDailyFiles(cfg, list2.files);
  check('同日期归档已存在：追加原文不覆盖旧档', () => {
    assert.equal(arch2.length, 1);
    assert.equal(arch2[0].action, 'appended');
    const merged = fs.readFileSync(path.join(archiveDir, '2026-12-24.md'), 'utf8');
    assert.equal(merged, body24 + later);
    assert.ok(!fs.existsSync(path.join(dailyDir, '2026-12-24.md')));
  });
  check('归档幂等：已不在 daily 的清单不重复处理', () => assert.deepEqual(archiveDailyFiles(cfg, list2.files), []));

  // 不存在的 daily 目录只读枚举不创建任何东西。
  const ghost = path.join(root, 'ghost', 'daily');
  const noDir = listClosedDailyFiles(ghost, { now, tz: TZ });
  check('daily 目录不存在时零副作用', () => {
    assert.deepEqual(noDir.files, []);
    assert.equal(noDir.active, null);
    assert.equal(noDir.error, '');
    assert.ok(!fs.existsSync(path.join(root, 'ghost')));
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('ALL PASS: ' + passed);
