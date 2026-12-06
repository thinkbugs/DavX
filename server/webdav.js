// Minimal WebDAV client: only what a file manager needs.
// Uses node http/https directly (not fetch) so we can stream bodies both ways
// without buffering whole files in memory.
import http from 'node:http';
import https from 'node:https';
import { XMLParser } from 'fast-xml-parser';

// parseTagValue:false keeps <displayname>2026</displayname> as the string "2026"
// instead of the number 2026 — a directory called "2026" is otherwise unopenable.
const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

/** Normalise a logical path: always starts with "/", no "..", no trailing "/". */
export function normPath(p) {
  if (!p) return '/';
  let s = String(p).replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return '/' + parts.join('/');
}

export function joinPath(parent, name) {
  return parent === '/' ? '/' + name : parent + '/' + name;
}

export function parentPath(p) {
  const n = normPath(p);
  if (n === '/') return null;
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
}

function encodePath(p) {
  return normPath(p).split('/').map(encodeURIComponent).join('/');
}

export class DavError extends Error {
  constructor(status, message, body) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export class DavClient {
  constructor({ baseUrl, username = '', password = '' }) {
    let u;
    try { u = new URL(baseUrl); }
    catch { throw new Error('地址格式不正确，需以 http:// 或 https:// 开头'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('仅支持 http/https 地址');
    this.origin = u.origin;
    this.basePath = normPath(decodeURIComponent(u.pathname).replace(/\/+$/, '') || '/');
    this.username = username;
    this.password = password;
    this.isHttps = u.protocol === 'https:';
    this.verifyTLS = process.env.DAVX_TLS_INSECURE !== '1';
  }

  // Servers such as Nextcloud/ownCloud/坚果云 answer hrefs with the full
  // request path (/remote.php/dav/files/me/...). Strip the mount prefix so the
  // rest of the app only ever deals with paths relative to the DAV root.
  relativePath(p) {
    if (this.basePath === '/') return p;
    if (p === this.basePath) return '/';
    if (p.startsWith(this.basePath + '/')) return p.slice(this.basePath.length);
    return p;
  }

  urlFor(p) {
    const full = normPath(joinPath(this.basePath, normPath(p).slice(1)));
    return this.origin + encodePath(full);
  }

  authHeader() {
    if (!this.username) return {};
    const token = Buffer.from(`${this.username}:${this.password}`).toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  /** Low level request with manual redirect handling. */
  request(method, p, { headers = {}, body = null, redirects = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const target = this.urlFor(p);
      const lib = this.isHttps ? https : http;
      const req = lib.request(target, {
        method,
        headers: { ...this.authHeader(), ...headers },
        timeout: 0,
        rejectUnauthorized: this.verifyTLS,
      });
      req.on('error', reject);
      req.on('response', (res) => {
        const loc = res.headers.location;
        if (loc && [301, 302, 303, 307, 308].includes(res.statusCode) && redirects < 5) {
          res.resume();
          const next = new URL(loc, target);
          const nj = new DavClient({
            baseUrl: next.origin + this.basePath + '/',
            username: this.username,
            password: this.password,
          });
          const rel = nj.relativePath(normPath(safeDecode(next.pathname)));
          return resolve(nj.request(method, rel, { headers, body, redirects: redirects + 1 }));
        }
        resolve(res);
      });
      if (body) {
        if (typeof body.pipe === 'function') {
          body.on('error', reject);
          body.pipe(req);
        } else {
          req.end(body);
        }
      } else {
        req.end();
      }
    });
  }

  async text(res) {
    const chunks = [];
    for await (const c of res) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  }

  async propfind(p, depth = '1') {
    const res = await this.request('PROPFIND', p, {
      headers: {
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(PROPFIND_BODY),
      },
      body: PROPFIND_BODY,
    });
    const body = await this.text(res);
    if (res.statusCode === 401) throw new DavError(401, '认证失败，请检查用户名/密码', body);
    if (res.statusCode === 404) throw new DavError(404, '目录不存在', body);
    if (res.statusCode === 403) throw new DavError(403, '无权访问该目录', body);
    if (res.statusCode !== 207 && res.statusCode !== 200) {
      throw new DavError(res.statusCode, `PROPFIND 失败: HTTP ${res.statusCode}`, body.slice(0, 500));
    }
    return parseMultistatus(body).map((n) => ({ ...n, path: this.relativePath(n.path) }));
  }

  async list(p) {
    const path = normPath(p);
    const nodes = await this.propfind(path, '1');
    const self = nodes.find((n) => n.path === path) || nodes[0];
    const items = nodes
      .filter((n) => n !== self)
      .map((n) => ({
        name: n.name,
        path: n.path,
        isDir: n.isDir,
        size: n.isDir ? null : n.size,
        mtime: n.mtime,
        type: n.contentType || (n.isDir ? 'inode/directory' : ''),
      }))
      .filter((i) => i.name);
    items.sort(cmpEntry);
    return {
      path,
      parent: parentPath(path),
      items,
      exists: !!self,
      quota: self?.quota ?? null,
    };
  }

  async stat(p) {
    try {
      const nodes = await this.propfind(p, '0');
      return nodes[0] || null;
    } catch (e) {
      // "does not exist" is a normal answer for a file manager, not a failure.
      if (e.status === 404 || e.status === 410) return null;
      throw e;
    }
  }

  async exists(p) {
    return (await this.stat(p)) !== null;
  }

  async quotaBase(p) {
    const node = await this.propfind(p, '0');
    return node[0]?.quota ?? null;
  }

  async mkcol(p) {
    const res = await this.request('MKCOL', p, { headers: { 'Content-Length': 0 } });
    res.resume();
    if (![201, 200, 301, 405].includes(res.statusCode)) {
      throw new DavError(res.statusCode, `创建目录失败: HTTP ${res.statusCode}`);
    }
  }

  async mkdirp(p) {
    const parts = normPath(p).split('/').filter(Boolean);
    let cur = '';
    for (const seg of parts) {
      cur += '/' + seg;
      try { await this.mkcol(cur); } catch (e) { if (e.status !== 405) throw e; }
    }
  }

  async del(p) {
    const res = await this.request('DELETE', p, { headers: { 'Content-Length': 0 } });
    res.resume();
    if (![200, 204, 404].includes(res.statusCode)) {
      throw new DavError(res.statusCode, `删除失败: HTTP ${res.statusCode}`);
    }
  }

  async move(from, to, overwrite = true) {
    const target = new URL(this.urlFor(to));
    const res = await this.request('MOVE', from, {
      headers: {
        Destination: target.toString(),
        Overwrite: overwrite ? 'T' : 'F',
        'Content-Length': 0,
      },
    });
    res.resume();
    if (![201, 204, 200].includes(res.statusCode)) {
      throw new DavError(res.statusCode, `移动失败: HTTP ${res.statusCode}`);
    }
  }

  async put(p, stream, size) {
    const headers = { 'Content-Type': 'application/octet-stream' };
    if (typeof size === 'number') headers['Content-Length'] = size;
    const res = await this.request('PUT', p, { headers, body: stream });
    res.resume();
    if (![200, 201, 204].includes(res.statusCode)) {
      throw new DavError(res.statusCode, `上传失败: HTTP ${res.statusCode}`);
    }
  }

  get(p, headers = {}) {
    return this.request('GET', p, { headers });
  }
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getcontenttype/>
    <d:quota-available-bytes/>
    <d:quota-used-bytes/>
  </d:prop>
</d:propfind>`;

export function parseMultistatus(xml) {
  let doc;
  try { doc = parser.parse(xml); } catch (e) { throw new DavError(502, '无法解析服务器返回的 XML'); }
  const ms = doc?.multistatus;
  if (!ms) return [];
  const responses = toArray(ms.response);
  return responses.map((r) => {
    const href = String(r.href ?? '');
    const decoded = safeDecode(href);
    const path = normPath(decoded.startsWith('http') ? new URL(decoded).pathname : decoded);
    const props = collectProps(r);
    const rt = props.resourcetype;
    const isDir = rt === 'collection' || (rt && typeof rt === 'object' && 'collection' in rt);
    const name = props.displayname ? String(props.displayname) : path.split('/').filter(Boolean).pop() || '/';
    const len = props.getcontentlength;
    const quotaRaw = props['quota-available-bytes'];
    return {
      href,
      path,
      name,
      isDir: !!isDir,
      size: len === undefined || len === '' ? null : Number(len),
      mtime: props.getlastmodified ? new Date(props.getlastmodified) : null,
      contentType: props.getcontenttype || '',
      quota: quotaRaw === undefined ? null : Number(quotaRaw),
    };
  });
}

function collectProps(resp) {
  const out = {};
  for (const ps of toArray(resp.propstat)) {
    const status = ps.status || '';
    if (status && !/ 200 /.test(status)) continue;
    Object.assign(out, ps.prop || {});
  }
  if (resp.prop) Object.assign(out, resp.prop);
  return out;
}

function toArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function cmpEntry(a, b) {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
}
