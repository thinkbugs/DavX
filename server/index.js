import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DavClient, DavError, normPath, joinPath, parentPath } from './webdav.js';
import { ZipWriter } from './zip.js';
import { createDavRouter, checkBasic } from './dav-server.js';
import { createSettings, verifyPassword } from './config.js';
import { createLocalRouter } from './local-fs.js';
import { createFsDavRouter } from './fs-dav.js';
import { safePreviewType } from './mime.js';
import { createUpdater } from './update.js';
import { fetch as httpFetch } from 'undici';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');
const app = express();
app.disable('x-powered-by');

const settings = createSettings({ projectRoot });
const updater = createUpdater({
  dataDir: path.dirname(settings.configPath),
  currentVersion: settings.meta().version,
  desktop: settings.desktop,
  platform: process.env.DAVX_PLATFORM || process.platform,
});
const RUNTIME = settings.runtimeServer();
const DAV_ROOT = RUNTIME.root;
const DAV_USER = RUNTIME.username;
const DAV_PASS = RUNTIME.password;
const DAV_AUTH = RUNTIME.auth;
const HOST = RUNTIME.host;
const PORT = RUNTIME.port;
let actualPort = PORT;
let actualHost = HOST;
const UI_TOKEN = process.env.DAVX_UI_TOKEN || '';

const loopbackHost = () => (['0.0.0.0', '::', 'localhost'].includes(HOST) ? '127.0.0.1' : HOST);
// Cookies are scoped by host, not port: namespace per actual port so two
// desktop instances on 127.0.0.1 do not overwrite each other's token.
const uiCookie = () => `davx_token_${actualPort}`;

function hasUiToken(req) {
  if (!UI_TOKEN) return false;
  const cookie = req.headers.cookie || '';
  const fromCookie = cookie.split(';').some((c) => c.trim() === `${uiCookie()}=${UI_TOKEN}`);
  const fromQuery = String(req.query?._davx_token || '') === UI_TOKEN;
  return fromCookie || fromQuery;
}

const OWNER = { kind: 'owner', username: DAV_USER, readOnly: false };
const authCache = new Map();
function clearAuthCache() { authCache.clear(); }

function parseBasicCred(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return null;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 1) return null;
  return { username: decoded.slice(0, i), password: decoded.slice(i + 1) };
}

function memberAuth(cred) {
  const acc = (settings.get().accounts || []).find((a) => a.username === cred.username);
  if (!acc) return null;
  const key = crypto.createHash('sha256').update(`${cred.username}\x00${cred.password}`).digest('hex');
  const hit = authCache.get(key);
  if (hit && hit.username === acc.username && hit.hash === acc.hash) return hit;
  if (!verifyPassword(cred.password, acc.hash)) return null;
  const user = { kind: 'member', username: acc.username, readOnly: !!acc.readOnly, roots: acc.roots || [], hash: acc.hash };
  authCache.set(key, user);
  if (authCache.size > 200) authCache.clear();
  return user;
}

const isDavPath = (p) => /^\/(dav|files)(\/|$)/.test(String(p || ''));

