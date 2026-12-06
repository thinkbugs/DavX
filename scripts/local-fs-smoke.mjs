// Local filesystem browsing/copy API tests on a throwaway desktop-mode node.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve('.');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-localfs-'));
const FSROOT = path.join(TMP, 'fs');
const STORE = path.join(TMP, 'data');
const CONFIG = path.join(TMP, 'config.json');
const USER = 'davx';
const PASS = 'davx';
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
const TAG = `lf-${Date.now().toString(36)}`;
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

fs.mkdirSync(path.join(FSROOT, 'sub'), { recursive: true });
fs.writeFileSync(path.join(FSROOT, 'a.txt'), 'local-a\n');
fs.writeFileSync(path.join(FSROOT, 'sub', 'b.txt'), 'local-b\n');

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let node;
async function req(p, { method = 'GET', body, headers = {} } = {}) {
  const h = { Authorization: AUTH, ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() };
}
const enc = encodeURIComponent;

try {
  node = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(PORT), DAVX_HOST: '127.0.0.1',
      DAVX_CONFIG: CONFIG, DAVX_ROOT: STORE, DAVX_DESKTOP: '1', DAVX_SUPERVISED: '0',
    },
  });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await req('/api/settings')).status === 200) { up = true; break; } } catch { /* starting */ }
    await sleep(150);
  }
  if (!up) throw new Error('temp node did not start');
  ok('desktop node reports local filesystem access', (await req('/api/settings')).data.runtime.localFs === true);

  const roots = await req('/api/local/roots');
  ok('roots lists special folders and drives', roots.status === 200 && roots.data.home
    && Array.isArray(roots.data.roots) && roots.data.roots.length >= 1, JSON.stringify(roots.data.home));

  const list = await req(`/api/local/list?path=${enc(FSROOT)}`);
  const names = (list.data.items || []).map((i) => i.name);
  ok('lists any local directory', list.status === 200 && names.includes('a.txt') && names.includes('sub'), JSON.stringify(names));
  const fileList = await req(`/api/local/list?path=${enc(path.join(FSROOT, 'a.txt'))}`);
  ok('rejects listing a file as a directory', fileList.status === 400, String(fileList.status));

  const up1 = await fetch(`${BASE}/api/local/upload?dir=${enc(FSROOT)}&name=${enc('uploaded.txt')}`, {
    method: 'PUT', headers: { Authorization: AUTH }, body: 'uploaded\n',
  });
  ok('upload to a local directory', up1.status === 200 && fs.readFileSync(path.join(FSROOT, 'uploaded.txt'), 'utf8') === 'uploaded\n', String(up1.status));

  const pv = await fetch(`${BASE}/api/local/preview?path=${enc(path.join(FSROOT, 'uploaded.txt'))}`, { headers: { Authorization: AUTH } });
  const pvText = await pv.text();
  ok('local preview keeps text inline', pv.status === 200 && /text\/plain/.test(pv.headers.get('content-type') || '') && pvText === 'uploaded\n', pv.headers.get('content-type'));

  // conflict policy applies to local uploads
  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'skip' } } });
  const skipUp = await fetch(`${BASE}/api/local/upload?dir=${enc(FSROOT)}&name=${enc('a.txt')}`, {
    method: 'PUT', headers: { Authorization: AUTH }, body: 'nope\n',
  });
  const skipJson = await skipUp.json();
  ok('local upload honours skip', skipUp.status === 409 && skipJson.skipped === true, `${skipUp.status}`);
  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'rename' } } });
  const renUp = await fetch(`${BASE}/api/local/upload?dir=${enc(FSROOT)}&name=${enc('a.txt')}`, {
    method: 'PUT', headers: { Authorization: AUTH }, body: 'renamed\n',
  });
  const renJson = await renUp.json();
  ok('local upload honours rename', renUp.status === 200 && renJson.path.endsWith('a (1).txt')
    && fs.readFileSync(path.join(FSROOT, 'a (1).txt'), 'utf8') === 'renamed\n', JSON.stringify(renJson));

  // server-side local <-> remote copies
  const emb = await req('/api/connect', { method: 'POST', body: { embedded: true } });
  const sid = emb.data?.session;
  ok('embedded session for peer copies', emb.status === 200 && !!sid);
  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'overwrite' } } });

  const toRemote = await req('/api/local/copy', {
    method: 'POST',
    body: { direction: 'upload', localPath: path.join(FSROOT, 'a.txt'), toSession: sid, toDir: '/' },
  });
  const remoteGet = await fetch(`${BASE}/api/download?path=${enc('/a.txt')}`, { headers: { Authorization: AUTH, 'x-dav-session': sid } });
  ok('local file -> remote copy', toRemote.status === 200 && (await remoteGet.text()) === 'local-a\n', `${toRemote.status}`);

  const dirToRemote = await req('/api/local/copy', {
    method: 'POST',
    body: { direction: 'upload', localPath: path.join(FSROOT, 'sub'), toSession: sid, toDir: '/' },
  });
  const remoteSub = await req('/api/list?path=%2Fsub', { headers: { 'x-dav-session': sid } });
  ok('local directory -> remote tree', dirToRemote.status === 200 && (remoteSub.data.items || []).some((i) => i.name === 'b.txt'), JSON.stringify(remoteSub.data));

  const newFs = path.join(TMP, 'downloads');
  fs.mkdirSync(newFs, { recursive: true });
  await fetch(`${BASE}/api/upload?dir=%2F&name=${enc(`${TAG}-remote.txt`)}`, {
    method: 'PUT', headers: { Authorization: AUTH, 'x-dav-session': sid }, body: 'remote-file\n',
  });
  const toLocal = await req('/api/local/copy', {
    method: 'POST',
    body: { direction: 'download', fromSession: sid, fromPath: `/${TAG}-remote.txt`, toDir: newFs },
  });
  ok('remote file -> local copy', toLocal.status === 200 && fs.readFileSync(path.join(newFs, `${TAG}-remote.txt`), 'utf8') === 'remote-file\n', `${toLocal.status}`);
  const treeToLocal = await req('/api/local/copy', {
    method: 'POST',
    body: { direction: 'download', fromSession: sid, fromPath: '/sub', toDir: newFs },
  });
  ok('remote directory -> local tree', treeToLocal.status === 200 && fs.readFileSync(path.join(newFs, 'sub', 'b.txt'), 'utf8') === 'local-b\n', `${treeToLocal.status}`);

  // conflict on remote -> local
  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'skip' } } });
  const skipDown = await req('/api/local/copy', {
    method: 'POST',
    body: { direction: 'download', fromSession: sid, fromPath: `/${TAG}-remote.txt`, toDir: newFs },
  });
  ok('remote -> local honours skip', skipDown.status === 200 && skipDown.data.skipped === true, JSON.stringify(skipDown.data));
  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'rename' } } });
  const renDown = await req('/api/local/copy', {
    method: 'POST',
    body: { direction: 'download', fromSession: sid, fromPath: `/${TAG}-remote.txt`, toDir: newFs },
  });
  ok('remote -> local honours rename', renDown.status === 200 && renDown.data.path.endsWith(`${TAG}-remote (1).txt`), JSON.stringify(renDown.data));
} finally {
  try { node?.kill(); } catch { /* ignore */ }
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} local-fs checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
