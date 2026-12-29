// dsh-memory-keeper v2 的纯函数与状态读写：调度、脚本输出解析、记忆快照/审计/差异、回执与整理提示词。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '2.2.0';
export const DEFAULT_TZ = 'America/Toronto';
export const DEFAULT_HOUR = 3;
export const DEFAULT_MINUTE = 0;

export function zonedParts(now, tz = DEFAULT_TZ) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(now))) if (p.type !== 'literal') parts[p.type] = p.value;
  return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute, second: +parts.second };
}

const pad2 = (n) => String(n).padStart(2, '0');

export function localStamp(now, tz = DEFAULT_TZ) {
  const p = zonedParts(now, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** 已经到达的最近一拍（按本地日期时间），格式 YYYY-MM-DD HH:MM。 */
export function latestDueSlot(now, tz = DEFAULT_TZ, hour = DEFAULT_HOUR, minute = DEFAULT_MINUTE) {
  const p = zonedParts(now, tz);
  const dueMin = hour * 60 + minute;
  const nowMin = p.hour * 60 + p.minute;
  const shift = nowMin >= dueMin ? 0 : -1;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + shift));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(hour)}:${pad2(minute)}`;
}

/** 下一个到点的时间戳（毫秒）；只用于 status 展示，逐分钟找本地钟点。 */
export function nextDueAt(now, tz = DEFAULT_TZ, hour = DEFAULT_HOUR, minute = DEFAULT_MINUTE) {
  let t = Math.floor(now / 60000) * 60000 + 60000;
  const limit = now + 3 * 86400000;
  while (t <= limit) {
    const p = zonedParts(t, tz);
    if (p.hour === hour && p.minute === minute) return t;
    t += 60000;
  }
  return null;
}

/** state.lastHandledSlot 是已处理到哪一拍的键；未初始化返回 uninitialized。 */
export function computeDue(state, now, cfg = {}) {
  const tz = cfg.timezone || DEFAULT_TZ;
  const hour = Number.isInteger(cfg.hour) ? cfg.hour : DEFAULT_HOUR;
  const minute = Number.isInteger(cfg.minute) ? cfg.minute : DEFAULT_MINUTE;
  const maxAttempts = Number.isInteger(cfg.maxAttempts) ? cfg.maxAttempts : 3;
  const latest = latestDueSlot(now, tz, hour, minute);
  const handled = typeof state?.lastHandledSlot === 'string' ? state.lastHandledSlot : '';
  if (!handled) return { due: false, slot: latest, reason: 'uninitialized' };
  if (latest <= handled) return { due: false, slot: latest, reason: 'not-due' };
  const retry = state.retry && state.retry.slot === latest ? state.retry : null;
  if (!retry) return { due: true, slot: latest, reason: 'due', attempt: 1 };
  const attempts = Number(retry.attempts) || 0;
  if (attempts >= maxAttempts) return { due: false, slot: latest, reason: 'retry-exhausted', attempts };
  const nextAt = Date.parse(retry.nextAt || '');
  if (Number.isFinite(nextAt) && now < nextAt) {
    return { due: false, slot: latest, reason: 'waiting-retry', attempt: attempts + 1, nextAt };
  }
  return { due: true, slot: latest, reason: 'retry', attempt: attempts + 1 };
}

export function resolveConfig(raw = {}, env = process.env) {
  const workspace = raw.workspace || env.DSH_WORKSPACE || 'D:\\DSH_DATA';
  const rel = (p, fallback) => {
    const v = typeof p === 'string' && p.trim() ? p : fallback;
    return path.isAbsolute(v) ? v : path.join(workspace, v);
  };
  const boundedInt = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  };
  const positive = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const s = raw.scripts || {};
  const stateDir = rel(raw.stateDir, path.join('03-工具', '记忆维护'));
  const home = env.USERPROFILE || os.homedir();
  const corePath = raw.corePath || raw.memoryCore || path.join(home, '.dsh', 'soul-md', 'memory', 'global', 'core.md');
  const topicsDir = raw.topicsDir ? rel(raw.topicsDir, '') : path.join(path.dirname(corePath), 'topics');
  // v2：白天暂存与归档都是 keeper 自有库，默认放在自己的状态目录下，不碰官方 dsh-soul-md 的目录。
  const dailyDir = raw.dailyDir ? rel(raw.dailyDir, '') : path.join(stateDir, 'daily');
  const dailyArchiveDir = raw.dailyArchiveDir ? rel(raw.dailyArchiveDir, '') : path.join(dailyDir, 'archive');
  const dailyLedgerDir = raw.dailyLedgerDir ? rel(raw.dailyLedgerDir, '') : path.join(stateDir, 'daily-ledger');
  const reportsDir = raw.reportsDir ? rel(raw.reportsDir, '') : path.join(stateDir, 'reports');
  return {
    workspace,
    timezone: raw.timezone || DEFAULT_TZ,
    hour: boundedInt(raw.hour, DEFAULT_HOUR, 0, 23),
    minute: boundedInt(raw.minute, DEFAULT_MINUTE, 0, 59),
    maxAttempts: Number.isInteger(raw.maxAttempts) && raw.maxAttempts > 0 ? raw.maxAttempts : 3,
    retryDelayMinutes: Number.isFinite(raw.retryDelayMinutes) && raw.retryDelayMinutes > 0 ? raw.retryDelayMinutes : 15,
    scanHours: Number.isFinite(raw.scanHours) && raw.scanHours > 0 ? raw.scanHours : 24,
    sessionTitle: raw.sessionTitle || '记忆整理',
    maxReports: boundedInt(raw.maxReports, 30, 1, 500),
    coreWarnBytes: positive(raw.coreWarnBytes, 64 * 1024),
    topicWarnBytes: positive(raw.topicWarnBytes, 32 * 1024),
    nodePath: raw.nodePath || '',
    powershellPath: raw.powershellPath || 'powershell.exe',
    stateDir,
    stateFile: path.join(stateDir, 'state.json'),
    runsLog: path.join(stateDir, 'runs.jsonl'),
    lockFile: path.join(stateDir, 'run.lock'),
    lockStaleMinutes: Number.isFinite(raw.lockStaleMinutes) && raw.lockStaleMinutes > 0 ? raw.lockStaleMinutes : 60,
    backupScript: rel(s.backup || raw.backupScript, path.join('迁移', 'sync-core.ps1')),
    indexScript: rel(s.index || raw.indexScript, path.join('03-工具', '工具输出', 'rebuild_index.js')),
    dailyCheckScript: rel(s.dailyCheck || raw.dailyCheckScript, path.join('03-工具', '工具输出', 'daily-check.js')),
    scanScript: rel(s.scan || raw.scanScript, path.join('03-工具', '工具输出', 'scan24h.js')),
    scanOut: rel(raw.scanOut, path.join('tmp', 'scan24h-out.txt')),
    indexOut: rel(raw.indexOut, path.join('文档', '记忆索引.md')),
    selectedPath: rel(raw.selectedPath, path.join('文档', '精选块.md')),
    backupDir: rel(raw.backupDir, 'tmp'),
    manifestFile: rel(raw.manifestFile, path.join('迁移', '备份', '.dsh', 'MANIFEST.json')),
    corePath,
    topicsDir,
    dailyDir,
    dailyArchiveDir,
    dailyLedgerDir,
    dailyMaxBytes: positive(raw.dailyMaxBytes, 1024 * 1024),
    dailyInjectMaxChars: boundedInt(raw.dailyInjectMaxChars, 3200, 0, 200000),
    dailyInjectOrder: Number.isFinite(Number(raw.dailyInjectOrder)) ? Number(raw.dailyInjectOrder) : 0.51,
    reportsDir,
    stepTimeoutMs: {
      backup: 900000, index: 60000, dailyCheck: 120000, scan: 180000,
    },
  };
}

export function loadStateFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (err) {
    if (err?.code === 'ENOENT') return { state: {}, missing: true, error: '' };
    return { state: {}, missing: false, error: `read:${err?.code ?? 'error'}` };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: {}, missing: false, error: 'parse:not-object' };
    return { state: parsed, missing: false, error: '' };
  } catch (err) {
    try { fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    return { state: {}, missing: false, error: `parse:${String(err?.message ?? err).slice(0, 80)}` };
  }
}

export function saveStateFile(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  try { fs.renameSync(tmp, file); }
  catch (err) {
    try { fs.copyFileSync(tmp, file); fs.unlinkSync(tmp); } catch { throw err; }
  }
}

export function parseIndexOutput(text) {
  const m = String(text || '').match(/index rebuilt:\s*(\d+)\s*sections/);
  return m ? { sections: Number(m[1]) } : null;
}

export function parseScanOutput(text) {
  const re = /scanned sessions=(\d+) textEvents=(\d+) lines=(\d+) -> (.+)/g;
  let m, last = null;
  while ((m = re.exec(String(text || '')))) last = m;
  if (!last) return null;
  return { sessions: Number(last[1]), textEvents: Number(last[2]), lines: Number(last[3]), outPath: last[4].trim() };
}

export function readManifest(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const m = JSON.parse(raw);
    return { files: Number(m.files) || 0, bytes: Number(m.bytes) || 0, failedItems: Array.isArray(m.failedItems) ? m.failedItems : [], syncedAt: String(m.syncedAt || '') };
  } catch { return null; }
}

// 备份脚本 exit 0 不等于备份成功：清单必须可解析、非空且是本次刷新的。
// 典型假成功：脚本中途报错但退出码被吞、旧清单残留、脚本写到别处。
export function validateBackupManifest(manifest, startedAt, { clockSkewMs = 5000 } = {}) {
  if (!manifest) return 'MANIFEST.json 缺失或无法解析';
  if (!(Number.isFinite(manifest.files) && manifest.files > 0)) return `MANIFEST.json 的 files 无效：${manifest.files}`;
  const syncedAt = Date.parse(manifest.syncedAt);
  if (!Number.isFinite(syncedAt)) return `MANIFEST.json 的 syncedAt 无效：${manifest.syncedAt || '空'}`;
  if (Number.isFinite(startedAt) && syncedAt < startedAt - clockSkewMs) return `MANIFEST.json 是旧清单（syncedAt=${manifest.syncedAt}），本次备份没有刷新它`;
  return '';
}

export function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '?';
  return n >= 1073741824 ? (n / 1073741824).toFixed(1) + 'GB' : (n / 1048576).toFixed(1) + 'MB';
}

function readMemoryFile(file, cfg) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const lines = text ? text.split(/\r?\n/) : [];
  let modifiedAt = '';
  try { modifiedAt = fs.statSync(file).mtime.toISOString(); } catch { /* ignore */ }
  return {
    path: file,
    name: path.basename(file),
    bytes: buf.length,
    lines: lines.length,
    headings: lines.filter((line) => /^##\s+\S/.test(line)).map((line) => line.trim()),
    sha256: createHash('sha256').update(buf).digest('hex'),
    modifiedAt,
    ...(cfg ? { warnBytes: cfg.topicWarnBytes } : {}),
  };
}

/** 读取 core.md 与 topics/*.md 的内容指纹；只读，不创建目录、不改记忆。 */
export function collectMemorySnapshot(cfg) {
  const generatedAt = new Date().toISOString();
  let core = null;
  try { core = readMemoryFile(cfg.corePath, null); } catch (err) {
    return { generatedAt, corePath: cfg.corePath, topicsDir: cfg.topicsDir, core: null, topics: [], readError: String(err?.message ?? err).slice(0, 300), totalBytes: 0, fileCount: 0 };
  }
  const topics = [];
  let readError = '';
  try {
    for (const name of fs.readdirSync(cfg.topicsDir).filter((n) => n.toLowerCase().endsWith('.md')).sort()) {
      const info = readMemoryFile(path.join(cfg.topicsDir, name), null);
      if (info) topics.push({ ...info, path: name });
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') readError = String(err?.message ?? err).slice(0, 300);
  }
  const totalBytes = (core?.bytes || 0) + topics.reduce((n, t) => n + t.bytes, 0);
  return { generatedAt, corePath: cfg.corePath, topicsDir: cfg.topicsDir, core, topics, readError, totalBytes, fileCount: (core ? 1 : 0) + topics.length };
}

/** 确定性体检：只给警告，不自动删改任何记忆。 */
export function auditSnapshot(snapshot, cfg) {
  const warnings = [];
  if (!snapshot) return ['没有记忆快照'];
  if (snapshot.readError) warnings.push(`读取记忆目录异常：${snapshot.readError}`);
  if (!snapshot.core) warnings.push(`没有找到 core.md：${cfg.corePath}`);
  else {
    if (snapshot.core.bytes > cfg.coreWarnBytes) warnings.push(`core.md ${fmtBytes(snapshot.core.bytes)} 超过建议上限 ${fmtBytes(cfg.coreWarnBytes)}，考虑把稳定主题移到 topics/`);
    const seen = new Set();
    const dupes = new Set();
    for (const title of snapshot.core.headings) {
      if (seen.has(title)) dupes.add(title);
      seen.add(title);
    }
    if (dupes.size) warnings.push(`core.md 有重复的二级标题：${[...dupes].slice(0, 6).join(' / ')}`);
  }
  for (const topic of snapshot.topics || []) {
    if (topic.bytes > cfg.topicWarnBytes) warnings.push(`topic ${topic.path} ${fmtBytes(topic.bytes)} 超过建议上限 ${fmtBytes(cfg.topicWarnBytes)}`);
  }
  return warnings;
}

/** 比较两份快照：哪些文件新增/删除/修改，字节与行数变化。 */
export function diffSnapshots(before, after) {
  const a = before || { core: null, topics: [] };
  const b = after || { core: null, topics: [] };
  const added = [], removed = [], modified = [];
  const oldTopics = new Map((a.topics || []).map((t) => [t.path, t]));
  const newTopics = new Map((b.topics || []).map((t) => [t.path, t]));
  for (const [name, item] of newTopics) {
    const old = oldTopics.get(name);
    if (!old) added.push(name);
    else if (old.sha256 !== item.sha256) modified.push(`topics/${name}`);
  }
  for (const name of oldTopics.keys()) if (!newTopics.has(name)) removed.push(name);
  const coreBefore = a.core || null;
  const coreAfter = b.core || null;
  if (!coreBefore && coreAfter) added.unshift('core.md');
  else if (coreBefore && !coreAfter) removed.unshift('core.md');
  else if (coreBefore && coreAfter && coreBefore.sha256 !== coreAfter.sha256) modified.unshift('core.md');
  return {
    changed: added.length + removed.length + modified.length > 0,
    added, removed, modified,
    beforeBytes: a.totalBytes || 0, afterBytes: b.totalBytes || 0,
    deltaBytes: (b.totalBytes || 0) - (a.totalBytes || 0),
    beforeCoreLines: a.core?.lines || 0, afterCoreLines: b.core?.lines || 0,
    deltaCoreLines: (b.core?.lines || 0) - (a.core?.lines || 0),
  };
}

export function describeDiff(diff) {
  if (!diff) return '还没有可比较的前后快照';
  const parts = [];
  if (diff.added?.length) parts.push('新增 ' + diff.added.join('、'));
  if (diff.modified?.length) parts.push('修改 ' + diff.modified.join('、'));
  if (diff.removed?.length) parts.push('删除 ' + diff.removed.join('、'));
  return `${parts.length ? parts.join('；') : '内容无变化'}；总字节 ${diff.deltaBytes >= 0 ? '+' : ''}${diff.deltaBytes}，core 行数 ${diff.deltaCoreLines >= 0 ? '+' : ''}${diff.deltaCoreLines}`;
}

export function snapshotSummary(snapshot, cfg) {
  if (!snapshot) return '（无快照）';
  const core = snapshot.core ? `core.md ${fmtBytes(snapshot.core.bytes)} / ${snapshot.core.lines} 行` : 'core.md 缺失';
  const warnings = auditSnapshot(snapshot, cfg);
  return `${core}，${snapshot.topics.length} 个 topics（共 ${snapshot.fileCount} 个记忆文件 / ${snapshot.totalBytes} 字节）${warnings.length ? '；体检警告：' + warnings.join('；') : '；体检无警告'}`;
}

function renderReportMarkdown(report, cfg) {
  const lines = [
    `# 记忆维护回执 — ${report.kind}`,
    '',
    `- 时间：${report.at}`,
    `- 状态：${report.status}`,
    ...(report.slot ? [`- 拍：${report.slot}`] : []),
    ...(report.trigger ? [`- 触发：${report.trigger}`] : []),
    ...(report.sessionId ? [`- 专用会话：${report.sessionId}`] : []),
    ...(report.error ? [`- 错误：${report.error}`] : []),
    '',
    '## 确定性步骤',
    ...(Array.isArray(report.steps) && report.steps.length
      ? report.steps.map((s, i) => `${i + 1}. ${s.name}: ${s.ok ? 'ok' : 'FAIL'} ${s.ms}ms${s.summary ? ' — ' + s.summary : ''}${s.error ? ' — ' + s.error : ''}`)
      : ['（无步骤记录）']),
    '',
    '## 扫描',
    ...(report.scan ? [`${report.scan.sessions} 会话 / ${report.scan.textEvents} 条文本事件 / ${report.scan.lines} 行 → ${report.scan.outPath}`] : ['（未执行扫描）']),
    '',
    '## 记忆快照',
    `- 整理前：${report.before ? snapshotSummary(report.before, cfg) : '（无）'}`,
    `- 整理后：${report.after ? snapshotSummary(report.after, cfg) : '（等待整理会话结束）'}`,
    ...(report.diff ? [`- 差异：${describeDiff(report.diff)}`] : []),
    ...(report.warnings?.length ? ['- 体检警告：', ...report.warnings.map((w) => `  - ${w}`)] : ['- 体检警告：无']),
    ...(report.dailyPending ? ['', '## 白天暂存（keeper 自有库 → archive）', `- 唤醒时待整理：${report.dailyPending.files?.length || 0} 个暂存日${report.dailyPending.files?.length ? '：' + report.dailyPending.files.map((f) => `${f.name}（${f.pendingCount ?? f.entries} 条待处理 / ${f.bytes} 字节）`).join('、') : ''}`] : []),
    ...(report.dailyArchived ? [`- 整理后归档：${report.dailyArchived.length ? report.dailyArchived.map((f) => `${f.name} → archive（${f.bytes} 字节 / ${f.action}）`).join('、') : '无'}`] : []),
    ...(report.curation ? [`- 整理会话确认：${report.curation.confirmedBy || ''}${report.curation.summary ? ' — ' + report.curation.summary : ''}`] : []),
    ...(report.trigger ? [`- 触发方式：${report.trigger === 'manual' ? '手动更新' : '定时自动'}`] : []),
    ...(report.manualUpdate ? [`- 手动更新记录：已记入 ${report.manualUpdate.entries} 条暂存条目（${report.manualUpdate.at}）${report.manualUpdate.summary ? ' — ' + report.manualUpdate.summary : ''}`] : []),
    '',
    '> 回执只记录插件实际观察到的步骤与文件指纹；内容判断是否准确，以整理会话的回报和记忆原文为准。',
    '',
  ];
  return lines.join('\n');
}