// Owner: control UI + API + DAV + files. Members: only /dav and /files.
// A desktop shell may supply DAVX_UI_TOKEN so its WebView authenticates as owner.
if (DAV_AUTH) {
  app.use((req, res, next) => {
    if (hasUiToken(req)) {
      if (!(req.headers.cookie || '').includes(`${uiCookie()}=${UI_TOKEN}`)) {
        res.setHeader('Set-Cookie', `${uiCookie()}=${UI_TOKEN}; HttpOnly; SameSite=Strict; Path=/`);
      }
      req.user = OWNER;
      return next();
    }
    if (checkBasic(req, DAV_USER, DAV_PASS)) {
      req.user = OWNER;
      return next();
    }
    const cred = parseBasicCred(req);
    if (cred) {
      const member = memberAuth(cred);
      if (member) {
        if (isDavPath(req.path)) {
          req.user = member;
          return next();
        }
        return res.status(403).json({ error: '该账户仅可用于 WebDAV / 远端文件通道' });
      }
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="davx", charset="UTF-8"');
    res.status(401).end();
  });
} else {
  app.use((req, res, next) => { req.user = OWNER; next(); });
}

// The embedded DAV server is mounted before express.json(): a PUT of a .json
// file must stay a raw stream, not be consumed by the JSON body parser.
app.use('/dav', (req, res, next) => {
  if (req.user?.kind === 'member' && req.user.readOnly && !['GET', 'HEAD', 'PROPFIND', 'OPTIONS'].includes(req.method)) {
    return res.status(403).end();
  }
  next();
});
app.use('/dav', createDavRouter({ root: DAV_ROOT, username: DAV_USER, password: DAV_PASS, auth: false }));

// Opt-in whole-machine DAV view for peers (setting: security.allowRemoteFiles).
app.use('/files', (req, res, next) => {
  res.setHeader('X-Davx-Files', '1');
  if (!settings.get().security.allowRemoteFiles) {
    return res.status(403).json({ error: '远端本机文件未开启' });
  }
  next();
});
app.use('/files', createFsDavRouter());

// Credentials live only in server memory, keyed by an opaque session id.
// The browser never sees the WebDAV password and never talks to the DAV host
// directly, so no CORS / preflight / custom-method problems.
const sessions = new Map();
let sid = 0;

const isLoopbackIp = (ip) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(ip || ''));

// Local filesystem browsing for the desktop shell (or a loopback operator).
app.use('/api/local', createLocalRouter({
  enabled: (req) => settings.desktop || isLoopbackIp(req.ip),
  sessions,
  conflict: () => settings.get().transfer.conflict,
}));

app.use(express.json({ limit: '2mb' }));

function clientFrom(req) {
  const id = req.headers['x-dav-session'] || req.query.session;
  const s = sessions.get(String(id));
  if (!s) {
    const err = new Error('会话不存在或已失效，请重新连接');
    err.status = 401;
    throw err;
  }
  return s;
}

// ---- connect -------------------------------------------------------------
app.post('/api/connect', async (req, res, next) => {
  try {
    const { baseUrl: bodyUrl, username = '', password = '' } = req.body || {};
    const embedded = !!(req.body && req.body.embedded);
    const baseUrl = embedded ? `http://${loopbackHost()}:${actualPort}/dav/` : bodyUrl;
    if (!baseUrl) return res.status(400).json({ error: '请填写 WebDAV 地址' });
    let client;
    try {
      client = new DavClient({
        baseUrl,
        username: embedded ? DAV_USER : username,
        password: embedded ? DAV_PASS : password,
      });
    } catch (e) { return res.status(400).json({ error: e.message || '无效的 WebDAV 地址' }); }
    // validate: a daemon that answers PROPFIND on / is usable
    const probe = await client.list('/');
    const id = `s${++sid}-${Math.random().toString(36).slice(2, 10)}`;
    sessions.set(id, { client, createdAt: Date.now(), baseUrl, embedded });

    // Detect the peer's opt-in /files endpoint (marker header on OPTIONS).
    let filesSession = null;
    let filesSupported = false;
    let filesDisabled = false;
    if (!embedded) {
      try {
        const origin = client.origin;
        const filesUrl = `${origin}/files/`;
        const headers = {};
        if (client.username) {
          headers.Authorization = 'Basic ' + Buffer.from(`${client.username}:${client.password}`).toString('base64');
        }
        const p = await httpFetch(filesUrl, { method: 'OPTIONS', headers, signal: AbortSignal.timeout(2500) });
        filesSupported = p.headers.get('x-davx-files') === '1';
        if (filesSupported && p.ok) {
          const fc = new DavClient({ baseUrl: filesUrl, username: client.username || '', password: client.password || '' });
          await fc.list('/');
          const fid = `s${++sid}-${Math.random().toString(36).slice(2, 10)}`;
          sessions.set(fid, { client: fc, createdAt: Date.now(), baseUrl: filesUrl, files: true });
          filesSession = fid;
        } else if (filesSupported && p.status === 403) {
          filesDisabled = true;
        }
      } catch { /* peer without the channel */ }
    }

    res.json({
      session: id,
      baseUrl,
      embedded,
      webdavUrl: embedded ? `${req.protocol}://${req.get('host')}/dav/` : null,
      readOnly: !!(req.body.readOnly),
      root: probe,
      detected: detectServer(probe.items),
      filesSession,
      filesSupported,
      filesDisabled,
    });
  } catch (e) { next(e); }
});

