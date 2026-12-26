/**
 * dsh-memory-keeper v1.0 — 每日记忆整理：定时、备份、索引、自检、扫描、唤醒、回执。
 * 自有定时（profile 配置，默认 03:00 America/Toronto）；DSH 没开/机器休眠错过的拍，下次启动补跑最近一拍。
 * 不用模型的部分（备份/重建索引/自检/24h 扫描/锁/水位线/重试/日志）在宿主后台跑；
 * 只有扫描到新文本才通过 sessionController 唤醒专用会话「记忆整理」做判断；
 * v1.0 新增：core/topics 快照与体检、整理前后差异回执（reports/）、整理完成后自动落盘回执。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  VERSION, resolveConfig, loadStateFile, saveStateFile, latestDueSlot, localStamp, computeDue, nextDueAt,
  parseIndexOutput, parseScanOutput, readManifest, fmtBytes, buildCurationPrompt, buildDeliveryTestPrompt,
  collectMemorySnapshot, auditSnapshot, diffSnapshots, describeDiff, snapshotSummary, writeReport,
} from './core.js';
import {
  DAILY_TIMEZONE, DAILY_ROLLOVER_HOUR, DAILY_ROLLOVER_MINUTE,
  listClosedDailyFiles, archiveDailyFiles, dailyPendingSummary,
} from './daily-staging.js';

export const name = 'memory-keeper';
export const inject = ['tools'];

const PLUGIN_TAG = 'dsh-memory-keeper';
const MAX_OUTPUT_BYTES = 300_000;
const activeChildren = new Set();

function readPendingDaily(cfg, now = Date.now()) {
  return listClosedDailyFiles(cfg.dailyDir, {
    now, tz: cfg.timezone || DAILY_TIMEZONE,
    rollHour: DAILY_ROLLOVER_HOUR, rollMin: DAILY_ROLLOVER_MINUTE,
  });
}

function archivePendingDaily(cfg, listed) {
  return archiveDailyFiles({ dailyDir: cfg.dailyDir, dailyArchiveDir: cfg.dailyArchiveDir }, listed);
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
  const b = await runStep('backup', cfg.powershellPath, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cfg.backupScript], cfg.stepTimeoutMs.backup);
  if (!b.ok) return fail(b, b.timedOut ? '备份超时' : '备份脚本返回非零');
  const manifest = readManifest(cfg.manifestFile);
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
  const queued = Array.isArray(st?.queue) ? st.queue.length : 0;
  return Boolean(st && (st.running || queued > 0));
}

/**
 * 唤醒后专用会话一旦空闲，就对整理后的 core/topics 做一次快照，写前后差异回执。
 * 只观察文件指纹，不评断文字内容；会话仍在跑时不落回执，下一轮再看。
 */
