/**
 * dsh-memory-keeper v2.0 — 白天暂存库主人 + 官方 dsh-soul-md 的每日整理联动插件。
 * 官方 dsh-soul-md 原样保留，只通过它公开的 memory_* 工具与配置元数据配合，不改其源码或目录。
 * 白天用 memory_daily_append 把粗稿只追加进 keeper 自有库；system prompt 动态注入当日暂存。
 * 每日定时（profile 配置，默认 23:30 America/Toronto）跑确定性四步，再唤醒专用会话整理。
 * 只有发起整理的那个会话显式调用 memory_keeper(confirm-curation) 后，才把本批原文归档并写完成回执。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  VERSION, resolveConfig, loadStateFile, saveStateFile, latestDueSlot, localStamp, computeDue, nextDueAt,
  parseIndexOutput, parseScanOutput, readManifest, validateBackupManifest, fmtBytes, buildCurationPrompt, buildDeliveryTestPrompt,
  collectMemorySnapshot, auditSnapshot, diffSnapshots, describeDiff, snapshotSummary, writeReport,
} from './core.js';
import {
  listDailyStore, appendDailyEntry, archiveDailyBatch, markBatchConfirmed, readDailyContent,
  renderDailyStaging, dailyPendingSummary, sweepConfirmedClosed,
} from './daily-store.js';
import { inspectOfficial, OFFICIAL_PLUGIN_NAME, SUPPORTED_OFFICIAL_RANGE } from './official.js';
import { createSettingsServer, publicConfig } from './settings.js';

export const name = 'memory-keeper';
export const inject = ['tools', 'systemPrompt'];

const PLUGIN_TAG = 'dsh-memory-keeper';
const MAX_OUTPUT_BYTES = 300_000;
const activeChildren = new Set();

function manualRecordedIds(manualUpdates) {
  const ids = new Set();
  if (!Array.isArray(manualUpdates)) return ids;
  for (const rec of manualUpdates) {
    for (const e of (Array.isArray(rec?.entries) ? rec.entries : [])) {
      if (e && typeof e.id === 'string' && e.id) ids.add(e.id);
    }
    for (const f of (Array.isArray(rec?.files) ? rec.files : [])) {
      for (const e of (Array.isArray(f?.entries) ? f.entries : [])) {
        if (e && typeof e.id === 'string' && e.id) ids.add(e.id);
      }
    }
  }
  return ids;
}

function readPendingDaily(cfg, now = Date.now(), { includeHot = false, manualUpdates = [] } = {}) {
  const daily = listDailyStore(cfg, { now });
  const recorded = manualRecordedIds(manualUpdates);
  const meta = { manualRecords: Array.isArray(manualUpdates) ? manualUpdates.length : 0, manualSkippedEntries: 0 };
  if (recorded.size > 0) {
    const filterRow = (row) => {
      if (!row) return row;
      const pending = Array.isArray(row.pendingEntries) ? row.pendingEntries : [];
      const stay = pending.filter((e) => !recorded.has(e.id));
      if (stay.length === pending.length) return row;
      return {
        ...row, pendingEntries: stay, pendingCount: stay.length, entryIds: stay.map((e) => e.id),
        confirmedCount: (Number(row.confirmedCount) || 0) + (pending.length - stay.length),
        manualRecordedSkipped: pending.length - stay.length,
      };
    };
    daily.all = (daily.all || []).map(filterRow);
    daily.active = daily.active ? filterRow(daily.active) : daily.active;
    daily.files = (daily.files || []).map(filterRow).filter((f) => f && f.pendingCount > 0);
    // 只按 all 里的文件计一次；active 与 files 往往和 all 指向同一批文件，不能重复累加。
    meta.manualSkippedEntries = (daily.all || []).reduce((n, row) => n + (Number(row?.manualRecordedSkipped) || 0), 0);
  }
  daily.manualRecorded = meta;
  // 手动提前整理（例如白天验收或晚间提前收口）时，把今天尚未归档的热稿作为一个暂存日纳入本批；
  // 已由手动更新记录覆盖的条目不重复整理，23:30 自动整理只拿剩下的 pending 条目。
  if (includeHot && daily.active && daily.active.pendingCount > 0
    && !daily.files.some((f) => f.date === daily.active.date)) {
    daily.files = [...daily.files, daily.active];
  }
  return daily;
}

function callingSessionId(exec) {
  const a = exec?.agent;
  const candidates = [a?.session?.id, a?.sessionId, exec?.session?.id, exec?.sessionId];
  for (const v of candidates) if (typeof v === 'string' && v.trim()) return v.trim();
  return '';
}

function tail(s, n = 1400) {
  const t = String(s || '').trim();
  return t.length > n ? '…' + t.slice(-n) : t;
}

function appendLog(cfg, event) {
  try {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.appendFileSync(cfg.runsLog, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'utf8');
  } catch { /* 日志失败不影响主流程 */ }
}

function initState(cfg, runtime) {
  try {
    const loaded = loadStateFile(cfg.stateFile);
    if (loaded.error) runtime.lastError = `state ${loaded.error}`;
    const state = loaded.state;
    if (state.pluginVersion !== VERSION) {
      state.pluginVersion = VERSION;
      saveStateFile(cfg.stateFile, state);
    }
    if (!state.lastHandledSlot) {
      const now = Date.now();
      state.lastHandledSlot = latestDueSlot(now, cfg.timezone, cfg.hour, cfg.minute);
      state.baselineAt = new Date(now).toISOString();
      state.baselineNote = 'installed: baseline skips the already-passed slot for today';
      state.pluginVersion = VERSION;
      saveStateFile(cfg.stateFile, state);
      appendLog(cfg, { kind: 'baseline', slot: state.lastHandledSlot, note: state.baselineNote });
    }
  } catch (err) {
    runtime.lastError = `init: ${String(err?.message ?? err).slice(0, 200)}`;
  }
}

function combineSignals(timeoutMs, extra) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!extra) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([timeout, extra]) : timeout;
}

function decodeOutput(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  const utf8 = buf.toString('utf8');
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad > 0) {
    try { const gb = new TextDecoder('gb18030').decode(buf); if (gb && !gb.includes('\uFFFD')) return gb; } catch { /* ignore */ }
  }
  return utf8;
}

function runChild(file, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd || undefined,
        env: opts.env || process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err?.message ?? err), aborted: false, timedOut: false });
      return;
    }
    activeChildren.add(child);
    const outChunks = [], errChunks = [];
    let outLen = 0, errLen = 0, finished = false;
    const onAbort = () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } };
    const cleanup = () => {
      activeChildren.delete(child);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    };
    const done = (r) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(r);
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d) => { if (outLen < MAX_OUTPUT_BYTES) { outChunks.push(d); outLen += d.length; } });
    child.stderr.on('data', (d) => { if (errLen < MAX_OUTPUT_BYTES) { errChunks.push(d); errLen += d.length; } });
    child.on('error', (err) => done({ code: -1, stdout: '', stderr: String(err?.message ?? err), aborted: Boolean(opts.signal?.aborted), timedOut: false }));
    child.on('close', (code, sig) => done({
      code: code ?? -1,
      signal: sig || '',
      stdout: decodeOutput(Buffer.concat(outChunks)),
      stderr: decodeOutput(Buffer.concat(errChunks)),
      aborted: Boolean(opts.signal?.aborted),
      timedOut: Boolean(opts.signal?.aborted && !opts.lifeSignal?.aborted),
    }));
  });
}