function detectServer(items) {
  // Cheap heuristic used only to show a hint in the status pill.
  if (items.some((i) => i.name === '.DS_Store' || i.name === 'index.html')) return 'generic';
  return 'webdav';
}

// ---- listing -------------------------------------------------------------
app.get('/api/list', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    res.json(await client.list(req.query.path || '/'));
  } catch (e) { next(e); }
});

// ---- mkdir (single level) ------------------------------------------------
app.post('/api/mkdir', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const { path: parent = '/', name } = req.body || {};
    if (!name) return res.status(400).json({ error: '请填写目录名' });
    const target = joinPath(normPath(parent), String(name).replace(/[\\/]+/g, '_'));
    await client.mkcol(target);
    res.json({ ok: true, path: target });
  } catch (e) { next(e); }
});

// ---- mkdirp (nested, used by folder upload) ------------------------------
app.post('/api/mkdirp', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const target = normPath(req.body?.path || '/');
    await client.mkdirp(target);
    res.json({ ok: true, path: target });
  } catch (e) { next(e); }
});

// ---- delete --------------------------------------------------------------
app.post('/api/delete', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const paths = [].concat(req.body?.paths || []);
    const done = [], failed = [];
    for (const p of paths) {
      try { await client.del(p); done.push(p); }
      catch (err) { failed.push({ path: p, error: err.message }); }
    }
    res.json({ done, failed });
  } catch (e) { next(e); }
});

