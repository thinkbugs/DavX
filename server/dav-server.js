// Embedded WebDAV server (class 1/2) rooted at a local directory.
// It makes every davx node a first-class WebDAV peer: another davx, Explorer,
// Finder or any DAV client can mount it, while the browser UI is just a client.
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const MIME = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

const DAV_METHODS = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK';
const MAX_BODY = 1024 * 1024;
const MAX_INF = 20000;

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function encodeHref(virtual) {
  return virtual.split('/').map(encodeURIComponent).join('/');
}

function normVirtual(p) {
  let s = String(p || '/').replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  s = path.posix.normalize(s);
  return s === '/' ? '/' : s.replace(/\/+$/, '');
}

function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function checkBasic(req, username, password) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  return i > 0 && safeEq(decoded.slice(0, i), username) && safeEq(decoded.slice(i + 1), password);
}

export function basicAuth(username, password) {
  return (req, res, next) => {
    if (checkBasic(req, username, password)) return next();
    res.setHeader('WWW-Authenticate', 'Basic realm="davx", charset="UTF-8"');
    res.status(401).end();
  };
}

async function readBody(req, limit = MAX_BODY) {
  let total = 0;
  const chunks = [];
  for await (const c of req) {
    total += c.length;
    if (total > limit) {
      const e = new Error('请求体过大');
      e.status = 413;
      throw e;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function mimeFor(abs) {
  return MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
}

export function createDavRouter({ root, username = 'davx', password = 'davx', auth = true }) {
  const ROOT = path.resolve(root);
  fs.mkdirSync(ROOT, { recursive: true });
  const REAL_ROOT = fs.realpathSync(ROOT);
  const cmp = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const REAL_ROOT_CMP = cmp(REAL_ROOT);
  const locks = new Map();
  const router = express.Router();

  if (auth) router.use(basicAuth(username, password));
  router.use((req, res, next) => {
    res.setHeader('DAV', '1, 2');
    next();
  });

  const virtualOf = (req) => {
    let p = String(req.url || '/').split('?')[0];
    try { p = decodeURIComponent(p); } catch { return null; }
    return normVirtual(p);
  };

  const absOf = (virtual) => {
    const abs = path.resolve(ROOT, '.' + virtual);
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
    return abs;
  };

  const insideReal = async (abs) => {
    try {
      const real = cmp(await fsp.realpath(abs));
      return real === REAL_ROOT_CMP || real.startsWith(REAL_ROOT_CMP + path.sep);
    } catch { return false; }
  };

  const destinationOf = (req) => {
    const dest = req.headers.destination;
    if (!dest) return null;
    let u;
    try { u = new URL(dest, `${req.protocol}://${req.headers.host || 'localhost'}`); } catch { return null; }
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { return null; }
    const base = req.baseUrl || '';
    if (base && (p === base || p.startsWith(base + '/'))) p = p.slice(base.length) || '/';
    return normVirtual(p);
  };

  const hrefOf = (req, virtual, isDir) => {
    const base = req.baseUrl || '';
    const enc = encodeHref(virtual);
    const suffix = isDir && virtual !== '/' ? '/' : '';
    return base + (enc === '/' ? '/' : enc) + suffix;
  };

  async function statSafe(abs) {
    try {
      const st = await fsp.stat(abs);
      return st;
    } catch { return null; }
  }

  async function entryXml(req, virtual, st) {
    const isDir = st.isDirectory();
    const href = hrefOf(req, virtual, isDir);
    const name = virtual === '/' ? (path.basename(ROOT) || 'davx') : path.posix.basename(virtual);
    const etag = `"${Math.floor(st.mtimeMs).toString(16)}-${st.size.toString(16)}"`;
    const meta = isDir
      ? ''
      : `<D:getcontentlength>${st.size}</D:getcontentlength><D:getcontenttype>${xmlEscape(mimeFor(absOf(virtual) || ROOT))}</D:getcontenttype>`;
    return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>`
      + `<D:displayname>${xmlEscape(name)}</D:displayname>`
      + `<D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>`
      + meta
      + `<D:getlastmodified>${st.mtime.toUTCString()}</D:getlastmodified>`
      + `<D:creationdate>${st.birthtime.toISOString()}</D:creationdate>`
      + `<D:getetag>${xmlEscape(etag)}</D:getetag>`
      + '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>'
      + `<D:lockdiscovery>${locks.has(virtual) ? '' : ''}</D:lockdiscovery>`
      + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  }

  async function collectInf(abs, virtual, out, state) {
    if (state.count >= MAX_INF || state.depth > 64) return;
    const names = await fsp.readdir(abs);
    for (const name of names) {
      if (state.count >= MAX_INF) return;
      if (name.startsWith('.davx-tmp-')) continue;
      const childAbs = path.join(abs, name);
      const childVirtual = (virtual === '/' ? '' : virtual) + '/' + name;
      const st = await statSafe(childAbs);
      if (!st) continue;
      if (!(await insideReal(childAbs))) continue;
      state.count++;
      out.push([childVirtual, st]);
      if (st.isDirectory()) {
        state.depth++;
        await collectInf(childAbs, childVirtual, out, state);
        state.depth--;
      }
    }
  }

  async function sendXml(res, status, xml) {
    res.status(status);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(xml));
    res.end(xml);
  }

  async function doPropfind(req, res) {
    req.resume();
    const virtual = virtualOf(req);
    const abs = virtual && absOf(virtual);
    if (!virtual || !abs) return res.status(400).end();
    const st = await statSafe(abs);
    if (!st || !(await insideReal(abs))) return res.status(404).end();

    const depth = String(req.headers.depth || '1').toLowerCase();
    const entries = [[virtual, st]];
    if (st.isDirectory() && depth !== '0') {
      if (depth === 'infinity') {
        await collectInf(abs, virtual, entries, { count: 0, depth: 0 });
      } else {
        for (const name of await fsp.readdir(abs)) {
          if (name.startsWith('.davx-tmp-')) continue;
          const childAbs = path.join(abs, name);
          const childVirtual = (virtual === '/' ? '' : virtual) + '/' + name;
          const cst = await statSafe(childAbs);
          if (!cst) continue;
          if (!(await insideReal(childAbs))) continue;
          entries.push([childVirtual, cst]);
        }
      }
    }
    const xml = '<?xml version="1.0" encoding="utf-8"?>'
      + '<D:multistatus xmlns:D="DAV:">'
      + (await Promise.all(entries.map(([v, s]) => entryXml(req, v, s)))).join('')
      + '</D:multistatus>';
    await sendXml(res, 207, xml);
  }

  async function doProppatch(req, res) {
    const virtual = virtualOf(req);
    const abs = virtual && absOf(virtual);
    if (!virtual || !abs) return res.status(400).end();
    if (!(await statSafe(abs))) return res.status(404).end();
    let body = '';
    try { body = await readBody(req); } catch { /* ignore */ }
    const skip = new Set(['propertyupdate', 'set', 'remove', 'prop']);
    const names = [...new Set([...body.matchAll(/<([A-Za-z0-9]+:)?([A-Za-z0-9_-]+)[\s/>]/g)].map((m) => m[2]))]
      .filter((n) => !skip.has(n));
    const props = names.map((n) => `<D:${n}/>`).join('');
    const xml = '<?xml version="1.0" encoding="utf-8"?>'
      + '<D:multistatus xmlns:D="DAV:">'
      + `<D:response><D:href>${xmlEscape(hrefOf(req, virtual, false))}</D:href>`
      + `<D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`
      + '</D:response></D:multistatus>';
    await sendXml(res, 207, xml);
  }

  async function doGet(req, res) {
    const virtual = virtualOf(req);
    const abs = virtual && absOf(virtual);
    if (!virtual || !abs) return res.status(400).end();
    const st = await statSafe(abs);
    if (!st || !(await insideReal(abs))) return res.status(404).end();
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
    res.setHeader('Content-Type', mimeFor(abs));
    res.setHeader('Content-Length', Math.max(0, end - start + 1));
    res.setHeader('Last-Modified', st.mtime.toUTCString());
    res.setHeader('ETag', `"${Math.floor(st.mtimeMs).toString(16)}-${size.toString(16)}"`);
    res.setHeader('Accept-Ranges', 'bytes');
    if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    if (req.method === 'HEAD' || size === 0) return res.end();
    const stream = fs.createReadStream(abs, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  async function doPut(req, res) {
    const virtual = virtualOf(req);
    const abs = virtual && absOf(virtual);
    if (!virtual || !abs || virtual === '/') { req.resume(); return res.status(405).end(); }

    const existed = !!(await statSafe(abs));
    const parent = path.dirname(abs);
    const pst = await statSafe(parent);
    if (!pst || !pst.isDirectory() || !(await insideReal(parent))) { req.resume(); return res.status(409).end(); }
    if (existed) {
      const st = await statSafe(abs);
      if (st && st.isDirectory()) { req.resume(); return res.status(405).end(); }
      if (!(await insideReal(abs))) { req.resume(); return res.status(403).end(); }
    }
    if (req.headers['if-none-match'] === '*' && existed) { req.resume(); return res.status(412).end(); }

    const tmp = path.join(parent, `.davx-tmp-${crypto.randomUUID()}`);
    const ws = fs.createWriteStream(tmp);
    let failed = false;
    const cleanup = () => fsp.rm(tmp, { force: true }).catch(() => {});
    ws.on('error', async () => {
      failed = true;
      await cleanup();
      if (!res.headersSent) res.status(500).end();
    });
    await new Promise((resolve) => {
      req.on('aborted', async () => { failed = true; ws.destroy(); await cleanup(); resolve(); });
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('close', resolve);
    });
    if (failed) return;
    try {
      await fsp.rename(tmp, abs);
    } catch {
      await cleanup();
      return res.status(500).end();
    }
    res.status(existed ? 204 : 201).end();
  }

  async function doMkcol(req, res) {
    const virtual = virtualOf(req);
    const abs = virtual && absOf(virtual);
    if (!virtual || !abs || virtual === '/') { req.resume(); return res.status(405).end(); }
    if (await statSafe(abs)) { req.resume(); return res.status(405).end(); }
    const parent = path.dirname(abs);
    const pst = await statSafe(parent);
    if (!pst || !pst.isDirectory()) { req.resume(); return res.status(409).end(); }
    req.resume();
    try {
      await fsp.mkdir(abs);
      res.status(201).end();
    } catch {
      res.status(409).end();
    }
  }

  async function doDelete(req, res) {
    req.resume();
    const virtual = virtualOf(req);
    const abs = virtual && absOf(virtual);
    if (!virtual || !abs || virtual === '/') return res.status(403).end();
    if (!(await statSafe(abs))) return res.status(404).end();
    if (!(await insideReal(abs))) return res.status(403).end();
    try {
      await fsp.rm(abs, { recursive: true, force: true });
      locks.delete(virtual);
      res.status(204).end();
    } catch {
      res.status(500).end();
    }
  }

  async function doCopyMove(req, res, move) {
    req.resume();
    const srcVirtual = virtualOf(req);
    const srcAbs = srcVirtual && absOf(srcVirtual);
    const dstVirtual = destinationOf(req);
    const dstAbs = dstVirtual && absOf(dstVirtual);
    if (!srcVirtual || !srcAbs || !dstVirtual || !dstAbs) return res.status(400).end();
    if (srcVirtual === '/' || dstVirtual === '/') return res.status(403).end();
    if (srcVirtual === dstVirtual) return res.status(409).end();
    const srcSt = await statSafe(srcAbs);
    if (!srcSt || !(await insideReal(srcAbs))) return res.status(404).end();
    if (srcSt.isDirectory() && dstVirtual.startsWith(srcVirtual + '/')) return res.status(409).end();

    const dstParent = path.dirname(dstAbs);
    const pst = await statSafe(dstParent);
    if (!pst || !pst.isDirectory()) return res.status(409).end();
    if (!(await insideReal(dstParent))) return res.status(403).end();

    const dstSt = await statSafe(dstAbs);
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    if (dstSt && !overwrite) return res.status(412).end();

    try {
      if (dstSt) await fsp.rm(dstAbs, { recursive: true, force: true });
      if (move) {
        await fsp.rename(srcAbs, dstAbs);
      } else if (srcSt.isDirectory()) {
        if (String(req.headers.depth || 'infinity').toLowerCase() === '0') await fsp.mkdir(dstAbs);
        else await fsp.cp(srcAbs, dstAbs, { recursive: true, force: true });
      } else {
        await fsp.copyFile(srcAbs, dstAbs);
      }
      res.status(dstSt ? 204 : 201).end();
    } catch {
      res.status(500).end();
    }
  }

  async function doLock(req, res) {
    const virtual = virtualOf(req);
    if (!virtual) return res.status(400).end();
    let body = '';
    try { body = await readBody(req); } catch { /* ignore */ }
    const token = `opaquelocktoken:${crypto.randomUUID()}`;
    locks.set(virtual, { token, at: Date.now() });
    const st = await statSafe(absOf(virtual) || ROOT);
    const href = xmlEscape(hrefOf(req, virtual, !!(st && st.isDirectory())));
    const xml = '<?xml version="1.0" encoding="utf-8"?>'
      + '<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>'
      + '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>'
      + '<D:depth>infinity</D:depth><D:timeout>Second-3600</D:timeout>'
      + `<D:locktoken><D:href>${token}</D:href></D:locktoken>`
      + `<D:lockroot><D:href>${href}</D:href></D:lockroot>`
      + '</D:activelock></D:lockdiscovery></D:prop>';
    res.setHeader('Lock-Token', `<${token}>`);
    await sendXml(res, 200, xml);
    if (body.length > 1024 * 1024) res.destroy();
  }

  router.use(async (req, res) => {
    try {
      switch (req.method) {
        case 'OPTIONS':
          res.setHeader('Allow', DAV_METHODS);
          res.setHeader('Public', DAV_METHODS);
          res.setHeader('DAV', '1, 2');
          res.setHeader('MS-Author-Via', 'DAV');
          return res.status(200).end();
        case 'PROPFIND':
          return await doPropfind(req, res);
        case 'PROPPATCH':
          return await doProppatch(req, res);
        case 'GET':
        case 'HEAD':
          return await doGet(req, res);
        case 'PUT':
          return await doPut(req, res);
        case 'MKCOL':
          return await doMkcol(req, res);
        case 'DELETE':
          return await doDelete(req, res);
        case 'COPY':
          return await doCopyMove(req, res, false);
        case 'MOVE':
          return await doCopyMove(req, res, true);
        case 'LOCK':
          return await doLock(req, res);
        case 'UNLOCK':
          locks.delete(virtualOf(req));
          req.resume();
          return res.status(204).end();
        default:
          req.resume();
          res.setHeader('Allow', DAV_METHODS);
          return res.status(405).end();
      }
    } catch (e) {
      if (res.headersSent) return res.destroy();
      res.status(e.status || 500).end();
    }
  });

  return router;
}
