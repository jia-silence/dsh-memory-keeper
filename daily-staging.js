// dsh-memory-keeper 1.1.0-daily 原型：对接 dsh-soul-md 的白天原始暂存（daily/YYYY-MM-DD.md）。
// 只做确定性文件工作：找出已经「收口」的暂存日、在整理会话空闲后移入 archive/ 并留指纹；不改写任何记忆正文。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DAILY_ROLLOVER_HOUR = 23;
export const DAILY_ROLLOVER_MINUTE = 30;
export const DAILY_TIMEZONE = 'America/Toronto';
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const pad2 = (n) => String(n).padStart(2, '0');

function zonedParts(now, tz = DAILY_TIMEZONE) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(new Date(now))) if (p.type !== 'literal') parts[p.type] = p.value;
  return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute, second: +parts.second };
}

/**
 * 与 dsh-soul-md 的 memoryDayKey 同一口径：以 Toronto 23:30 为日界。
 * 23:30 起已经进入「明天」的暂存，所以前一份 daily 从此刻起收口、可归档。
 */
export function activeMemoryDayKey(now = Date.now(), tz = DAILY_TIMEZONE, rollHour = DAILY_ROLLOVER_HOUR, rollMin = DAILY_ROLLOVER_MINUTE) {
  const p = zonedParts(now, tz);
  const boundary = rollHour * 60 + rollMin;
  const shift = (p.hour * 60 + p.minute >= boundary) ? 1 : 0;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + shift));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** 只读枚举已经收口的暂存文件（日期 < 当前 memory day）；活跃日文件不列入，也不改任何东西。 */
export function listClosedDailyFiles(dailyDir, { now = Date.now(), tz = DAILY_TIMEZONE, rollHour = DAILY_ROLLOVER_HOUR, rollMin = DAILY_ROLLOVER_MINUTE } = {}) {
  const activeDay = activeMemoryDayKey(now, tz, rollHour, rollMin);
  let names;
  try { names = fs.readdirSync(dailyDir).filter((n) => DATE_FILE_RE.test(n)).sort(); }
  catch (err) {
    if (err?.code === 'ENOENT') return { activeDay, active: null, files: [], error: '' };
    return { activeDay, active: null, files: [], error: String(err?.message ?? err).slice(0, 240) };
  }
  const files = [];
  let active = null;
  let error = '';
  for (const name of names) {
    const date = name.slice(0, 10);
    if (!DATE_RE.test(date)) continue;
    try {
      const full = path.join(dailyDir, name);
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const buf = fs.readFileSync(full);
      const info = {
        date, name, bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        entries: (buf.toString('utf8').match(/^## /gm) || []).length,
      };
      // 今天（当前 memory day）的暂存还在热区累计，不交给整理；只报数量，让人知道它不是丢了。
      if (date >= activeDay) { if (date === activeDay) active = info; continue; }
      files.push(info);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      error = `${name}: ${String(err?.message ?? err).slice(0, 180)}`;
    }
  }
  return { activeDay, active, files, error };
}

/**
 * 把整理会话这一拍已经读过并处理过的暂存文件整份移进 archive/（不是删除，不改字节）。
 * 正常路径同盘 rename 原子完成；万一归档日已存在，则把新原文追加到该归档并删掉 daily 原件，绝不覆盖旧档。
 * 返回实际归档的清单（含归档前后路径、字节数、SHA-256），供回执与状态记录。
 */
export function archiveDailyFiles({ dailyDir, dailyArchiveDir }, listed = []) {
  const archived = [];
  const done = new Set();
  for (const item of Array.isArray(listed) ? listed : []) {
    const name = String(item?.name || '');
    if (!DATE_FILE_RE.test(name) || done.has(name)) continue;
    const date = name.slice(0, 10);
    if (!DATE_RE.test(date)) continue;
    const src = path.join(dailyDir, name);
    const dst = path.join(dailyArchiveDir, name);
    let buf;
    try { buf = fs.readFileSync(src); } catch (err) { if (err?.code === 'ENOENT') continue; throw err; }
    if (!fs.existsSync(dailyArchiveDir)) fs.mkdirSync(dailyArchiveDir, { recursive: true });
    const bytes = buf.length;
    const sha256 = createHash('sha256').update(buf).digest('hex');
    let action = 'renamed';
    if (fs.existsSync(dst)) {
      // 极小概率的重复日期：旧档保留在前，新原文整份接在后面；原件与归档总字节不丢。
      const before = fs.readFileSync(dst);
      const needsNl = before.length > 0 && before[before.length - 1] !== 0x0a;
      fs.appendFileSync(dst, needsNl ? Buffer.concat([Buffer.from('\n'), buf]) : buf);
      fs.unlinkSync(src);
      action = 'appended';
    } else {
      try { fs.renameSync(src, dst); }
      catch (err) {
        if (err?.code !== 'EXDEV') throw err;
        fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(src);
      }
    }
    done.add(name);
    archived.push({ date, name, from: src, to: dst, bytes, sha256, entries: Number(item?.entries) || 0, action });
  }
  return archived;
}

export function dailyPendingSummary(pending) {
  if (!pending) return '（未读取）';
  const hot = pending.active ? `；今日 ${pending.active.name} 热稿累计 ${pending.active.entries} 条 / ${pending.active.bytes} 字节（未收口，不提前整理）` : '';
  if (!pending.files?.length) return `暂无已收口待整理${hot || `（当前暂存日 ${pending.activeDay}）`}`;
  const bytes = pending.files.reduce((n, f) => n + f.bytes, 0);
  const entries = pending.files.reduce((n, f) => n + (Number(f.entries) || 0), 0);
  return `${pending.files.length} 个暂存日 / ${entries} 条 / ${bytes} 字节（${pending.files.map((f) => f.name).join('、')}）待整理${hot}；当前活跃暂存日 ${pending.activeDay}`;
}