// ---- move / rename -------------------------------------------------------
app.post('/api/move', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const { from, to, overwrite = true } = req.body || {};
    await client.move(from, to, overwrite);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---- download ------------------------------------------------------------
async function downloadOne(client, p, res, next) {
  const upstream = await client.get(p);
  if (upstream.statusCode === 404) return res.status(404).json({ error: '文件不存在' });
  if (upstream.statusCode >= 400) {
    upstream.resume();
    return res.status(upstream.statusCode).json({ error: `HTTP ${upstream.statusCode}` });
  }
  const name = p.split('/').pop() || 'download';
  res.setHeader('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
  if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  upstream.pipe(res);
  upstream.on('error', () => res.destroy());
}

// ---- folder download as a streamed zip -----------------------------------
async function downloadZip(client, dirPath, res) {
  const base = dirPath.split('/').pop() || 'download';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base + '.zip')}`);

  const write = (buf) =>
    new Promise((resolve, reject) => {
      if (res.destroyed) return reject(new Error('客户端已断开'));
      res.write(buf) ? resolve() : res.once('drain', resolve);
    });

  const zip = new ZipWriter(write);
  const collect = async (dir, prefix) => {
    const { items } = await client.list(dir);
    for (const it of items) {
      if (it.isDir) {
        await zip.addFile(prefix + it.name + '/', Buffer.alloc(0), it.mtime || new Date());
        await collect(it.path, prefix + it.name + '/');
      } else {
        const up = await client.get(it.path);
        if (up.statusCode >= 400) { up.resume(); continue; }
        const chunks = [];
        for await (const c of up) chunks.push(c);
        await zip.addFile(prefix + it.name, Buffer.concat(chunks), it.mtime || new Date());
      }
    }
  };
  await collect(dirPath, '');
  await zip.finish();
  res.end();
}

app.get('/api/download', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const p = normPath(req.query.path || '/');
    const node = await client.stat(p);
    if (!node) return res.status(404).json({ error: '文件不存在' });
    if (node.isDir) return await downloadZip(client, p, res);
    await downloadOne(client, p, res, next);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    next(e);
  }
});

// ---- inline preview (images / pdf / text) --------------------------------
// Preview is served from the app origin, so an uploaded HTML/SVG must never be
// rendered as active content: it could call the API with the session in its URL.
app.get('/api/preview', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const p = normPath(req.query.path || '/');
    const upstream = await client.get(p);
    if (upstream.statusCode >= 400) { upstream.resume(); return res.status(upstream.statusCode).end(); }
    const name = p.split('/').pop() || 'preview';
    const type = safePreviewType(upstream.headers['content-type']);
    res.setHeader('Content-Type', type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (type !== 'application/pdf') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
    }
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
    if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
    upstream.pipe(res);
  } catch (e) { next(e); }
});

// ---- upload (raw body streamed straight to DAV) --------------------------
app.put('/api/upload', async (req, res, next) => {
  try {
    const { client } = clientFrom(req);
    const { dir = '/', name } = req.query;
    if (!name) return res.status(400).json({ error: '缺少文件名' });
    const policy = settings.get().transfer.conflict;
    const baseDir = normPath(dir);
    let target = joinPath(baseDir, String(name));
    let renamed = false;
    if (await client.exists(target)) {
      if (policy === 'skip') {
        req.resume();
        return res.status(409).json({ error: '目标已存在，已跳过', skipped: true, path: target });
      }
      if (policy === 'rename') {
        target = joinPath(baseDir, await availableName(client, baseDir, String(name)));
        renamed = true;
      }
    }
    const size = req.headers['content-length'] ? Number(req.headers['content-length']) : undefined;
    await client.put(target, req, size);
    res.json({ ok: true, path: target, renamed });
  } catch (e) { next(e); }
});

// ---- server-side copy (no data through the browser) ----------------------
// This is what makes "发送到远端" cheap: the bytes go DAV -> DAV directly.
app.post('/api/copy', async (req, res, next) => {
  try {
    const { fromSession, fromPath, toSession, toPath, overwrite = true } = req.body || {};
    const src = sessions.get(String(fromSession));
    const dst = sessions.get(String(toSession));
    if (!src || !dst) return res.status(401).json({ error: '会话已失效' });
    const meta = await src.client.stat(fromPath);
    if (!meta) return res.status(404).json({ error: '源对象不存在' });
    const wanted = normPath(toPath);

    if (overwrite === false) {
      if (await dst.client.exists(wanted)) {
        const e = new Error('目标已存在');
        e.status = 409;
        throw e;
      }
      return await copyInto(src.client, dst.client, meta, fromPath, wanted, {}, res);
    }

    const policy = settings.get().transfer.conflict;
    const resolved = await resolveTarget(dst.client, wanted, policy);
    if (resolved.skipped) return res.json({ ok: true, skipped: true, path: wanted });
    await copyInto(src.client, dst.client, meta, fromPath, resolved.path, {}, res);
  } catch (e) { next(e); }
});

async function copyInto(src, dst, meta, fromPath, target, extra, res) {
  if (!meta.isDir) {
    await streamCopy(src, dst, fromPath, target, meta.size, true);
    return res.json({ ok: true, mode: 'direct', path: target, ...extra });
  }
  await dst.mkdirp(target);
  let count = 0;
  await walk(src, fromPath, async (child, rel) => {
    const childTarget = target + '/' + rel;
    if (child.isDir) await dst.mkdirp(childTarget);
    else await streamCopy(src, dst, child.path, childTarget, child.size, true);
    count++;
  });
  res.json({ ok: true, mode: 'direct-tree', count, path: target, ...extra });
}

function splitExt(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ''];
}

async function availableName(client, dir, name) {
  const [base, ext] = splitExt(name);
  for (let i = 1; i < 100; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!(await client.exists(joinPath(dir, candidate)))) return candidate;
  }
  throw new DavError(409, '无法生成不冲突的文件名');
}

async function resolveTarget(client, toPath, policy) {
  if (!(await client.exists(toPath))) return { path: toPath, skipped: false };
  if (policy === 'skip') return { path: toPath, skipped: true };
  if (policy === 'rename') {
    const dir = parentPath(toPath) || '/';
    const name = toPath.split('/').pop();
    return { path: joinPath(dir, await availableName(client, dir, name)), skipped: false };
  }
  return { path: toPath, skipped: false };
}

async function walk(client, root, fn, rel = '') {
  const { items } = await client.list(root);
  for (const it of items) {
    const childRel = rel ? `${rel}/${it.name}` : it.name;
    await fn(it, childRel);
    if (it.isDir) await walk(client, it.path, fn, childRel);
  }
}

async function streamCopy(src, dst, from, to, size, overwrite) {
  if (!overwrite && (await dst.exists(to))) {
    const e = new Error('目标已存在');
    e.status = 409;
    throw e;
  }
  const up = await src.get(from);
  if (up.statusCode >= 400) {
    up.resume();
    throw new DavError(up.statusCode, `读取源文件失败: HTTP ${up.statusCode}`);
  }
  await dst.put(to, up, size ?? undefined);
}

// ---- settings ------------------------------------------------------------
function settingsPayload(req) {
  return {
    settings: settings.public(),
    runtime: {
      ...settings.meta({
        host: actualHost,
        port: actualPort,
        webdavUrl: `${req.protocol}://${req.get('host')}/dav/`,
      }),
      localFs: settings.desktop || isLoopbackIp(req.ip),
    },
    restartRequired: settings.restartRequired(),
    nextLaunch: settings.nextLaunchRequired(),
  };
}

