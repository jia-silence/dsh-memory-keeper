import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  memoryDayKey, makeEntryId, formatDailyEntry, parseDailyText, loadDailyLedger, ensureDaily, appendDailyEntry,
  listDailyStore, archiveDailyBatch, markBatchConfirmed, readDailyContent, renderDailyStaging, dailyPendingSummary,
} from '../daily-store.js';
import { resolveConfig, buildCurationPrompt, loadStateFile, saveStateFile, collectMemorySnapshot, parseIndexOutput, parseScanOutput, latestDueSlot, computeDue, diffSnapshots, snapshotSummary, auditSnapshot, writeReport, localStamp, nextDueAt, describeDiff } from '../core.js';
import { _internals } from '../index.js';

const TZ = 'America/Toronto';
const at = (iso) => Date.parse(iso);
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
let passed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log('PASS ' + name); } catch (e) { console.log('FAIL ' + name + ': ' + (e?.message || e)); throw e; } };

// —— 时间：23:30 一过即新 memory day；白天仍属当天 ——
check('memoryDayKey：23:29 仍属当天', () => assert.equal(memoryDayKey(at('2026-12-27T04:29:00Z'), TZ, 23, 30), '2026-12-26'));
check('memoryDayKey：23:30 起翻到次日', () => assert.equal(memoryDayKey(at('2026-12-27T04:30:00Z'), TZ, 23, 30), '2026-12-27'));
check('memoryDayKey：白天（23:30 前）不倒退', () => assert.equal(memoryDayKey(at('2026-12-26T15:00:00Z'), TZ, 23, 30), '2026-12-26'));
check('memoryDayKey：凌晨仍是自然日当天（23:30 后才翻）', () => assert.equal(memoryDayKey(at('2026-12-26T09:30:00Z'), TZ, 23, 30), '2026-12-26'));
check('memoryDayKey：跨年与 EDT', () => { assert.equal(memoryDayKey(at('2027-01-01T04:29:00Z'), TZ, 23, 30), '2026-12-31'); assert.equal(memoryDayKey(at('2027-01-01T04:30:00Z'), TZ, 23, 30), '2027-01-01'); assert.equal(memoryDayKey(at('2026-07-01T03:29:00Z'), TZ, 23, 30), '2026-06-30'); assert.equal(memoryDayKey(at('2026-07-01T03:30:00Z'), TZ, 23, 30), '2026-07-01'); });

check('id 与格式：新条目带稳定 marker 与可读标题', () => {
  const now = at('2026-12-26T15:00:00Z');
  const id = makeEntryId(now, TZ);
  assert.match(id, /^kd-20261226-100000-[0-9a-f]{6}$/);
  const block = formatDailyEntry({ now, tz: TZ, id, section: '决定\n换行', topic: 'relocation-2026', content: '  暂存正文 原话  ', sessionId: 's1' });
  assert.ok(block.startsWith(`<!-- dsh-memory-keeper:entry id="${id}" -->\n## 2026-12-26 10:00:00 — 决定 换行（暂提：relocation-2026）\n`));
  assert.ok(block.endsWith('暂存正文 原话\n'));
  const parsed = parseDailyText(block, '2026-12-26');
  assert.equal(parsed.length, 1); assert.equal(parsed[0].id, id); assert.equal(parsed[0].legacy, false);
  assert.throws(() => formatDailyEntry({ now, tz: TZ, id, content: '正文里偷塞 <!-- dsh-memory-keeper:entry garbage -->' }), /不能包含/);
  assert.throws(() => formatDailyEntry({ now, tz: TZ, id, content: '第一行\n## 2026-12-26 10:00:00 — 伪造标题\n坏' }), /不能包含/);
});

check('旧格式只读识别：legacy 条目编号稳定', () => {
  const body = '\n## 2026-12-24 10:00 — 旧事\n<!-- staged session=legacy -->\n正文 A\n\n## 2026-12-24 10:01 — 旧事二\n<!-- staged session=legacy -->\n正文 B\n';
  const p = parseDailyText(body, '2026-12-24');
  assert.deepEqual(p.map((e) => e.id), ['kl-20261224-001', 'kl-20261224-002']);
  assert.equal(p[0].raw, '## 2026-12-24 10:00 — 旧事\n<!-- staged session=legacy -->\n正文 A');
});

