// Cross-platform API smoke test (Windows/Linux/macOS).
// Usage: node scripts/smoke.mjs   (needs mock + app running)
const B = process.env.DAVX_BASE || `http://127.0.0.1:${process.env.PORT || 8787}`;
const DAV = process.env.MOCK_DAV || 'http://127.0.0.1:9999/';
const AUTH = 'Basic ' + Buffer.from(`${process.env.DAVX_USER || 'davx'}:${process.env.DAVX_PASS || 'davx'}`).toString('base64');
const rawFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => rawFetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: AUTH } });
const TAG = `smoke-${Date.now().toString(36)}`;
const results = [];
let sid = '';

function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
}

async function call(path, { method = 'GET', body, session = sid, raw = false } = {}) {
  const headers = {};
  if (session) headers['x-dav-session'] = session;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(B + path, { method, headers, body: payload });
  if (raw) return res;
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, headers: res.headers, data };
}

async function connect(baseUrl = DAV, password = 'demo') {
  return call('/api/connect', { method: 'POST', session: null, body: { baseUrl, username: 'demo', password } });
}

function zipNames(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(off + 28);
    names.push(buf.subarray(off + 46, off + 46 + nameLen).toString('utf8'));
    off += 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
  }
  return names;
}

// 1. connect
const c = await connect();
sid = c.data?.session;
ok('connect returns session', c.status === 200 && !!sid, JSON.stringify(c.data));
ok('connect root listing', c.data?.root?.exists === true, JSON.stringify(c.data?.root));

// 2. auth errors
const bad = await connect(DAV, 'wrong');
ok('wrong password -> 401', bad.status === 401, `got ${bad.status}`);
const noSess = await call('/api/list?path=/', { session: '' });
ok('no session -> 401', noSess.status === 401, `got ${noSess.status}`);
const missingBase = await connect(DAV.replace(/\/$/, '/no-such-base/'));
ok('missing base path -> 404', missingBase.status === 404, `got ${missingBase.status}`);

// 3. listing + numeric displayname kept as string
const root = await call('/api/list?path=/');
const names = (root.data?.items || []).map((i) => i.name);
ok('root has docs + notes.txt', names.includes('docs') && names.includes('notes.txt'), JSON.stringify(names));
const docs = await call('/api/list?path=/docs');
const y2026 = (docs.data?.items || []).find((i) => i.name === '2026');
ok('numeric dir name stays string "2026"', y2026?.name === '2026' && y2026?.isDir === true, JSON.stringify(docs.data?.items));

// 4. traversal rejected
const trav = await call('/api/list?path=/../../etc/passwd');
ok('traversal refused', trav.status === 404, `got ${trav.status}`);

// 5. mkdir / mkdirp
const mk = await call('/api/mkdir', { method: 'POST', body: { path: '/', name: `${TAG}-dir` } });
ok('mkdir', mk.status === 200 && mk.data.ok, JSON.stringify(mk.data));
const mkp = await call('/api/mkdirp', { method: 'POST', body: { path: `/${TAG}-tree/a/b` } });
const afterMkp = await call('/api/list?path=/');
ok('mkdirp creates nested dir', mkp.status === 200 && (afterMkp.data.items || []).some((i) => i.name === `${TAG}-tree`), JSON.stringify(mkp.data));

// 6. upload UTF-8 name + round-trip
const utf8Name = `${TAG}-测试-文件.txt`;
const utf8Body = '你好 WebDAV 中文内容\n';
const put1 = await fetch(`${B}/api/upload?dir=/&name=${encodeURIComponent(utf8Name)}`, {
  method: 'PUT', headers: { 'x-dav-session': sid }, body: utf8Body,
});
ok('upload UTF-8 filename', put1.status === 200, `got ${put1.status}`);
const dl1 = await fetch(`${B}/api/download?path=${encodeURIComponent('/' + utf8Name)}`, { headers: { 'x-dav-session': sid } });
const dl1Text = await dl1.text();
ok('download round-trip content', dl1.status === 200 && dl1Text === utf8Body, `${dl1.status} ${JSON.stringify(dl1Text)}`);

// 7. 3 MB binary upload keeps size
const big = Buffer.alloc(3 * 1024 * 1024, 7);
const bigName = `${TAG}-big.bin`;
const putBig = await fetch(`${B}/api/upload?dir=/&name=${encodeURIComponent(bigName)}`, {
  method: 'PUT', headers: { 'x-dav-session': sid }, body: big,
});
const bigList = await call('/api/list?path=/');
const bigEntry = (bigList.data.items || []).find((i) => i.name === bigName);
ok('3MB upload size matches', putBig.status === 200 && bigEntry?.size === big.length, `${putBig.status} size=${bigEntry?.size}`);