async function finalizePendingReceipt(ctx, cfg, runtime, signal) {
  const loaded = loadStateFile(cfg.stateFile);
  const pending = loaded.state.pendingReceipt;
  if (!pending || !pending.before || !pending.sessionId) return null;
  if (Date.now() - Number(pending.at || 0) < 5000) return null;
  let busy = true;
  try { busy = await sessionBusy(ctx, pending.sessionId, signal); } catch { return null; }
  if (busy) return null;
  let archived = [];
  try { archived = archivePendingDaily(cfg, pending.dailyFiles || []); }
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
  const report = persistReport(cfg, runtime, {
    kind: 'curation-receipt', slot: pending.slot, sessionId: pending.sessionId, status: 'completed',
    before: pending.before, after, diff, warnings, ...dailyFields,
  });
  if (!report) return null;
  const fresh = loadStateFile(cfg.stateFile);
  if (fresh.error || fresh.state.pendingReceipt?.at !== pending.at) return null;
  fresh.state.lastReceipt = {
    at: new Date().toISOString(), slot: pending.slot, sessionId: pending.sessionId,
    report: { md: report.mdFile, json: report.jsonFile }, diff, warnings,
    snapshot: snapshotSummary(after, cfg),
    ...(archived.length ? { dailyArchived: archived } : {}),
  };
  delete fresh.state.pendingReceipt;
  saveStateFile(cfg.stateFile, fresh.state);
  appendLog(cfg, { kind: 'curation-receipt', slot: pending.slot, sessionId: pending.sessionId, diff, warnings, dailyArchived: archived, report: report.mdFile });
  return { ...report, kind: 'curation-receipt', status: 'completed', diff, warnings, slot: pending.slot, sessionId: pending.sessionId, ...dailyFields };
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
    appendLog(cfg, { kind: 'run-start', trigger, slot, attempt });
    const beforeSnap = collectMemorySnapshot(cfg);
    const pipe = await runPipeline(ctx, cfg, runtime, lifeSignal);
    if (lifeSignal?.aborted) {
      appendLog(cfg, { kind: 'run-aborted', trigger, slot, attempt });
      return { ok: false, aborted: true, text: '插件卸载/重载，本次运行已中止；水位线未推进，下次会重跑。' };
    }
    const scheduleFailure = async (error) => {
      const nextAt = new Date(Date.now() + cfg.retryDelayMinutes * 60000 * Math.max(1, attempt)).toISOString();
      state.retry = { slot, attempts: attempt, nextAt, lastError: error.slice(0, 500) };
      const report = persistReport(cfg, runtime, { kind: 'run', slot, trigger, status: 'failed', error, steps: pipe.steps || [], scan: pipe.scan || null, before: beforeSnap });
      state.lastRun = { at: new Date().toISOString(), trigger, slot, attempt, status: 'failed', error, steps: pipe.steps || [], report: report ? { md: report.mdFile, json: report.jsonFile } : null };
      saveStateFile(cfg.stateFile, state);
      appendLog(cfg, { kind: 'run-failed', trigger, slot, attempt, error });
      const more = attempt < cfg.maxAttempts ? `将在 ${nextAt} 后重试（第 ${attempt + 1}/${cfg.maxAttempts} 次）` : `重试已用尽（${attempt}/${cfg.maxAttempts}）`;
      return { ok: false, sessionId: state.sessionId || '', text: `记忆整理失败：${error}\n${stepsText(pipe.steps)}\n${more}${report ? '\n回执：' + report.mdFile : ''}` };
    };
    if (!pipe.ok) return await scheduleFailure(pipe.error);
    const daily = readPendingDaily(cfg, clockNow);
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
    try {
      sessionId = await ensureSession(ctx, cfg, state.sessionId, lifeSignal);
      state.sessionId = sessionId;
      if (await sessionBusy(ctx, sessionId, lifeSignal)) throw new Error('专用会话还在忙（上一条没处理完），稍后再送');
      const text = buildCurationPrompt(cfg, slot, pipe.scan, beforeSnap, daily);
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
    state.pendingReceipt = { slot, sessionId, at: clockNow, before: beforeSnap, dailyFiles: daily.files };
    saveStateFile(cfg.stateFile, state);
    appendLog(cfg, { kind: 'run-done', trigger, slot, attempt, status: 'delivered', sessionId, scan: pipe.scan, dailyPending: daily.files.map((f) => f.name) });
    return { ok: true, delivered: true, sessionId, text: `记忆整理 ${slot} 已把整理任务投给「${cfg.sessionTitle}」会话（${sessionId}）。\n${stepsText(pipe.steps)}\n扫描：${pipe.scan.sessions} 会话 / ${pipe.scan.textEvents} 条文本 → ${cfg.scanOut}\n白天暂存：${dailyPendingSummary(daily)}。\n记忆快照：${snapshotSummary(beforeSnap, cfg)}\n回执：${deliveredReport ? deliveredReport.mdFile : '（写入失败，见日志）'}。整理完成后会自动生成前后差异回执，并把这一拍读取过的暂存原件移入 archive。` };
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

function statusSummary(cfg, runtime) {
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
  const daily = readPendingDaily(cfg);
  lines.push(`白天暂存（soul-md daily）：${dailyPendingSummary(daily)}${daily.error ? `；读取异常：${daily.error}` : ''}`);
  if (state.pendingReceipt?.before) {
    lines.push(`整理回执：等待专用会话 ${state.pendingReceipt.sessionId} 结束；相对 ${new Date(state.pendingReceipt.at).toISOString()} 唤醒前，当前文件变化（可能仍在整理中）：${describeDiff(diffSnapshots(state.pendingReceipt.before, liveSnap))}`);
  }
  if (state.lastReceipt) {
    const r = state.lastReceipt;
    lines.push(`最近整理回执：${r.at} slot=${r.slot} ${describeDiff(r.diff)}\n  回执文件：${r.report?.md || '（无）'}${r.warnings?.length ? '\n  体检警告：' + r.warnings.join('；') : ''}`);
    if (r.dailyArchived?.length) lines.push(`  已归档暂存：${r.dailyArchived.map((f) => `${f.name}（${f.bytes} 字节 / ${f.action}）`).join('、')}`);
  }
  lines.push(`回执目录：${cfg.reportsDir}`);
  lines.push(`状态文件：${cfg.stateFile}${loaded.error ? '（读取异常：' + loaded.error + '）' : ''}`);
  lines.push(`运行日志：${cfg.runsLog}`);
  if (runtime?.lastError) lines.push(`插件最近错误：${runtime.lastError}`);
  return { text: lines.join('\n'), sessionId: state.sessionId || '' };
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

const ACTIONS = ['status', 'audit', 'receipt', 'test', 'test-delivery', 'run'];

export function apply(ctx, config) {
  const cfg = resolveConfig(config || {});
  const runtime = { busy: false, lastError: '', signal: null };
  initState(cfg, runtime);
  startLoop(ctx, cfg, runtime);
  try { appendLog(cfg, { kind: 'plugin-start', version: VERSION, timezone: cfg.timezone, hour: cfg.hour, minute: cfg.minute }); } catch { /* ignore */ }

  ctx.tools.register({
    name: 'memory_keeper',
    description: '记忆整理插件（dsh-memory-keeper）v1.1.0-daily.1 原型：按配置的时间（当前 profile 为每日 23:30 America/Toronto）自动跑备份→重建索引→每日自检→近 N 小时扫描；若扫描到新文本，或 dsh-soul-md 有已收口的白天原始暂存（daily/*.md），就唤醒专用会话「记忆整理」把扫描与暂存原文合并进 core/topics；等会话空闲后再对 core/topics 拍指纹、生成前后差异回执，并把这一拍已整理的暂存原件移入 archive/（原文保留）。action=status 看下一拍/水位线/待整理暂存/最近回执；action=audit 只读体检 core/topics；action=receipt 看最近回执；action=test 只跑确定性四步（不唤醒模型、不改水位线、不归档暂存）；action=test-delivery 只测专用会话投递通道；action=run 手动真实整理（会唤醒模型、可能改记忆，慎用）。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { action: { type: 'string', enum: ACTIONS, description: '默认 status。' } },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string' }, sessionId: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    async execute(args) {
      const action = ACTIONS.includes(args?.action) ? args.action : 'status';
      try {
        if (action === 'status' || action === 'receipt') {
          const pending = loadStateFile(cfg.stateFile).state.pendingReceipt;
          if (pending) await withBusy(runtime, () => finalizePendingReceipt(ctx, cfg, runtime, runtime.signal));
        }
        if (action === 'status') { const s = statusSummary(cfg, runtime); return { ok: true, text: s.text, sessionId: s.sessionId }; }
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
          if (!r) return { ok: true, text: `还没有已完成的整理回执。最近投递：${state.lastRun?.status === 'delivered' ? '已唤醒专用会话，整理结束并空闲后会自动生成回执；可稍后再看 status/receipt。' : '尚无已投递的整理。'}\n回执目录：${cfg.reportsDir}`, sessionId: state.sessionId || '' };
          let md = '';
          try { md = fs.readFileSync(r.report.md, 'utf8'); } catch { /* 回执文件被移走时保底用状态里的摘要 */ }
          const text = `最近整理回执：${r.at} slot=${r.slot}\n${describeDiff(r.diff)}\n快照：${r.snapshot}${r.warnings?.length ? '\n体检警告：' + r.warnings.join('；') : '\n体检警告：无'}\n回执文件：${r.report.md}` + (md ? `\n\n${tail(md, 6000)}` : '');
          return { ok: true, text, sessionId: r.sessionId || state.sessionId || '' };
        }
        let r;
        if (action === 'test') r = await withBusy(runtime, () => runTest(cfg, runtime, runtime.signal));
        else if (action === 'test-delivery') r = await withBusy(runtime, () => runDeliveryTest(ctx, cfg, runtime, runtime.signal));
        else r = await withBusy(runtime, () => runReal(ctx, cfg, runtime, { trigger: 'manual' }, runtime.signal));
        return { ok: Boolean(r?.ok), text: String(r?.text || ''), sessionId: String(r?.sessionId || '') };
      } catch (err) {
        runtime.lastError = String(err?.message ?? err).slice(0, 400);
        return { ok: false, text: `${PLUGIN_TAG} ${action} 异常：${runtime.lastError}` };
      }
    },
  });
}

// 便于本地单元测试直接 import：不依赖 DSH 宿主。
export const _internals = {
  computeDue, latestDueSlot, nextDueAt, resolveConfig, buildCurationPrompt, runPipeline, runChild, resolveNode,
  collectMemorySnapshot, auditSnapshot, diffSnapshots, describeDiff, snapshotSummary, writeReport, finalizePendingReceipt,
  readPendingDaily, archivePendingDaily, runReal,
};
