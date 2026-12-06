// Browse and transfer files on the machine that runs davx. This is separate
// from the node's WebDAV store: it powers the desktop "本机文件" pane and is
// only exposed to the desktop shell or loopback callers.
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { normPath, joinPath, parentPath } from './webdav.js';
import { mimeForName, safePreviewType } from './mime.js';

const TMP_PREFIX = '.davx-tmp-';
const MAX_DEPTH = 32;

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function safeName(name) {
  const base = path.basename(String(name || '').replace(/[\\/]+/g, '/'));
  if (!base || base === '.' || base === '..') throw fail(400, '无效的文件名');
  return base;
}

function absPath(value, fallback) {
  const raw = String(value || fallback || '');
  if (!path.isAbsolute(raw)) throw fail(400, '需要绝对路径');
  return path.resolve(raw);
}

function tmpPath(dir) {
  return path.join(dir, `${TMP_PREFIX}${crypto.randomUUID()}`);
}

function availableLocalName(dir, name, isDir) {
  const ext = isDir ? '' : path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 100; i++) {
    const cand = `${base} (${i})${ext}`;
    if (!fs.existsSync(path.join(dir, cand))) return cand;
  }
  throw fail(409, '无法生成不冲突的文件名');
}

async function resolveLocal(dir, name, isDir, policy) {
  const target = path.join(dir, name);
  const st = await fsp.stat(target).catch(() => null);
  if (!st) return { path: target, skipped: false, existed: false, isDir: false };
  if (policy === 'skip') return { path: target, skipped: true, existed: true, isDir: st.isDirectory() };
  if (policy === 'rename') {
    return { path: path.join(dir, availableLocalName(dir, name, isDir)), skipped: false, existed: false, isDir: false };
  }
  return { path: target, skipped: false, existed: true, isDir: st.isDirectory() };
}

async function resolveRemote(client, toPath, policy) {
  if (!(await client.exists(toPath))) return { path: toPath, skipped: false };
  if (policy === 'skip') return { path: toPath, skipped: true };
  if (policy === 'rename') {
    const dir = parentPath(toPath) || '/';
    const name = toPath.split('/').pop();
    const ext = path.posix.extname(name);
    const base = ext ? name.slice(0, -ext.length) : name;
    for (let i = 1; i < 100; i++) {
      const cand = `${base} (${i})${ext}`;
      const p = joinPath(dir, cand);
      if (!(await client.exists(p))) return { path: p, skipped: false };
    }
    throw fail(409, '无法生成不冲突的文件名');
  }
  return { path: toPath, skipped: false };
}

async function mirrorLocalToRemote(client, localDir, remoteRoot, rel = '', depth = 0) {
  if (depth > MAX_DEPTH) return 0;
  let entries;
  try { entries = await fsp.readdir(localDir, { withFileTypes: true }); } catch { return 0; }
  let count = 0;
  for (const d of entries) {
    if (d.name.startsWith(TMP_PREFIX)) continue;
    const abs = path.join(localDir, d.name);
    const relPath = rel ? `${rel}/${d.name}` : d.name;
    const target = joinPath(remoteRoot, relPath);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) {
      await client.mkdirp(target);
      count++;
      count += await mirrorLocalToRemote(client, abs, remoteRoot, relPath, depth + 1);
    } else {
      await client.put(target, fs.createReadStream(abs), st.size);
      count++;
    }
  }
  return count;
}

