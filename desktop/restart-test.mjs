// Restart-path test: changing a startup setting must restart the Tauri app and
// bring the node back on the new port, then reset back to auto.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HERE = process.cwd();
const EXE = path.join(HERE, 'src-tauri', 'target', 'debug', 'davx-desktop.exe');
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-restart-data-'));
const CDP_PORT = 9227;
const AUTH = 'Basic ' + Buffer.from('davx:davx').toString('base64');
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
};

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

async function findTarget() {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    return list.find((t) => t.type === 'page' && /127\.0\.0\.1/.test(t.url || ''));
  } catch { return null; }
}

async function connect() {
  let target;
  for (let i = 0; i < 120 && !target; i++) { target = await findTarget(); if (!target) await sleep(250); }
  if (!target) throw new Error('no CDP page target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJS = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Runtime.enable');
  for (let i = 0; i < 150; i++) {
    try {
      if (await evalJS(`document.readyState === 'complete' && !!document.getElementById('localDavHint')`)) break;
    } catch { /* page navigating */ }
    await sleep(200);
  }
  let hint = '';
  for (let i = 0; i < 100; i++) {
    try {
      hint = await evalJS(`document.getElementById('localDavHint').textContent`);
      if (/\/dav\//.test(hint)) break;
    } catch { /* loading */ }
    await sleep(150);
  }
  return { ws, evalJS, hint, id: target.id };
}

async function waitRestart(previous) {
  // the restarted process brings a new WebView2 target
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    const t = await findTarget();
    if (!t || t.id === previous.id) continue;
    try {
      const c = await connect();
      if (c.hint) return c;
      c.ws.close();
    } catch { /* mid-boot target */ }
  }
  throw new Error('app did not come back after restart');
}

function closeAll() {
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-Process davx-desktop -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() | Out-Null }; Start-Sleep -Milliseconds 800; Get-Process davx-desktop -ErrorAction SilentlyContinue | Stop-Process -Force"]);
  } catch { /* ignore */ }
}

let child;
let current;
try {
  if (!fs.existsSync(EXE)) throw new Error(`missing exe: ${EXE}`);
  child = spawn(EXE, [], {
    stdio: 'ignore',
    env: {
      ...process.env,
      DAVX_APP_DATA: TEST_DATA,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT} --remote-allow-origins=*`,
    },
  });
  current = await connect();
  const first = current.hint.match(/:(\d+)\/dav\//);
  ok('app starts with a local DAV port', !!first, current.hint);
  const firstPort = first ? Number(first[1]) : 0;
  const origin = `http://127.0.0.1:${firstPort}`;

  const fixed = await freePort();
  const patch = await fetch(`${origin}/api/settings`, {
    method: 'PATCH',
    headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: { port: fixed } }),
  });
  const patchJson = await patch.json();
  ok('port change is saved as restart-required', patch.ok && patchJson.restartRequired.includes('server.port'), JSON.stringify(patchJson.restartRequired));

  const prev = { id: current.id };
  current.ws.close();
  const restart = await fetch(`${origin}/api/settings/restart`, { method: 'POST', headers: { Authorization: AUTH } });
  ok('supervised node accepts restart', restart.ok, String(restart.status));
  await restart.arrayBuffer();

  current = await waitRestart(prev);
  const second = current.hint.match(/:(\d+)\/dav\//);
  ok('restarted app binds the configured port', second && Number(second[1]) === fixed, `${current.hint} want=${fixed}`);
  const origin2 = `http://127.0.0.1:${second ? second[1] : 0}`;
  const s = await (await fetch(`${origin2}/api/settings`, { headers: { Authorization: AUTH } })).json();
  ok('settings survived the restart', Number(s.settings.server.port) === fixed && s.runtime.port === fixed, JSON.stringify(s.settings.server));

  // reset to auto and restart again
  const reset = await fetch(`${origin2}/api/settings`, {
    method: 'PATCH', headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ server: { port: 0 } }),
  });
  await reset.arrayBuffer();
  const prev2 = { id: current.id };
  current.ws.close();
  const restart2 = await fetch(`${origin2}/api/settings/restart`, { method: 'POST', headers: { Authorization: AUTH } });
  await restart2.arrayBuffer();
  current = await waitRestart(prev2);
  const third = current.hint.match(/:(\d+)\/dav\//);
  ok('auto port picks a fresh port after restart', third && Number(third[1]) !== fixed, current.hint);
} finally {
  try { current?.ws?.close(); } catch { /* ignore */ }
  closeAll();
  try { child?.kill(); } catch { /* ignore */ }
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} restart checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
