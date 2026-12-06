// Member accounts: hashed passwords, allowed directories, read-only, live updates.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve('.');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-accounts-'));
const OWNER = 'Basic ' + Buffer.from('davx:davx').toString('base64');
const TAG = `ac-${Date.now().toString(36)}`;
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const docs1 = path.join(TMP, 'docs1');
const docs2 = path.join(TMP, 'docs2');
fs.mkdirSync(docs1, { recursive: true });
fs.mkdirSync(docs2, { recursive: true });
fs.writeFileSync(path.join(docs1, 'hello.txt'), 'hello-docs1\n');
fs.writeFileSync(path.join(docs2, 'media.txt'), 'hello-docs2\n');

const PA = await freePort();
const PB = await freePort();
const BASE_A = `http://127.0.0.1:${PA}`;
const BASE_B = `http://127.0.0.1:${PB}`;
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
  const h = { Authorization: OWNER, ...headers };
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
  start(PA, path.join(TMP, 'a'), { DAVX_ALLOW_REMOTE_FILES: '1' });
  start(PB, path.join(TMP, 'b'));
  ok('nodes started', (await waitUp(BASE_A)) && (await waitUp(BASE_B)));

  const alice = { id: 'acc-alice', username: 'alice', password: 'alice-pass', readOnly: false, roots: [{ name: 'docs', path: docs1 }, { name: 'media', path: docs2 }] };
  const bob = { id: 'acc-bob', username: 'bob', password: 'bob-pass', readOnly: true, roots: [{ name: 'ro', path: docs1 }] };
  const patch = await req(BASE_A, '/api/settings', { method: 'PATCH', body: { accounts: [alice, bob] } });
  ok('owner can create member accounts', patch.status === 200 && patch.data.settings.accounts.length === 2, `${patch.status}`);
  const pub = patch.data.settings.accounts.find((a) => a.username === 'alice');
  ok('account API never returns secrets', pub && !('hash' in pub) && !('password' in pub) && pub.passwordSet === true && pub.roots.length === 2, JSON.stringify(pub));
  const cfg = JSON.parse(fs.readFileSync(path.join(TMP, 'a', 'config.json'), 'utf8'));
  const storedAlice = cfg.accounts.find((a) => a.username === 'alice');
  ok('passwords are hashed on disk', storedAlice && /^scrypt\$/.test(storedAlice.hash) && !('password' in storedAlice), JSON.stringify(Object.keys(storedAlice || {})));

  const badAccounts = [
    ['duplicate owner', [{ username: 'davx', password: 'x1234', roots: [] }]],
    ['missing password', [{ username: 'carol', roots: [] }]],
    ['missing directory', [{ username: 'carol', password: 'x1234', roots: [{ name: 'x', path: path.join(TMP, 'nope') }] }]],
    ['slash in share name', [{ username: 'carol', password: 'x1234', roots: [{ name: 'a/b', path: docs1 }] }]],
  ];
  for (const [label, accounts] of badAccounts) {
    const r = await req(BASE_A, '/api/settings', { method: 'PATCH', body: { accounts } });
    ok(`rejects ${label}`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }

  const A = { Authorization: basic('alice', 'alice-pass') };
  const B = { Authorization: basic('bob', 'bob-pass') };
  const opt = await fetch(BASE_A + '/files/', { method: 'OPTIONS', headers: A });
  ok('member can open /files', opt.status === 200 && opt.headers.get('x-davx-files') === '1', String(opt.status));
  await opt.arrayBuffer();
  const root = await fetch(BASE_A + '/files/', { method: 'PROPFIND', headers: { ...A, Depth: '1' } });
  const rootText = await root.text();
  ok('member root lists only allowed shares', root.status === 207 && rootText.includes('docs') && rootText.includes('media') && !rootText.includes('C%3A'), rootText.slice(0, 200));
  const list = await fetch(BASE_A + '/files/docs', { method: 'PROPFIND', headers: { ...A, Depth: '1' } });
  ok('member browses an allowed directory', list.status === 207 && (await list.text()).includes('hello.txt'), String(list.status));
  const get = await fetch(BASE_A + '/files/docs/hello.txt', { headers: A });
  ok('member reads allowed file', get.status === 200 && (await get.text()) === 'hello-docs1\n', String(get.status));
  const outside = await fetch(BASE_A + '/files/C%3A/', { method: 'PROPFIND', headers: { ...A, Depth: '1' } });
  ok('member cannot browse non-shared machine paths', outside.status === 404, String(outside.status));
  await outside.arrayBuffer();
  const traversal = await fetch(BASE_A + '/files/docs/%2e%2e/%2e%2e/Windows', { method: 'PROPFIND', headers: { ...A, Depth: '1' } });
  ok('member cannot traverse out of a share', [400, 404, 403].includes(traversal.status), String(traversal.status));
  await traversal.arrayBuffer();
  const put = await fetch(BASE_A + '/files/docs/written.txt', { method: 'PUT', headers: A, body: 'member-write\n' });
  ok('member writes inside a share', put.status === 201 && fs.readFileSync(path.join(docs1, 'written.txt'), 'utf8') === 'member-write\n', String(put.status));
  await put.arrayBuffer();

  const roRoot = await fetch(BASE_A + '/files/', { method: 'PROPFIND', headers: { ...B, Depth: '1' } });
  ok('read-only member sees own share', roRoot.status === 207 && (await roRoot.text()).includes('ro'), String(roRoot.status));
  const roGet = await fetch(BASE_A + '/files/ro/hello.txt', { headers: B });
  ok('read-only member can read', roGet.status === 200, String(roGet.status));
  await roGet.arrayBuffer();
  const roPut = await fetch(BASE_A + '/files/ro/nope.txt', { method: 'PUT', headers: B, body: 'x' });
  ok('read-only member cannot write', roPut.status === 403, String(roPut.status));
  await roPut.arrayBuffer();

  const davPutA = await fetch(BASE_A + '/dav/alice-store.txt', { method: 'PUT', headers: A, body: 'store-a\n' });
  ok('member can write the shared store', davPutA.status === 201, String(davPutA.status));
  await davPutA.arrayBuffer();
  const davPutB = await fetch(BASE_A + '/dav/bob-store.txt', { method: 'PUT', headers: B, body: 'store-b\n' });
  ok('read-only member cannot write the shared store', davPutB.status === 403, String(davPutB.status));
  await davPutB.arrayBuffer();

  const uiMember = await fetch(BASE_A + '/api/settings', { headers: A });
  ok('members cannot use the control API', uiMember.status === 403, String(uiMember.status));
  await uiMember.arrayBuffer();
  const uiHtmlMember = await fetch(BASE_A + '/', { headers: A });
  ok('members cannot open the web console', uiHtmlMember.status === 403, String(uiHtmlMember.status));
  await uiHtmlMember.arrayBuffer();
  const uiOwner = await fetch(BASE_A + '/', { headers: { Authorization: OWNER } });
  ok('owner still opens the console', uiOwner.status === 200, String(uiOwner.status));
  await uiOwner.arrayBuffer();
  const ownerRoot = await fetch(BASE_A + '/files/', { method: 'PROPFIND', headers: { Authorization: OWNER, Depth: '1' } });
  ok('owner sees the whole machine', ownerRoot.status === 207 && /\/files\/[A-Z]%3A\//.test(await ownerRoot.text()), String(ownerRoot.status));

  // remote peer connect as a member
  const conn = await req(BASE_B, '/api/connect', {
    method: 'POST', body: { baseUrl: BASE_A + '/dav/', username: 'alice', password: 'alice-pass' },
  });
  ok('member peer exposes store + allowed files', conn.status === 200 && !!conn.data.session && !!conn.data.filesSession, JSON.stringify({ s: conn.data.session, f: conn.data.filesSession }));
  const peerRoot = await req(BASE_B, '/api/list?path=%2F', { headers: { 'x-dav-session': conn.data.filesSession } });
  ok('peer files view lists allowed shares', (peerRoot.data.items || []).some((i) => i.name === 'docs'), JSON.stringify(peerRoot.data.items));

  // live permission changes clear the auth cache
  const changed = await req(BASE_A, '/api/settings', {
    method: 'PATCH', body: { accounts: [{ id: 'acc-alice', username: 'alice', readOnly: true, roots: [{ name: 'media', path: docs2 }] }, { id: 'acc-bob', username: 'bob', password: 'bob-pass', readOnly: true, roots: [{ name: 'ro', path: docs1 }] }] },
  });
  ok('owner can edit member permissions', changed.status === 200, `${changed.status}`);
  const aliceNew = await fetch(BASE_A + '/files/', { method: 'PROPFIND', headers: { ...A, Depth: '1' } });
  const aliceNewText = await aliceNew.text();
  ok('new shares apply immediately', aliceNew.status === 207 && aliceNewText.includes('media') && !aliceNewText.includes('docs'), aliceNewText.slice(0, 160));
  const aliceWrite2 = await fetch(BASE_A + '/files/media/x.txt', { method: 'PUT', headers: A, body: 'x' });
  ok('new read-only flag applies immediately', aliceWrite2.status === 403, String(aliceWrite2.status));
  await aliceWrite2.arrayBuffer();

  // password rotation and account deletion
  const rotated = await req(BASE_A, '/api/settings', {
    method: 'PATCH', body: { accounts: [{ id: 'acc-alice', username: 'alice', password: 'alice-new', readOnly: true, roots: [{ name: 'media', path: docs2 }] }] },
  });
  ok('owner can rotate passwords and delete members', rotated.status === 200 && rotated.data.settings.accounts.length === 1, `${rotated.status}`);
  const oldPw = await fetch(BASE_A + '/files/', { method: 'OPTIONS', headers: A });
  ok('old member password is rejected', oldPw.status === 401, String(oldPw.status));
  await oldPw.arrayBuffer();
  const newPw = await fetch(BASE_A + '/files/', { method: 'OPTIONS', headers: { Authorization: basic('alice', 'alice-new') } });
  ok('new member password works', newPw.status === 200, String(newPw.status));
  await newPw.arrayBuffer();
  const bobGone = await fetch(BASE_A + '/files/', { method: 'OPTIONS', headers: B });
  ok('deleted member is rejected', bobGone.status === 401, String(bobGone.status));
  await bobGone.arrayBuffer();
} finally {
  for (const n of nodes) { try { n.kill(); } catch { /* ignore */ } }
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} account checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