function resolveNode(cfg) {
  const candidates = [
    cfg.nodePath,
    /node(\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : '',
    path.join(path.dirname(process.execPath), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(path.dirname(process.execPath), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node'),
    'C:\\Program Files\\nodejs\\node.exe',
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch { /* ignore */ } }
  return 'node';
}

async function runPipeline(ctx, cfg, runtime, lifeSignal) {
  const steps = [];
  let scan = null;
  const node = resolveNode(cfg);
  const record = (s) => { steps.push(s); return s; };
  const runStep = async (stepName, file, args, timeoutMs) => {
    const started = Date.now();
    const stepSignal = combineSignals(timeoutMs, lifeSignal);
    const r = await runChild(file, args, { cwd: cfg.workspace, signal: stepSignal, lifeSignal });
    const aborted = Boolean(lifeSignal?.aborted);
    const timedOut = Boolean(stepSignal.aborted && !aborted);
    return { name: stepName, ok: r.code === 0 && !aborted && !timedOut, code: r.code, ms: Date.now() - started, timedOut, aborted, stdout: r.stdout, stderr: r.stderr };
  };
  const fail = (s, summary) => {
    const step = { name: s.name, ok: false, code: s.code, ms: s.ms, timedOut: s.timedOut, aborted: s.aborted, summary, error: tail(s.stderr || s.stdout || summary, 900) };
    record(step);
    return { ok: false, steps, failedStep: s.name, error: `${s.name} 失败${s.timedOut ? '（超时）' : ''}（exit ${s.code}）：${step.error || summary}`.slice(0, 1200) };
  };

  // 1) 备份：沿用 sync-core.ps1，数字从 MANIFEST.json 读（不依赖控制台编码）
  const backupStartedAt = Date.now();
  const b = await runStep('backup', cfg.powershellPath, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cfg.backupScript], cfg.stepTimeoutMs.backup);
  if (!b.ok) return fail(b, b.timedOut ? '备份超时' : '备份脚本返回非零');
  const manifest = readManifest(cfg.manifestFile);
  const manifestIssue = validateBackupManifest(manifest, backupStartedAt);
  if (manifestIssue) {
    const step = { name: 'backup', ok: false, code: b.code, ms: b.ms, summary: 'MANIFEST.json 校验未通过', error: manifestIssue };
    record(step);
    return { ok: false, steps, failedStep: 'backup', error: `backup 产物校验失败：${manifestIssue}` };
  }
  const backupWarn = manifest && manifest.failedItems.length ? `；警告：failedItems=${JSON.stringify(manifest.failedItems).slice(0, 300)}` : '';
  const bStep = { name: 'backup', ok: !(manifest && manifest.failedItems.length), code: b.code, ms: b.ms, summary: manifest ? `${manifest.files} 文件 / ${fmtBytes(manifest.bytes)}${backupWarn}` : tail(b.stdout, 500) };
  if (manifest && manifest.failedItems.length) { bStep.error = 'sync-core 报告 failedItems'; record(bStep); return { ok: false, steps, failedStep: 'backup', error: `backup 有失败项：${JSON.stringify(manifest.failedItems).slice(0, 500)}` }; }
  record(bStep);
  runtime.lastPipeline = { at: new Date().toISOString(), step: 'backup' };

  // 2) 重建索引
  const ix = await runStep('index', node, [cfg.indexScript], cfg.stepTimeoutMs.index);
  if (!ix.ok) return fail(ix, ix.timedOut ? '重建索引超时' : '重建索引返回非零');
  const parsedIx = parseIndexOutput(ix.stdout);
  record({ name: 'index', ok: true, code: ix.code, ms: ix.ms, summary: parsedIx ? `${parsedIx.sections} 节 -> ${cfg.indexOut}` : tail(ix.stdout, 500) });
  runtime.lastPipeline = { at: new Date().toISOString(), step: 'index' };

  // 3) 每日自检（日志本身是 UTF-8；控制台编码乱时从日志尾巴取）
  const dc = await runStep('daily-check', node, [cfg.dailyCheckScript], cfg.stepTimeoutMs.dailyCheck);
  if (!dc.ok) return fail(dc, dc.timedOut ? '每日自检超时' : '每日自检返回非零');
  let dailyLine = dc.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  if (!dailyLine || dailyLine.includes('\uFFFD')) {
    try { const logFile = path.join(path.dirname(cfg.dailyCheckScript), 'daily-check.log'); const ls = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean); dailyLine = ls[ls.length - 1] || dailyLine; } catch { /* ignore */ }
  }
  record({ name: 'daily-check', ok: true, code: dc.code, ms: dc.ms, summary: tail(dailyLine, 700) });
  runtime.lastPipeline = { at: new Date().toISOString(), step: 'daily-check' };

  // 4) 扫近 N 小时文本；脚本自己写 UTF-8 文件，绝不再把 stdout 重定向到同一文件
  const sc = await runStep('scan', node, [cfg.scanScript, `--hours=${cfg.scanHours}`, `--out=${cfg.scanOut}`], cfg.stepTimeoutMs.scan);
  if (!sc.ok) return fail(sc, sc.timedOut ? '扫描超时' : '扫描脚本返回非零');
  const parsedScan = parseScanOutput(sc.stdout);
  if (!parsedScan) { return fail(sc, '扫描输出里找不到 scanned sessions/textEvents：' + tail(sc.stdout, 300)); }
  let scanBytes = 0;
  try { scanBytes = fs.statSync(cfg.scanOut).size; } catch { /* ignore */ }
  scan = { ...parsedScan, outBytes: scanBytes };
  record({ name: 'scan', ok: true, code: sc.code, ms: sc.ms, summary: `${scan.sessions} 会话 / ${scan.textEvents} 文本事件 / ${scan.lines} 行 -> ${cfg.scanOut}` });
  runtime.lastPipeline = { at: new Date().toISOString(), step: 'scan' };
  return { ok: true, steps, scan };
}

function stepsText(steps) {
  if (!Array.isArray(steps) || !steps.length) return '（无步骤记录）';
  return steps.map((s, i) => `${i + 1}. ${s.name}: ${s.ok ? 'ok' : 'FAIL'} ${s.ms}ms${s.summary ? ' — ' + s.summary : ''}${s.error ? ' — ' + tail(s.error, 400) : ''}`).join('\n');
}

function persistReport(cfg, runtime, fields) {
  try {
    return writeReport(cfg, { at: new Date().toISOString(), warnings: [], ...fields });
  } catch (err) {
    runtime.lastError = `report: ${String(err?.message ?? err).slice(0, 240)}`;
    appendLog(cfg, { kind: 'report-failed', error: String(err?.message ?? err).slice(0, 500) });
    return null;
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

function acquireLock(cfg) {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  for (let i = 0; i < 2; i++) {
    const token = randomUUID();
    try {
      const fd = fs.openSync(cfg.lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return { ok: true, token };
    } catch (err) {
      if (err?.code !== 'EEXIST') return { ok: false, error: `lock:${err?.code ?? err}` };
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(cfg.lockFile, 'utf8')); } catch { /* ignore */ }
      const started = Date.parse(holder?.at || '');
      const age = Number.isFinite(started) ? Date.now() - started : Infinity;
      const dead = !holder?.pid || !pidAlive(holder.pid);
      if (dead || age > cfg.lockStaleMinutes * 60000) {
        try { fs.unlinkSync(cfg.lockFile); } catch { /* ignore */ }
        continue;
      }
      return { ok: false, error: `run.lock 被 pid ${holder.pid} 持有（${Math.round(age / 1000)}s 前）` };
    }
  }
  return { ok: false, error: 'run.lock 清理后仍被占用' };
}

function releaseLock(cfg, token) {
  try {
    const holder = JSON.parse(fs.readFileSync(cfg.lockFile, 'utf8'));
    if (holder?.token === token) fs.unlinkSync(cfg.lockFile);
  } catch { /* ignore */ }
}

async function ensureSession(ctx, cfg, savedId, signal) {
  const sc = ctx.get('sessionController');
  if (!sc) throw new Error('sessionController 服务不可用');
  if (typeof sc.list !== 'function' || typeof sc.prompt !== 'function') throw new Error('sessionController 上没有 list/prompt');
  const s = combineSignals(20000, signal);
  const listed = await sc.list({}, s);
  const items = Array.isArray(listed?.items) ? listed.items : [];
  const saved = String(savedId || '');
  if (saved && items.some((it) => it && it.sessionId === saved)) return saved;
  if (typeof sc.create !== 'function') throw new Error('sessionController 上没有 create');
  const created = await sc.create({ cwd: cfg.workspace, agentPreset: 'standard' }, s);
  const id = typeof created?.sessionId === 'string' ? created.sessionId : '';
  if (!id) throw new Error('新建整理会话没有返回 sessionId');
  try { if (typeof sc.rename === 'function') await sc.rename({ sessionId: id, title: cfg.sessionTitle }, s); } catch { /* 改名失败不影响 */ }
  return id;
}

async function sessionBusy(ctx, sessionId, signal) {
  const sc = ctx.get('sessionController');
  if (!sc || typeof sc.state !== 'function') return false;
  const st = await sc.state({ sessionId }, combineSignals(15000, signal));
  // 以真实运行状态为准。用户中途切换权限模式时，控制面会把一条“策略已变更”的 notice
  // 留在已中止会话的 next-step 收件箱里；它不算未完成的整理，下一次投递会一并被消费，
  // 不能因此把专用会话永久判忙。
  return Boolean(st && st.running);
}

/**
 * 整理会话显式确认（confirm-curation）且空闲后，才归档本批原文并写前后差异完成回执。
 * 没确认、会话仍忙或归档校验失败时一律不动原文、不写完成回执，保留待重试。
 */
async function finalizePendingReceipt(ctx, cfg, runtime, signal, opts = {}) {
  const now = typeof opts?.now === 'number' ? opts.now : Date.now();
  const loaded = loadStateFile(cfg.stateFile);
  const pending = loaded.state.pendingReceipt;
  if (!pending || !pending.before || !pending.sessionId) return null;
  if (!pending.confirmedAt) return null;
  let busy = true;
  try { busy = await sessionBusy(ctx, pending.sessionId, signal); } catch { return null; }
  if (busy) return null;
  let archived = [];
  try { archived = archiveDailyBatch(cfg, pending, { now }); }
  catch (err) {
    runtime.lastError = `daily archive: ${String(err?.message ?? err).slice(0, 240)}`;
    appendLog(cfg, { kind: 'daily-archive-failed', slot: pending.slot, error: runtime.lastError });
    return null;
  }
  const after = collectMemorySnapshot(cfg);
  const diff = diffSnapshots(pending.before, after);
  const warnings = auditSnapshot(after, cfg);
  const dailyFields = {
    ...(Array.isArray(pending.dailyFiles) && pending.dailyFiles.length ? { dailyPending: { files: pending.dailyFiles } } : {}),
    ...(archived.length ? { dailyArchived: archived } : {}),
  };
  const curation = { batchId: pending.batchId, confirmedAt: pending.confirmedAt, confirmedBy: pending.sessionId, summary: pending.confirmationSummary || '' };
  const completedAt = new Date(now).toISOString();
  let manualRecord = null;
  if (pending.trigger === 'manual') {
    const files = (Array.isArray(pending.dailyFiles) ? pending.dailyFiles : []).map((f) => {
      const specs = Array.isArray(f.entrySpecs) ? f.entrySpecs : (Array.isArray(f.pendingEntries) ? f.pendingEntries : []);
      return { date: f.date || '', name: f.name || '', entries: specs.map((e) => ({ id: e.id, sha256: e.sha256 || '' })) };
    });
    manualRecord = {
      batchId: pending.batchId, slot: pending.slot, at: new Date(pending.at).toISOString(), completedAt,
      confirmedAt: pending.confirmedAt, summary: pending.confirmationSummary || '',
      files, entries: files.flatMap((f) => f.entries.map((e) => ({ date: f.date, id: e.id }))),
    };
  }
  const trigger = pending.trigger === 'manual' ? 'manual' : 'auto';
  const report = persistReport(cfg, runtime, {
    kind: 'curation-receipt', slot: pending.slot, sessionId: pending.sessionId, status: 'completed',
    trigger, before: pending.before, after, diff, warnings,
    curation,
    ...(manualRecord ? { manualUpdate: { at: completedAt, entries: manualRecord.entries.length, summary: manualRecord.summary } } : {}),
    ...dailyFields,
  });
  if (!report) return null;
  const fresh = loadStateFile(cfg.stateFile);
  if (fresh.error || fresh.state.pendingReceipt?.batchId !== pending.batchId) return null;
  fresh.state.lastReceipt = {
    at: completedAt, slot: pending.slot, sessionId: pending.sessionId,
    report: { md: report.mdFile, json: report.jsonFile }, diff, warnings,
    snapshot: snapshotSummary(after, cfg),
    curation,
    ...(archived.length ? { dailyArchived: archived } : {}),
    ...(manualRecord ? { manualRecord } : {}),
  };
  if (manualRecord) {
    const prevRecords = Array.isArray(fresh.state.manualUpdates) ? fresh.state.manualUpdates : [];
    fresh.state.manualUpdates = [...prevRecords, manualRecord].slice(-60);
    fresh.state.lastManualUpdate = manualRecord;
  }
  delete fresh.state.pendingReceipt;
  saveStateFile(cfg.stateFile, fresh.state);
  appendLog(cfg, { kind: 'curation-receipt', slot: pending.slot, sessionId: pending.sessionId, batchId: pending.batchId, trigger: pending.trigger || 'auto', diff, warnings, dailyArchived: archived, ...(manualRecord ? { manualRecordedEntries: manualRecord.entries.length } : {}), report: report.mdFile });
  return { ...report, kind: 'curation-receipt', status: 'completed', diff, warnings, slot: pending.slot, sessionId: pending.sessionId, batchId: pending.batchId, curation, ...dailyFields, ...(manualRecord ? { manualRecord } : {}) };
}

/**
 * 只有收到本批整理任务的同一会话能显式确认。确认只把条目记为 confirmed 并给 pendingReceipt 盖章；
 * 归档与完成回执仍等该会话空闲后由 finalizePendingReceipt 校验原文指纹再落盘。
 */
async function confirmCuration(ctx, cfg, runtime, args, exec) {
  if (runtime.busy) return { ok: false, sessionId: '', text: '记忆整理插件正忙（正在跑另一项），稍后再确认。' };
  return await withBusy(runtime, async () => {
    const loaded = loadStateFile(cfg.stateFile);
    if (loaded.error) return { ok: false, sessionId: '', text: `状态文件异常：${loaded.error}；未确认任何批次。` };
    const state = loaded.state;
    const pending = state.pendingReceipt;
    const batchId = String(args?.batchId || '').trim();
    const caller = callingSessionId(exec);
    if (!pending || !pending.batchId) {
      if (batchId && state.lastReceipt?.curation?.batchId === batchId) {
        return { ok: true, sessionId: state.lastReceipt.sessionId || '', text: `批次 ${batchId} 已确认并完成归档。` };
      }
      return { ok: false, sessionId: '', text: '没有等待确认的整理批次；未改动任何暂存原文。' };
    }
    if (!batchId || batchId !== pending.batchId) {
      return { ok: false, sessionId: caller, text: `批次号不匹配：当前等待的是 ${pending.batchId}；未确认、未归档。` };
    }
    if (typeof args?.slot === 'string' && args.slot.trim() && args.slot.trim() !== pending.slot) {
      return { ok: false, sessionId: caller, text: `拍不匹配：本批是 ${pending.slot}；未确认、未归档。` };
    }
    if (!caller || caller !== pending.sessionId) {
      appendLog(cfg, { kind: 'confirm-rejected', batchId, slot: pending.slot, caller, expected: pending.sessionId });
      return { ok: false, sessionId: caller, text: `只有发起本次整理的会话（${pending.sessionId}）能确认批次 ${batchId}；当前调用会话 ${caller || '无法识别'}，未确认、未归档。` };
    }
    const summary = String(args?.summary || '').trim().slice(0, 500);
    const now = Date.now();
    try {
      markBatchConfirmed(cfg, pending, { summary, now });
    } catch (err) {
      const msg = String(err?.message ?? err).slice(0, 500);
      runtime.lastError = `confirm-curation: ${msg}`;
      appendLog(cfg, { kind: 'confirm-failed', batchId, slot: pending.slot, error: msg });
      return { ok: false, sessionId: caller, text: `确认失败：${msg}；本批未归档，原文保留。` };
    }
    const fresh = loadStateFile(cfg.stateFile);
    if (fresh.error || fresh.state.pendingReceipt?.batchId !== batchId) {
      // 账本已记为 confirmed 且对同批幂等；状态文件没落上时保留错误，绝不提前归档。
      runtime.lastError = 'confirm-curation: 状态文件无法记录确认';
      return { ok: false, sessionId: caller, text: '确认未能写入批次状态；本批不会归档，请检查插件状态文件。' };
    }
    const p = fresh.state.pendingReceipt;
    if (!p.confirmedAt) {
      p.confirmedAt = new Date(now).toISOString();
      p.confirmationSummary = summary;
      saveStateFile(cfg.stateFile, fresh.state);
    }
    const files = Array.isArray(pending.dailyFiles) ? pending.dailyFiles : [];
    appendLog(cfg, { kind: 'curation-confirmed', batchId, slot: pending.slot, sessionId: caller, summary, files: files.map((f) => f.name) });
    const count = files.reduce((n, f) => n + (Number(f.pendingCount) || 0), 0);
    return { ok: true, sessionId: caller, text: `已确认记忆整理批次 ${batchId}（${pending.slot}）：${files.length} 个暂存日 / ${count} 条。等本会话空闲后，插件校验原文指纹并归档，再写完成回执。` };
  });
}

async function runReal(ctx, cfg, runtime, opts, lifeSignal) {
  const trigger = opts.trigger === 'manual' ? 'manual' : 'auto';
  // 仅测试可注入时钟；正常调用始终取真实时间。
  const clockNow = Number.isFinite(opts.now) ? opts.now : Date.now();
  const lock = acquireLock(cfg);
  if (!lock.ok) return { ok: false, busy: true, text: `没跑：${lock.error}` };
  try {
    const loaded = loadStateFile(cfg.stateFile);
    const state = loaded.state;
    if (loaded.error) return { ok: false, text: `状态文件异常：${loaded.error}（未改动任何记忆）` };
    if (!state.lastHandledSlot) return { ok: false, text: '水位线未初始化（先调用 status 或重启插件）' };
    let slot, attempt;
    if (trigger === 'auto') {
      const due = computeDue(state, clockNow, cfg);
      if (!due.due) return { ok: true, skipped: true, text: `现在不该跑：${due.reason}` };
      slot = due.slot; attempt = due.attempt;
      if (slot <= state.lastHandledSlot) return { ok: true, skipped: true, text: '这一拍已处理过' };
    } else {
      slot = opts.slot || latestDueSlot(Date.now(), cfg.timezone, cfg.hour, cfg.minute);
      attempt = state.retry && state.retry.slot === slot ? Math.min((Number(state.retry.attempts) || 0) + 1, cfg.maxAttempts) : 1;
    }
    const priorManualRecords = Array.isArray(state.manualUpdates) ? state.manualUpdates.length : 0;
    appendLog(cfg, { kind: 'run-start', trigger, slot, attempt, manualRecords: priorManualRecords });
    const beforeSnap = collectMemorySnapshot(cfg);
    let pipe = { ok: false, steps: [], scan: null, error: '' };
    const scheduleFailure = async (error) => {
      const nextAt = new Date(Date.now() + cfg.retryDelayMinutes * 60000 * Math.max(1, attempt)).toISOString();
      state.retry = { slot, attempts: attempt, nextAt, lastError: error.slice(0, 500), trigger };
      const report = persistReport(cfg, runtime, { kind: 'run', slot, trigger, status: 'failed', error, steps: pipe.steps || [], scan: pipe.scan || null, before: beforeSnap });
      state.lastRun = { at: new Date().toISOString(), trigger, slot, attempt, status: 'failed', error, steps: pipe.steps || [], report: report ? { md: report.mdFile, json: report.jsonFile } : null };
      saveStateFile(cfg.stateFile, state);
      appendLog(cfg, { kind: 'run-failed', trigger, slot, attempt, error });
      const more = attempt < cfg.maxAttempts ? `将在 ${nextAt} 后重试（第 ${attempt + 1}/${cfg.maxAttempts} 次）` : `重试已用尽（${attempt}/${cfg.maxAttempts}）`;
      return { ok: false, sessionId: state.sessionId || '', text: `记忆整理失败：${error}\n${stepsText(pipe.steps)}\n${more}${report ? '\n回执：' + report.mdFile : ''}` };
    };
    const official = inspectOfficial(ctx, cfg);
    if (!official.ok) {
      return await scheduleFailure(`联动检查未通过：${OFFICIAL_PLUGIN_NAME} ${official.reason}（需要 ${SUPPORTED_OFFICIAL_RANGE}）；未跑脚本、未写任何记忆或暂存文件`);
    }
    pipe = await runPipeline(ctx, cfg, runtime, lifeSignal);
    if (lifeSignal?.aborted) {
      appendLog(cfg, { kind: 'run-aborted', trigger, slot, attempt });
      return { ok: false, aborted: true, text: '插件卸载/重载，本次运行已中止；水位线未推进，下次会重跑。' };
    }
    if (!pipe.ok) return await scheduleFailure(pipe.error);
    const manualRetry = trigger === 'auto' && state.retry?.slot === slot && state.retry?.trigger === 'manual';
    try { sweepConfirmedClosed(cfg, { now: clockNow }); }
    catch (err) { appendLog(cfg, { kind: 'daily-sweep-failed', error: String(err?.message ?? err).slice(0, 300) }); }
    const daily = readPendingDaily(cfg, clockNow, { includeHot: trigger === 'manual' || manualRetry, manualUpdates: state.manualUpdates });
    if (daily.error) return await scheduleFailure(`读取白天暂存目录失败：${daily.error}`);
    if (pipe.scan.textEvents <= 0 && daily.files.length === 0) {
      const afterSnap = collectMemorySnapshot(cfg);
      const report = persistReport(cfg, runtime, {
        kind: 'run', slot, trigger, status: 'no-new-material', steps: pipe.steps, scan: pipe.scan,
        before: beforeSnap, after: afterSnap, diff: diffSnapshots(beforeSnap, afterSnap), warnings: auditSnapshot(afterSnap, cfg),
      });
      state.lastHandledSlot = slot; state.retry = null;
      state.lastRun = { at: new Date().toISOString(), trigger, slot, attempt, status: 'no-new-material', steps: pipe.steps, scan: pipe.scan, report: report ? { md: report.mdFile, json: report.jsonFile } : null };
      saveStateFile(cfg.stateFile, state);
      appendLog(cfg, { kind: 'run-done', trigger, slot, attempt, status: 'no-new-material', scan: pipe.scan });
      return { ok: true, delivered: false, sessionId: state.sessionId || '', text: `记忆整理 ${slot}：四步完成，扫描到 0 条新文本，不唤醒模型。\n${stepsText(pipe.steps)}\n记忆快照：${snapshotSummary(afterSnap, cfg)}${report ? '\n回执：' + report.mdFile : ''}` };
    }
    let sessionId = '';
    const batchId = `mb-${slot.replace(/[^0-9]/g, '').slice(0, 12)}-${randomUUID().slice(0, 8)}`;
    try {
      sessionId = await ensureSession(ctx, cfg, state.sessionId, lifeSignal);
      state.sessionId = sessionId;
      if (await sessionBusy(ctx, sessionId, lifeSignal)) throw new Error('专用会话还在忙（上一条没处理完），稍后再送');
      const text = buildCurationPrompt(cfg, slot, pipe.scan, beforeSnap, { ...daily, batchId });
      await ctx.get('sessionController').prompt({ sessionId, content: [{ type: 'text', text }], requestId: randomUUID() }, combineSignals(20000, lifeSignal));
    } catch (err) {
      if (lifeSignal?.aborted) {
        appendLog(cfg, { kind: 'run-aborted', trigger, slot, attempt });
        return { ok: false, aborted: true, text: '投递时插件重载，本次运行已中止；水位线未推进。' };
      }
      return await scheduleFailure('唤醒失败：' + String(err?.message ?? err).slice(0, 700));
    }
    const deliveredReport = persistReport(cfg, runtime, {
      kind: 'run', slot, trigger, status: 'delivered', sessionId, steps: pipe.steps, scan: pipe.scan,
      before: beforeSnap, after: null, warnings: auditSnapshot(beforeSnap, cfg), dailyPending: daily,
    });
    state.lastHandledSlot = slot; state.retry = null; state.sessionId = sessionId;
    state.lastRun = { at: new Date().toISOString(), trigger, slot, attempt, status: 'delivered', sessionId, steps: pipe.steps, scan: pipe.scan, report: deliveredReport ? { md: deliveredReport.mdFile, json: deliveredReport.jsonFile } : null, before: beforeSnap, dailyPending: daily };
    const batchFiles = daily.files.map((f) => ({
      ...f,
      entrySpecs: (Array.isArray(f.entrySpecs) ? f.entrySpecs : (f.pendingEntries || []).map((e) => ({ id: e.id, sha256: e.sha256 }))),
    }));
    state.pendingReceipt = { batchId, slot, sessionId, at: clockNow, before: beforeSnap, dailyFiles: batchFiles, trigger: (trigger === 'manual' || manualRetry) ? 'manual' : 'auto', confirmedAt: null };
    saveStateFile(cfg.stateFile, state);
    appendLog(cfg, { kind: 'run-done', trigger, slot, attempt, status: 'delivered', sessionId, batchId, scan: pipe.scan, dailyPending: daily.files.map((f) => f.name), manualRecords: priorManualRecords, manualSkippedEntries: daily.manualRecorded?.manualSkippedEntries || 0 });
    const manualNote = daily.manualRecorded?.manualSkippedEntries ? `；已按手动更新记录跳过 ${daily.manualRecorded.manualSkippedEntries} 条已整理条目` : (daily.manualRecorded?.manualRecords ? `；已读取 ${daily.manualRecorded.manualRecords} 条手动更新记录，无剩余重复条目` : '');
    return { ok: true, delivered: true, sessionId, text: `记忆整理 ${slot} 已把整理任务（批次 ${batchId}）投给「${cfg.sessionTitle}」会话（${sessionId}）。\n${stepsText(pipe.steps)}\n扫描：${pipe.scan.sessions} 会话 / ${pipe.scan.textEvents} 条文本 → ${cfg.scanOut}\n白天暂存：${dailyPendingSummary(daily)}${manualNote}。\n记忆快照：${snapshotSummary(beforeSnap, cfg)}\n回执：${deliveredReport ? deliveredReport.mdFile : '（写入失败，见日志）'}。只有该会话调用 confirm-curation 明确确认后，才归档本批原文并写完成回执；没确认则原文保留，下一拍重试。` };
  } finally {
    releaseLock(cfg, lock.token);
  }
}

async function runTest(cfg, runtime, lifeSignal) {
  const lock = acquireLock(cfg);
  if (!lock.ok) return { ok: false, text: `没跑：${lock.error}` };
  try {
    appendLog(cfg, { kind: 'test-start' });
    const beforeSnap = collectMemorySnapshot(cfg);
    let pipe;
    try { pipe = await runPipeline(null, cfg, runtime, lifeSignal); }
    catch (err) { pipe = { ok: false, error: String(err?.message ?? err), steps: [] }; }
    const afterSnap = collectMemorySnapshot(cfg);
    const report = persistReport(cfg, runtime, {
      kind: 'test', status: pipe.ok ? 'ok' : 'failed', steps: pipe.steps || [], scan: pipe.scan || null,
      error: pipe.ok ? '' : pipe.error, before: beforeSnap, after: afterSnap, diff: diffSnapshots(beforeSnap, afterSnap), warnings: auditSnapshot(afterSnap, cfg),
    });
    const loaded = loadStateFile(cfg.stateFile);
    const state = loaded.state;
    state.lastTest = { at: new Date().toISOString(), ok: pipe.ok, steps: pipe.steps || [], scan: pipe.scan || null, error: pipe.ok ? '' : pipe.error, report: report ? { md: report.mdFile, json: report.jsonFile } : null };
    saveStateFile(cfg.stateFile, state);
    appendLog(cfg, { kind: 'test-done', ok: pipe.ok, error: pipe.ok ? '' : pipe.error });
    if (!pipe.ok) return { ok: false, text: `确定性流程自检失败：${pipe.error}\n${stepsText(pipe.steps)}\n（未唤醒模型，水位线未动）${report ? '\n回执：' + report.mdFile : ''}` };
    return { ok: true, text: `确定性流程自检通过（未唤醒模型，水位线未动）：\n${stepsText(pipe.steps)}\n扫描：${pipe.scan.sessions} 会话 / ${pipe.scan.textEvents} 条文本 / ${pipe.scan.lines} 行 -> ${cfg.scanOut}\n记忆快照：${snapshotSummary(afterSnap, cfg)}${report ? '\n回执：' + report.mdFile : ''}` };
  } finally { releaseLock(cfg, lock.token); }
}

async function runDeliveryTest(ctx, cfg, runtime, lifeSignal) {
  const lock = acquireLock(cfg);
  if (!lock.ok) return { ok: false, text: `没跑：${lock.error}` };
  try {
    const loaded = loadStateFile(cfg.stateFile);
    let state = loaded.state;
    if (loaded.error) return { ok: false, text: `状态文件异常：${loaded.error}` };
    let sessionId = '';
    try {
      sessionId = await ensureSession(ctx, cfg, state.sessionId, lifeSignal);
      state.sessionId = sessionId;
      if (await sessionBusy(ctx, sessionId, lifeSignal)) throw new Error('专用会话还在忙（上一条没处理完）');
      const before = loadStateFile(cfg.stateFile).state;
      before.sessionId = sessionId;
      saveStateFile(cfg.stateFile, before);
      await ctx.get('sessionController').prompt({ sessionId, content: [{ type: 'text', text: buildDeliveryTestPrompt() }], requestId: randomUUID() }, combineSignals(20000, lifeSignal));
      state = loadStateFile(cfg.stateFile).state;
      state.lastDeliveryTest = { at: new Date().toISOString(), ok: true, sessionId };
      saveStateFile(cfg.stateFile, state);
      appendLog(cfg, { kind: 'delivery-test', ok: true, sessionId });
      return { ok: true, sessionId, text: `投递测试已送进「${cfg.sessionTitle}」会话（${sessionId}）：只让它回一句通道已连通，不改任何记忆/文件。水位线未动。` };
    } catch (err) {
      const error = String(err?.message ?? err).slice(0, 500);
      state = loadStateFile(cfg.stateFile).state;
      if (sessionId) state.sessionId = sessionId;
      state.lastDeliveryTest = { at: new Date().toISOString(), ok: false, sessionId, error };
      saveStateFile(cfg.stateFile, state);
      appendLog(cfg, { kind: 'delivery-test', ok: false, error });
      return { ok: false, sessionId, text: `投递测试失败：${error}` };
    }
  } finally { releaseLock(cfg, lock.token); }
}

function statusSummary(ctx, cfg, runtime) {
  const now = Date.now();
  const loaded = loadStateFile(cfg.stateFile);
  const state = loaded.state;
  const due = computeDue(state, now, cfg);
  const next = nextDueAt(now, cfg.timezone, cfg.hour, cfg.minute);
  const liveSnap = collectMemorySnapshot(cfg);
  const dueText = ({
    'not-due': '还没到下一拍',
    'due': `到点/补跑待执行：${due.slot}（第 ${due.attempt} 次）`,
    'retry': `重试到点：${due.slot}（第 ${due.attempt}/${cfg.maxAttempts} 次）`,
    'waiting-retry': `等重试：${due.nextAt}（下一轮第 ${due.attempt}/${cfg.maxAttempts} 次）`,
    'retry-exhausted': `这一拍重试已用尽（${due.attempts}/${cfg.maxAttempts}）`,
    'uninitialized': '状态未初始化（插件 tick 会补）',
  })[due.reason] || due.reason;
  const lines = [
    `${PLUGIN_TAG} v${VERSION}`,
    `现在：${localStamp(now, cfg.timezone)}（${cfg.timezone}）`,
    `官方联动：${(() => { const o = inspectOfficial(ctx, cfg); return `${o.ok ? '正常' : '不可用'} — ${o.reason}`; })()}`,
    `定时：每日 ${String(cfg.hour).padStart(2, '0')}:${String(cfg.minute).padStart(2, '0')}（${cfg.timezone}）`,
    `下一拍：${next ? localStamp(next, cfg.timezone) + '（' + cfg.timezone + '）' : '算不出来'}`,
    `水位线 lastHandledSlot：${state.lastHandledSlot || '（空）'}`,
    `待执行：${dueText}`,
    `重试记录：${state.retry ? `slot=${state.retry.slot} 已失败 ${state.retry.attempts}/${cfg.maxAttempts} 次，nextAt=${state.retry.nextAt}，lastError=${tail(state.retry.lastError, 240)}` : '无'}`,
    `专用会话：${state.sessionId || '尚未创建'}（标题“${cfg.sessionTitle}”）`,
    `最近正式运行：${state.lastRun ? `${state.lastRun.at} ${state.lastRun.status} slot=${state.lastRun.slot} trigger=${state.lastRun.trigger} attempt=${state.lastRun.attempt}${state.lastRun.error ? ' error=' + tail(state.lastRun.error, 300) : ''}` : '尚无'}`,
  ];
  if (state.lastRun?.steps?.length) lines.push(`  步骤：\n${stepsText(state.lastRun.steps)}`);
  lines.push(`最近确定性自检：${state.lastTest ? `${state.lastTest.at} ${state.lastTest.ok ? '通过' : '失败'}${state.lastTest.error ? ' error=' + tail(state.lastTest.error, 300) : ''}` : '尚未'}`);
  if (state.lastTest?.steps?.length) lines.push(`  自检步骤：\n${stepsText(state.lastTest.steps)}`);
  lines.push(`最近投递测试：${state.lastDeliveryTest ? `${state.lastDeliveryTest.at} ${state.lastDeliveryTest.ok ? '已投递' : '失败'} session=${state.lastDeliveryTest.sessionId || ''}${state.lastDeliveryTest.error ? ' error=' + tail(state.lastDeliveryTest.error, 240) : ''}` : '尚未'}`);
  lines.push(`当前记忆快照：${snapshotSummary(liveSnap, cfg)}`);
  const daily = readPendingDaily(cfg, now, { manualUpdates: state.manualUpdates });
  lines.push(`白天暂存（keeper 自有库）：${dailyPendingSummary(daily)}`);
  const manualRecords = Array.isArray(state.manualUpdates) ? state.manualUpdates : [];
  lines.push(`手动更新记录：${manualRecords.length ? `${manualRecords.length} 条（最近 ${manualRecords[manualRecords.length - 1].completedAt} slot=${manualRecords[manualRecords.length - 1].slot}，已记录 ${manualRecords.reduce((n, r) => n + (Array.isArray(r.entries) ? r.entries.length : 0), 0)} 条）；自动整理会跳过已记录条目，只整理剩余暂存` : '无'}`);
  lines.push(`注入：${cfg.dailyInjectMaxChars > 0 ? `开，上限 ${cfg.dailyInjectMaxChars} 字符，order ${cfg.dailyInjectOrder}（动态读取，不写入 core/topics）` : '关（dailyInjectMaxChars=0）'}`);
  if (state.pendingReceipt?.before) {
    const p = state.pendingReceipt;
    const gate = p.confirmedAt ? `已由发起会话确认（${p.confirmedAt}）；等该会话空闲且原文指纹校验通过后才归档并写完成回执` : `尚未确认——等待发起会话 ${p.sessionId} 调用 confirm-curation；确认前不归档原文、不写完成回执，下一拍会带上未确认条目重试`;
    lines.push(`整理批次 ${p.batchId || '（旧格式无编号）'}（${p.slot}）：${gate}；相对 ${new Date(p.at).toISOString()} 唤醒前，当前文件变化（可能仍在整理中）：${describeDiff(diffSnapshots(p.before, liveSnap))}`);
  }
  if (state.lastReceipt) {
    const r = state.lastReceipt;
    lines.push(`最近整理回执：${r.at} slot=${r.slot} ${describeDiff(r.diff)}\n  回执文件：${r.report?.md || '（无）'}${r.warnings?.length ? '\n  体检警告：' + r.warnings.join('；') : ''}`);
    if (r.curation?.batchId) lines.push(`  整理确认：${r.curation.batchId} / ${r.curation.confirmedAt}${r.curation.summary ? ' — ' + r.curation.summary : ''}`);
    if (r.dailyArchived?.length) lines.push(`  已归档暂存：${r.dailyArchived.map((f) => `${f.name}（${f.bytes} 字节 / ${f.action}）`).join('、')}`);
  }
  lines.push(`回执目录：${cfg.reportsDir}`);
  lines.push(`状态文件：${cfg.stateFile}${loaded.error ? '（读取异常：' + loaded.error + '）' : ''}`);
  lines.push(`运行日志：${cfg.runsLog}`);
  if (runtime?.lastError) lines.push(`插件最近错误：${runtime.lastError}`);
  return { text: lines.join('\n'), sessionId: state.sessionId || '' };
}

function guiSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.map((s) => ({
    name: String(s?.name ?? ''),
    ok: Boolean(s?.ok),
    code: s?.code ?? null,
    ms: Number(s?.ms) || 0,
    summary: tail(s?.summary ?? '', 240),
    error: s?.error ? tail(s.error, 400) : '',
  }));
}

function isoOrText(value) {
  if (value === null || value === undefined || value === '') return '';
  const n = typeof value === 'number' ? value : Date.parse(value);
  if (Number.isFinite(n)) return new Date(n).toISOString();
  return String(value);
}

function guiChecks(cfg, runtime, official, loaded) {
  const checks = [];
  const add = (id, label, status, detail, file = '') => checks.push({ id, label, status, detail, path: file ? String(file) : '' });
  add('official', '官方 memory 插件联动', official.ok ? 'ok' : 'fail',
    official.ok ? `dsh-soul-md v${official.version || '?'} 已适配，core/topics 路径一致` : (official.reason || official.code || '不可用'));
  let workspaceOk = false;
  try { workspaceOk = fs.statSync(cfg.workspace).isDirectory(); } catch { /* ignore */ }
  add('workspace', '工作区目录', workspaceOk ? 'ok' : 'fail', workspaceOk ? '已找到' : '找不到工作区目录，先确认工作区路径或配置里的 workspace。', cfg.workspace);
  const scripts = [
    ['backup', '备份脚本', cfg.backupScript],
    ['index', '索引脚本', cfg.indexScript],
    ['dailyCheck', '每日自检脚本', cfg.dailyCheckScript],
    ['scan', '扫描脚本', cfg.scanScript],
  ];
  for (const [id, label, file] of scripts) {
    let ok = false;
    try { ok = fs.statSync(file).isFile(); } catch { /* ignore */ }
    add(`script-${id}`, label, ok ? 'ok' : 'fail',
      ok ? '已找到' : `文件不存在——需要在 profile 配置里把 scripts.${id} 指向工作区里的这支脚本`, file);
  }
  let manifest = null;
  try { manifest = readManifest(cfg.manifestFile); } catch { manifest = null; }
  if (!manifest) {
    add('manifest', '备份清单 MANIFEST.json', 'warn', '还没读到（第一次成功备份后才会生成）；不影响查看状态和改设置。', cfg.manifestFile);
  } else if (Array.isArray(manifest.failedItems) ? manifest.failedItems.length : manifest.failedItems) {
    const failed = Array.isArray(manifest.failedItems) ? manifest.failedItems : [manifest.failedItems];
    add('manifest', '备份清单 MANIFEST.json', 'fail', `有 ${failed.length} 个失败项：${tail(JSON.stringify(failed), 200)}`, cfg.manifestFile);
  } else {
    add('manifest', '备份清单 MANIFEST.json', 'ok', `${manifest.files ?? '?'} 个文件 / ${fmtBytes(Number(manifest.bytes) || 0)} / syncedAt ${manifest.syncedAt || '?'}`, cfg.manifestFile);
  }
  if (loaded?.error) add('state', '插件状态文件', 'warn', `读取异常：${tail(loaded.error, 200)}；插件会尝试按默认状态重建。`, cfg.stateFile);
  else add('state', '插件状态文件', 'ok', loaded?.missing ? '尚未创建（插件第一次心跳后会生成）' : '可读取', cfg.stateFile);
  let coreOk = false;
  try { coreOk = fs.statSync(cfg.corePath).isFile(); } catch { /* ignore */ }
  add('core', '长期记忆 core.md', coreOk ? 'ok' : 'warn', coreOk ? '已找到' : '还没找到（新 profile 等官方 memory 插件创建后再看）', cfg.corePath);
  if (runtime?.lastError) add('runtime', '插件最近错误', 'warn', tail(runtime.lastError, 300));
  return checks;
}

/** 给插件详情页 GUI 的只读状态快照：不含密钥，不调用模型、不改文件。 */
function guiStatus(ctx, cfg, runtime) {
  const now = Date.now();
  const loaded = loadStateFile(cfg.stateFile);
  const state = loaded.state || {};
  const due = computeDue(state, now, cfg);
  const next = nextDueAt(now, cfg.timezone, cfg.hour, cfg.minute);
  const rawOfficial = (() => {
    try { return inspectOfficial(ctx, cfg); }
    catch (err) { return { ok: false, code: 'ERR', reason: String(err?.message ?? err).slice(0, 300), version: '' }; }
  })();
  const official = { ok: Boolean(rawOfficial.ok), code: rawOfficial.code || '', reason: rawOfficial.reason || '', version: rawOfficial.version || '' };
  const liveSnap = collectMemorySnapshot(cfg);
  const daily = readPendingDaily(cfg, now, { manualUpdates: state.manualUpdates });
  const manualRecords = Array.isArray(state.manualUpdates) ? state.manualUpdates : [];
  const lastManual = manualRecords.length ? manualRecords[manualRecords.length - 1] : null;
  const dueText = ({
    'not-due': '还没到下一拍',
    'due': `到点/补跑待执行：${due.slot}（第 ${due.attempt} 次）`,
    'retry': `重试到点：${due.slot}（第 ${due.attempt}/${cfg.maxAttempts} 次）`,
    'waiting-retry': `等重试：${isoOrText(due.nextAt)}（下一轮第 ${due.attempt}/${cfg.maxAttempts} 次）`,
    'retry-exhausted': `这一拍重试已用尽（${due.attempts}/${cfg.maxAttempts}）`,
    'uninitialized': '状态未初始化（插件心跳会补）',
  })[due.reason] || String(due.reason || '');

  let lastReceipt = null;
  if (state.lastReceipt) {
    const r = state.lastReceipt;
    let diffText = '';
    try { diffText = describeDiff(r.diff); } catch { diffText = ''; }
    lastReceipt = {
      at: r.at || '', slot: r.slot || '', summary: diffText,
      warnings: Array.isArray(r.warnings) ? r.warnings.map((w) => String(w).slice(0, 300)) : [],
      report: r.report?.md || '',
      curation: r.curation?.batchId ? { batchId: r.curation.batchId, confirmedAt: r.curation.confirmedAt || '', summary: String(r.curation.summary || '').slice(0, 500) } : null,
      dailyArchived: Array.isArray(r.dailyArchived) ? r.dailyArchived.map((f) => ({ name: String(f?.name ?? ''), bytes: Number(f?.bytes) || 0, action: String(f?.action ?? '') })) : [],
    };
  }

  let pendingReceipt = null;
  if (state.pendingReceipt?.before) {
    const p = state.pendingReceipt;
    let liveDiff = '';
    try { liveDiff = describeDiff(diffSnapshots(p.before, liveSnap)); } catch { liveDiff = ''; }
    pendingReceipt = {
      batchId: p.batchId || '', slot: p.slot || '', sessionId: p.sessionId || '', at: p.at || '', confirmedAt: p.confirmedAt || '',
      liveDiff, dailyFiles: (p.dailyFiles || []).map((f) => String(f?.name ?? f)).slice(0, 20),
    };
  }

  return {
    version: VERSION,
    now: new Date(now).toISOString(),
    nowLocal: localStamp(now, cfg.timezone),
    timezone: cfg.timezone,
    busy: Boolean(runtime?.busy),
    lastError: runtime?.lastError ? tail(runtime.lastError, 400) : '',
    schedule: {
      timezone: cfg.timezone, hour: cfg.hour, minute: cfg.minute,
      nextAt: next ? new Date(next).toISOString() : '',
      nextLocal: next ? localStamp(next, cfg.timezone) : '',
      lastHandledSlot: state.lastHandledSlot || '',
      due: { due: Boolean(due.due), reason: due.reason || '', text: dueText, slot: due.slot || '', attempt: Number(due.attempt) || 0, nextAt: isoOrText(due.nextAt) },
      retry: state.retry ? { slot: state.retry.slot || '', attempts: Number(state.retry.attempts) || 0, maxAttempts: cfg.maxAttempts, nextAt: isoOrText(state.retry.nextAt), lastError: tail(state.retry.lastError || '', 240) } : null,
      maxAttempts: cfg.maxAttempts,
      retryDelayMinutes: cfg.retryDelayMinutes,
    },
    official,
    session: { id: state.sessionId || '', title: cfg.sessionTitle },
    lastRun: state.lastRun ? {
      at: state.lastRun.at || '', trigger: state.lastRun.trigger || '', slot: state.lastRun.slot || '',
      attempt: Number(state.lastRun.attempt) || 0, status: state.lastRun.status || '',
      error: state.lastRun.error ? tail(state.lastRun.error, 400) : '',
      steps: guiSteps(state.lastRun.steps), report: state.lastRun.report?.md || '',
    } : null,
    lastTest: state.lastTest ? {
      at: state.lastTest.at || '', ok: Boolean(state.lastTest.ok),
      error: state.lastTest.error ? tail(state.lastTest.error, 400) : '',
      steps: guiSteps(state.lastTest.steps), report: state.lastTest.report?.md || '',
    } : null,
    lastDeliveryTest: state.lastDeliveryTest ? {
      at: state.lastDeliveryTest.at || '', ok: Boolean(state.lastDeliveryTest.ok),
      sessionId: state.lastDeliveryTest.sessionId || '', error: state.lastDeliveryTest.error ? tail(state.lastDeliveryTest.error, 240) : '',
    } : null,
    pendingReceipt,
    lastReceipt,
    memory: { summary: snapshotSummary(liveSnap, cfg) },
    daily: {
      summary: dailyPendingSummary(daily), activeDate: daily.active?.date || '', activePending: Number(daily.active?.pendingCount) || 0,
      closed: (daily.files || []).map((f) => ({ name: String(f.name || ''), date: String(f.date || ''), pendingCount: Number(f.pendingCount) || 0 })).slice(0, 30),
      manualSkippedEntries: Number(daily.manualRecorded?.manualSkippedEntries) || 0,
    },
    manualUpdates: {
      count: manualRecords.length,
      recordedEntries: manualRecords.reduce((n, r) => n + (Array.isArray(r.entries) ? r.entries.length : 0), 0),
      skippedEntries: Number(daily.manualRecorded?.manualSkippedEntries) || 0,
      last: lastManual ? {
        batchId: lastManual.batchId || '', slot: lastManual.slot || '', completedAt: lastManual.completedAt || lastManual.at || '',
        entries: Array.isArray(lastManual.entries) ? lastManual.entries.length : 0,
        summary: String(lastManual.summary || '').slice(0, 300),
      } : null,
    },
    injection: { enabled: cfg.dailyInjectMaxChars > 0, maxChars: cfg.dailyInjectMaxChars, order: cfg.dailyInjectOrder },
    checks: guiChecks(cfg, runtime, official, loaded),
    paths: {
      workspace: cfg.workspace, stateDir: cfg.stateDir, stateFile: cfg.stateFile, dailyDir: cfg.dailyDir,
      reportsDir: cfg.reportsDir, runsLog: cfg.runsLog, manifestFile: cfg.manifestFile, scanOut: cfg.scanOut,
    },
  };
}

function startLoop(ctx, cfg, runtime) {
  let disposed = false;
  const life = new AbortController();
  runtime.signal = life.signal;
  const timers = new Set();
  const schedule = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer); timer.unref?.(); return timer;
  };
  const tick = async () => {
    if (disposed) return;
    try {
      if (!runtime.busy) {
        const loaded = loadStateFile(cfg.stateFile);
        if (loaded.state.pendingReceipt) await withBusy(runtime, () => finalizePendingReceipt(ctx, cfg, runtime, life.signal));
        try { sweepConfirmedClosed(cfg, { now: Date.now() }); }
        catch (err) { appendLog(cfg, { kind: 'daily-sweep-failed', error: String(err?.message ?? err).slice(0, 300) }); }
        const fresh = loadStateFile(cfg.stateFile);
        const due = computeDue(fresh.state, Date.now(), cfg);
        if (due.due) await withBusy(runtime, () => runReal(ctx, cfg, runtime, { trigger: 'auto' }, life.signal));
      }
    } catch (err) {
      runtime.lastError = `tick: ${String(err?.message ?? err).slice(0, 240)}`;
    }
    if (!disposed) schedule(tick, 60_000);
  };
  schedule(tick, 5_000);
  ctx.effect(() => () => {
    disposed = true;
    life.abort();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const child of activeChildren) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    activeChildren.clear();
  });
}