async function downloadFile(client, fromPath, dest) {
  const up = await client.get(fromPath);
  if (up.statusCode >= 400) {
    up.resume();
    throw fail(up.statusCode, `读取远端失败：HTTP ${up.statusCode}`);
  }
  const tmp = tmpPath(path.dirname(dest));
  try {
    await pipeline(up, fs.createWriteStream(tmp));
    await fsp.rename(tmp, dest);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function mirrorRemoteToLocal(client, remoteDir, localDir, depth = 0) {
  if (depth > MAX_DEPTH) return 0;
  const { items } = await client.list(remoteDir);
  let count = 0;
  for (const it of items) {
    const name = safeName(it.name);
    const dest = path.join(localDir, name);
    if (it.isDir) {
      await fsp.mkdir(dest, { recursive: true });
      count++;
      count += await mirrorRemoteToLocal(client, it.path, dest, depth + 1);
    } else {
      const existing = await fsp.stat(dest).catch(() => null);
      if (existing && existing.isDirectory()) await fsp.rm(dest, { recursive: true, force: true });
      await downloadFile(client, it.path, dest);
      count++;
    }
  }
  return count;
}

function rootsInfo() {
  const home = os.homedir();
  const roots = [];
  if (process.platform === 'android' || process.env.DAVX_ANDROID === '1') {
    const shared = '/storage/emulated/0';
    if (fs.existsSync(shared)) roots.push({ label: '手机存储', path: shared });
    for (const [label, sub] of [['下载', 'Download'], ['文档', 'Documents'], ['图片', 'Pictures'], ['相机', 'DCIM']]) {
      const p = path.join(shared, sub);
      if (fs.existsSync(p)) roots.push({ label, path: p });
    }
    if (process.env.DAVX_ANDROID_FILES && fs.existsSync(process.env.DAVX_ANDROID_FILES)) {
      roots.push({ label: '应用文件', path: process.env.DAVX_ANDROID_FILES });
    }
  }
  if (process.platform === 'win32') {
    for (let c = 65; c <= 90; c++) {
      const drive = `${String.fromCharCode(c)}:\\`;
      try {
        if (fs.statSync(drive).isDirectory()) roots.push({ label: drive, path: drive });
      } catch { /* empty drive */ }
    }
  } else {
    roots.push({ label: '/', path: '/' });
  }
  const special = [
    ['主目录', home],
    ['桌面', path.join(home, 'Desktop')],
    ['文档', path.join(home, 'Documents')],
    ['下载', path.join(home, 'Downloads')],
  ].filter(([, p]) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  }).map(([label, p]) => ({ label, path: p }));
  return { home, roots, special };
}

export function createLocalRouter({ enabled, sessions, conflict }) {
  const router = express.Router();
  const json = express.json({ limit: '2mb' });

  router.use((req, res, next) => {
    if (!enabled(req)) {
      return res.status(403).json({ error: '本机文件仅桌面端或本机回环访问可用' });
    }
    next();
  });

  router.get('/roots', (req, res) => {
    res.json(rootsInfo());
  });

  router.get('/list', async (req, res, next) => {
    try {
      const { home } = rootsInfo();
      const target = absPath(req.query.path, home);
      const st = await fsp.stat(target).catch(() => null);
      if (!st) return res.status(404).json({ error: '目录不存在' });
      if (!st.isDirectory()) return res.status(400).json({ error: '不是目录' });
      let entries;
      try { entries = await fsp.readdir(target, { withFileTypes: true }); }
      catch { return res.status(403).json({ error: '无权读取该目录' }); }
      const items = (await Promise.all(entries
        .filter((d) => !d.name.startsWith(TMP_PREFIX))
        .map(async (d) => {
          const abs = path.join(target, d.name);
          const s = await fsp.stat(abs).catch(() => null);
          if (!s) return null;
          return {
            name: d.name,
            path: abs,
            isDir: s.isDirectory(),
            size: s.isDirectory() ? null : s.size,
            mtime: s.mtime,
          };
        }))).filter(Boolean);
      const parent = path.dirname(target) === target ? null : path.dirname(target);
      res.json({ path: target, parent, home, items });
    } catch (e) { next(e); }
  });

  router.get('/preview', async (req, res, next) => {
    try {
      const { home } = rootsInfo();
      const target = absPath(req.query.path, home);
      const st = await fsp.stat(target).catch(() => null);
      if (!st) return res.status(404).end();
      if (st.isDirectory()) return res.status(405).end();
      const name = path.basename(target);
      const type = safePreviewType(mimeForName(name));
      res.setHeader('Content-Type', type);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (type !== 'application/pdf') {
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
      }
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.setHeader('Content-Length', st.size);
      fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
    } catch (e) { next(e); }
  });

  router.put('/upload', async (req, res, next) => {
    try {
      const dir = absPath(req.query.dir, os.homedir());
      const dirStat = await fsp.stat(dir).catch(() => null);
      if (!dirStat || !dirStat.isDirectory()) return res.status(400).json({ error: '目标目录不存在' });
      const name = safeName(req.query.name);
      const policy = conflict();
      let target = path.join(dir, name);
      const existing = await fsp.stat(target).catch(() => null);
      if (existing) {
        if (policy === 'skip') {
          req.resume();
          return res.status(409).json({ error: '目标已存在，已跳过', skipped: true, path: target });
        }
        if (policy === 'rename') target = path.join(dir, availableLocalName(dir, name, false));
        else if (existing.isDirectory()) {
          req.resume();
          return res.status(409).json({ error: '同名目录已存在' });
        }
      }
      const tmp = tmpPath(dir);
      try {
        await pipeline(req, fs.createWriteStream(tmp));
        await fsp.rename(tmp, target);
      } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      res.json({ ok: true, path: target, renamed: target !== path.join(dir, name) });
    } catch (e) { next(e); }
  });

  router.post('/copy', json, async (req, res, next) => {
    try {
      const policy = conflict();
      const body = req.body || {};
      if (body.direction === 'upload') {
        const local = absPath(body.localPath, '');
        const st = await fsp.stat(local).catch(() => null);
        if (!st) return res.status(404).json({ error: '本机文件不存在' });
        const session = sessions.get(String(body.toSession));
        if (!session) return res.status(401).json({ error: '远端会话已失效' });
        const name = path.basename(local);
        const wanted = joinPath(normPath(body.toDir || '/'), name);
        const target = await resolveRemote(session.client, wanted, policy);
        if (target.skipped) return res.json({ ok: true, skipped: true, path: wanted });
        if (!st.isDirectory()) {
          await session.client.put(target.path, fs.createReadStream(local), st.size);
          return res.json({ ok: true, path: target.path });
        }
        await session.client.mkdirp(target.path);
        let count = 1;
        count += await mirrorLocalToRemote(session.client, local, target.path);
        return res.json({ ok: true, path: target.path, count, mode: 'tree' });
      }
      if (body.direction === 'download') {
        const session = sessions.get(String(body.fromSession));
        if (!session) return res.status(401).json({ error: '远端会话已失效' });
        const toDir = absPath(body.toDir, os.homedir());
        const dirStat = await fsp.stat(toDir).catch(() => null);
        if (!dirStat || !dirStat.isDirectory()) return res.status(400).json({ error: '目标目录不存在' });
        const meta = await session.client.stat(body.fromPath);
        if (!meta) return res.status(404).json({ error: '源对象不存在' });
        const name = safeName(String(body.fromPath || '').split('/').pop() || 'download');
        const target = await resolveLocal(toDir, name, meta.isDir, policy);
        if (target.skipped) return res.json({ ok: true, skipped: true, path: target.path });
        const existing = target.existed ? await fsp.stat(target.path).catch(() => null) : null;
        if (existing && existing.isDirectory() !== meta.isDir) {
          await fsp.rm(target.path, { recursive: true, force: true });
        }
        if (!meta.isDir) {
          await downloadFile(session.client, body.fromPath, target.path);
          return res.json({ ok: true, path: target.path });
        }
        await fsp.mkdir(target.path, { recursive: true });
        const count = await mirrorRemoteToLocal(session.client, body.fromPath, target.path);
        return res.json({ ok: true, path: target.path, count, mode: 'tree' });
      }
      res.status(400).json({ error: '未知的复制方向' });
    } catch (e) { next(e); }
  });

  return router;
}