/** 把回执写到 reportsDir（JSON + Markdown + latest.*），并按 maxReports 只保留最近 N 份。 */
export function writeReport(cfg, report) {
  fs.mkdirSync(cfg.reportsDir, { recursive: true });
  const stamp = String(report.at || new Date().toISOString()).replace(/[:.]/g, '-');
  const base = `${stamp}-${report.kind || 'run'}`;
  const jsonFile = path.join(cfg.reportsDir, base + '.json');
  const mdFile = path.join(cfg.reportsDir, base + '.md');
  fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdFile, renderReportMarkdown(report, cfg), 'utf8');
  fs.writeFileSync(path.join(cfg.reportsDir, 'latest.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(cfg.reportsDir, 'latest.md'), renderReportMarkdown(report, cfg), 'utf8');
  try {
    const reports = fs.readdirSync(cfg.reportsDir).filter((n) => n.endsWith('.json') && n !== 'latest.json').sort().reverse();
    for (const old of reports.slice(cfg.maxReports || 30)) {
      try { fs.unlinkSync(path.join(cfg.reportsDir, old)); } catch { /* ignore */ }
      try { fs.unlinkSync(path.join(cfg.reportsDir, old.replace(/\.json$/, '.md'))); } catch { /* ignore */ }
    }
  } catch { /* 清理旧回执失败不影响本次回执 */ }
  return { jsonFile, mdFile };
}

export function buildCurationPrompt(cfg, slot, scan, snapshot = null, dailyPending = null) {
  const stamp = slot.replace(' ', '-').replace(':', '');
  const backupFile = path.join(cfg.backupDir, `core.backup-${stamp}.md`);
  const dailyFiles = Array.isArray(dailyPending?.files) ? dailyPending.files : [];
  const dailyBytes = dailyFiles.reduce((n, f) => n + (Number(f.bytes) || 0), 0);
  const pendingEntries = dailyFiles.reduce((n, f) => n + (Number(f.pendingCount ?? f.entries) || 0), 0);
  const batchId = String(dailyPending?.batchId || '（缺批次号，请报告插件配置错误而不是假装完成）');
  const lines = [
    `〔记忆整理〕${slot}（${cfg.timezone}）到了。这是 dsh-memory-keeper 插件自动唤醒的每日记忆整理。`,
    '',
    `插件已经按顺序跑完不需要模型判断的四步：备份、重建索引、每日自检、近 ${cfg.scanHours} 小时扫描。`,
    `扫描结果：scanned sessions=${scan.sessions} textEvents=${scan.textEvents} lines=${scan.lines}。明细文件：${cfg.scanOut}`,
    ...(snapshot ? [`记忆快照：${snapshotSummary(snapshot, cfg)}`] : []),
    `本批编号 batchId=${batchId}；拍=${slot}。`,
    '',
    ...(dailyFiles.length ? [
      `【白天原始暂存｜待整理】${dailyFiles.length} 个已收口暂存日，共 ${dailyBytes} 字节 / ${pendingEntries} 条待处理。它们在 dsh-memory-keeper 的自有只追加暂存库里，是各会话白天用 memory_daily_append 写下的粗稿（原话、偏好、决定、进展、流水账），尚未并入长期记忆：`,
      ...dailyFiles.map((f) => `- ${f.name}：${Number(f.pendingCount ?? f.entries) || 0} 条待处理 / ${f.bytes} 字节 / sha256 ${String(f.sha256 || '').slice(0, 16)}… → ${path.join(cfg.dailyDir, f.name)}\n  待处理条目编号：${(f.entryIds || []).join(', ') || '（缺失，请报告异常）'}`),
      `读取原文：按日期调用 memory_daily_read { date: "YYYY-MM-DD" }，或直接读上述文件全文。必须逐条对照上面的条目编号，不能靠数 Markdown 标题。不要直接 write/edit 暂存原文、账本或 archive 目录。`,
      '',
    ] : []),
    `请接着做需要判断的整理，只处理过去 ${cfg.scanHours} 小时扫描到的文本${dailyFiles.length ? '，以及上面列出的白天暂存原文' : ''}：`,
  ];
  let n = 0;
  const step = (text) => { n++; lines.push(`${n}. ${text}`); };
  step(`先读索引 ${cfg.indexOut} 和长期记忆 core（memory_read，或读 ${cfg.corePath}），再读扫描明细。重点看决定、授权、改/修/删、偏好、纪念、边界。扫描文本有截断，关键处拿不准就用 session_search / session_event_read 查原文。`);
  step('core 只留常驻：身份边界、规则、长期偏好、现行环境与未完成约定。同一主题合并，旧事实标历史或改成现行版本，别重复追加；杂项只留 7 天。只有值得外置的事件或思想才进精选块（高门槛），写到 ' + cfg.selectedPath + '，每条约四小段：事件概述 / 核心思想 / 为什么有价值 / 出处。');
  step(`修改 core 前先备份：用 tools.read 读 ${cfg.corePath} 全文（或 memory_read 拿全文），用 tools.write 写到 ${backupFile}。改前重读；改写 core 用 memory_rewrite 整体写回（别直接 edit C 盘路径，沙箱可能拦）。没必要改就别硬改。`);
  step(`如果改了 core 的任何二级标题（## 开头的行），改完用 pwsh 跑：node "${cfg.indexScript}" 重建索引；没改标题就不用跑。`);
  step('不要重跑备份/自检/扫描（插件已经跑过）；不要改插件状态文件或定时任务。');
  step('照护检查（用户 12-23 交办）：整理时也检查我自己的「包袱」——早期用户随口一说的产物，凡与我有关的信息、记忆、笔记、脚本、插件、规则、链接等；发现已变得矛盾、不适用或成为麻烦的，只在报告里告诉用户，由用户决定是否留下，不擅自删。再偶尔巡检大肥鱼 main 的记忆、笔记、待办、脚本、插件、规则，发现她遗漏或忘了的事就帮整理：该改的改、该关的关、该提醒的提醒；没发现就如实说无异常。');
  step(`分层（v2）：${cfg.corePath} 只放常驻内容；稳定、值得按需查阅的主题可以放进 ${cfg.topicsDir} 下的 topic 文件（官方 dsh-soul-md 会按需注入），临时扫描文本和过期杂项不要塞进长期记忆。体检警告只作参考，不为了凑指标硬改。长期记忆只通过官方 memory_* 工具或明确的记忆文件维护写入；白天暂存请用 memory_daily_append，不要混用。`);
  if (dailyFiles.length) {
    step(`白天暂存怎么收：把上面列出的每个暂存日逐条对照编号判断（本批共 ${pendingEntries} 条 pending）——值得留下的合并进 core / 对应 topic / 精选块，琐碎的流水账只留其中有长期价值的信号，其余不硬塞。原文里的口吻和原话是判断依据，写回时仍按长期记忆的简洁格式，不要原样复制整本流水。暂存与扫描内容重叠时用暂存补细节，不重复记两遍。你不需要手动归档、移动、删除或重命名任何暂存文件：插件只在你明确确认后，才会把本批列出的原件逐字节移入 ${cfg.dailyArchiveDir} 并写回执。归档不是遗忘，只是把已经整理过的粗稿从自动注入里收走。`);
  }
  step(`【完成确认｜必须显式做完】全部长期记忆写入、备份和必要索引完成后，你必须调用工具 \`memory_keeper { "action": "confirm-curation", "batchId": "${batchId}", "slot": "${slot}", "summary": "一句话：本批合并了什么、哪些流水没留" }\` 确认本批。只有发起本次整理的同一会话能确认（sessionId 由工具从调用上下文自动识别，不用手填）。**在确认之前，本批不算完成，插件不会归档原始暂存、不会写完成回执；没确认就保留原文，下一拍会带上未确认条目重试。** 如果你没能完成整理或写入失败，就不要调用确认，并在回报里如实说明。不要调用其他动作冒充确认。`);
  step(`完成后用中文简短回报：新增几条、修改几处、精选新增几条、有无错误原文；若处理了白天暂存，另用一两句说明合并了什么、哪些只是流水没留，并写明已确认的 batchId=${batchId}；若有照护检查的发现，单独用一两句说明；沿用固定汇报口径，最后一行是「备份文件数/大小 · 索引节数 · 自检结果 · 新增/修改几条 · 有无错误原文」。这 ${cfg.scanHours} 小时没有值得改的，也先调用上面的 confirm-curation 确认本批已检查完（summary 写“已逐条检查，本批无需改动”），再明确说今日无需改动。`);
  return lines.join('\n');
}

export function buildDeliveryTestPrompt() {
  return '〔记忆整理·投递测试〕这是小鲸手动触发的一次通道测试，不是到点的记忆维护。请不要读写或修改任何记忆、文件、定时任务或插件状态，不要调用写操作工具，只回复一句「记忆整理通道已连通」。';
}