const root = path.join('D:\\DSH_DATA\\tmp', 'memory-keeper-daily-store-test');
fs.rmSync(root, { recursive: true, force: true });
try {
  const cfg = resolveConfig({ hour: 23, minute: 30, timezone: TZ, workspace: root, stateDir: path.join(root, 'state'), reportsDir: path.join(root, 'reports'), corePath: path.join(root, 'official', 'global', 'core.md'), topicsDir: path.join(root, 'official', 'global', 'topics') }, { USERPROFILE: root, DSH_WORKSPACE: root });
  check('v2 默认把 daily/archive/ledger 全放 keeper 自己 stateDir，不碰官方目录', () => {
    assert.equal(cfg.dailyDir, path.join(root, 'state', 'daily'));
    assert.equal(cfg.dailyArchiveDir, path.join(root, 'state', 'daily', 'archive'));
    assert.equal(cfg.dailyLedgerDir, path.join(root, 'state', 'daily-ledger'));
    assert.equal(cfg.dailyMaxBytes, 1024 * 1024); assert.equal(cfg.dailyInjectMaxChars, 3200); assert.equal(cfg.dailyInjectOrder, 0.51);
    assert.ok(!cfg.dailyDir.startsWith(path.join(root, 'official')));
    assert.equal(cfg.corePath, path.join(root, 'official', 'global', 'core.md'));
  });

  const day1 = at('2026-12-26T15:00:00Z'); // 12-26 10:00 EST
  const r1 = appendDailyEntry(cfg, { now: day1, content: '第一条：偏好冷幽默，别谄媚。\n\n带一个空行。\n' + '（较长的白天粗稿，用于验证注入时的头尾保留与中间省略。）'.repeat(16), section: '偏好', topic: 'style', sessionId: 's-desktop' });
  check('append：写到当日热稿，返回编号并登记 pending', () => {
    assert.match(r1.id, /^kd-\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.equal(r1.date, '2026-12-26'); assert.equal(r1.name, '2026-12-26.md'); assert.equal(r1.entries, 1); assert.equal(r1.bytes, r1.appendedBytes);
    const led = loadDailyLedger(cfg, '2026-12-26').ledger;
    assert.equal(led.schema, 1); assert.equal(led.entries.length, 1); assert.equal(led.entries[0].id, r1.id); assert.equal(led.entries[0].status, 'pending'); assert.equal(led.sha256, sha(fs.readFileSync(r1.file)));
    assert.ok(!fs.existsSync(cfg.dailyArchiveDir));
  });
  const bufAfter1 = fs.readFileSync(r1.file);
  const r2 = appendDailyEntry(cfg, { now: at('2026-12-26T16:30:00Z'), content: '第二条：主盘买 Team TLC 1TB，预算紧就先不买内存。\r\n带 CRLF。', section: '决定', topic: 'relocation-2026', sessionId: 's-desktop' });
  check('append：只追加不重写旧字节，正文里的伪标题/标记不被当边界', () => {
    const buf2 = fs.readFileSync(r2.file);
    assert.ok(buf2.subarray(0, bufAfter1.length).equals(bufAfter1));
    assert.ok(buf2.length > bufAfter1.length); assert.equal(r2.entries, 2); assert.notEqual(r2.id, r1.id);
    const led = loadDailyLedger(cfg, '2026-12-26').ledger; assert.deepEqual(led.entries.map((e) => e.status), ['pending', 'pending']);
    const parsed = parseDailyText(buf2.toString('utf8'), '2026-12-26'); assert.equal(parsed.length, 2);
    assert.ok(parsed[1].raw.includes('带 CRLF')); assert.ok(!parsed[1].raw.includes('第一条'));
  });
  check('只读读取与注入：读原文/按日期读/摘要不含 12-27 热稿', () => {
    const all = readDailyContent(cfg, '');
    assert.equal(all.found, true); assert.ok(all.content.includes('第一条') && all.content.includes('第二条'));
    const dated = readDailyContent(cfg, '2026-12-26'); assert.equal(dated.found, true); assert.equal(dated.bytes, r2.totalBytes);
    const inj = renderDailyStaging(cfg, 3200); assert.ok(inj.text.includes('memory_daily_append') && inj.text.includes('memory_daily_read') && inj.text.includes('第一条')); assert.equal(inj.error, '');
    const small = renderDailyStaging(cfg, 650); assert.ok(small.truncated); assert.ok(small.text.includes('中间省略') && small.text.includes('keeper daily') && small.text.includes('带 CRLF'));
    assert.equal(renderDailyStaging(cfg, 0).text, '');
  });

  // 23:30:05：12-26 收口，12-27 新热稿
  const after = at('2026-12-27T04:30:05Z');
  const r3 = appendDailyEntry(cfg, { now: after, content: '新一天热稿：还没到整理，不应出现在今晚待整理列表。', section: '随手记', sessionId: 's-desktop' });
  const listed = listDailyStore(cfg, { now: after });
  check('list：只列出已收口且仍有 pending 的日；今日热稿单列', () => {
    assert.equal(r3.date, '2026-12-27'); assert.equal(listed.error, ''); assert.equal(listed.activeDay, '2026-12-27');
    assert.deepEqual(listed.files.map((f) => f.name), ['2026-12-26.md']);
    assert.equal(listed.files[0].pendingCount, 2); assert.deepEqual(listed.files[0].entryIds, [r1.id, r2.id]);
    assert.equal(listed.files[0].sha256, sha(fs.readFileSync(path.join(cfg.dailyDir, '2026-12-26.md'))));
    assert.equal(listed.active.name, '2026-12-27.md'); assert.equal(listed.active.pendingCount, 1); assert.equal(listed.active.hot, true);
    assert.equal(listed.all.length, 2);
    const s = dailyPendingSummary(listed); assert.ok(s.includes('今日热稿 1 条')); assert.ok(s.includes('1 个暂存日 / 2 条')); assert.ok(s.includes('2026-12-26.md 2 条'));
    const early = listDailyStore(cfg, { now: day1 });
    assert.deepEqual(early.files, []); assert.equal(early.active.name, '2026-12-26.md'); // 当天未收口时不当待整理
    assert.ok(!fs.existsSync(path.join(root, 'official'))); // 全程没有碰官方目录
  });

  const batch = `mb-${after.toString()}`;
  const dailyPending = { ...listed, batchId: batch };
  const prompt = buildCurationPrompt(cfg, '2026-12-26 23:30', { sessions: 3, textEvents: 0, lines: 0 }, null, dailyPending);
  check('整理提示：带 batchId、逐条编号、显式确认要求、不混入热稿', () => {
    assert.ok(prompt.includes('白天原始暂存｜待整理')); assert.ok(prompt.includes(`本批编号 batchId=${batch}`));
    assert.ok(prompt.includes(`暂存日共 2 条待处理`) || prompt.includes('共 ') ); assert.ok(prompt.includes('2 条待处理'));
    assert.ok(prompt.includes(r1.id) && prompt.includes(r2.id)); assert.ok(!prompt.includes(r3.id)); assert.ok(!prompt.includes('2026-12-27.md'));
    assert.ok(prompt.includes('memory_daily_append')); assert.ok(prompt.includes('memory_daily_read')); assert.ok(prompt.includes('confirm-curation'));
    assert.ok(prompt.includes('在确认之前，本批不算完成')); assert.ok(prompt.includes('不会归档原始暂存')); assert.ok(prompt.includes('归档不是遗忘'));
    assert.ok(prompt.includes(cfg.dailyArchiveDir)); assert.ok(prompt.includes('不要直接 write/edit 暂存原文'));
    const p0 = buildCurationPrompt(cfg, '2026-12-26 23:30', { sessions: 1, textEvents: 4, lines: 5 }, null, { activeDay: '2026-12-27', files: [], error: '' });
    assert.ok(!p0.includes('白天原始暂存｜待整理')); assert.ok(p0.includes('confirm-curation')); assert.ok(p0.includes('（缺批次号'));
  });

  // 直接归档 / 篡改 / 确认门控
  check('未确认绝不能直接归档（原文不动、无 archive）', () => {
    assert.throws(() => archiveDailyBatch(cfg, listed), /没有整理会话的显式确认/);
    assert.ok(fs.existsSync(path.join(cfg.dailyDir, '2026-12-26.md'))); assert.ok(!fs.existsSync(cfg.dailyArchiveDir));
  });
  check('指纹不符的旧批次不能确认', () => {
    const forged = { ...dailyPending, batchId: 'mb-forged', files: listed.files.map((f) => ({ ...f, sha256: '0'.repeat(64) })) };
    assert.throws(() => markBatchConfirmed(cfg, forged, { summary: 'x' }), /内容发生变化/);
    const led = loadDailyLedger(cfg, '2026-12-26').ledger; assert.ok(led.entries.every((e) => e.status === 'pending' && !e.batchId));
  });

  // 跨会话确认拒绝：走完整的 confirmCuration 入口（状态文件 + 真实账本）
  fs.mkdirSync(cfg.topicsDir, { recursive: true }); fs.writeFileSync(cfg.corePath, '# core\n\n## 旧\n旧内容\n', 'utf8');
  const beforeSnap = collectMemorySnapshot(cfg);
  saveStateFile(cfg.stateFile, { lastHandledSlot: '2026-12-25 23:30', sessionId: 's-curator', lastRun: { status: 'delivered' }, pendingReceipt: { batchId: batch, slot: '2026-12-26 23:30', sessionId: 's-curator', at: after, before: beforeSnap, dailyFiles: listed.files, confirmedAt: null } });
  const runtime = { busy: false, lastError: '', signal: null };
  const wrong = await _internals.confirmCuration({}, cfg, runtime, { action: 'confirm-curation', batchId: batch, slot: '2026-12-26 23:30', summary: '冒充' }, { agent: { session: { id: 's-intruder' } } });
  const wrongBatch = await _internals.confirmCuration({}, cfg, runtime, { batchId: 'mb-nope' }, { agent: { session: { id: 's-curator' } } });
  const wrongSlot = await _internals.confirmCuration({}, cfg, runtime, { batchId: batch, slot: '2026-12-27 23:30' }, { agent: { session: { id: 's-curator' } } });
  const noCaller = await _internals.confirmCuration({}, cfg, runtime, { batchId: batch }, {});
  check('确认门控：其他会话 / 错编号 / 错拍都不能确认，账本仍 pending', () => {
    assert.equal(wrong.ok, false); assert.match(wrong.text, /只有发起本次整理的会话/);
    assert.equal(wrongBatch.ok, false); assert.match(wrongBatch.text, /批次号不匹配/);
    assert.equal(wrongSlot.ok, false); assert.match(wrongSlot.text, /拍不匹配/);
    assert.equal(noCaller.ok, false); assert.match(noCaller.text, /无法识别/);
    assert.equal(loadStateFile(cfg.stateFile).state.pendingReceipt.confirmedAt, null);
    assert.ok(loadDailyLedger(cfg, '2026-12-26').ledger.entries.every((e) => e.status === 'pending'));
    assert.ok(fs.existsSync(path.join(cfg.dailyDir, '2026-12-26.md'))); assert.ok(!fs.existsSync(cfg.dailyArchiveDir));
  });

  const okConfirm = await _internals.confirmCuration({}, cfg, runtime, { action: 'confirm-curation', batchId: batch, slot: '2026-12-26 23:30', summary: '合并了偏好与主盘决定；流水没留。' }, { agent: { session: { id: 's-curator' } } });
  const confirmedAtFirst = loadDailyLedger(cfg, '2026-12-26').ledger.entries[0].confirmedAt;
  const again = await _internals.confirmCuration({}, cfg, runtime, { batchId: batch }, { agent: { session: { id: 's-curator' } } });
  check('显式确认：只此原会话可确认，盖章后原文仍在 daily 等空闲归档', () => {
    assert.equal(okConfirm.ok, true); assert.ok(okConfirm.text.includes(batch));
    const st = loadStateFile(cfg.stateFile).state; assert.ok(st.pendingReceipt.confirmedAt); assert.equal(st.pendingReceipt.confirmationSummary, '合并了偏好与主盘决定；流水没留。'); assert.equal(st.pendingReceipt.batchId, batch);
    const led = loadDailyLedger(cfg, '2026-12-26').ledger; assert.ok(led.entries.every((e) => e.status === 'confirmed' && e.batchId === batch)); assert.equal(led.entries[0].confirmationSummary, '合并了偏好与主盘决定；流水没留。');
    assert.ok(fs.existsSync(path.join(cfg.dailyDir, '2026-12-26.md'))); assert.ok(!fs.existsSync(cfg.dailyArchiveDir));
    assert.equal(again.ok, true); assert.equal(loadDailyLedger(cfg, '2026-12-26').ledger.entries[0].confirmedAt, confirmedAtFirst);
  });

  let busy = true;
  const fakeCtx = { get: (name) => name === 'sessionController' ? { state: async () => ({ running: busy, queue: [] }) } : undefined };
  const busyEnd = await _internals.finalizePendingReceipt(fakeCtx, cfg, {}, undefined);
  check('已确认但整理会话仍在跑：暂不归档、不写完成回执', () => { assert.equal(busyEnd, null); assert.ok(fs.existsSync(path.join(cfg.dailyDir, '2026-12-26.md'))); assert.equal(loadStateFile(cfg.stateFile).state.lastReceipt, undefined); });

  // 模拟模型用官方工具写回长期记忆
  fs.writeFileSync(cfg.corePath, '# core\n\n## 旧\n旧内容\n\n## 新合并\n正式长期记忆\n', 'utf8');
  busy = false;
  const expectRaw = fs.readFileSync(path.join(cfg.dailyDir, '2026-12-26.md'));
  const report = await _internals.finalizePendingReceipt(fakeCtx, cfg, {}, undefined);
  check('确认且空闲：原文逐字节移入 archive，写完成回执与确认信息；热稿不动', () => {
    assert.ok(report); assert.equal(report.kind, 'curation-receipt'); assert.equal(report.batchId, batch); assert.equal(report.diff.changed, true);
    assert.equal(report.curation.confirmedBy, 's-curator'); assert.ok(report.curation.summary.includes('主盘决定'));
    assert.equal(report.dailyArchived.length, 1); assert.equal(report.dailyArchived[0].action, 'renamed');
    assert.ok(!fs.existsSync(path.join(cfg.dailyDir, '2026-12-26.md')));
    assert.ok(fs.readFileSync(path.join(cfg.dailyArchiveDir, '2026-12-26.md')).equals(expectRaw));
    assert.ok(fs.existsSync(path.join(cfg.dailyDir, '2026-12-27.md')));
    const led = loadDailyLedger(cfg, '2026-12-26').ledger; assert.ok(led.entries.every((e) => e.status === 'archived')); assert.equal(led.archive.sourceSha256, sha(expectRaw));
    const st = loadStateFile(cfg.stateFile).state; assert.equal(st.pendingReceipt, undefined); assert.equal(st.lastReceipt.curation.batchId, batch); assert.equal(st.lastReceipt.report.md, report.mdFile);
    const md = fs.readFileSync(report.mdFile, 'utf8'); assert.ok(md.includes('## 白天暂存（keeper 自有库 → archive）')); assert.ok(md.includes('整理会话确认')); assert.ok(md.includes('主盘决定')); assert.ok(md.includes('修改 core.md'));
    const listedAfter = listDailyStore(cfg, { now: after }); assert.deepEqual(listedAfter.files, []); assert.equal(listedAfter.active.pendingCount, 1);
    const archivedRead = readDailyContent(cfg, '2026-12-26'); assert.equal(archivedRead.found, true); assert.ok(archivedRead.content.includes('第一条'));
    const injAfter = renderDailyStaging(cfg, 3200); assert.ok(!injAfter.text.includes('第一条')); assert.ok(injAfter.text.includes('新一天热稿'));
  });
  const repeat = await _internals.finalizePendingReceipt(fakeCtx, cfg, {}, undefined);
  check('收尾幂等：不会重复归档或重写回执', () => { assert.equal(repeat, null); assert.equal(loadStateFile(cfg.stateFile).state.lastReceipt.report.md, report.mdFile); });

  // 完整性：已归档后再被确认同批？已无 pending 拒绝。另起一个 cu 测试篡改与断点续作。
  const cfgTamper = resolveConfig({ hour: 23, minute: 30, timezone: TZ, workspace: root, stateDir: path.join(root, 'tamper-state'), reportsDir: path.join(root, 'tamper-reports'), corePath: path.join(root, 'official2', 'global', 'core.md'), topicsDir: path.join(root, 'official2', 'global', 'topics') }, { USERPROFILE: root, DSH_WORKSPACE: root });
  const tr = appendDailyEntry(cfgTamper, { now: day1, content: '原文不可被悄悄改写。', section: '测试' });
  const textPath = tr.file;
  const listedT = listDailyStore(cfgTamper, { now: after });
  const pendingT = { ...listedT, batchId: 'mb-tamper' };
  await _internals.confirmCuration({}, cfgTamper, { busy: false, lastError: '' }, { batchId: 'mb-tamper', summary: '测试' }, { agent: { session: { id: 's-curator' } } });
  // 注：上面用错状态（没有 pendingReceipt）应失败；这是额外断言
  check('无 pendingReceipt 时确认被拒绝', () => assert.equal(loadDailyLedger(cfgTamper, '2026-12-26').ledger.entries[0].status, 'pending'));
  markBatchConfirmed(cfgTamper, pendingT, { summary: '测试确认' });
  // 模拟确认后原文又被改写：归档必须拒绝并保留原件。
  const good = fs.readFileSync(textPath); const bad = Buffer.from(good.toString('utf8').replace('悄悄改写', '已被改写'), 'utf8');
  fs.writeFileSync(textPath, bad);
  check('确认后原文被改：归档拒绝、不写 archive、原件保留', () => {
    assert.throws(() => archiveDailyBatch(cfgTamper, { ...pendingT, confirmedAt: new Date().toISOString() }), /内容发生变化|完整性校验失败/);
    assert.ok(fs.readFileSync(textPath).equals(bad)); assert.ok(!fs.existsSync(cfgTamper.dailyArchiveDir));
  });
  fs.writeFileSync(textPath, good);
  const goodLedger = ensureDaily(cfgTamper, '2026-12-26');
  check('只追加边界：尾部混入未登记内容会让对账/列表报完整性错误，不把它列为待整理', () => {
    assert.equal(goodLedger.sha256, sha(good));
    const tailPath = tr.file; fs.appendFileSync(tailPath, '\n悄悄追加未登记块\n');
    const l = listDailyStore(cfgTamper, { now: after });
    assert.match(l.error, /完整性校验失败/); assert.deepEqual(l.files, []);
    fs.writeFileSync(tailPath, bad);
    const broken = listDailyStore(cfgTamper, { now: after });
    assert.match(broken.error, /完整性校验失败/); assert.deepEqual(broken.files, []);
  });
  check('历史归档幂等（断点续作）：已归档且指纹对应的文件再次进入归档直接返回 already-archived', () => {
    fs.writeFileSync(textPath, good);
    // 恢复到已确认账本：重新标记（ensureDaily 在前面坏文件后已重写 sha，旧条目 raw 仍匹配旧 ledger sha；重置文件与 ledger 一致）
    fs.copyFileSync(path.join(cfg.stateFile), path.join(root, 'scratch-state.bak'));
    // 用最早 daily 归档后的结果做幂等验证
    assert.equal(loadStateFile(cfg.stateFile).state.lastReceipt.dailyArchived.length, 1);
    const again = archiveDailyBatch(cfg, { confirmedAt: new Date().toISOString(), files: listed.files });
    assert.equal(again.length, 1); assert.equal(again[0].action, 'already-archived'); assert.equal(again[0].sha256, listed.files[0].sha256);
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('ALL PASS: ' + passed);
