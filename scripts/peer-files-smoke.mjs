// Opt-in whole-machine /files channel: direct DAV, peer detection and copies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve('.');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-peerfiles-'));
const AUTH = 'Basic ' + Buffer.from('davx:davx').toString('base64');
const TAG = `pf-${Date.now().toString(36)}`;
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const encV = (v) => v.split('/').map(encodeURIComponent).join('/');
const realToVirtual = (abs) => {
  const r = path.parse(abs).root;
  const drive = r.replace(/[\\/]+$/, ''); // "C:"
  const rest = abs.slice(r.length).split(path.sep).join('/');
  return `/${drive}${rest ? `/${rest}` : ''}`;
};

const PA = await freePort();
const PB = await freePort();
const PC = await freePort();
const BASE_A = `http://127.0.0.1:${PA}`;
const BASE_B = `http://127.0.0.1:${PB}`;
const BASE_C = `http://127.0.0.1:${PC}`;
const A_DATA = path.join(TMP, 'a'); const B_DATA = path.join(TMP, 'b'); const C_DATA = path.join(TMP, 'c');
const FSROOT = path.join(TMP, 'fsroot');
fs.mkdirSync(FSROOT, { recursive: true });
fs.writeFileSync(path.join(FSROOT, 'hello.txt'), 'peer-fs-hello\n');
const VFS = realToVirtual(FSROOT);
const LOCAL = path.join(TMP, 'local');
fs.mkdirSync(LOCAL, { recursive: true });
fs.writeFileSync(path.join(LOCAL, 'local.txt'), 'from-local\n');

