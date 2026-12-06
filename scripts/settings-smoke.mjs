// Settings API smoke: spawns a throwaway desktop-mode node with its own config
// and verifies persistence, validation, restart detection and conflict policy.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve('.');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-settings-'));
const CONFIG = path.join(TMP, 'config.json');
const STORE = path.join(TMP, 'data');
const USER = 'davx';
const PASS = 'davx';
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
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

try {
  node = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(PORT), DAVX_HOST: '127.0.0.1',
      DAVX_CONFIG: CONFIG, DAVX_ROOT: STORE,
      DAVX_DESKTOP: '1', DAVX_SUPERVISED: '0', DAVX_DESKTOP_EXE: 'C:/fake/davx-desktop.exe',
    },
  });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await req('/api/settings')).status === 200) { up = true; break; } } catch { /* starting */ }
    await sleep(150);
  }
  if (!up) throw new Error('temp node did not start');
  ok('temp node started with a fresh config', fs.existsSync(CONFIG));

  // defaults
  let s = await req('/api/settings');
  const d = s.data;
  ok('desktop runtime is reported', d.runtime.desktop === true && d.runtime.supervised === false);
  ok('default settings', d.settings.transfer.conflict === 'overwrite' && d.settings.transfer.concurrency === 2
    && d.settings.ui.theme === 'system' && d.settings.server.passwordSet === true, JSON.stringify(d.settings));
  ok('fresh config needs no restart', d.restartRequired.length === 0, JSON.stringify(d.restartRequired));

  // live settings
  let p = await req('/api/settings', {
    method: 'PATCH',
    body: {
      ui: { theme: 'dark' },
      transfer: { conflict: 'skip', concurrency: 3, autoRefresh: false },
      remotes: [{ name: '节点 B', url: 'http://10.0.0.2:8790/dav/', username: 'b' }],
    },
  });
  ok('live settings saved without restart', p.status === 200 && p.data.restartRequired.length === 0, JSON.stringify(p.data?.restartRequired));
  s = (await req('/api/settings')).data;
  ok('live settings persisted', s.settings.ui.theme === 'dark' && s.settings.transfer.conflict === 'skip'
    && s.settings.transfer.concurrency === 3 && s.settings.transfer.autoRefresh === false, JSON.stringify(s.settings));
  ok('remote profile stored without password', s.settings.remotes.length === 1 && !!s.settings.remotes[0].id
    && !('password' in s.settings.remotes[0]), JSON.stringify(s.settings.remotes));

  // validation
  const bad = [
    ['port range', { server: { port: 70000 } }],
    ['bad host', { server: { host: 'not-an-ip' } }],
    ['bad conflict', { transfer: { conflict: 'merge' } }],
    ['bad concurrency', { transfer: { concurrency: 9 } }],
    ['bad theme', { ui: { theme: 'neon' } }],
    ['ftp remote', { remotes: [{ name: 'x', url: 'ftp://x/', username: '' }] }],
    ['colon username', { server: { username: 'a:b' } }],
  ];
  for (const [label, body] of bad) {
    const r = await req('/api/settings', { method: 'PATCH', body });
    ok(`rejects ${label}`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }

  // occupied port is rejected
  const busy = net.createServer();
  await new Promise((res) => busy.listen(0, '127.0.0.1', res));
  const busyPort = busy.address().port;
  const occ = await req('/api/settings', { method: 'PATCH', body: { server: { port: busyPort } } });
  ok('rejects an occupied port', occ.status === 400, `${occ.status} ${JSON.stringify(occ.data)}`);
  busy.close();

  // restart-required fields
  const fixedPort = await freePort();
  const rp = await req('/api/settings', {
    method: 'PATCH',
    body: { server: { port: fixedPort, username: 'operator', password: 'newpass', root: path.join(TMP, 'data2') } },
  });
  ok('restart required for port/account/root', rp.status === 200
    && ['server.port', 'server.username', 'server.password', 'server.root'].every((k) => rp.data.restartRequired.includes(k)),
  JSON.stringify(rp.data?.restartRequired));
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  ok('config file stores node account', cfg.server.username === 'operator' && cfg.server.password === 'newpass');

  // conflict policy through real transfers
  const emb = await req('/api/connect', { method: 'POST', body: { embedded: true } });
  const sid = emb.data?.session;
  ok('embedded session available', emb.status === 200 && !!sid);

  async function put(name, text) {
    const res = await fetch(`${BASE}/api/upload?dir=%2F&name=${encodeURIComponent(name)}`, {
      method: 'PUT', headers: { Authorization: AUTH, 'x-dav-session': sid }, body: text,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  }
  async function copy(from, to) {
    return req('/api/copy', {
      method: 'POST',
      body: { fromSession: sid, fromPath: from, toSession: sid, toPath: to },
    });
  }
  async function read(name) {
    const r = await fetch(`${BASE}/api/download?path=${encodeURIComponent('/' + name)}`, {
      headers: { Authorization: AUTH, 'x-dav-session': sid },
    });
    return { status: r.status, text: await r.text() };
  }

  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'skip' } } });
  await put('a.txt', 'AAA');
  await put('b.txt', 'BBB');
  const skipCopy = await copy('/a.txt', '/b.txt');
  ok('copy honours skip', skipCopy.status === 200 && skipCopy.data.skipped === true && (await read('b.txt')).text === 'BBB', JSON.stringify(skipCopy.data));
  const skipPut = await put('b.txt', 'CCC');
  ok('upload honours skip', skipPut.status === 409 && skipPut.data?.skipped === true, `${skipPut.status}`);

  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'rename' } } });
  const renCopy = await copy('/a.txt', '/b.txt');
  ok('copy renames on conflict', renCopy.status === 200 && renCopy.data.path === '/b (1).txt'
    && (await read('b (1).txt')).text === 'AAA', JSON.stringify(renCopy.data));
  const renPut = await put('b.txt', 'DDD');
  ok('upload renames on conflict', renPut.status === 200 && renPut.data.path === '/b (2).txt'
    && (await read('b (2).txt')).text === 'DDD', JSON.stringify(renPut.data));

  await req('/api/settings', { method: 'PATCH', body: { transfer: { conflict: 'overwrite' } } });
  const ov = await copy('/a.txt', '/b.txt');
  ok('copy overwrites by default', ov.status === 200 && (await read('b.txt')).text === 'AAA', JSON.stringify(ov.data));

  // restart endpoint must refuse to kill an unsupervised node
  const rst = await req('/api/settings/restart', { method: 'POST' });
  ok('restart refused when unsupervised', rst.status === 409, `${rst.status}`);
  const openBad = await req('/api/settings/open', { method: 'POST', body: { target: 'nope' } });
  ok('open rejects unknown target', openBad.status === 400, `${openBad.status}`);
} finally {
  try { node?.kill(); } catch { /* ignore */ }
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} settings checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