async function withBusy(runtime, fn) {
  if (runtime.busy) return { ok: false, text: '记忆整理插件正忙（正在跑另一项），稍后再试。' };
  runtime.busy = true;
  try { return await fn(); } finally { runtime.busy = false; }
}

const ACTIONS = ['status', 'audit', 'receipt', 'test', 'test-delivery', 'run', 'confirm-curation'];
const NO_CONFIRM = '（写长期记忆请用官方 memory_append / memory_rewrite；白天暂存用 memory_daily_append / memory_daily_read。）';

function registerTools(ctx, cfg, runtime) {
  ctx.tools.register({
    name: 'memory_keeper',
    description: `记忆整理插件（dsh-memory-keeper）v${VERSION}：白天暂存库主人 + 官方 dsh-soul-md（${SUPPORTED_OFFICIAL_RANGE}）的每日整理联动器，不改官方源码。自有定时（当前 profile 每日 23:30 America/Toronto）跑备份→重建索引→每日自检→近 N 小时扫描；有扫描文本或已收口且仍有待处理条目的白天暂存时，唤醒专用会话「记忆整理」用官方 memory_* 工具合并进长期记忆。暂存原文只追加；只有发起本次整理的同一会话显式 confirm-curation 后，插件才校验指纹归档本批原文并写完成回执；未确认则不归档、保留重试。action=status 看官方联动/下一拍/水位线/暂存与待确认/最近回执；audit 只读体检 core/topics；receipt 看最近完成回执；test 只跑确定性四步；test-delivery 只测会话投递；run 手动真实整理（会唤醒模型、可能改记忆，慎用）；confirm-curation（仅整理会话用，需 batchId，可带 slot 与 summary）确认本批已整理，请勿由其他会话或用户对话代调。`,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ACTIONS, description: '默认 status。' },
        batchId: { type: 'string', description: '仅 confirm-curation：整理提示里给出的本批编号。' },
        slot: { type: 'string', description: 'confirm-curation：可选核对，拍（如 2026-12-26 23:30）；run：手动整理时可选指定要记入的拍（如 2026-12-27 23:30），默认取最近已到的一拍。' },
        summary: { type: 'string', description: '仅 confirm-curation：一句话说明本批合并了什么、哪些流水没留。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string' }, sessionId: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const action = ACTIONS.includes(args?.action) ? args.action : 'status';
      try {
        if (action === 'confirm-curation') {
          const r = await confirmCuration(ctx, cfg, runtime, args, exec);
          return { ok: Boolean(r?.ok), text: String(r?.text || ''), sessionId: String(r?.sessionId || '') };
        }
        if (action === 'status' || action === 'receipt') {
          const pending = loadStateFile(cfg.stateFile).state.pendingReceipt;
          if (pending?.confirmedAt) await withBusy(runtime, () => finalizePendingReceipt(ctx, cfg, runtime, runtime.signal));
        }
        if (action === 'status') { const s = statusSummary(ctx, cfg, runtime); return { ok: true, text: s.text, sessionId: s.sessionId }; }
        if (action === 'audit') {
          const snap = collectMemorySnapshot(cfg);
          const warnings = auditSnapshot(snap, cfg);
          const lines = [
            `〔只读体检〕${snapshotSummary(snap, cfg)}`,
            `core：${cfg.corePath}`,
            ...(snap.core ? snap.core.headings.map((h) => `  ${h}`) : []),
            ...(snap.topics.length ? ['topics：', ...snap.topics.map((t) => `  ${t.path} — ${fmtBytes(t.bytes)} / ${t.lines} 行 / ${t.headings.length} 节`)] : ['topics：（暂无）']),
            `建议上限：core ${fmtBytes(cfg.coreWarnBytes)}，单个 topic ${fmtBytes(cfg.topicWarnBytes)}。`,
            ...(warnings.length ? ['体检警告：', ...warnings.map((w) => `  - ${w}`)] : ['体检警告：无']),
            '（只读：未运行脚本、未改任何文件或状态；警告只供参考，是否整理由整理会话判断。）',
          ];
          return { ok: true, text: lines.join('\n'), sessionId: '' };
        }
        if (action === 'receipt') {
          const state = loadStateFile(cfg.stateFile).state;
          const r = state.lastReceipt;
          if (!r) {
            const p = state.pendingReceipt;
            const hint = p ? (p.confirmedAt ? '已确认，等整理会话空闲后归档并写完成回执；可稍后再看 status/receipt。' : '已投递，尚未收到整理会话的 confirm-curation；确认前不会归档或写完成回执。') : '尚无已投递的整理。';
            return { ok: true, text: `还没有已完成的整理回执。当前：${hint}\n回执目录：${cfg.reportsDir}`, sessionId: state.sessionId || '' };
          }
          let md = '';
          try { md = fs.readFileSync(r.report.md, 'utf8'); } catch { /* 回执文件被移走时保底用状态里的摘要 */ }
          const text = `最近整理回执：${r.at} slot=${r.slot}\n${describeDiff(r.diff)}\n快照：${r.snapshot}${r.curation?.batchId ? `\n整理确认：${r.curation.batchId} / ${r.curation.confirmedAt}${r.curation.summary ? ' — ' + r.curation.summary : ''}` : ''}${r.warnings?.length ? '\n体检警告：' + r.warnings.join('；') : '\n体检警告：无'}\n回执文件：${r.report.md}` + (md ? `\n\n${tail(md, 6000)}` : '');
          return { ok: true, text, sessionId: r.sessionId || state.sessionId || '' };
        }
        let r;
        if (action === 'test') r = await withBusy(runtime, () => runTest(cfg, runtime, runtime.signal));
        else if (action === 'test-delivery') r = await withBusy(runtime, () => runDeliveryTest(ctx, cfg, runtime, runtime.signal));
        else {
          let slot;
          if (typeof args?.slot === 'string' && args.slot.trim()) {
            slot = args.slot.trim();
            if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(slot)) {
              return { ok: false, text: `手动整理的 slot 格式应为 YYYY-MM-DD HH:mm，收到：${slot}；未运行、未改任何文件。`, sessionId: '' };
            }
          }
          r = await withBusy(runtime, () => runReal(ctx, cfg, runtime, { trigger: 'manual', slot }, runtime.signal));
        }
        return { ok: Boolean(r?.ok), text: String(r?.text || ''), sessionId: String(r?.sessionId || '') };
      } catch (err) {
        runtime.lastError = String(err?.message ?? err).slice(0, 400);
        return { ok: false, text: `${PLUGIN_TAG} ${action} 异常：${runtime.lastError}` };
      }
    },
  });

  ctx.tools.register({
    name: 'memory_daily_append',
    description: '把一条白天的粗稿记忆只追加进 dsh-memory-keeper 的自有当日暂存库（raw staging，不是长期记忆）。白天要记的偏好、决定、进展、边界、约定先用它；今晚整理确认后才并入长期记忆。官方 memory_append 保持原样，会把内容直接写进长期记忆，只用于已经确定长期常驻的内容。本工具不写官方 core/topics，不删旧条目；原文含内部标记会被拒绝，不覆盖账本。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        content: { type: 'string', description: '要暂存的原话或粗稿正文，必填、非空。' },
        section: { type: 'string', description: '可选短标题，如 偏好 / 决定 / 进展。' },
        topic: { type: 'string', description: '可选主题提示，如 relocation-2026；只作晚间整理线索。' },
      },
      required: ['content'],
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string' }, id: { type: 'string' }, date: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      try {
        const content = String(args?.content ?? '').trim();
        if (!content) return { ok: false, text: '未写入白天暂存：content 不能为空。' };
        if (Buffer.byteLength(content, 'utf8') > 128 * 1024) return { ok: false, text: '未写入白天暂存：单条正文超过 128 KiB，请拆成几条或精简。' };
        const r = appendDailyEntry(cfg, {
          now: Date.now(), content,
          section: String(args?.section ?? '').trim().slice(0, 120),
          topic: String(args?.topic ?? '').trim().slice(0, 120),
          sessionId: callingSessionId(exec),
        });
        appendLog(cfg, { kind: 'daily-append', id: r.id, date: r.date, bytes: r.bytes, sessionId: callingSessionId(exec) });
        return { ok: true, id: r.id, date: r.date, text: `已追加到 keeper 白天暂存 ${r.date}（${r.id}，${r.bytes} 字节）；今日暂存共 ${r.entries} 条 / ${r.totalBytes} 字节。这是粗稿暂存，不是长期记忆；今晚整理并显式确认后才会归档。` + NO_CONFIRM };
      } catch (err) {
        const msg = String(err?.message ?? err).slice(0, 500);
        runtime.lastError = `daily append: ${msg}`;
        return { ok: false, text: `未写入白天暂存：${msg}` };
      }
    },
  });

  ctx.tools.register({
    name: 'memory_daily_read',
    description: '只读 dsh-memory-keeper 自有白天暂存库：给 date（YYYY-MM-DD）先查当日未归档原文，归档后查 archive；不给 date 读全部未归档原文。内容过长时保留首尾并说明省略；不改文件、不确认批次。要看已归档旧日期请指定 date。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        date: { type: 'string', description: '可选，YYYY-MM-DD；省略=全部未归档暂存。' },
        maxChars: { type: 'integer', description: '可选，最多返回多少字符（200–200000，默认 50000）。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string' }, found: { type: 'boolean' }, truncated: { type: 'boolean' } }, required: ['ok', 'text'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const date = String(args?.date ?? '').trim();
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, found: false, truncated: false, text: '未读取：date 需为 YYYY-MM-DD。' };
        const r = readDailyContent(cfg, date, args?.maxChars ? { maxChars: Number(args.maxChars) } : {});
        if (!r.found) return { ok: true, found: false, truncated: false, text: `没有找到${date ? ' ' + date + ' ' : ''}的暂存原文。` };
        const note = r.truncated ? '\n（内容过长，保留首尾，中间已省略；可指定 date 或直接用文件工具读暂存文件全文。）' : '';
        return { ok: true, found: true, truncated: r.truncated, text: `〔白天暂存原文｜${r.bytes} 字节｜${r.source}〕\n${r.content}${note}` };
      } catch (err) {
        return { ok: false, found: false, truncated: false, text: `读取白天暂存失败：${String(err?.message ?? err).slice(0, 500)}` };
      }
    },
  });
}

