// 官方 dsh-soul-md 适配探测：只读、绝不改官方插件或其 memory 目录。
// 只支持已适配的 0.18.x；缺插件、被禁用、版本不符、memory.dir 对不上时一律停手并说明，不猜路径。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

export const OFFICIAL_PLUGIN_NAME = 'dsh-soul-md';
export const SUPPORTED_OFFICIAL_RANGE = '>=0.18.0 <0.19.0（已适配 0.18.x）';

const norm = (p) => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
const errorText = (err) => String(err?.message ?? err).slice(0, 240);

export function isSupportedOfficialVersion(version) {
  const m = String(version || '').trim().match(/^0\.18\.(\d+)(?:[-+].*)?$/);
  return Boolean(m);
}

function officialMemoryRoot(env, configuredDir) {
  const dshHome = env.DSH_HOME || path.join(env.USERPROFILE || os.homedir(), '.dsh');
  const dir = typeof configuredDir === 'string' ? configuredDir.trim() : '';
  if (!dir) return path.join(dshHome, 'soul-md', 'memory');
  return path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(dshHome, dir);
}

/**
 * @returns {{ok:boolean,code:string,reason:string,version:string,packagePath:string,profileDir:string,memoryRoot:string,expectedCore:string,expectedTopics:string}}
 */
export function inspectOfficial(ctx, cfg, env = process.env) {
  const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, version: '', packagePath: '', profileDir: '', memoryRoot: '', expectedCore: '', expectedTopics: '', ...extra });
  let ce;
  try { ce = typeof ctx?.get === 'function' ? ctx.get('configEditor') : null; }
  catch (err) { return fail('SERVICE', `读取 configEditor 失败：${errorText(err)}`); }
  if (!ce || typeof ce.entries !== 'function') return fail('SERVICE', 'configEditor 不可用，读不到活动 profile 的插件清单；不猜路径，夜间整理停手');
  let entries;
  try { entries = ce.entries(); } catch (err) { return fail('SERVICE', `读取活动插件清单失败：${errorText(err)}`); }
  const list = Array.isArray(entries) ? entries : [];
  const entry = list.find((e) => e?.options?.name === OFFICIAL_PLUGIN_NAME);
  if (!entry) return fail('MISSING', `活动 profile 里没有启用的官方 ${OFFICIAL_PLUGIN_NAME}`);
  if (entry.options?.disabled === true || !entry.fiber) return fail('DISABLED', `官方 ${OFFICIAL_PLUGIN_NAME} 当前没有运行（disabled 或未加载）`);
  const profileDir = ce.documentPath ? path.dirname(String(ce.documentPath)) : '';
  if (!profileDir) return fail('SERVICE', 'configEditor 没有给出 profile 位置，无法核对官方版本');
  let pkgPath = '', version = '';
  try {
    const req = createRequire(path.join(profileDir, 'package.json'));
    pkgPath = req.resolve(`${OFFICIAL_PLUGIN_NAME}/package.json`);
    version = String(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '').trim();
  } catch (err) {
    return fail('VERSION_UNKNOWN', `读不到官方 ${OFFICIAL_PLUGIN_NAME} 的安装版本（${errorText(err)}）；不猜`, { profileDir, packagePath: pkgPath });
  }
  if (!version) return fail('VERSION_UNKNOWN', '官方包没有 version 字段；不猜', { profileDir, packagePath: pkgPath });
  if (!isSupportedOfficialVersion(version)) {
    return fail('INCOMPAT_VERSION', `官方 ${OFFICIAL_PLUGIN_NAME} 版本 ${version} 不在已适配范围 ${SUPPORTED_OFFICIAL_RANGE}；夜间整理停手，等适配后再跑`, { version, profileDir, packagePath: pkgPath });
  }
  const configuredDir = entry.options?.config?.memory?.dir;
  const memoryRoot = officialMemoryRoot(env, configuredDir);
  const expectedCore = path.join(memoryRoot, 'global', 'core.md');
  const expectedTopics = path.join(memoryRoot, 'global', 'topics');
  const extra = { version, profileDir, packagePath: pkgPath, memoryRoot, expectedCore, expectedTopics };
  if (norm(expectedCore) !== norm(cfg.corePath)) {
    return fail('PATH_MISMATCH', `官方 memory 根目录（${memoryRoot}）对应的 core 是 ${expectedCore}，与 keeper 的 corePath ${cfg.corePath} 不一致；不猜路径，夜间整理停手`, extra);
  }
  if (norm(expectedTopics) !== norm(cfg.topicsDir)) {
    return fail('PATH_MISMATCH', `官方 memory 根目录（${memoryRoot}）对应的 topics 是 ${expectedTopics}，与 keeper 的 topicsDir ${cfg.topicsDir} 不一致；不猜路径，夜间整理停手`, extra);
  }
  return { ok: true, code: 'OK', reason: '', memoryRoot, ...extra };
}
