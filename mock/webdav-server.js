// Tiny WebDAV server used only to develop/test the app locally.
// Not hardened — do not expose it.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.env.MOCK_ROOT || path.resolve('.mock-root');
const PORT = Number(process.env.MOCK_PORT || 9999);
const USER = process.env.MOCK_USER || 'demo';
const PASS = process.env.MOCK_PASS || 'demo';

await fsp.mkdir(path.join(ROOT, 'docs'), { recursive: true });
await fsp.mkdir(path.join(ROOT, 'docs', '2026'), { recursive: true });
for (const [p, body] of [
  ['docs/readme.txt', 'hello webdav\n'],
  ['docs/2026/q1-report.md', '# Q1\n\nrevenue up.\n'],
  ['notes.txt', 'scratch notes\n'],
]) {
  const abs = path.join(ROOT, p);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  if (!fs.existsSync(abs)) await fsp.writeFile(abs, body);
}

function safe(p) {
  const rel = decodeURIComponent(p).replace(/\/+$/, '');
  const abs = path.resolve(ROOT, '.' + rel);
  if (!abs.startsWith(ROOT)) return null;
  return abs;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function entryXml(href, st, name) {
  const isDir = st.isDirectory();
  return `  <d:response>
    <d:href>${esc(href)}</d:href>
    <d:propstat><d:prop>
      <d:displayname>${esc(name)}</d:displayname>
      ${isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:resourcetype/><d:getcontentlength>${st.size}</d:getcontentlength><d:getcontenttype>${guessType(name)}</d:getcontenttype>`}
      <d:getlastmodified>${st.mtime.toUTCString()}</d:getlastmodified>
    </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>`;
}

function guessType(n) {
  const e = path.extname(n).toLowerCase();
  return { '.txt': 'text/plain', '.md': 'text/markdown', '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf' }[e] || 'application/octet-stream';
}

const authOk = (req) => {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  return u === USER && p === PASS;
};

const server = http.createServer(async (req, res) => {
  if (!authOk(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="mock"' });
    return res.end();
  }
  const abs = safe(new URL(req.url, 'http://x').pathname);
  if (!abs) { res.writeHead(403); return res.end(); }
  const href = new URL(req.url, 'http://x').pathname;

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(200, {
        DAV: '1,2',
        Allow: 'OPTIONS,GET,HEAD,PUT,DELETE,PROPFIND,MKCOL,MOVE,COPY',
        'MS-Author-Via': 'DAV',
      });
      return res.end();
    }
    if (req.method === 'PROPFIND') {
      const st = await fsp.stat(abs);
      const depth = req.headers.depth ?? '1';
      let out = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">\n`;
      out += entryXml(href.endsWith('/') ? href : href + (st.isDirectory() ? '/' : ''), st, path.basename(abs) || '/') + '\n';
      if (st.isDirectory() && depth !== '0') {
        for (const name of await fsp.readdir(abs)) {
          const cst = await fsp.stat(path.join(abs, name));
          const childHref = (href.endsWith('/') ? href : href + '/') + encodeURIComponent(name);
          out += entryXml(childHref, cst, name) + '\n';
        }
      }
      out += '</d:multistatus>';
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(out);
    }
    if (req.method === 'MKCOL') {
      try { await fsp.mkdir(abs); res.writeHead(201); } catch (e) {
        res.writeHead(e.code === 'EEXIST' ? 405 : 409);
      }
      return res.end();
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const st = await fsp.stat(abs);
      if (st.isDirectory()) { res.writeHead(405); return res.end(); }
      res.writeHead(200, { 'Content-Type': guessType(abs), 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(abs).pipe(res);
    }
    if (req.method === 'PUT') {
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const existed = fs.existsSync(abs);
      await new Promise((ok, bad) => {
        const ws = fs.createWriteStream(abs);
        req.pipe(ws);
        ws.on('finish', ok);
        ws.on('error', bad);
      });
      res.writeHead(existed ? 204 : 201);
      return res.end();
    }
    if (req.method === 'DELETE') {
      await fsp.rm(abs, { recursive: true, force: true });
      res.writeHead(204); return res.end();
    }
    if (req.method === 'MOVE' || req.method === 'COPY') {
      const dest = safe(new URL(req.headers.destination, 'http://x').pathname);
      if (!dest) { res.writeHead(400); return res.end(); }
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      if (req.method === 'MOVE') await fsp.rename(abs, dest);
      else await fsp.cp(abs, dest, { recursive: true });
      res.writeHead(201); return res.end();
    }
    res.writeHead(405); res.end();
  } catch (e) {
    res.writeHead(e.code === 'ENOENT' ? 404 : 500); res.end();
  }
});

server.listen(PORT, () => console.log(`mock webdav on http://127.0.0.1:${PORT}  (${USER}/${PASS}) root=${ROOT}`));
