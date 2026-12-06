// Node-level settings shared by the web node and the Tauri shell.
// The file is the source of truth; env vars still override at runtime so CI /
// manual runs keep working. Startup-critical fields are compared against the
// running snapshot to tell the UI what needs a restart.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 32);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

const CONFLICT = new Set(['overwrite', 'skip', 'rename']);
const THEME = new Set(['system', 'light', 'dark']);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, d = '') => (typeof v === 'string' ? v : d);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const int = (v, min, max, d) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : d;
};
const clone = (v) => JSON.parse(JSON.stringify(v));

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

export function createSettings({ projectRoot }) {
  const env = process.env;
  const CONFIG_PATH = env.DAVX_CONFIG ? path.resolve(env.DAVX_CONFIG) : path.join(projectRoot, '.davx-config.json');
  const explicitConfig = !!env.DAVX_CONFIG;
  const desktop = env.DAVX_DESKTOP === '1';
  const supervised = env.DAVX_SUPERVISED === '1';
  const startedAt = new Date().toISOString();
  const version = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version || '0.2.0'; }
    catch { return '0.2.0'; }
  })();

  const configDir = path.dirname(CONFIG_PATH);
  const defaultRoot = desktop
    ? path.join(configDir, 'data')
    : (env.DAVX_ROOT || path.join(projectRoot, '.davx-data'));

  const defaults = {
    server: {
      host: desktop ? '127.0.0.1' : (env.DAVX_HOST || '0.0.0.0'),
      port: desktop ? 0 : int(env.PORT, 0, 65535, 8787),
      root: defaultRoot,
      auth: env.DAVX_AUTH ? String(env.DAVX_AUTH).toLowerCase() !== 'none' : true,
      username: env.DAVX_USER || 'davx',
      password: env.DAVX_PASS || 'davx',
    },
    desktop: { autostart: false, startMinimized: false },
    security: { allowRemoteFiles: env.DAVX_ALLOW_REMOTE_FILES === '1' },
    accounts: [],
    transfer: { conflict: 'overwrite', concurrency: 2, autoRefresh: true },
    ui: { theme: 'system' },
    remotes: [],
  };

  let raw = {};
  const existed = fs.existsSync(CONFIG_PATH);
  if (existed) {
    try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { raw = {}; }
  }

  function normalize(input) {
    const r = isObj(input) ? input : {};
    const s = isObj(r.server) ? r.server : {};
    const d = isObj(r.desktop) ? r.desktop : {};
    const t = isObj(r.transfer) ? r.transfer : {};
    const u = isObj(r.ui) ? r.ui : {};
    const sec = isObj(r.security) ? r.security : {};
    const host = str(s.host, defaults.server.host).trim();
    return {
      server: {
        host: net.isIP(host) || host === 'localhost' ? host : defaults.server.host,
        port: int(s.port, 0, 65535, defaults.server.port),
        root: path.resolve(str(s.root, defaults.server.root).trim() || defaults.server.root),
        auth: bool(s.auth, defaults.server.auth),
        username: str(s.username, defaults.server.username).trim() || defaults.server.username,
        password: typeof s.password === 'string' && s.password.length ? s.password : defaults.server.password,
      },
      desktop: {
        autostart: bool(d.autostart, defaults.desktop.autostart),
        startMinimized: bool(d.startMinimized, defaults.desktop.startMinimized),
      },
      transfer: {
        conflict: CONFLICT.has(t.conflict) ? t.conflict : defaults.transfer.conflict,
        concurrency: int(t.concurrency, 1, 4, defaults.transfer.concurrency),
        autoRefresh: bool(t.autoRefresh, defaults.transfer.autoRefresh),
      },
      ui: { theme: THEME.has(u.theme) ? u.theme : defaults.ui.theme },
      security: { allowRemoteFiles: bool(sec.allowRemoteFiles, defaults.security.allowRemoteFiles) },
      accounts: normalizeStoredAccounts(r.accounts),
      remotes: Array.isArray(r.remotes) ? normalizeRemotes(r.remotes, false) : [],
    };
  }

  function normalizeStoredAccounts(list) {
    const out = [];
    for (const a of Array.isArray(list) ? list : []) {
      if (!isObj(a) || !str(a.username).trim() || !str(a.hash)) continue;
      if (out.length >= 20) break;
      out.push({
        id: str(a.id).trim() || crypto.randomUUID(),
        username: str(a.username).trim(),
        hash: str(a.hash),
        readOnly: bool(a.readOnly, false),
        roots: (Array.isArray(a.roots) ? a.roots : [])
          .filter((r) => isObj(r) && str(r.path).trim() && str(r.name).trim())
          .map((r) => ({ name: str(r.name).trim(), path: path.resolve(str(r.path).trim()) }))
          .slice(0, 20),
      });
    }
    return out;
  }

  function normalizeRemotes(list, strict) {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (!isObj(item)) continue;
      const url = str(item.url).trim();
      let parsed;
      try { parsed = new URL(url); } catch { if (strict) throw fail(400, `远端地址不合法：${url || '(空)'}`); continue; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        if (strict) throw fail(400, '远端地址只支持 http/https');
        continue;
      }
      const name = str(item.name).trim().slice(0, 60) || parsed.host;
      const username = str(item.username).trim().slice(0, 64);
      const id = str(item.id).trim() || crypto.randomUUID();
      out.push({ id, name, url, username });
      if (out.length >= 30) break;
    }
    return out;
  }

  const settings = normalize(raw);

  function applyEnv(cfg) {
    const out = clone(cfg);
    if (env.DAVX_HOST) out.server.host = env.DAVX_HOST;
    if (env.PORT !== undefined && env.PORT !== '') out.server.port = Number(env.PORT);
    if (env.DAVX_ROOT) out.server.root = path.resolve(env.DAVX_ROOT);
    if (env.DAVX_AUTH) out.server.auth = String(env.DAVX_AUTH).toLowerCase() !== 'none';
    if (env.DAVX_USER) out.server.username = env.DAVX_USER;
    if (env.DAVX_PASS) out.server.password = env.DAVX_PASS;
    if (env.DAVX_ALLOW_REMOTE_FILES !== undefined) out.security.allowRemoteFiles = env.DAVX_ALLOW_REMOTE_FILES === '1';
    return out;
  }

  // baseline = what this process was actually started with (before env
  // overrides); restartRequired compares new settings against it.
  const baseline = clone(settings);
  const runtime = applyEnv(settings);
  const runtimeDesktop = { startMinimized: baseline.desktop.startMinimized, autostart: baseline.desktop.autostart };

  function persist() {
    fs.mkdirSync(configDir, { recursive: true });
    const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
  }

  if (explicitConfig && !existed) persist();

  function publicSettings() {
    return {
      server: {
        host: settings.server.host,
        port: settings.server.port,
        root: settings.server.root,
        auth: settings.server.auth,
        username: settings.server.username,
        passwordSet: !!settings.server.password,
      },
      desktop: { ...settings.desktop },
      transfer: { ...settings.transfer },
      ui: { ...settings.ui },
      security: { ...settings.security },
      accounts: (settings.accounts || []).map((a) => ({
        id: a.id, username: a.username, readOnly: !!a.readOnly, roots: clone(a.roots || []), passwordSet: !!a.hash,
      })),
      remotes: clone(settings.remotes),
    };
  }

  function restartRequired() {
    const keys = [];
    if (settings.server.host !== baseline.server.host) keys.push('server.host');
    if (settings.server.port !== baseline.server.port) keys.push('server.port');
    if (path.resolve(settings.server.root) !== path.resolve(baseline.server.root)) keys.push('server.root');
    if (settings.server.auth !== baseline.server.auth) keys.push('server.auth');
    if (settings.server.username !== baseline.server.username) keys.push('server.username');
    if (settings.server.password !== baseline.server.password) keys.push('server.password');
    return keys;
  }

  function nextLaunchRequired() {
    return settings.desktop.startMinimized !== runtimeDesktop.startMinimized ? ['desktop.startMinimized'] : [];
  }

  async function portFree(host, port) {
    if (port === 0) return true;
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, host, () => srv.close(() => resolve(true)));
    });
  }

  function checkRoot(root) {
    const abs = path.resolve(root);
    try {
      if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw fail(400, '存储目录指向了一个文件');
      fs.mkdirSync(abs, { recursive: true });
      const probe = path.join(abs, `.davx-write-${process.pid}-${Date.now()}`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
    } catch (e) {
      if (e.status) throw e;
      throw fail(400, `存储目录不可写：${abs}`);
    }
    return abs;
  }

  function applyAutostart(on) {
    if (!desktop) throw fail(400, '开机自启仅桌面客户端支持');
    if (process.platform !== 'win32') throw fail(400, '当前系统不支持开机自启');
    const exe = env.DAVX_DESKTOP_EXE;
    if (!exe) throw fail(500, '缺少桌面程序路径');
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const args = on
      ? ['add', key, '/v', 'davx-desktop', '/t', 'REG_SZ', '/d', `"${exe}" --autostart`, '/f']
      : ['delete', key, '/v', 'davx-desktop', '/f'];
    const r = spawnSync('reg', args, { encoding: 'utf8' });
    if (on && r.status !== 0) throw fail(500, `写入开机启动项失败：${(r.stderr || '').trim()}`);
    if (!on && r.status !== 0 && !/unable to find|找不到/i.test(r.stderr || '')) {
      throw fail(500, `移除开机启动项失败：${(r.stderr || '').trim()}`);
    }
  }

  async function update(patch) {
    if (!isObj(patch)) throw fail(400, '无效的设置');
    const next = clone(settings);
    const warnings = [];
    const s = isObj(patch.server) ? patch.server : null;
    const d = isObj(patch.desktop) ? patch.desktop : null;
    const t = isObj(patch.transfer) ? patch.transfer : null;
    const u = isObj(patch.ui) ? patch.ui : null;
    const sec = isObj(patch.security) ? patch.security : null;

    function validateAccounts(list) {
      if (!Array.isArray(list)) throw fail(400, '账户列表格式不正确');
      if (list.length > 20) throw fail(400, '成员账户最多 20 个');
      const seen = new Set([next.server.username]);
      const out = [];
      for (const item of list) {
        if (!isObj(item)) throw fail(400, '账户格式不正确');
        const username = str(item.username).trim();
        if (!username || username.length > 64 || username.includes(':')) throw fail(400, '成员用户名需为 1-64 个字符且不能包含冒号');
        if (seen.has(username)) throw fail(400, `用户名重复或与所有者相同：${username}`);
        seen.add(username);
        const existing = (settings.accounts || []).find((a) => a.id === item.id);
        let hash = existing?.hash;
        if (typeof item.password === 'string' && item.password !== '') {
          if (item.password.length < 4 || item.password.length > 128) throw fail(400, '成员密码长度需为 4-128');
          hash = hashPassword(item.password);
        }
        if (!hash) throw fail(400, `新账户 ${username} 需要设置密码`);
        const roots = [];
        const rootNames = new Set();
        for (const r of Array.isArray(item.roots) ? item.roots : []) {
          if (!isObj(r)) continue;
          const name = str(r.name).trim() || path.basename(str(r.path).trim());
          const dir = str(r.path).trim();
          if (!name || name.length > 40 || /[\/]/.test(name) || name === '.' || name === '..') throw fail(400, '目录名称不合法');
          if (rootNames.has(name)) throw fail(400, `目录名称重复：${name}`);
          rootNames.add(name);
          if (!path.isAbsolute(dir)) throw fail(400, `目录需要绝对路径：${dir}`);
          let st;
          try { st = fs.statSync(dir); } catch { throw fail(400, `目录不存在：${dir}`); }
          if (!st.isDirectory()) throw fail(400, `不是目录：${dir}`);
          roots.push({ name, path: path.resolve(dir) });
          if (roots.length >= 20) break;
        }
        out.push({
          id: existing?.id || str(item.id).trim() || crypto.randomUUID(),
          username,
          hash,
          readOnly: !!item.readOnly,
          roots,
        });
        if (out.length >= 20) break;
      }
      return out;
    }

    if (s) {
      if (s.host !== undefined) {
        const host = String(s.host).trim();
        if (host !== 'localhost' && !net.isIP(host)) throw fail(400, '监听地址必须是 IP');
        next.server.host = host;
      }
      if (s.port !== undefined) {
        const port = Number(s.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw fail(400, '端口必须是 0-65535 的整数');
        next.server.port = port;
      }
      if (s.root !== undefined) next.server.root = checkRoot(String(s.root));
      if (s.auth !== undefined) next.server.auth = !!s.auth;
      if (s.username !== undefined) {
        const name = String(s.username).trim();
        if (!name || name.length > 64 || name.includes(':')) throw fail(400, '用户名需为 1-64 个字符且不能包含冒号');
        next.server.username = name;
      }
      if (s.password !== undefined && s.password !== '') {
        const pass = String(s.password);
        if (pass.length > 128) throw fail(400, '密码最长为 128 个字符');
        next.server.password = pass;
      }
    }

    if (d) {
      if (d.startMinimized !== undefined) next.desktop.startMinimized = !!d.startMinimized;
      if (d.autostart !== undefined) {
        if (!desktop) throw fail(400, '开机自启仅桌面客户端支持');
        if (!!d.autostart !== settings.desktop.autostart) applyAutostart(!!d.autostart);
        next.desktop.autostart = !!d.autostart;
      }
    }

    if (t) {
      if (t.conflict !== undefined) {
        if (!CONFLICT.has(t.conflict)) throw fail(400, '冲突策略不合法');
        next.transfer.conflict = t.conflict;
      }
      if (t.concurrency !== undefined) {
        const n = Number(t.concurrency);
        if (!Number.isInteger(n) || n < 1 || n > 4) throw fail(400, '并发数需为 1-4');
        next.transfer.concurrency = n;
      }
      if (t.autoRefresh !== undefined) next.transfer.autoRefresh = !!t.autoRefresh;
    }

    if (sec && sec.allowRemoteFiles !== undefined) next.security.allowRemoteFiles = !!sec.allowRemoteFiles;

    if (u && u.theme !== undefined) {
      if (!THEME.has(u.theme)) throw fail(400, '主题不合法');
      next.ui.theme = u.theme;
    }

    if (patch.remotes !== undefined) next.remotes = normalizeRemotes(patch.remotes, true);
    if (patch.accounts !== undefined) next.accounts = validateAccounts(patch.accounts);

    // The running process owns runtime.port, so a same-port host change must
    // pass (it becomes free after the restart).
    if (next.server.port !== 0 && next.server.port !== runtime.server.port) {
      if (!(await portFree(next.server.host, next.server.port))) {
        throw fail(400, `端口 ${next.server.port} 已被占用`);
      }
    }

    Object.assign(settings.server, next.server);
    Object.assign(settings.desktop, next.desktop);
    Object.assign(settings.transfer, next.transfer);
    Object.assign(settings.ui, next.ui);
    Object.assign(settings.security, next.security);
    settings.accounts = next.accounts;
    settings.remotes = next.remotes;
    persist();
    return { settings: publicSettings(), restartRequired: restartRequired(), nextLaunch: nextLaunchRequired(), warnings };
  }

  function openTarget(target, reqIp) {
    const map = { store: runtime.server.root, config: CONFIG_PATH, logs: configDir };
    const p = map[target];
    if (!p) throw fail(400, '未知目录');
    if (!desktop && !LOOPBACK.has(reqIp || '')) throw fail(403, '仅本机或桌面端可打开目录');
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [p], { detached: true, stdio: 'ignore' });
    child.unref();
    return p;
  }

  function runtimeServer() {
    return {
      host: runtime.server.host,
      port: runtime.server.port,
      root: runtime.server.root,
      auth: runtime.server.auth,
      username: runtime.server.username,
      password: runtime.server.password,
    };
  }

  function meta(actual = {}) {
    return {
      desktop,
      supervised,
      platform: process.env.DAVX_PLATFORM || process.platform,
      version,
      configPath: CONFIG_PATH,
      logDir: configDir,
      storePath: runtime.server.root,
      configuredHost: runtime.server.host,
      configuredPort: runtime.server.port,
      host: actual.host || runtime.server.host,
      port: actual.port || runtime.server.port,
      webdavUrl: actual.webdavUrl || null,
      startedAt,
    };
  }

  return {
    configPath: CONFIG_PATH,
    desktop,
    supervised,
    runtimeServer,
    get: () => settings,
    public: publicSettings,
    update,
    restartRequired,
    nextLaunchRequired,
    openTarget,
    meta,
    applyAutostart,
  };
}
