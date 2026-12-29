// dsh-memory-keeper v2 自有白天暂存库。
// 原文只追加：每个新条目带 keeper 的稳定编号，同一目录旁存账本（ledger）记录指纹与状态。
// 状态只走 pending → confirmed → archived；未显式确认的批次绝不归档。
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_TZ, zonedParts, localStamp } from './core.js';

export const DAILY_SCHEMA = 1;
export const DEFAULT_DAILY_MAX_BYTES = 1024 * 1024;
export const DEFAULT_INJECT_MAX_CHARS = 3200;
export const DAILY_READ_MAX_CHARS = 50000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NEW_ID_RE = /^kd-\d{8}-\d{6}-[0-9a-f]{6}$/;
const MARKER_RE = /^<!-- dsh-memory-keeper:entry id="(kd-\d{8}-\d{6}-[0-9a-f]{6})" -->\r?$/gm;
const MARKER_PREFIX = '<!-- dsh-memory-keeper:entry';
// 旧 staging 写的是 `## YYYY-MM-DD HH:MM — 标题`（没有秒）；兼容带秒的变体。
const LEGACY_HEADING_RE = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?(?: — .*)?\r?\n(?=<!-- staged )/gm;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const iso = (now) => new Date(now).toISOString();
const pad2 = (n) => String(n).padStart(2, '0');
const trimTrailingNewlines = (s) => s.replace(/(?:\r?\n)+$/, '');
const cleanInline = (s, max = 96) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/-->/g, '→').trim().slice(0, max);
const errorText = (err) => String(err?.message ?? err);

function assertDate(date) {
  if (!DATE_RE.test(String(date || ''))) throw new Error(`日期格式应为 YYYY-MM-DD：${date}`);
}