const nodes = [];
function start(port, data, extra = {}) {
  const n = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), DAVX_HOST: '127.0.0.1',
      DAVX_CONFIG: path.join(data, 'config.json'), DAVX_ROOT: path.join(data, 'store'),
      DAVX_USER: 'davx', DAVX_PASS: 'davx', ...extra,
    },
  });
  nodes.push(n);
  return n;
}
async function req(base, p, { method = 'GET', body, headers = {} } = {}) {
  const h = { Authorization: AUTH, ...headers };
  if (body !== undefined && typeof body === 'object') {
    h['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(base + p, { method, headers: h, body });
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, data: ct.includes('json') ? await res.json() : await res.text() };
}
async function waitUp(base) {
  for (let i = 0; i < 80; i++) {
    try { if ((await req(base, '/api/settings')).status === 200) return true; } catch { /* starting */ }
    await sleep(150);
  }
  return false;
}

try {
  start(PA, A_DATA, { DAVX_ALLOW_REMOTE_FILES: '1' });
  start(PB, B_DATA, { DAVX_DESKTOP: '1' });
  start(PC, C_DATA);
  ok('nodes started', (await waitUp(BASE_A)) && (await waitUp(BASE_B)) && (await waitUp(BASE_C)));

  const filesUrl = BASE_A + '/files/';
  const opt = await fetch(filesUrl, { method: 'OPTIONS', headers: { Authorization: AUTH } });
  ok('/files advertises the davx marker', opt.status === 200 && opt.headers.get('x-davx-files') === '1', `${opt.status}`);
  await opt.arrayBuffer();
  const anon = await fetch(filesUrl, { method: 'OPTIONS' });
  ok('/files still requires node auth', anon.status === 401, String(anon.status));
  await anon.arrayBuffer();
  const off = await fetch(BASE_C + '/files/', { method: 'OPTIONS', headers: { Authorization: AUTH } });
  ok('/files disabled by default (403 + marker)', off.status === 403 && off.headers.get('x-davx-files') === '1', String(off.status));
  await off.arrayBuffer();

  const root0 = await fetch(filesUrl, { method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '0' } });
  const root0Text = await root0.text();
  ok('root Depth:0 is just the machine root', root0.status === 207 && root0Text.includes('/files/') && !root0Text.includes('C%3A'), root0Text.slice(0, 160));
  const root1 = await fetch(filesUrl, { method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '1' } });
  const root1Text = await root1.text();
  ok('root lists drives', root1.status === 207 && /\/files\/[A-Z]%3A\//.test(root1Text), root1Text.slice(0, 260));

  const listFs = await fetch(filesUrl + encV(VFS.slice(1)), { method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '1' } });
  const listText = await listFs.text();
  ok('browses an absolute path on the machine', listFs.status === 207 && listText.includes('hello.txt'), `${listFs.status}`);

  const putUrl = filesUrl + encV(`${VFS}/written.txt`.slice(1));
  const put = await fetch(putUrl, { method: 'PUT', headers: { Authorization: AUTH }, body: 'written-by-dav\n' });
  const get = await fetch(putUrl, { headers: { Authorization: AUTH } });
  ok('/files can write files', put.status === 201 && (await get.text()) === 'written-by-dav\n', `${put.status}`);
  const range = await fetch(putUrl, { headers: { Authorization: AUTH, Range: 'bytes=0-6' } });
  ok('/files supports range reads', range.status === 206 && (await range.text()) === 'written', `${range.status}`);

  const mk = await fetch(filesUrl + encV(`${VFS}/newdir`.slice(1)), { method: 'MKCOL', headers: { Authorization: AUTH } });
  ok('/files can create directories', mk.status === 201, `${mk.status}`);
  await mk.arrayBuffer();
  const mv = await fetch(putUrl, { method: 'MOVE', headers: { Authorization: AUTH, Destination: filesUrl + encV(`${VFS}/moved.txt`.slice(1)) } });
  const moved = await fetch(filesUrl + encV(`${VFS}/moved.txt`.slice(1)), { headers: { Authorization: AUTH } });
  ok('/files MOVE works', [201, 204].includes(mv.status) && (await moved.text()) === 'written-by-dav\n', `${mv.status}`);
  await mv.arrayBuffer();
  const del = await fetch(filesUrl + encV(`${VFS}/moved.txt`.slice(1)), { method: 'DELETE', headers: { Authorization: AUTH } });
  ok('/files DELETE works', del.status === 204, `${del.status}`);
  await del.arrayBuffer();

  // peer detection + files session
  const conn = await req(BASE_B, '/api/connect', {
    method: 'POST', body: { baseUrl: BASE_A + '/dav/', username: 'davx', password: 'davx' },
  });
  ok('peer connect exposes a files session', conn.status === 200 && conn.data.filesSupported === true && !!conn.data.filesSession, JSON.stringify({ s: conn.data.filesSession, d: conn.data.filesDisabled }));
  const fsid = conn.data.filesSession;
  const drives = await req(BASE_B, '/api/list?path=%2F', { headers: { 'x-dav-session': fsid } });
  ok('peer files session lists the peer drives', drives.status === 200 && (drives.data.items || []).some((i) => /^[A-Z]:$/.test(i.name)), JSON.stringify(drives.data.items));

  const connOff = await req(BASE_B, '/api/connect', {
    method: 'POST', body: { baseUrl: BASE_C + '/dav/', username: 'davx', password: 'davx' },
  });
  ok('peer without the setting is reported disabled', connOff.status === 200 && connOff.data.filesDisabled === true && !connOff.data.filesSession, JSON.stringify({ d: connOff.data.filesDisabled, s: connOff.data.filesSession }));

  // local <-> peer files copies through the session
  const up = await req(BASE_B, '/api/local/copy', {
    method: 'POST',
    body: { direction: 'upload', localPath: path.join(LOCAL, 'local.txt'), toSession: fsid, toDir: VFS },
  });
  const upDisk = fs.readFileSync(path.join(FSROOT, 'local.txt'), 'utf8');
  ok('local file -> peer files copy', up.status === 200 && upDisk === 'from-local\n', `${up.status}`);

  const downDir = path.join(TMP, 'down');
  fs.mkdirSync(downDir, { recursive: true });
  const down = await req(BASE_B, '/api/local/copy', {
    method: 'POST',
    body: { direction: 'download', fromSession: fsid, fromPath: `${VFS}/hello.txt`, toDir: downDir },
  });
  ok('peer files -> local copy', down.status === 200 && fs.readFileSync(path.join(downDir, 'hello.txt'), 'utf8') === 'peer-fs-hello\n', `${down.status}`);

  // the setting is live on the peer
  const patch = await req(BASE_C, '/api/settings', { method: 'PATCH', body: { security: { allowRemoteFiles: true } } });
  const cOn = await fetch(BASE_C + '/files/', { method: 'OPTIONS', headers: { Authorization: AUTH } });
  ok('security setting applies live', patch.status === 200 && cOn.status === 200 && cOn.headers.get('x-davx-files') === '1', `${patch.status}/${cOn.status}`);
  await cOn.arrayBuffer();
  const reconn = await req(BASE_B, '/api/connect', {
    method: 'POST', body: { baseUrl: BASE_C + '/dav/', username: 'davx', password: 'davx' },
  });
  ok('reconnect picks up the enabled peer channel', !!reconn.data.filesSession, JSON.stringify(reconn.data.filesDisabled));
} finally {
  for (const n of nodes) { try { n.kill(); } catch { /* ignore */ } }
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} peer-files checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
