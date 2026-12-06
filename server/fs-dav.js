// Opt-in WebDAV view of the whole machine (drives on Windows) for peer nodes.
// Mounted at /files behind the node credentials + security.allowRemoteFiles.
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { normPath, parentPath } from './webdav.js';
import { mimeForName } from './mime.js';

const TMP_PREFIX = '.davx-tmp-';
const MAX_ENTRIES = 20000;
const MAX_DEPTH = 32;
const WINDOWS = process.platform === 'win32';

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function encodeHref(v) {
  return v.split('/').map(encodeURIComponent).join('/');
}

async function statSafe(p) {
  try { return await fsp.stat(p); } catch { return null; }
}

const driveList = () => {
  const out = [];
  if (!WINDOWS) return out;
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c);
    const abs = `${letter}:\\`;
    try {
      if (fs.statSync(abs).isDirectory()) out.push({ letter, abs });
    } catch { /* not present */ }
  }
  return out;
};

const rootStat = () => ({
  isDirectory: () => true,
  isFile: () => false,
  size: 0,
  mtime: new Date(),
  birthtime: new Date(0),
});

export function createFsDavRouter() {
  const router = express.Router();

  const virtualOf = (req) => {
    let p = String(req.url || '/').split('?')[0];
    try { p = decodeURIComponent(p); } catch { return null; }
    return normPath(p);
  };

  const isOwner = (req) => !req.user || req.user.kind === 'owner';

  const resolveVirtual = (v, req) => {
    if (!isOwner(req)) {
      if (v === '/') return { root: true, memberRoot: true };
      const m = /^\/([^/]+)(?:\/(.*))?$/.exec(v);
      if (!m) return null;
      const share = (req.user.roots || []).find((s) => s.name === m[1]);
      if (!share) return null;
      const base = path.resolve(share.path);
      const abs = path.resolve(base, m[2] || '');
      const rel = path.relative(base, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
      return { abs, share, shareRoot: !m[2] };
    }
    if (v === '/') {
      return WINDOWS ? { root: true } : { abs: path.parse(process.cwd()).root, posixRoot: true };
    }
    if (!WINDOWS) return { abs: path.posix.normalize(v) };
    const m = /^\/([A-Za-z]):(?:\/(.*))?$/.exec(v);
    if (!m) return null;
    const letter = m[1].toUpperCase();
    const base = `${letter}:\\`;
    try { if (!fs.statSync(base).isDirectory()) return null; } catch { return null; }
    return { abs: path.win32.resolve(base, m[2] || ''), drive: `${letter}:`, driveRoot: !m[2] };
  };

  async function allowedAbs(req, abs, share) {
    if (isOwner(req)) return true;
    if (!share) return false;
    let base;
    try { base = await fsp.realpath(share.path); } catch { return false; }
    let real = null;
    try { real = await fsp.realpath(abs); } catch { real = null; }
    const check = real || (await fsp.realpath(path.dirname(abs)).catch(() => null));
    if (!check) return false;
    const rel = path.relative(base, check);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function readOnlyDenied(req, res) {
    if (req.user?.kind === 'member' && req.user.readOnly) {
      res.status(403).end();
      return true;
    }
    return false;
  }

  const childVirtual = (v, name) => (v === '/' ? `/${name}` : `${v}/${name}`);

  const hrefOf = (req, v, isDir) => {
    const base = req.baseUrl || '';
    const enc = v === '/' ? '/' : encodeHref(v);
    return base + enc + (isDir && v !== '/' ? '/' : '');
  };

  async function entryXml(req, v, st, displayName) {
    const isDir = st.isDirectory();
    const href = hrefOf(req, v, isDir);
    const name = displayName != null ? displayName : (v === '/' ? '本机' : path.basename(v));
    const etag = `"${Math.floor(Number(st.mtimeMs) || 0).toString(16)}-${Number(st.size) || 0}"`;
    const type = mimeForName(name);
    const meta = isDir ? '' : `<D:getcontentlength>${st.size}</D:getcontentlength><D:getcontenttype>${xmlEscape(type)}</D:getcontenttype>`;
    return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>`
      + `<D:displayname>${xmlEscape(name)}</D:displayname>`
      + `<D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>`
      + meta
      + `<D:getlastmodified>${new Date(st.mtime || 0).toUTCString()}</D:getlastmodified>`
      + `<D:creationdate>${new Date(st.birthtime || st.mtime || 0).toISOString()}</D:creationdate>`
      + `<D:getetag>${xmlEscape(etag)}</D:getetag>`
      + '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>'
      + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  }

  async function collectInf(v, abs, out, state, allow = null) {
    if (state.count >= MAX_ENTRIES || state.depth > MAX_DEPTH) return;
    let names;
    try { names = await fsp.readdir(abs); } catch { return; }
    for (const name of names) {
      if (state.count >= MAX_ENTRIES) return;
      if (name.startsWith(TMP_PREFIX)) continue;
      const childAbs = path.join(abs, name);
      if (allow && !(await allow(childAbs))) continue;
      const st = await statSafe(childAbs);
      if (!st) continue;
      state.count++;
      const cv = childVirtual(v, name);
      out.push([cv, st]);
      if (st.isDirectory()) {
        state.depth++;
        await collectInf(cv, childAbs, out, state, allow);
        state.depth--;
      }
    }
  }

  const sendXml = async (res, status, xml) => {
    res.status(status);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(xml));
    res.end(xml);
  };

  async function doPropfind(req, res) {
    req.resume();
    const v = virtualOf(req);
    const r = v && resolveVirtual(v, req);
    if (!v || !r) return res.status(404).end();
    const depth = String(req.headers.depth || '1').toLowerCase();
    const entries = [];

    if (r.root) {
      entries.push(['/', rootStat()]);
      if (depth !== '0') {
        if (isOwner(req)) {
          for (const d of driveList()) {
            const st = await statSafe(d.abs);
            if (st) entries.push([`/${d.letter}:`, st]);
          }
        } else {
          for (const share of req.user.roots || []) {
            const st = await statSafe(share.path);
            if (st && st.isDirectory()) entries.push([`/${share.name}`, st]);
          }
        }
      }
    } else {
      const st = await statSafe(r.abs);
      if (!st) return res.status(404).end();
      if (r.share && !(await allowedAbs(req, r.abs, r.share))) return res.status(404).end();
      entries.push([v, st]);
      if (st.isDirectory() && depth !== '0') {
        if (depth === 'infinity') {
          const allow = r.share ? (abs) => allowedAbs(req, abs, r.share) : null;
          await collectInf(v, r.abs, entries, { count: 0, depth: 0 }, allow);
        } else {
          let names;
          try { names = await fsp.readdir(r.abs); } catch { return res.status(403).end(); }
          for (const name of names) {
            if (name.startsWith(TMP_PREFIX)) continue;
            const abs = path.join(r.abs, name);
            if (r.share && !(await allowedAbs(req, abs, r.share))) continue;
            const cst = await statSafe(abs);
            if (!cst) continue;
            entries.push([childVirtual(v, name), cst]);
          }
        }
      }
    }

    const xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'
      + (await Promise.all(entries.map(([ev, st]) => entryXml(req, ev, st)))).join('')
      + '</D:multistatus>';
    await sendXml(res, 207, xml);
  }

  async function doProppatch(req, res) {
    req.resume();
    const v = virtualOf(req);
    const r = v && resolveVirtual(v, req);
    if (!v || !r) return res.status(404).end();
    const xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'
      + `<D:response><D:href>${xmlEscape(hrefOf(req, v, true))}</D:href>`
      + '<D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>';
    await sendXml(res, 207, xml);
  }

  async function doGet(req, res) {
    const v = virtualOf(req);
    const r = v && resolveVirtual(v, req);
    if (!v || !r || r.root) return res.status(405).end();
    const st = await statSafe(r.abs);
    if (!st) return res.status(404).end();
    if (r.share && !(await allowedAbs(req, r.abs, r.share))) return res.status(404).end();
    if (st.isDirectory()) return res.status(405).end();
    const size = st.size;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          end = m[2] ? Number(m[2]) : size - 1;
        } else {
          start = Math.max(0, size - Number(m[2]));
        }
        if (start > end || start >= size) {
          res.status(416).setHeader('Content-Range', `bytes */${size}`);
          return res.end();
        }
        status = 206;
      }
    }
    res.status(status);
    res.setHeader('Content-Type', mimeForName(v));
    res.setHeader('Content-Length', Math.max(0, end - start + 1));
    res.setHeader('Last-Modified', st.mtime.toUTCString());
    res.setHeader('Accept-Ranges', 'bytes');
    if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    if (req.method === 'HEAD' || size === 0) return res.end();
    fs.createReadStream(r.abs, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  async function doPut(req, res) {
    if (readOnlyDenied(req, res)) { req.resume(); return; }
    const v = virtualOf(req);
    const r = v && resolveVirtual(v, req);
    if (!v || !r || v === '/' || r.root || r.driveRoot || r.shareRoot) { req.resume(); return res.status(405).end(); }
    const existed = !!(await statSafe(r.abs));
    const parent = path.dirname(r.abs);
    const pst = await statSafe(parent);
    if (!pst || !pst.isDirectory()) { req.resume(); return res.status(409).end(); }
    if (r.share && !(await allowedAbs(req, parent, r.share))) { req.resume(); return res.status(403).end(); }
    if (existed && r.share && !(await allowedAbs(req, r.abs, r.share))) { req.resume(); return res.status(403).end(); }
    if (existed) {
      const st = await statSafe(r.abs);
      if (st && st.isDirectory()) { req.resume(); return res.status(405).end(); }
    }
    if (req.headers['if-none-match'] === '*' && existed) { req.resume(); return res.status(412).end(); }
    const tmp = path.join(parent, `${TMP_PREFIX}${crypto.randomUUID()}`);
    let failed = false;
    const ws = fs.createWriteStream(tmp);
    await new Promise((resolve) => {
      const cleanup = () => fsp.rm(tmp, { force: true }).catch(() => {});
      ws.on('error', () => { failed = true; cleanup(); resolve(); });
      req.on('aborted', () => { failed = true; ws.destroy(); cleanup(); resolve(); });
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('close', resolve);
    });
    if (failed) { if (!res.headersSent) res.status(500).end(); return; }
    try { await fsp.rename(tmp, r.abs); }
    catch { await fsp.rm(tmp, { force: true }).catch(() => {}); return res.status(500).end(); }
    res.status(existed ? 204 : 201).end();
  }

  async function doMkcol(req, res) {
    req.resume();
    if (readOnlyDenied(req, res)) return;
    const v = virtualOf(req);
    const r = v && resolveVirtual(v, req);
    if (!v || !r || v === '/' || r.root || r.driveRoot || r.shareRoot) return res.status(405).end();
    if (await statSafe(r.abs)) return res.status(405).end();
    const parent = path.dirname(r.abs);
    const pst = await statSafe(parent);
    if (!pst || !pst.isDirectory()) return res.status(409).end();
    if (r.share && !(await allowedAbs(req, parent, r.share))) return res.status(403).end();
    try { await fsp.mkdir(r.abs); res.status(201).end(); }
    catch { res.status(409).end(); }
  }

  async function doDelete(req, res) {
    req.resume();
    if (readOnlyDenied(req, res)) return;
    const v = virtualOf(req);
    const r = v && resolveVirtual(v, req);
    if (!v || !r || v === '/' || r.root || r.driveRoot || r.shareRoot) return res.status(403).end();
    const st = await statSafe(r.abs);
    if (!st) return res.status(404).end();
    if (r.share && !(await allowedAbs(req, r.abs, r.share))) return res.status(403).end();
    try { await fsp.rm(r.abs, { recursive: true, force: true }); res.status(204).end(); }
    catch { res.status(500).end(); }
  }

  async function doCopyMove(req, res, move) {
    req.resume();
    if (readOnlyDenied(req, res)) return;
    const sv = virtualOf(req);
    const sr = sv && resolveVirtual(sv, req);
    const dest = req.headers.destination;
    if (!dest) return res.status(400).end();
    let dv = null;
    try {
      const u = new URL(dest, `${req.protocol}://${req.headers.host || 'localhost'}`);
      dv = normPath(decodeURIComponent(u.pathname));
      const base = req.baseUrl || '';
      if (base && (dv === base || dv.startsWith(base + '/'))) dv = dv.slice(base.length) || '/';
    } catch { return res.status(400).end(); }
    const dr = dv && resolveVirtual(dv, req);
    if (!sv || !sr || !dv || !dr || sv === '/' || dv === '/' || sr.root || dr.root || sr.driveRoot || dr.driveRoot || sr.shareRoot || dr.shareRoot) return res.status(403).end();
    if (sv === dv) return res.status(409).end();
    const sst = await statSafe(sr.abs);
    if (!sst) return res.status(404).end();
    if (sr.share && !(await allowedAbs(req, sr.abs, sr.share))) return res.status(403).end();
    if (dr.share && !(await allowedAbs(req, path.dirname(dr.abs), dr.share))) return res.status(403).end();
    if (sst.isDirectory() && dv.startsWith(sv + '/')) return res.status(409).end();
    const parent = path.dirname(dr.abs);
    const pst = await statSafe(parent);
    if (!pst || !pst.isDirectory()) return res.status(409).end();
    const dst = await statSafe(dr.abs);
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    if (dst && !overwrite) return res.status(412).end();
    try {
      if (dst) await fsp.rm(dr.abs, { recursive: true, force: true });
      if (move) await fsp.rename(sr.abs, dr.abs);
      else if (sst.isDirectory()) {
        if (String(req.headers.depth || 'infinity').toLowerCase() === '0') await fsp.mkdir(dr.abs);
        else await fsp.cp(sr.abs, dr.abs, { recursive: true, force: true });
      } else await fsp.copyFile(sr.abs, dr.abs);
      res.status(dst ? 204 : 201).end();
    } catch { res.status(500).end(); }
  }

  async function doLock(req, res) {
    req.resume();
    const token = `opaquelocktoken:${crypto.randomUUID()}`;
    const v = virtualOf(req) || '/';
    const xml = '<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
      + '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>'
      + '<D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout>'
      + `<D:locktoken><D:href>${token}</D:href></D:locktoken>`
      + `<D:lockroot><D:href>${xmlEscape(hrefOf(req, v, true))}</D:href></D:lockroot>`
      + '</D:activelock></D:lockdiscovery></D:prop>';
    res.setHeader('Lock-Token', `<${token}>`);
    await sendXml(res, 200, xml);
  }

  router.use((req, res, next) => {
    res.setHeader('X-Davx-Files', '1');
    next();
  });

  router.use(async (req, res) => {
    try {
      switch (req.method) {
        case 'OPTIONS':
          res.setHeader('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK');
          res.setHeader('DAV', '1, 2');
          res.setHeader('MS-Author-Via', 'DAV');
          return res.status(200).end();
        case 'PROPFIND': return await doPropfind(req, res);
        case 'PROPPATCH': return await doProppatch(req, res);
        case 'GET':
        case 'HEAD': return await doGet(req, res);
        case 'PUT': return await doPut(req, res);
        case 'MKCOL': return await doMkcol(req, res);
        case 'DELETE': return await doDelete(req, res);
        case 'COPY': return await doCopyMove(req, res, false);
        case 'MOVE': return await doCopyMove(req, res, true);
        case 'LOCK': return await doLock(req, res);
        case 'UNLOCK':
          req.resume();
          return res.status(204).end();
        default:
          req.resume();
          res.setHeader('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK');
          return res.status(405).end();
      }
    } catch (e) {
      if (res.headersSent) return res.destroy();
      res.status(e.status || 500).end();
    }
  });

  return router;
}