// 8. folder download = zip with UTF-8 names
const zipPath = `/${TAG}-zip`;
await call('/api/mkdir', { method: 'POST', body: { path: '/', name: `${TAG}-zip` } });
await fetch(`${B}/api/upload?dir=${encodeURIComponent(zipPath)}&name=${encodeURIComponent('子目录说明.txt')}`, {
  method: 'PUT', headers: { 'x-dav-session': sid }, body: 'zip content\n',
});
const zipRes = await fetch(`${B}/api/download?path=${encodeURIComponent(zipPath)}`, { headers: { 'x-dav-session': sid } });
const zipBuf = Buffer.from(await zipRes.arrayBuffer());
const zNames = zipNames(zipBuf);
ok('folder download is a zip', zipRes.status === 200 && zipBuf.subarray(0, 2).toString() === 'PK', `status=${zipRes.status} bytes=${zipBuf.length}`);
ok('zip keeps UTF-8 entry name', Array.isArray(zNames) && zNames.includes('子目录说明.txt'), JSON.stringify(zNames));
ok('zip sends download headers', /application\/zip/.test(zipRes.headers.get('content-type') || '') && /attachment/.test(zipRes.headers.get('content-disposition') || ''), zipRes.headers.get('content-disposition'));

// 9. preview hardening
const htmlName = `${TAG}-evil.html`;
await fetch(`${B}/api/upload?dir=/&name=${encodeURIComponent(htmlName)}`, {
  method: 'PUT', headers: { 'x-dav-session': sid }, body: '<script>alert(document.cookie)</script>',
});
const pv = await fetch(`${B}/api/preview?path=${encodeURIComponent('/' + htmlName)}&session=${encodeURIComponent(sid)}`);
ok('preview never serves text/html', !/text\/html/i.test(pv.headers.get('content-type') || ''), pv.headers.get('content-type'));
ok('preview sets nosniff', pv.headers.get('x-content-type-options') === 'nosniff', pv.headers.get('x-content-type-options'));
const pvTxt = await fetch(`${B}/api/preview?path=${encodeURIComponent('/' + utf8Name)}&session=${encodeURIComponent(sid)}`);
ok('preview text readable', (await pvTxt.text()) === utf8Body, pvTxt.headers.get('content-type'));
const pngName = `${TAG}-dot.png`;
const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
await fetch(`${B}/api/upload?dir=/&name=${encodeURIComponent(pngName)}`, {
  method: 'PUT', headers: { 'x-dav-session': sid }, body: png1x1,
});
const pvPng = await fetch(`${B}/api/preview?path=${encodeURIComponent('/' + pngName)}&session=${encodeURIComponent(sid)}`);
ok('preview keeps raster images inline', pvPng.headers.get('content-type') === 'image/png' && pvPng.headers.get('content-security-policy'), pvPng.headers.get('content-type'));
await pvPng.arrayBuffer();

// 10. move
const moved = await call('/api/move', { method: 'POST', body: { from: `/${utf8Name}`, to: `/${TAG}-moved.txt` } });
const oldDl = await call(`/api/download?path=${encodeURIComponent('/' + utf8Name)}`, { raw: true });
const newDl = await call(`/api/download?path=${encodeURIComponent('/' + TAG + '-moved.txt')}`, { raw: true });
ok('move renames', moved.status === 200 && oldDl.status === 404 && newDl.status === 200, `${moved.status}/${oldDl.status}/${newDl.status}`);
await newDl.arrayBuffer();

// 11. server-side copy (file + tree)
const cp = await call('/api/copy', {
  method: 'POST',
  body: { fromSession: sid, fromPath: `/${TAG}-moved.txt`, toSession: sid, toPath: `/${TAG}-copied.txt` },
});
const cpDl = await fetch(`${B}/api/download?path=${encodeURIComponent('/' + TAG + '-copied.txt')}`, { headers: { 'x-dav-session': sid } });
ok('copy file content', cp.status === 200 && (await cpDl.text()) === utf8Body, `status=${cp.status}`);
const cpNo = await call('/api/copy', {
  method: 'POST',
  body: { fromSession: sid, fromPath: `/${TAG}-moved.txt`, toSession: sid, toPath: `/${TAG}-copied.txt`, overwrite: false },
});
ok('copy without overwrite -> 409', cpNo.status === 409, `got ${cpNo.status}`);
const cpTree = await call('/api/copy', {
  method: 'POST',
  body: { fromSession: sid, fromPath: '/docs', toSession: sid, toPath: `/${TAG}-docs-copy` },
});
const treeList = await call(`/api/list?path=/${TAG}-docs-copy/2026`);
ok('copy directory tree', cpTree.status === 200 && treeList.status === 200 && (treeList.data.items || []).some((i) => i.name === 'q1-report.md'), JSON.stringify(cpTree.data));

