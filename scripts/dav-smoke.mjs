// Direct WebDAV protocol tests against the embedded davx DAV server.
// Usage: node scripts/dav-smoke.mjs   (app must be running)
import http from 'node:http';

const BASE = (process.env.DAVX_BASE || `http://127.0.0.1:${process.env.PORT || 8787}`).replace(/\/?$/, '/');
const DAV = BASE + 'dav/';
const USER = process.env.DAVX_USER || 'davx';
const PASS = process.env.DAVX_PASS || 'davx';
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
const TAG = `davsmoke-${Date.now().toString(36)}`;
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
};

async function req(path, { method = 'GET', headers = {}, body, auth = true } = {}) {
  const h = { ...headers };
  if (auth) h.Authorization = AUTH;
  const res = await fetch(DAV + path, { method, headers: h, body });
  return res;
}

// 1. OPTIONS advertises class 1/2
const opt = await req('', { method: 'OPTIONS' });
const allow = opt.headers.get('allow') || '';
const davHdr = opt.headers.get('dav') || '';
ok('OPTIONS 200 + DAV header', opt.status === 200 && /1/.test(davHdr) && /2/.test(davHdr), `${opt.status} ${davHdr}`);
ok('OPTIONS advertises write methods', /PUT/.test(allow) && /PROPFIND/.test(allow) && /LOCK/.test(allow), allow);
await opt.arrayBuffer();

// 2. auth
const noAuth = await req('', { method: 'PROPFIND', auth: false });
ok('no credentials -> 401', noAuth.status === 401 && /Basic/.test(noAuth.headers.get('www-authenticate') || ''), `${noAuth.status}`);
await noAuth.arrayBuffer();
const badAuth = await fetch(DAV, {
  method: 'PROPFIND',
  headers: { Authorization: 'Basic ' + Buffer.from(`${USER}:wrong`).toString('base64') },
});
ok('wrong password -> 401', badAuth.status === 401, `${badAuth.status}`);
await badAuth.arrayBuffer();

// 3. PROPFIND depth 0
const pf0 = await req('', { method: 'PROPFIND', headers: { Depth: '0' } });
const pf0Text = await pf0.text();
ok('PROPFIND depth 0 = 207 multistatus', pf0.status === 207 && /<D:multistatus/.test(pf0Text), `${pf0.status}`);
ok('root href keeps the /dav mount', /<D:href>\/dav\/<\/D:href>/.test(pf0Text), pf0Text.slice(0, 200));

// 4. MKCOL / PUT / GET / HEAD
const dir = `${TAG}-目录`;
const mk = await req(encodeURIComponent(dir), { method: 'MKCOL' });
ok('MKCOL -> 201', mk.status === 201, `${mk.status}`);
await mk.arrayBuffer();
const mkAgain = await req(encodeURIComponent(dir), { method: 'MKCOL' });
ok('MKCOL existing -> 405', mkAgain.status === 405, `${mkAgain.status}`);
await mkAgain.arrayBuffer();

const body = 'hello dav server 你好\n';
const file = `${dir}/说明 文件.txt`;
const put = await req(file.split('/').map(encodeURIComponent).join('/'), {
  method: 'PUT', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body,
});
ok('PUT new file -> 201', put.status === 201, `${put.status}`);
await put.arrayBuffer();
const get = await req(file.split('/').map(encodeURIComponent).join('/'));
const got = await get.text();
ok('GET returns exact bytes', get.status === 200 && got === body, `${get.status} ${JSON.stringify(got)}`);
ok('GET headers (type/etag/last-modified)', /text\/plain/.test(get.headers.get('content-type') || '') && !!get.headers.get('etag') && !!get.headers.get('last-modified'), JSON.stringify([...get.headers]));

const head = await req(file.split('/').map(encodeURIComponent).join('/'), { method: 'HEAD' });
ok('HEAD reports length', head.status === 200 && Number(head.headers.get('content-length')) === Buffer.byteLength(body), `${head.status} ${head.headers.get('content-length')}`);
await head.arrayBuffer();

// 5. range
const range = await req(file.split('/').map(encodeURIComponent).join('/'), { headers: { Range: 'bytes=0-4' } });
const part = await range.text();
ok('Range GET -> 206 partial', range.status === 206 && part === 'hello', `${range.status} ${JSON.stringify(part)}`);

// 6. PROPFIND depth 1 shows the UTF-8 child with encoded href
const pf1 = await req(encodeURIComponent(dir), { method: 'PROPFIND', headers: { Depth: '1' } });
const pf1Text = await pf1.text();
ok('PROPFIND depth 1 lists UTF-8 child', pf1.status === 207 && pf1Text.includes('说明 文件.txt') && pf1Text.includes(encodeURIComponent('说明 文件.txt')), `${pf1.status}`);

// 7. PUT a .json file must not be swallowed by express.json
const jsonPath = `${TAG}-config.json`;
const jsonBody = '{"a":1,"中文":"值"}';
const jput = await req(jsonPath, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: jsonBody });
const jget = await req(jsonPath);
ok('.json PUT body preserved', jput.status === 201 && (await jget.text()) === jsonBody, `${jput.status}`);