/** 记忆日：keeper 自己的时区与定时唯一决定哪一天。到点（含）即算新的一天。 */
export function memoryDayKey(now = Date.now(), tz = DEFAULT_TZ, rollHour = 3, rollMin = 0) {
  const p = zonedParts(now, tz);
  const roll = rollHour * 60 + rollMin;
  const cur = p.hour * 60 + p.minute;
  // 23:30（或配置的定时）之前属于当天；从该时刻起立即翻到下一个日期，成为新一天的热稿。
  const shift = cur >= roll ? 1 : 0;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + shift));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function entryStamp(now, tz) {
  const p = zonedParts(now, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

export function makeEntryId(now = Date.now(), tz = DEFAULT_TZ) {
  const p = zonedParts(now, tz);
  return `kd-${p.year}${pad2(p.month)}${pad2(p.day)}-${pad2(p.hour)}${pad2(p.minute)}${pad2(p.second)}-${randomBytes(3).toString('hex')}`;
}

/** 格式化一条新原始条目（块本身不以空行开头，以单个 \n 结束）。 */
export function formatDailyEntry({ now = Date.now(), tz = DEFAULT_TZ, id, section = '', content, topic = '', sessionId = '' }) {
  const text = String(content ?? '').trim();
  if (!text) throw new Error('content 不能为空');
  if (text.includes(MARKER_PREFIX) || /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/m.test(text)) {
    throw new Error('原始暂存正文里不能包含 keeper 条目标记或伪装的条目标题');
  }
  const entryId = String(id || '');
  if (!NEW_ID_RE.test(entryId)) throw new Error(`非法条目编号：${entryId}`);
  const sec = cleanInline(section) || '随手记';
  const top = cleanInline(topic, 120);
  const sid = cleanInline(sessionId, 120);
  const heading = `## ${entryStamp(now, tz)} — ${sec}${top ? `（暂提：${top}）` : ''}`;
  const meta = `<!-- staged session=${sid} topic-hint=${top} -->`;
  return `<!-- dsh-memory-keeper:entry id="${entryId}" -->\n${heading}\n${meta}\n${text}\n`;
}

/**
 * 解析一个暂存日原文。旧版（整本都是旧格式、无 marker）按顺序给 kl-YYYYMMDD-NNN；
 * 新版只认 keeper 的显式 marker，正文不能伪造 marker（写入时已拒绝）。
 */
export function parseDailyText(text, date) {
  const src = String(text ?? '');
  const markers = [];
  MARKER_RE.lastIndex = 0;
  let m;
  while ((m = MARKER_RE.exec(src))) {
    markers.push({ id: m[1], index: m.index, line: m[0] });
    if (m[0].length === 0) MARKER_RE.lastIndex++;
  }
  const firstMarker = markers.length ? markers[0].index : src.length;
  const prefix = src.slice(0, firstMarker);
  const legacy = [];
  LEGACY_HEADING_RE.lastIndex = 0;
  let h;
  while ((h = LEGACY_HEADING_RE.exec(prefix))) {
    legacy.push({ index: h.index, date: h[0].slice(3, 13) });
    if (h[0].length === 0) LEGACY_HEADING_RE.lastIndex++;
  }
  const entries = [];
  const seen = new Set();
  const push = (entry) => {
    if (seen.has(entry.id)) throw new Error(`暂存原文里出现重复条目编号：${entry.id}`);
    seen.add(entry.id);
    entries.push(entry);
  };
  for (let i = 0; i < legacy.length; i++) {
    const start = legacy[i].index;
    const end = i + 1 < legacy.length ? legacy[i + 1].index : firstMarker;
    const raw = trimTrailingNewlines(src.slice(start, end));
    const heading = raw.split(/\r?\n/, 1)[0].trim();
    const id = `kl-${legacy[i].date.replace(/-/g, '')}-${String(i + 1).padStart(3, '0')}`;
    push({ id, legacy: true, heading, raw, sha256: sha256(Buffer.from(raw, 'utf8')), bytes: Buffer.byteLength(raw + '\n', 'utf8') });
  }
  for (let i = 0; i < markers.length; i++) {
    const start = markers[i].index;
    const end = i + 1 < markers.length ? markers[i + 1].index : src.length;
    const raw = trimTrailingNewlines(src.slice(start, end));
    const lines = raw.split(/\r?\n/);
    if (!lines[1] || !/^## \S/.test(lines[1])) throw new Error(`条目 ${markers[i].id} 缺少标题行，原文可能已损坏`);
    push({ id: markers[i].id, legacy: false, heading: lines[1].trim(), raw, sha256: sha256(Buffer.from(raw, 'utf8')), bytes: Buffer.byteLength(raw + '\n', 'utf8') });
  }
  return entries;
}

function dailyPaths(cfg, date) {
  assertDate(date);
  const name = `${date}.md`;
  return {
    name,
    file: path.join(cfg.dailyDir, name),
    archiveFile: path.join(cfg.dailyArchiveDir, name),
    ledgerFile: path.join(cfg.dailyLedgerDir, `${date}.json`),
  };
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  try { fs.renameSync(tmp, file); }
  catch (err) {
    try { fs.copyFileSync(tmp, file); fs.unlinkSync(tmp); } catch { throw err; }
  }
}

export function loadDailyLedger(cfg, date) {
  const { ledgerFile } = dailyPaths(cfg, date);
  let raw;
  try { raw = fs.readFileSync(ledgerFile, 'utf8'); }
  catch (err) {
    if (err?.code === 'ENOENT') return { ledger: null, error: '' };
    return { ledger: null, error: `ledger read:${err?.code ?? errorText(err)}` };
  }
  try {
    const ledger = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!ledger || ledger.schema !== DAILY_SCHEMA || ledger.date !== date || !Array.isArray(ledger.entries)) {
      return { ledger: null, error: 'ledger schema/date 不匹配' };
    }
    return { ledger, error: '' };
  } catch (err) {
    return { ledger: null, error: `ledger parse:${errorText(err).slice(0, 120)}` };
  }
}

function saveLedger(cfg, date, ledger) {
  const { ledgerFile } = dailyPaths(cfg, date);
  writeJsonAtomic(ledgerFile, ledger);
}

/**
 * 对账一份暂存原文与账本：旧条目指纹必须原样、缺条目或改写即报完整性错误；
 * 新追加的条目登记为 pending。返回的 ledger 是最新账本。
 */
export function ensureDaily(cfg, date, { now = Date.now() } = {}) {
  assertDate(date);
  const p = dailyPaths(cfg, date);
  let buf;
  try { buf = fs.readFileSync(p.file); }
  catch (err) {
    if (err?.code === 'ENOENT') return { date, name: p.name, file: p.file, archiveFile: p.archiveFile, exists: false, bytes: 0, sha256: '', entries: [], ledger: null, integrityError: '' };
    throw new Error(`读取暂存原文失败：${errorText(err)}`);
  }
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const parsed = parseDailyText(text.replace(/^\uFEFF/, ''), date);
  const loaded = loadDailyLedger(cfg, date);
  if (loaded.error) throw new Error(`暂存账本损坏，拒绝覆盖（${date}）：${loaded.error}`);
  const prev = loaded.ledger;
  const prevById = new Map((prev?.entries || []).map((e) => [e.id, e]));
  const nowIso = iso(now);
  const fileSha = sha256(buf);
  const entries = [];
  let dirty = !prev || prev.sha256 !== fileSha || prev.bytes !== buf.length;
  for (const item of parsed) {
    const old = prevById.get(item.id);
    if (old) {
      if (old.sha256 !== item.sha256) {
        throw new Error(`暂存原文完整性校验失败（${date}）：条目 ${item.id} 已被改写；原文只允许追加，请人工检查，插件不会覆盖或归档它`);
      }
      entries.push({ ...old, heading: item.heading, legacy: item.legacy, sha256: item.sha256, bytes: item.bytes });
    } else {
      dirty = true;
      entries.push({
        id: item.id, legacy: item.legacy, heading: item.heading, sha256: item.sha256, bytes: item.bytes,
        status: 'pending', firstSeenAt: nowIso,
      });
    }
  }
  if (prev) {
    const present = new Set(entries.map((e) => e.id));
    const missing = prev.entries.filter((e) => !present.has(e.id));
    if (missing.length) {
      throw new Error(`暂存原文完整性校验失败（${date}）：已登记条目丢失 ${missing.map((e) => e.id).join('、')}；原文只允许追加，插件不会覆盖或归档它`);
    }
    const newOnes = entries.filter((e) => !prevById.has(e.id));
    if (newOnes.length === 0 && fileSha !== prev.sha256) {
      throw new Error(`暂存原文完整性校验失败（${date}）：文件字节变了却没有新的合法条目（旧条目被改写，或尾部混入了无法识别的内容）；插件不会覆盖或归档它`);
    }
  } else if (parsed.some((e) => !e.legacy)) {
    const firstMarker = text.indexOf('<!-- dsh-memory-keeper:entry');
    if (firstMarker > 0 && text.slice(0, firstMarker).trim()) {
      throw new Error(`暂存原文完整性校验失败（${date}）：首个条目标记前有无法识别的非空内容`);
    }
  }
  const ledger = {
    schema: DAILY_SCHEMA, date, name: p.name, file: p.file, archiveFile: p.archiveFile,
    bytes: buf.length, sha256: fileSha, updatedAt: nowIso, ...(prev?.archive ? { archive: prev.archive } : {}), entries,
  };
  if (dirty) saveLedger(cfg, date, ledger);
  return {
    date, name: p.name, file: p.file, archiveFile: p.archiveFile, exists: true, bytes: buf.length, sha256: fileSha,
    entries: ledger.entries, ledger, integrityError: '',
  };
}

/** 追加一条白天原始记忆到当日热稿；只 append，不重写旧字节。 */
export function appendDailyEntry(cfg, { now = Date.now(), content, section = '', topic = '', sessionId = '', id } = {}) {
  const tz = cfg.timezone || DEFAULT_TZ;
  const date = memoryDayKey(now, tz, cfg.hour, cfg.minute);
  const p = dailyPaths(cfg, date);
  const entryId = id || makeEntryId(now, tz);
  const block = formatDailyEntry({ now, tz, id: entryId, section, content, topic, sessionId });
  let existing = Buffer.alloc(0);
  if (fs.existsSync(p.file)) {
    ensureDaily(cfg, date, { now }); // 先确认已有原文与账本完好，再允许追加
    existing = fs.readFileSync(p.file);
  }
  const separator = existing.length === 0 ? '' : (existing[existing.length - 1] === 0x0a ? '\n' : '\n\n');
  const add = Buffer.concat([Buffer.from(separator + block, 'utf8')]);
  const maxBytes = Number.isFinite(cfg.dailyMaxBytes) && cfg.dailyMaxBytes > 0 ? cfg.dailyMaxBytes : DEFAULT_DAILY_MAX_BYTES;
  if (existing.length + add.length > maxBytes) {
    throw new Error(`今日原始暂存将达 ${existing.length + add.length} 字节，超过上限 ${maxBytes}；请先让夜间整理或调大 dailyMaxBytes，本条没有写入`);
  }
  fs.mkdirSync(cfg.dailyDir, { recursive: true });
  fs.appendFileSync(p.file, add);
  const fresh = ensureDaily(cfg, date, { now });
  const newBuf = fs.readFileSync(p.file);
  const oldTail = newBuf.subarray(newBuf.length - add.length);
  if (!oldTail.equals(add)) throw new Error('追加后校验失败：文件尾与本次写入不一致，请人工检查暂存原文');
  return {
    id: entryId, date, name: p.name, file: p.file, bytes: Buffer.byteLength(block, 'utf8'),
    appendedBytes: add.length, totalBytes: fresh.bytes, entries: fresh.entries.length,
    heading: block.split(/\r?\n/)[1], sha256: fresh.sha256,
  };
}

/**
 * 列出所有未归档暂存原文并确保账本对账。files 只含“已收口（日期早于今天）且仍有 pending 条目”的日期；
 * all 含今天热稿与已确认待归档文件。任何文件完整性错误放进 error 并拒绝把它列为待整理。
 */
export function listDailyStore(cfg, { now = Date.now() } = {}) {
  const tz = cfg.timezone || DEFAULT_TZ;
  const activeDay = memoryDayKey(now, tz, cfg.hour, cfg.minute);
  const result = { activeDay, dir: cfg.dailyDir, archiveDir: cfg.dailyArchiveDir, ledgerDir: cfg.dailyLedgerDir, now, files: [], active: null, all: [], error: '' };
  let names = [];
  try {
    names = fs.readdirSync(cfg.dailyDir).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort();
  } catch (err) {
    if (err?.code !== 'ENOENT') result.error = `读取暂存目录失败：${errorText(err)}`;
    return result;
  }
  for (const name of names) {
    const date = name.slice(0, -3);
    try {
      const info = ensureDaily(cfg, date, { now });
      if (!info.exists) continue;
      const entries = info.entries;
      const pendingEntries = entries.filter((e) => e.status === 'pending');
      const confirmedEntries = entries.filter((e) => e.status === 'confirmed');
      const row = {
        ...info, entriesCount: entries.length, pendingCount: pendingEntries.length,
        pendingEntries, entryIds: pendingEntries.map((e) => e.id), confirmedCount: confirmedEntries.length,
        hot: date === activeDay, closed: date < activeDay,
      };
      delete row.ledger;
      result.all.push(row);
      if (date === activeDay) result.active = row;
      if (date < activeDay && pendingEntries.length > 0) result.files.push(row);
    } catch (err) {
      result.error = (result.error ? result.error + '；' : '') + errorText(err);
    }
  }
  return result;
}

function isEntryLevelSpec(spec) {
  return Array.isArray(spec?.entrySpecs);
}

function archiveOne(cfg, spec, pending, { now, nowIso, activeDay, fromSweep }) {
  const p = dailyPaths(cfg, spec.date);
  const entryLevel = fromSweep || isEntryLevelSpec(spec);
  // 热稿（今天还没收口）永不归档：手动提前整理确认后只把条目标 confirmed，原文留在 pending。
  if (spec.date === activeDay) return null;
  // 幂等／断点续作：上次已把这一天移入 archive 并记账，只是后续某天失败或回执未落盘。
  if (!fs.existsSync(p.file) && fs.existsSync(p.archiveFile)) {
    const prior = loadDailyLedger(cfg, spec.date);
    const led = prior.ledger;
    const specIds = (spec.entrySpecs || []).map((e) => e.id);
    const sourceMatches = entryLevel
      ? (led?.archive?.sourceSha256 === spec.sha256 || (specIds.length > 0 && Array.isArray(led?.entries) && specIds.every((id) => led.entries.some((e) => e.id === id && e.status === 'archived'))))
      : led?.archive?.sourceSha256 === spec.sha256;
    if (!prior.error && sourceMatches
      && led.entries.length > 0 && led.entries.every((e) => e.status === 'archived')) {
      return {
        date: spec.date, name: p.name, from: p.file, to: p.archiveFile, bytes: Number(spec.bytes) || fs.statSync(p.archiveFile).size,
        sha256: spec.sha256, entries: led.entries.length, entryIds: led.entries.map((e) => e.id),
        action: 'already-archived', archivedAt: led.archive.at || nowIso,
      };
    }
  }
  const info = ensureDaily(cfg, spec.date, { now });
  if (!info.exists) throw new Error(`暂存原文不存在：${spec.name || spec.date}`);
  let archiveSha = spec.sha256;
  if (entryLevel) {
    const list = Array.isArray(spec.entrySpecs) ? spec.entrySpecs : [];
    for (const es of list) {
      const cur = info.entries.find((e) => e.id === es.id);
      if (!cur || cur.sha256 !== es.sha256) throw new Error(`${info.name} 在投递后内容发生变化，拒绝归档；原文保留待下次整理`);
    }
    const notConfirmed = info.entries.filter((e) => e.status !== 'confirmed');
    if (notConfirmed.length) {
      // 期间又追加了新条目（仍是 pending）：这不是篡改，只是本批之外还有剩余，留着下一拍整理。
      if (info.sha256 !== spec.sha256) return null;
      throw new Error(`${info.name} 仍有 ${notConfirmed.length} 条未确认，拒绝归档`);
    }
    archiveSha = info.sha256;
  } else {
    if (info.sha256 !== spec.sha256) throw new Error(`${info.name} 在投递后内容发生变化，拒绝归档；原文保留待下次整理`);
    const notConfirmed = info.entries.filter((e) => e.status !== 'confirmed');
    if (notConfirmed.length) throw new Error(`${info.name} 仍有 ${notConfirmed.length} 条未确认，拒绝归档`);
  }
  const srcBuf = fs.readFileSync(info.file);
  if (sha256(srcBuf) !== archiveSha) throw new Error(`${info.name} 读取时指纹不一致，拒绝归档`);
  fs.mkdirSync(cfg.dailyArchiveDir, { recursive: true });
  let action = 'renamed';
  let archiveBytes = srcBuf.length;
  if (!fs.existsSync(info.archiveFile)) {
    try { fs.renameSync(info.file, info.archiveFile); }
    catch (err) {
      if (err?.code !== 'EXDEV') throw err;
      action = 'copied-then-removed';
      fs.writeFileSync(info.archiveFile, srcBuf);
      if (sha256(fs.readFileSync(info.archiveFile)) !== archiveSha) throw new Error(`${info.name} 归档副本校验失败，原件保留`);
      fs.unlinkSync(info.file);
    }
    if (sha256(fs.readFileSync(info.archiveFile)) !== archiveSha) throw new Error(`${info.name} 归档后指纹不一致，请人工检查`);
  } else {
    action = 'appended';
    const beforeBuf = fs.readFileSync(info.archiveFile);
    const prefix = beforeBuf.length && beforeBuf[beforeBuf.length - 1] !== 0x0a ? Buffer.from('\n') : Buffer.alloc(0);
    fs.appendFileSync(info.archiveFile, Buffer.concat([prefix, srcBuf]));
    const afterBuf = fs.readFileSync(info.archiveFile);
    const expectedSize = beforeBuf.length + prefix.length + srcBuf.length;
    if (afterBuf.length !== expectedSize || !afterBuf.subarray(afterBuf.length - srcBuf.length).equals(srcBuf)) {
      throw new Error(`${info.name} 归档追加校验失败；暂存原件 ${info.file} 仍保留，请人工检查`);
    }
    archiveBytes = afterBuf.length;
    fs.unlinkSync(info.file);
  }
  const ledger = { ...info.ledger, updatedAt: nowIso, archive: { action, at: nowIso, file: info.archiveFile, bytes: archiveBytes, sourceSha256: archiveSha, archiveSha256: sha256(fs.readFileSync(info.archiveFile)) }, entries: info.ledger.entries.map((e) => ({ ...e, status: 'archived', archivedAt: nowIso, archiveFile: info.archiveFile })) };
  saveLedger(cfg, spec.date, ledger);
  return {
    date: spec.date, name: info.name, from: info.file, to: info.archiveFile, bytes: srcBuf.length, sha256: archiveSha,
    entries: info.entries.length, entryIds: info.entries.map((e) => e.id), action, archivedAt: nowIso,
  };
}

/**
 * 把一批（已由整理会话确认的）文件里的原始字节移入 archive。任何校验不过都抛错，不写完成回执。
 * entrySpecs 是条目级批次（v2.2+）：允许同一热稿分批确认，只归档已收口且全部条目标 confirmed 的文件。
 * 旧批次没有 entrySpecs，仍按整文件 sha 严格核对，保持旧账本与测试兼容。
 */
export function archiveDailyBatch(cfg, pending, { now = Date.now() } = {}) {
  if (!pending?.confirmedAt) throw new Error('本批还没有整理会话的显式确认，不能归档');
  const specs = Array.isArray(pending?.files) ? pending.files : (Array.isArray(pending?.dailyFiles) ? pending.dailyFiles : []);
  const archived = [];
  const nowIso = iso(now);
  const tz = cfg.timezone || DEFAULT_TZ;
  const activeDay = memoryDayKey(now, tz, cfg.hour, cfg.minute);
  const processed = new Set();
  for (const spec of specs) {
    if (!spec?.date || processed.has(spec.date)) continue;
    processed.add(spec.date);
    const out = archiveOne(cfg, spec, pending, { now, nowIso, activeDay, fromSweep: false });
    if (out) archived.push(out);
  }
  // 扫尾：已收口、全部条目 confirmed 但还没归档的遗留文件（例如上次 finalize 时还有未确认新条目，
  // 后来被手动批次补齐，或旧版本留下的 confirmed 文件）。
  let status = null;
  try { status = listDailyStore(cfg, { now }); } catch { status = null; }
  if (status && !status.error) {
    for (const row of status.all) {
      if (!row.closed || row.hot || processed.has(row.date)) continue;
      if (!(row.entriesCount > 0) || row.pendingCount > 0 || row.confirmedCount !== row.entriesCount) continue;
      const spec = {
        date: row.date, name: row.name, bytes: row.bytes, sha256: row.sha256,
        entryIds: row.entries.map((e) => e.id), entrySpecs: row.entries.map((e) => ({ id: e.id, sha256: e.sha256 })),
      };
      try {
        const out = archiveOne(cfg, spec, pending, { now, nowIso, activeDay, fromSweep: true });
        if (out) archived.push(out);
      } catch { /* 遗留文件归档失败不阻塞本批回执；下一拍会再试 */ }
    }
  }
  return archived;
}

/** 只归档“已收口且全部条目已确认”的文件；用于心跳与每次运行前的扫尾。 */
export function sweepConfirmedClosed(cfg, { now = Date.now() } = {}) {
  let rows = [];
  try { rows = listDailyStore(cfg, { now }).all.filter((r) => r.closed && !r.hot && r.entriesCount > 0 && r.pendingCount === 0 && r.confirmedCount === r.entriesCount); }
  catch { rows = []; }
  if (rows.length === 0) return [];
  return archiveDailyBatch(cfg, { confirmedAt: iso(now), files: [] }, { now });
}

/** 整理会话确认前：核对原文指纹，把 pending 条目标 confirmed（幂等）。 */
export function markBatchConfirmed(cfg, pending, { summary = '', now = Date.now() } = {}) {
  const specs = Array.isArray(pending?.files) ? pending.files : (Array.isArray(pending?.dailyFiles) ? pending.dailyFiles : []);
  const nowIso = iso(now);
  const plans = [];
  for (const spec of specs) {
    const info = ensureDaily(cfg, spec.date, { now });
    if (!info.exists) throw new Error(`暂存原文不存在：${spec.name || spec.date}`);
    let ids;
    if (isEntryLevelSpec(spec)) {
      ids = new Set();
      for (const es of spec.entrySpecs) {
        const cur = info.entries.find((e) => e.id === es.id);
        if (!cur) throw new Error(`${info.name} 缺少本批登记条目 ${es.id}，不能确认`);
        if (cur.sha256 !== es.sha256) throw new Error(`${info.name} 在投递后内容发生变化，不能确认本批；原文保留待下次整理`);
        ids.add(es.id);
      }
    } else {
      if (info.sha256 !== spec.sha256) throw new Error(`${info.name} 在投递后内容发生变化，不能确认本批；原文保留待下次整理`);
      ids = new Set(spec.entryIds || []);
      for (const id of ids) if (!info.entries.some((e) => e.id === id)) throw new Error(`${info.name} 缺少本批登记条目 ${id}，不能确认`);
    }
    const alreadyOther = info.entries.find((e) => ids.has(e.id) && e.status === 'confirmed' && e.batchId && e.batchId !== pending.batchId);
    if (alreadyOther) throw new Error(`${info.name} 的条目 ${alreadyOther.id} 已被另一批确认，不能重复确认`);
    plans.push({ spec, info, ids });
  }
  let confirmed = 0;
  for (const { spec, info, ids } of plans) {
    const ledger = {
      ...info.ledger,
      updatedAt: nowIso,
      entries: info.ledger.entries.map((e) => {
        if (!ids.has(e.id)) return e;
        if (e.status === 'confirmed' && e.batchId === pending.batchId) return e;
        confirmed++;
        return { ...e, status: 'confirmed', batchId: pending.batchId, confirmedAt: nowIso, confirmationSummary: String(summary || '').slice(0, 500) };
      }),
    };
    saveLedger(cfg, spec.date, ledger);
  }
  return { confirmed, files: plans.length };
}

function retainEnds(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.max(1, Math.floor(maxChars * 0.3));
  const tail = Math.max(1, maxChars - head);
  return { text: `${text.slice(0, head)}\n\n…（中间省略 ${text.length - maxChars} 个字符，完整原文见暂存文件）…\n\n${text.slice(-tail)}`, truncated: true };
}

/** 只读：读某一天（先 pending 后 archive）或省略日期读所有未归档原文。 */
export function readDailyContent(cfg, date, { maxChars = DAILY_READ_MAX_CHARS } = {}) {
  const limit = Math.max(200, Math.min(Number(maxChars) || DAILY_READ_MAX_CHARS, 200000));
  if (date) {
    assertDate(date);
    const p = dailyPaths(cfg, date);
    for (const file of [p.file, p.archiveFile]) {
      try {
        const buf = fs.readFileSync(file);
        const r = retainEnds(buf.toString('utf8'), limit);
        return { found: true, source: file, bytes: buf.length, truncated: r.truncated, content: r.text };
      } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
    return { found: false, source: p.file, bytes: 0, truncated: false, content: '' };
  }
  let names = [];
  try { names = fs.readdirSync(cfg.dailyDir).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort(); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  if (!names.length) return { found: false, source: cfg.dailyDir, bytes: 0, truncated: false, content: '' };
  const parts = [];
  let bytes = 0;
  for (const name of names) {
    const file = path.join(cfg.dailyDir, name);
    const buf = fs.readFileSync(file);
    bytes += buf.length;
    parts.push(`<!-- keeper daily ${name} | ${buf.length} bytes | ${file} -->\n` + buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\s+$/, '') + '\n');
  }
  const r = retainEnds(parts.join('\n'), limit);
  return { found: true, source: names.map((n) => path.join(cfg.dailyDir, n)).join('; '), bytes, truncated: r.truncated, content: r.text };
}

/** 动态注入到 system prompt 的短期日常上下文（keeper 自有库，不读官方 soul-md daily）。 */
export function renderDailyStaging(cfg, maxChars = DEFAULT_INJECT_MAX_CHARS) {
  const limit = Number.isFinite(Number(maxChars)) ? Number(maxChars) : DEFAULT_INJECT_MAX_CHARS;
  if (limit <= 0) return { text: '', error: '' };
  const read = readDailyContent(cfg, '', { maxChars: 200000 });
  if (!read.found) return { text: '', error: '' };
  const header = [
    '### 白天暂存记忆（dsh-memory-keeper 自有库 / 原文只追加）',
    '> 这是白天的粗稿暂存，不是长期记忆；由 keeper 每晚整理并显式确认后归档。白天要记的偏好、决定、进展、边界、约定请调用 `memory_daily_append`（写到这个库）；官方 `memory_append` 仍直接写长期记忆，只用于已确定长期常驻的内容。读取全文用 `memory_daily_read`（可指定 date）。不要手改原文或账本。',
  ].join('\n');
  const budget = Math.max(600, limit - header.length);
  const body = retainEnds(read.content, budget);
  return { text: `${header}\n\n${body.text}`, error: '', truncated: body.truncated, bytes: read.bytes };
}

export function dailyPendingSummary(status) {
  if (!status) return '（暂存状态不可用）';
  const hotCount = status.active ? status.active.pendingCount : 0;
  const closedFiles = status.files || [];
  const pendingTotal = closedFiles.reduce((n, f) => n + f.pendingCount, 0);
  const awaiting = (status.all || []).filter((f) => f.closed && f.confirmedCount > 0).reduce((n, f) => n + f.confirmedCount, 0);
  const names = closedFiles.length ? `（${closedFiles.map((f) => `${f.name} ${f.pendingCount} 条`).join('、')}）` : '';
  return `keeper 自有暂存库 ${status.dir}：今日热稿 ${hotCount} 条；已收口待整理 ${closedFiles.length} 个暂存日 / ${pendingTotal} 条${names}${awaiting ? `；已确认待归档 ${awaiting} 条` : ''}${status.error ? `；异常：${status.error}` : ''}`;
}