// 12. baseUrl with path prefix (Nextcloud/坚果云 style)
const pref = await connect(DAV.replace(/\/$/, '/docs/'));
const prefSid = pref.data?.session;
const prefList = await call('/api/list?path=/', { session: prefSid });
const prefPaths = (prefList.data?.items || []).map((i) => i.path);
ok('prefix: paths are root-relative', prefPaths.includes('/2026') && !prefPaths.some((p) => p.includes('/docs/')), JSON.stringify(prefPaths));
const prefNested = await call('/api/list?path=/2026', { session: prefSid });
const prefDl = await call('/api/download?path=/readme.txt', { session: prefSid, raw: true });
ok('prefix: navigate + download', prefNested.status === 200 && prefDl.status === 200, `${prefNested.status}/${prefDl.status}`);
await prefDl.arrayBuffer();

// 13. embedded node (this davx's own DAV) + server-to-server copy
const emb = await call('/api/connect', { method: 'POST', session: null, body: { embedded: true } });
const esid = emb.data?.session;
ok('embedded connect returns own DAV URL', emb.status === 200 && !!esid && /^http:\/\/.+\/dav\/$/.test(emb.data.webdavUrl || ''), JSON.stringify(emb.data?.webdavUrl));
const nodeUp = await fetch(`${B}/api/upload?dir=/&name=${encodeURIComponent(`${TAG}-node.txt`)}`, {
  method: 'PUT', headers: { 'x-dav-session': esid }, body: 'node-to-node\n',
});
const nodeList = await call('/api/list?path=/', { session: esid });
ok('embedded node accepts uploads', nodeUp.status === 200 && (nodeList.data.items || []).some((i) => i.name === `${TAG}-node.txt`), `${nodeUp.status}`);
const e2m = await call('/api/copy', {
  method: 'POST',
  body: { fromSession: esid, fromPath: `/${TAG}-node.txt`, toSession: sid, toPath: `/${TAG}-from-node.txt` },
});
const e2mDl = await fetch(`${B}/api/download?path=${encodeURIComponent('/' + TAG + '-from-node.txt')}`, { headers: { 'x-dav-session': sid } });
ok('embedded -> remote direct copy', e2m.status === 200 && (await e2mDl.text()) === 'node-to-node\n', `status=${e2m.status}`);
const m2e = await call('/api/copy', {
  method: 'POST',
  body: { fromSession: sid, fromPath: `/${TAG}-from-node.txt`, toSession: esid, toPath: `/${TAG}-back.txt` },
});
const m2eDl = await fetch(`${B}/api/download?path=${encodeURIComponent('/' + TAG + '-back.txt')}`, { headers: { 'x-dav-session': esid } });
ok('remote -> embedded direct copy', m2e.status === 200 && (await m2eDl.text()) === 'node-to-node\n', `status=${m2e.status}`);
await call('/api/delete', { method: 'POST', session: esid, body: { paths: [`/${TAG}-node.txt`, `/${TAG}-back.txt`] } });

// 14. delete batch
const del = await call('/api/delete', {
  method: 'POST',
  body: { paths: [`/${TAG}-dir`, `/${TAG}-tree`, `/${TAG}-zip`, `/${TAG}-moved.txt`, `/${TAG}-copied.txt`, `/${TAG}-docs-copy`, `/${TAG}-big.bin`, `/${TAG}-evil.html`, `/${TAG}-dot.png`, `/${TAG}-from-node.txt`] },
});
const finalList = await call('/api/list?path=/');
const leftovers = (finalList.data.items || []).filter((i) => i.name.startsWith(TAG));
const embFinal = await call('/api/list?path=/', { session: esid });
const embLeft = (embFinal.data.items || []).filter((i) => i.name.startsWith(TAG));
ok('delete batch', del.status === 200 && del.data.done.length === 10, JSON.stringify(del.data));
ok('no test leftovers', leftovers.length === 0 && embLeft.length === 0, JSON.stringify([...leftovers, ...embLeft].map((i) => i.name)));

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