app.get('/api/update/status', (req, res) => {
  res.json(updater.status());
});

app.post('/api/update/check', (req, res) => {
  updater.check().catch(() => {});
  res.json({ ok: true, ...updater.status() });
});

app.get('/api/settings', (req, res) => {
  res.json(settingsPayload(req));
});

app.patch('/api/settings', async (req, res, next) => {
  try {
    const out = await settings.update(req.body || {});
    clearAuthCache();
    res.json({ ok: true, ...out, ...settingsPayload(req) });
  } catch (e) { next(e); }
});

app.post('/api/settings/restart', (req, res) => {
  if (!settings.supervised) {
    return res.status(409).json({ error: '当前进程未受桌面端托管，请手动重启服务' });
  }
  res.json({ ok: true });
  setTimeout(() => {
    if (httpServer) httpServer.close(() => process.exit(42));
    else process.exit(42);
  }, 250);
});

app.post('/api/settings/open', (req, res, next) => {
  try {
    const p = settings.openTarget(req.body?.target, req.ip);
    res.json({ ok: true, path: p });
  } catch (e) { next(e); }
});

// ---- error handling ------------------------------------------------------
app.use((err, req, res, _next) => {
  const status = err instanceof DavError ? err.status : err.status || 500;
  if (status >= 500) console.error('[dav]', err.message);
  res.status(status).json({ error: err.message || '服务器内部错误' });
});

// ---- static frontend -----------------------------------------------------
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

let httpServer = null;
httpServer = app.listen(PORT, HOST, () => {
  const addr = httpServer.address();
  if (addr && typeof addr === 'object') actualPort = addr.port;
  actualHost = HOST;
  console.log(`davx listening on http://${HOST}:${actualPort}`);
  console.log(`embedded WebDAV: ${DAV_ROOT} -> http://${loopbackHost()}:${actualPort}/dav/ (${DAV_AUTH ? `${DAV_USER}/***` : 'no auth'})`);
  console.log(`settings: ${settings.configPath}${settings.desktop ? ' (desktop)' : ''}`);
  if (process.env.DAVX_PORT_FILE) {
    try { fs.writeFileSync(process.env.DAVX_PORT_FILE, String(actualPort)); } catch { /* ignore */ }
  }
});
