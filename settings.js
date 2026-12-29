/**
 * dsh-memory-keeper · 插件详情页的宿主侧接口（挂在本机 DSH webServer 的认证路由后）。
 *
 * 只读状态 + 少量常用设置。配置保存走官方 configEditor，不直接读写 profile 的
 * cordis.patch.yml；页面地址带本进程内稳定的随机 token，API 还要校验请求头；响应不回传任何
 * 其它插件的配置。普通配置项保存后插件会重启，页面需要刷新一次。
 *
 * token 在同一 DSH 进程内跨插件重载复用（Symbol.for 挂到 globalThis，不写磁盘、不对外暴露）：
 * DSH Desktop 的页面注入只在应用启动时采集一次，如果热重载就换 token，已打开的页面会一直 401，
 * 只能靠重启整个应用恢复。进程重启后重新随机生成，页面重新加载时拿到新的 token。
 */
import { randomBytes } from 'node:crypto';

export const SETTINGS_PATH = '/dsh-memory-keeper/settings';
export const SETTINGS_GLOBAL = '__DSH_MEMORY_KEEPER_SETTINGS__';
export const SETTINGS_TOKEN_HEADER = 'x-memory-keeper-token';
const TOKEN_SLOT = Symbol.for('dsh-memory-keeper.settings-token.v1');

function processToken() {
  const existing = globalThis[TOKEN_SLOT];
  if (typeof existing === 'string' && existing.length === 64) return existing;
  const token = randomBytes(32).toString('hex');
  try {
    Object.defineProperty(globalThis, TOKEN_SLOT, { value: token, configurable: true, enumerable: false, writable: false });
  } catch { globalThis[TOKEN_SLOT] = token; }
  return token;
}

const MAX_BODY = 16 * 1024;
const TZ_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const ALLOWED_KEYS = ['timezone', 'hour', 'minute', 'scanHours', 'dailyInjectMaxChars'];