export function apply(ctx, config) {
  const cfg = resolveConfig(config || {});
  const runtime = { busy: false, lastError: '', signal: null };
  initState(cfg, runtime);
  startLoop(ctx, cfg, runtime);
  try { appendLog(cfg, { kind: 'plugin-start', version: VERSION, timezone: cfg.timezone, hour: cfg.hour, minute: cfg.minute, dailyDir: cfg.dailyDir }); } catch { /* ignore */ }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    let dispose = null;
    ctx.effect(() => {
      dispose = ctx.systemPrompt.section({
        name: 'memory-keeper-daily-staging',
        order: cfg.dailyInjectOrder,
        interpolate: false,
        text: () => {
          try {
            if (cfg.dailyInjectMaxChars <= 0) return '';
            const official = inspectOfficial(ctx, cfg);
            if (!official.ok) return '';
            return renderDailyStaging(cfg, cfg.dailyInjectMaxChars).text;
          } catch (err) {
            runtime.lastError = `daily inject: ${String(err?.message ?? err).slice(0, 240)}`;
            return '';
          }
        },
      });
      return () => { try { if (typeof dispose === 'function') dispose(); } catch { /* ignore */ } };
    });
  } else {
    runtime.lastError = 'systemPrompt.section 不可用：白天暂存无法注入，但工具仍可用';
  }

  registerTools(ctx, cfg, runtime);

  try {
    ctx.inject(['webServer'], (sub) => {
      sub.effect(() => {
        const server = createSettingsServer({
          ctx: sub,
          pluginCtx: ctx,
          getConfig: () => publicConfig(cfg),
          getStatus: () => guiStatus(ctx, cfg, runtime),
          onManualRun: () => withBusy(runtime, () => {
            try { appendLog(cfg, { kind: 'manual-run-request' }); } catch { /* ignore */ }
            return runReal(ctx, cfg, runtime, { trigger: 'manual' }, runtime.signal);
          }),
          log: (message) => { try { console.warn(message); } catch { /* ignore */ } },
        });
        return () => { try { server?.dispose(); } catch { /* ignore */ } };
      });
    });
  } catch (err) {
    runtime.lastError = `settings ui: ${String(err?.message ?? err).slice(0, 240)}`;
  }
}

// 便于本地单元测试直接 import：不依赖 DSH 宿主。
export const _internals = {
  computeDue, latestDueSlot, nextDueAt, resolveConfig, buildCurationPrompt, runPipeline, runChild, resolveNode,
  collectMemorySnapshot, auditSnapshot, diffSnapshots, describeDiff, snapshotSummary, writeReport, finalizePendingReceipt,
  readPendingDaily, runReal, confirmCuration, statusSummary, registerTools, callingSessionId,
  guiStatus, guiChecks,
};