// 8. COPY / overwrite / MOVE
const copyRes = await req(jsonPath, {
  method: 'COPY',
  headers: { Destination: `${DAV}${encodeURIComponent(`${TAG}-copy.json`)}` },
});
ok('COPY file -> 201', copyRes.status === 201, `${copyRes.status}`);
await copyRes.arrayBuffer();
const copyGet = await req(`${TAG}-copy.json`);
ok('COPY content matches', (await copyGet.text()) === jsonBody);

const copyNo = await req(jsonPath, {
  method: 'COPY',
  headers: { Destination: `${DAV}${encodeURIComponent(`${TAG}-copy.json`)}`, Overwrite: 'F' },
});
ok('COPY Overwrite:F existing -> 412', copyNo.status === 412, `${copyNo.status}`);
await copyNo.arrayBuffer();

const moveRes = await req(`${TAG}-copy.json`, {
  method: 'MOVE',
  headers: { Destination: `${DAV}${encodeURIComponent(`${TAG}-moved.json`)}` },
});
const oldGet = await req(`${TAG}-copy.json`);
const newGet = await req(`${TAG}-moved.json`);
ok('MOVE renames', [201, 204].includes(moveRes.status) && oldGet.status === 404 && newGet.status === 200, `${moveRes.status}/${oldGet.status}/${newGet.status}`);
await Promise.all([moveRes.arrayBuffer(), oldGet.arrayBuffer(), newGet.arrayBuffer()]);

// 9. directory COPY depth 0 vs infinity
const dstTree = `${TAG}-tree`;
const cpTree = await req(encodeURIComponent(dir), {
  method: 'COPY',
  headers: { Destination: `${DAV}${encodeURIComponent(dstTree)}` },
});
ok('COPY directory -> 201', cpTree.status === 201, `${cpTree.status}`);
await cpTree.arrayBuffer();
const treePf = await req(encodeURIComponent(dstTree), { method: 'PROPFIND', headers: { Depth: '1' } });
ok('directory COPY includes children', (await treePf.text()).includes('说明 文件.txt'));

const dstShallow = `${TAG}-shallow`;
const cpShallow = await req(encodeURIComponent(dir), {
  method: 'COPY',
  headers: { Destination: `${DAV}${encodeURIComponent(dstShallow)}`, Depth: '0' },
});
const shallowPf = await req(encodeURIComponent(dstShallow), { method: 'PROPFIND', headers: { Depth: '1' } });
ok('directory COPY Depth:0 copies shell only', cpShallow.status === 201 && !(await shallowPf.text()).includes('说明 文件.txt'), `${cpShallow.status}`);
await cpShallow.arrayBuffer();

// 10. PROPPATCH / LOCK / UNLOCK
const pp = await req(jsonPath, {
  method: 'PROPPATCH',
  headers: { 'Content-Type': 'application/xml' },
  body: '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><Win32LastModifiedTime xmlns="urn:schemas-microsoft-com:">x</Win32LastModifiedTime></D:prop></D:set></D:propertyupdate>',
});
const ppText = await pp.text();
ok('PROPPATCH -> 207 200', pp.status === 207 && /200 OK/.test(ppText), `${pp.status}`);

const lock = await req(jsonPath, {
  method: 'LOCK',
  headers: { 'Content-Type': 'application/xml', Timeout: 'Second-600' },
  body: '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>',
});
const lockToken = lock.headers.get('lock-token') || '';
const lockText = await lock.text();
ok('LOCK grants a token', lock.status === 200 && /opaquelocktoken:/.test(lockToken) && /activelock/.test(lockText), `${lock.status} ${lockToken}`);
const unlock = await req(jsonPath, { method: 'UNLOCK', headers: { 'Lock-Token': lockToken } });
ok('UNLOCK -> 204', unlock.status === 204, `${unlock.status}`);
await unlock.arrayBuffer();

// 11. traversal (raw path, bypassing URL normalisation)
const rawStatus = await new Promise((resolve, reject) => {
  const u = new URL(BASE);
  const r = http.request({
    host: u.hostname, port: u.port, path: '/dav/%2e%2e/%2e%2e/server/index.js',
    method: 'GET', headers: { Authorization: AUTH },
  }, (res) => { res.resume(); resolve(res.statusCode); });
  r.on('error', reject);
  r.end();
});
ok('encoded .. traversal refused', rawStatus === 404 || rawStatus === 400, `${rawStatus}`);

// 12. GET on a collection is not a file download
const dirGet = await req(encodeURIComponent(dir));
ok('GET directory -> 405', dirGet.status === 405, `${dirGet.status}`);
await dirGet.arrayBuffer();

// 13. cleanup
for (const p of [dir, dstTree, dstShallow, jsonPath, `${TAG}-moved.json`]) {
  const r = await req(encodeURIComponent(p), { method: 'DELETE' });
  await r.arrayBuffer();
}
const rootPf = await req('', { method: 'PROPFIND', headers: { Depth: '1' } });
const leftovers = (await rootPf.text()).includes(TAG);
ok('cleanup leaves nothing behind', !leftovers);

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} DAV checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
