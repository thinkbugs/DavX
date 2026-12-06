// Update pipeline smoke: check / silent download / pending handoff / error paths.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const zipBody = Buffer.from('PK\x03\x04 davx fake portable payload\n'.repeat(200));
const goodSha = crypto.createHash('sha256').update(zipBody).digest('hex');

let pass = 0;
let fail = 0;
function ok(cond, msg, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${msg}`); }
  else { fail++; console.log(`  FAIL ${msg}${extra ? ' :: ' + extra : ''}`); }
}

let latest = null;
let latestStatus = 200;
let apiRelease = null;
let asset = { status: 200, body: zipBody };
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/latest.json')) {
    if (!latest) {
      res.writeHead(latestStatus).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(latest));
    return;
  }
  if (req.url.startsWith('/asset.zip')) {
    res.writeHead(asset.status, { 'Content-Type': 'application/zip' });
    res.end(asset.body);
    return;
  }
  if (req.url.startsWith('/repos/thinkbugs/DavX/releases/latest')) {
    if (!apiRelease) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(apiRelease));
    return;
  }
  if (req.url.includes('/releases/assets/1')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(JSON.stringify({
      version: '1.4.0',
      notes: 'api flow',
      url: 'https://github.com/thinkbugs/DavX/releases/download/v1.4.0/DavX-1.4.0-setup.exe',
      sha256: goodSha,
    }));
    return;
  }
  if (req.url.includes('/releases/assets/2')) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(zipBody);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
process.env.DAVX_UPDATE_URL = `${base}/latest.json`;

let seq = 0;
async function loadUpdater() {
  const href = pathToFileURL(path.join(root, 'server', 'update.js')).href + `?case=${seq++}`;
  return import(href);
}

const mod = await loadUpdater();
const { compareVersions, createUpdater } = mod;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'davx-upd-'));
}

console.log('# version compare');
ok(compareVersions('1.0.0', '1.0.0') === 0, 'equal versions');
ok(compareVersions('0.2.0', '0.10.0') < 0, 'minor 10 > 2');
ok(compareVersions('v2.1.3', '2.1.2') > 0, 'v prefix + patch');
ok(compareVersions('1.2', '1.2.0') === 0, 'missing patch is zero');

console.log('# no release');
latest = null;
latestStatus = 404;
{
  const dir = tempDir();
  const u = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'no-release', 'state no-release', s.state);
  ok(s.available === false, 'not available');
}

console.log('# newer release downloads silently');
latest = { version: '1.1.0', notes: 'fixes', url: '/asset.zip', sha256: goodSha };
{
  const dir = tempDir();
  const u = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'downloaded', 'state downloaded', `${s.state} ${s.error}`);
  ok(s.available === true && s.latest === '1.1.0', 'latest 1.1.0 available');
  ok(Boolean(s.pending && s.pending.version === '1.1.0'), 'pending recorded');
  const { file, json } = u.pendingPaths();
  ok(fs.existsSync(file) && fs.existsSync(json), 'pending payload + manifest on disk');
  if (fs.existsSync(file)) {
    ok(fs.readFileSync(file).equals(zipBody), 'downloaded bytes match');
    const info = JSON.parse(fs.readFileSync(json, 'utf8'));
    ok(info.sha256 === goodSha && info.version === '1.1.0' && info.file === 'pending-update.zip', 'pending manifest fields');
  }
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'update-status.json'), 'utf8'));
  ok(st.state === 'downloaded' && st.current === '1.0.0', 'status persisted');
}

console.log('# restart picks up pending');
{
  const dir = tempDir();
  const u1 = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  await u1.check();
  const u2 = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = u2.status();
  ok(s.state === 'downloaded' && s.available === true, 'loadStatus sees pending', s.state);
  ok(s.pending && s.pending.sha256 === goodSha, 'pending hash survives restart');
}

console.log('# sha mismatch is rejected');
latest = { version: '1.2.0', notes: '', url: '/asset.zip', sha256: 'f'.repeat(64) };
{
  const dir = tempDir();
  const u = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'error', 'state error', `${s.state} ${s.error}`);
  ok(/SHA-256/.test(s.error || ''), 'error mentions sha', s.error);
  ok(!fs.existsSync(u.pendingPaths().file), 'no pending payload kept');
}

console.log('# missing hash / bad url');
latest = { version: '1.3.0', notes: '', url: '/asset.zip' };
{
  const u = createUpdater({ dataDir: tempDir(), currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'error' && /SHA-256/.test(s.error || ''), 'missing sha errors', s.error);
}
latest = { version: '1.3.0', notes: '', url: 'ftp://example.com/a.zip', sha256: goodSha };
{
  const u = createUpdater({ dataDir: tempDir(), currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'error' && /协议/.test(s.error || ''), 'non-http protocol rejected', s.error);
}

console.log('# current version cleans stale pending');
latest = { version: '1.0.0', notes: '', url: '/asset.zip', sha256: goodSha };
{
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'pending-update.zip'), 'old');
  fs.writeFileSync(path.join(dir, 'pending-update.json'), JSON.stringify({ version: '1.0.0', sha256: goodSha }));
  const u = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'current', 'state current', s.state);
  ok(s.available === false, 'not available');
  ok(!fs.existsSync(path.join(dir, 'pending-update.zip')), 'stale pending removed');
}

console.log('# web mode never downloads');
latest = { version: '1.1.0', notes: 'x', url: '/asset.zip', sha256: goodSha };
{
  const dir = tempDir();
  const u = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: false, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'available', 'state available', s.state);
  ok(s.available === true && !s.pending, 'available without pending');
  ok(!fs.existsSync(u.pendingPaths().file), 'no payload in web mode');
  ok(s.desktop === false, 'desktop flag false');
}

console.log('# existing pending is reused (no re-download)');
latest = { version: '1.1.0', notes: 'fixes', url: '/asset.zip', sha256: goodSha };
{
  const dir = tempDir();
  const u = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  await u.check();
  asset = { status: 500, body: Buffer.from('should not download') };
  const u2 = createUpdater({ dataDir: dir, currentVersion: '1.0.0', desktop: true, autoCheck: false });
  const s = await u2.check();
  ok(s.state === 'downloaded' && !s.error, 'reuses pending without fetch', `${s.state} ${s.error}`);
  asset = { status: 200, body: zipBody };
}

console.log('# GitHub API flow (api.github.com + asset endpoints)');
delete process.env.DAVX_UPDATE_URL;
process.env.DAVX_UPDATE_API = base;
const apiMod = await import(pathToFileURL(path.join(root, 'server', 'update.js')).href + `?api=${seq++}`);
apiRelease = {
  tag_name: 'v1.4.0',
  body: 'release body',
  assets: [
    { id: 1, name: 'latest.json' },
    { id: 2, name: 'DavX-1.4.0-setup.exe' },
  ],
};
{
  const dir = tempDir();
  const u = apiMod.createUpdater({ dataDir: dir, currentVersion: '1.3.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'downloaded' && s.latest === '1.4.0', 'API release downloads the installer asset', `${s.state} ${s.error}`);
  const file = u.pendingPaths().file;
  ok(fs.existsSync(file) && fs.readFileSync(file).equals(zipBody), 'API asset bytes match');
}
apiRelease = null;
{
  const u = apiMod.createUpdater({ dataDir: tempDir(), currentVersion: '1.3.0', desktop: true, autoCheck: false });
  const s = await u.check();
  ok(s.state === 'no-release' && s.available === false, 'API 404 -> no release', s.state);
}

console.log('# non-Windows platforms stay manual');
{
  const darwinMod = await import(pathToFileURL(path.join(root, 'server', 'update.js')).href + `?darwin=${seq++}`);
  const u = darwinMod.createUpdater({ dataDir: tempDir(), currentVersion: '1.0.0', desktop: true, platform: 'darwin', autoCheck: false });
  const s = await u.check();
  ok(s.state === 'unsupported' && s.platform === 'darwin', 'darwin update state unsupported', `${s.state}/${s.platform}`);
  ok(!fs.existsSync(u.pendingPaths().file), 'darwin never downloads');
}

server.close();
console.log(`\nupdate smoke: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