function json(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function sameToken(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY) {
        done = true;
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法的 JSON'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/** 给页面看的当前生效设置（只含白名单字段，不带任何路径/密钥）。 */
export function publicConfig(cfg = {}) {
  return {
    timezone: typeof cfg.timezone === 'string' && cfg.timezone ? cfg.timezone : 'America/Toronto',
    hour: Number.isInteger(cfg.hour) ? cfg.hour : 3,
    minute: Number.isInteger(cfg.minute) ? cfg.minute : 0,
    scanHours: Number.isFinite(cfg.scanHours) ? cfg.scanHours : 24,
    dailyInjectMaxChars: Number.isInteger(cfg.dailyInjectMaxChars) ? cfg.dailyInjectMaxChars : 3200,
  };
}

function intInRange(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} 必须是 ${min}–${max} 的整数`);
  }
  return value;
}

/**
 * 校验并归一化设置片段。只接受白名单字段；未知字段直接拒绝，避免用户以为某项被保存了。
 * @param {object} patch
 * @param {object} [current] 当前生效设置（目前仅用于未来做跨字段校验）
 * @returns {{timezone?: string, hour?: number, minute?: number, scanHours?: number, dailyInjectMaxChars?: number}}
 */
export function validatePatch(patch, current = publicConfig()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('请求体必须是 JSON 对象');
  for (const key of Object.keys(patch)) {
    if (!ALLOWED_KEYS.includes(key)) throw new Error(`未知设置项：${String(key).slice(0, 60)}`);
  }
  const out = {};
  if (Object.prototype.hasOwnProperty.call(patch, 'timezone')) {
    if (typeof patch.timezone !== 'string') throw new Error('时区必须是字符串');
    const tz = patch.timezone.trim();
    if (!tz) throw new Error('时区不能为空');
    if (!TZ_RE.test(tz)) throw new Error('时区只能包含字母、数字、/、_、+、-，最多 64 个字符');
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    } catch {
      throw new Error(`无法识别的 IANA 时区：${tz}`);
    }
    out.timezone = tz;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'hour')) out.hour = intInRange(patch.hour, '小时', 0, 23);
  if (Object.prototype.hasOwnProperty.call(patch, 'minute')) out.minute = intInRange(patch.minute, '分钟', 0, 59);
  if (Object.prototype.hasOwnProperty.call(patch, 'scanHours')) out.scanHours = intInRange(patch.scanHours, '扫描窗口（小时）', 1, 720);
  if (Object.prototype.hasOwnProperty.call(patch, 'dailyInjectMaxChars')) out.dailyInjectMaxChars = intInRange(patch.dailyInjectMaxChars, '白天暂存注入上限（字符）', 0, 200000);
  void current;
  return out;
}

/** 把校验过的片段合并进原始配置（保留 scripts、manifestFile 等其它字段）。 */
export function applyConfigPatch(currentRaw, patch) {
  return { ...(currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw) ? currentRaw : {}), ...patch };
}

/** 比较白名单字段，判断这次保存是否真的改变了生效配置。 */
export function diffSettings(current, next) {
  const changed = [];
  for (const key of ALLOWED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(next, key) && current?.[key] !== next[key]) changed.push(key);
  }
  return changed;
}

function errorText(error) {
  return String(error?.message ?? error).slice(0, 400);
}

/**
 * @param {object} options
 * @param {object} options.ctx          带 webServer 的宿主上下文（用于注册路由）
 * @param {object} options.pluginCtx    插件自己的上下文（用于取 configEditor 和 fiber.entry）
 * @param {() => object} options.getConfig  当前生效设置（白名单）
 * @param {() => object} options.getStatus  只读状态快照（不含密钥）
 * @param {() => Promise<{ok: boolean, text?: string}>} [options.onManualRun]  手动更新回调（真实整理，会唤醒模型）
 * @param {(message: string) => void} [options.log]
 * @returns {null | { url: string, dispose: () => void }}
 */
export function createSettingsServer({ ctx, pluginCtx, getConfig, getStatus, onManualRun, log = () => {} }) {
  const webServer = ctx?.get?.('webServer');
  if (!webServer || typeof webServer.register !== 'function') return null;
  const token = processToken();
  const apiPrefix = SETTINGS_PATH + '/api';

  const handle = async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      // 前缀路由有的宿主会剥掉前缀、有的不会：两种形态都认。
      let pathname = url.pathname;
      if (pathname === SETTINGS_PATH) pathname = '/';
      else if (pathname.startsWith(SETTINGS_PATH + '/')) pathname = pathname.slice(SETTINGS_PATH.length);
      if (!pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      if (!sameToken(req.headers[SETTINGS_TOKEN_HEADER], token)) return json(res, 401, { error: '设置接口的会话已失效，请刷新页面再试' });

      const method = String(req.method ?? 'GET').toUpperCase();
      if (method === 'GET' && pathname === '/api/state') {
        let status;
        try { status = getStatus(); }
        catch (error) {
          log(`[dsh-memory-keeper] read status failed: ${errorText(error)}`);
          return json(res, 500, { error: `读取状态失败：${errorText(error)}` });
        }
        return json(res, 200, { config: getConfig(), status });
      }
      if (method === 'POST' && pathname === '/api/config') {
        const body = await readBody(req);
        const current = getConfig();
        const patch = validatePatch(body, current);
        const changedKeys = diffSettings(current, patch);
        if (changedKeys.length === 0) {
          let status = null;
          try { status = getStatus(); } catch { status = null; }
          return json(res, 200, { config: current, status, changed: false, restarted: false });
        }
        let editor = null;
        let entry = null;
        try {
          editor = pluginCtx?.get?.('configEditor');
          entry = pluginCtx?.fiber?.entry;
        } catch { /* handled below */ }
        if (!editor || typeof editor.edit !== 'function' || !entry) {
          return json(res, 503, { error: '当前 profile 不支持从界面保存配置（configEditor 不可用）。' });
        }
        try {
          await editor.edit(entry, (raw) => applyConfigPatch(raw, patch));
        } catch (error) {
          log(`[dsh-memory-keeper] save settings failed: ${errorText(error)}`);
          return json(res, 409, { error: `保存失败：${errorText(error)}` });
        }
        // 普通配置项写入后 Loader 会重启本插件；令牌进程内复用，页面刷新后即可连上新实例。
        return json(res, 200, { changed: true, restarted: true, changedKeys });
      }
      if (method === 'POST' && pathname === '/api/manual-run') {
        try { await readBody(req); } catch (error) {
          return json(res, error?.status === 413 ? 413 : 400, { error: error?.status === 413 ? '请求体过大' : errorText(error) });
        }
        if (typeof onManualRun !== 'function') {
          return json(res, 503, { error: '手动更新不可用：插件实例没有提供执行入口（请重新启用 dsh-memory-keeper）。' });
        }
        let result;
        try { result = await onManualRun(); }
        catch (error) {
          log(`[dsh-memory-keeper] manual run failed: ${errorText(error)}`);
          return json(res, 500, { error: `手动更新失败：${errorText(error)}` });
        }
        let status = null;
        try { status = getStatus(); } catch { status = null; }
        const out = result && typeof result === 'object' ? result : {};
        return json(res, 200, {
          ok: Boolean(out.ok), text: String(out.text || ''), result: out, status,
        });
      }
      return json(res, 404, { error: 'not found' });
    } catch (error) {
      const status = error?.status === 413 ? 413 : 400;
      if (!res.headersSent) json(res, status, { error: status === 413 ? '请求体过大' : errorText(error) });
      else res.end();
    }
  };

  let routeDispose = null;
  try {
    routeDispose = webServer.register({ kind: 'prefix', path: SETTINGS_PATH, handler: handle });
  } catch (error) {
    log(`[dsh-memory-keeper] settings page unavailable: ${errorText(error)} (${apiPrefix})`);
    return null;
  }

  const origin = webServer.getOrigin?.() || ('http://127.0.0.1:' + webServer.port);
  const url = origin + SETTINGS_PATH + '?token=' + token;
  let offIndex = null;
  try {
    offIndex = ctx.on('webserver/index-inject', (table) => {
      if (!Array.isArray(table)) return;
      table.push({ kind: 'global', name: SETTINGS_GLOBAL, value: { url } });
    });
  } catch { /* 没有注入表时页面会提示刷新 */ }

  return {
    url,
    dispose() {
      try { offIndex?.(); } catch { /* ignore */ }
      try { if (typeof routeDispose === 'function') routeDispose(); } catch { /* ignore */ }
    },
  };
}
