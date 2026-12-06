// Two-node end-to-end run over raw CDP (no puppeteer dependency).
// Starts a second davx node, then drives the first node's UI:
// local pane = this node's embedded DAV, remote pane = the second node.
// Usage: node scripts/ui-e2e.mjs   (first node must already be running)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const APP = (process.env.DAVX_BASE || `http://127.0.0.1:${process.env.PORT || 8787}/`).replace(/\/?$/, '/');
const USER = process.env.DAVX_USER || 'davx';
const PASS = process.env.DAVX_PASS || 'davx';
const AUTH = 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64');
const rawFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => rawFetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: AUTH } });
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const B_PORT = 9000 + (process.pid % 500);
const TAG = `ui-${Date.now().toString(36)}`;
const B_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-b-'));
const FS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-ui-fs-'));
fs.writeFileSync(path.join(FS_DIR, 'sample.txt'), 'local-fs\n');
for (let i = 1; i <= 40; i++) fs.writeFileSync(path.join(FS_DIR, `f${String(i).padStart(2, '0')}.txt`), 'x');
const fsRootDrive = path.parse(FS_DIR).root;
const fsDrive = fsRootDrive.replace(/[\\/]+$/, '');
const fsRest = FS_DIR.slice(fsRootDrive.length).split(path.sep).join('/');
const FS_VIRTUAL = `/${fsDrive}${fsRest ? `/${fsRest}` : ''}`;
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-chrome-'));
const SHOTS = path.resolve('docs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
};

// ---------- seed + start node B ----------
fs.mkdirSync(path.join(B_ROOT, `${TAG}-seed`, 'deep'), { recursive: true });
fs.writeFileSync(path.join(B_ROOT, `${TAG}-seed`, 'note.txt'), 'b-seed\n');
fs.writeFileSync(path.join(B_ROOT, `${TAG}-seed`, 'deep', 'inner.txt'), 'b-inner\n');
fs.writeFileSync(path.join(B_ROOT, `${TAG}-remote.txt`), 'b-file\n');
fs.writeFileSync(path.join(B_ROOT, `${TAG}-big.bin`), Buffer.alloc(1024 * 1024, 9));

const nodeB = spawn(process.execPath, ['server/index.js'], {
  cwd: process.cwd(),
  env: { ...process.env, PORT: String(B_PORT), DAVX_ROOT: B_ROOT, DAVX_USER: USER, DAVX_PASS: PASS, DAVX_ALLOW_REMOTE_FILES: '1' },
  stdio: 'ignore',
});
let chrome;
let ws;

async function waitB() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${B_PORT}/`)).ok) return true; } catch { /* not up */ }
    await sleep(150);
  }
  return false;
}

async function nodeApi(connectBody) {
  const c = await (await fetch(APP + 'api/connect', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(connectBody),
  })).json();
  return c;
}

async function nodeGet(session, p) {
  return fetch(APP + `api/download?path=${encodeURIComponent(p)}`, { headers: { 'x-dav-session': session } });
}

try {
  if (!(await waitB())) throw new Error(`second davx node failed to start on :${B_PORT}`);

  chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${9333 + (process.pid % 200)}`, `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
    '--window-size=1500,1000', 'about:blank',
  ], { stdio: 'ignore' });
  const CDP_PORT = 9333 + (process.pid % 200);

  let target;
  for (let i = 0; i < 80 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch { /* not up yet */ }
    if (!target) await sleep(150);
  }
  if (!target) throw new Error('Chrome DevTools endpoint never came up');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(m.error.message)) : res(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      pageErrors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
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
  const until = async (expr, timeout = 8000, label = expr) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evalJS(expr)) return true;
      await sleep(100);
    }
    throw new Error(`timeout waiting for ${label}`);
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
  };
  const click = (sel) => evalJS(`(()=>{const n=document.querySelector(${JSON.stringify(sel)});if(!n)throw new Error('no ${sel}');n.click();return true})()`);
  const setVal = (sel, value, evt = 'input') => evalJS(
    `(()=>{const n=document.querySelector(${JSON.stringify(sel)});n.value=${JSON.stringify(value)};n.dispatchEvent(new Event(${JSON.stringify(evt)},{bubbles:true}));return n.value})()`,
  );
  const rows = (side) => evalJS(`[...document.querySelectorAll('#body${side} .row')].map(r=>({p:r.dataset.path,n:r.querySelector('.label').textContent,d:r.dataset.dir}))`);
  const doneCount = () => evalJS(`document.querySelectorAll('#tasksBody .task.done').length`);
  const taskCount = () => evalJS(`document.querySelectorAll('#tasksBody .task').length`);
  const waitDone = async (n) => until(`document.querySelectorAll('#tasksBody .task.done').length >= ${n}`, 15000, `done tasks ${n}`);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');
  await send('Network.enable');
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: AUTH } });
  await send('Page.navigate', { url: APP });
  await until(`document.readyState === 'complete' && !!document.getElementById('localDavHint')`);

  // 1. local pane boots against this node's embedded DAV
  await until(`document.getElementById('localDavHint').textContent.includes('/dav/')`, 10000);
  const boot = await evalJS(`({
    path: document.getElementById('localPath').value,
    hint: document.getElementById('localDavHint').textContent,
    remoteTitle: document.querySelector('#bodyRemote .state h3')?.textContent,
    noHead: document.getElementById('tableRemote').classList.contains('no-head'),
    sendRightDisabled: document.getElementById('sendRight').disabled,
    sendLeftDisabled: document.getElementById('sendLeft').disabled
  })`);
  ok('local pane auto-connects to embedded DAV', boot.path === '/' && /\/dav\/$/.test(boot.hint), JSON.stringify(boot));
  ok('remote starts disconnected with empty state', boot.remoteTitle === '未连接' && boot.noHead && boot.sendRightDisabled && boot.sendLeftDisabled, JSON.stringify(boot));
  await shot('shot-e2e-1-local.png');

  // local pane can switch to the machine filesystem and browse any directory
  await until(`!document.getElementById('localSource').hidden`, 10000, 'local source toggle');
  await click('#localSource button[data-src="fs"]');
  await until(`/^[A-Za-z]:[\\\\/]/.test(document.getElementById('localPath').value)`, 10000, 'local fs root');
  const fsView = await evalJS(`({
    path: document.getElementById('localPath').value,
    roots: !document.getElementById('localRoots').hidden,
    active: document.querySelector('#localSource button[data-src="fs"]').classList.contains('active')
  })`);
  ok('local files mode browses the machine', fsView.roots === true && fsView.active === true && /^[A-Za-z]:[\\/]/.test(fsView.path), JSON.stringify(fsView));
  await shot('shot-e2e-1-fs.png');
  await setVal('#localPath', FS_DIR);
  await evalJS(`document.getElementById('localPath').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(`[...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent==='sample.txt')`, 10000, 'local fs temp dir');
  ok('local files mode opens any absolute directory', true);
  const fsList = await (await fetch(`${APP}api/local/list?path=${encodeURIComponent(FS_DIR)}`)).json();
  const scrolled = await evalJS(`(()=>{const b=document.getElementById('bodyLocal');b.scrollTop=250;
    return {top:b.scrollTop,client:b.clientHeight,total:b.scrollHeight,page:window.scrollY,
      topbar:Math.round(document.querySelector('.topbar').getBoundingClientRect().top),
      rows:document.querySelectorAll('#bodyLocal .row').length,filter:document.getElementById('filterLocal').value,
      overflow:getComputedStyle(b).overflow,tbodyFlex:getComputedStyle(b).flex}})()`);
  ok('local file list scrolls inside its pane', scrolled.total > scrolled.client && scrolled.top > 0 && scrolled.page === 0 && scrolled.topbar >= 0, JSON.stringify({scrolled,api:fsList.items?.length}));
  await click('#localSource button[data-src="node"]');
  await until(`document.getElementById('localPath').value === '/'`, 10000, 'node store back');
  ok('switching back to the node store works', true);

  // 2. browser drops a file onto the local pane -> upload into embedded DAV
  const localFile = `${TAG}-local.txt`;
  await evalJS(`(()=>{
    const dt=new DataTransfer();
    dt.items.add(new File(['from browser\\n'], ${JSON.stringify(localFile)}, {type:'text/plain'}));
    document.getElementById('paneLocal').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));
    return true})()`);
  await until(`[...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent===${JSON.stringify(localFile)})`, 10000, 'local upload row');
  ok('browser upload lands in embedded DAV', true);

  // 3. connect the remote pane to node B
  await click('#btnConnect');
  await until(`document.getElementById('dlgConnect').open`);
  await setVal('#connectForm input[name=baseUrl]', `http://127.0.0.1:${B_PORT}/dav/`);
  await setVal('#connectForm input[name=username]', USER);
  await setVal('#connectForm input[name=password]', PASS);
  await click('#btnConnectSubmit');
  await until(`document.querySelectorAll('#bodyRemote .row').length >= 3`, 10000, 'remote rows');
  const remote = await rows('Remote');
  const names = remote.map((r) => r.n);
  ok('remote node lists seeded content', names.includes(`${TAG}-remote.txt`) && names.includes(`${TAG}-seed`) && names.includes(`${TAG}-big.bin`), JSON.stringify(names));
  ok('remote badge shows the host', (await evalJS(`document.getElementById('serverName').textContent`)) === `127.0.0.1:${B_PORT}`);

  await until(`!document.getElementById('remoteSource').hidden`, 12000, 'remote files channel');
  ok('peer exposes its files channel', true);
  await click('#remoteSource button[data-src="files"]');
  await until(`document.getElementById('remotePath').value === '/' && document.querySelectorAll('#bodyRemote .row').length >= 1`, 15000, 'peer drives');
  const driveRows = await rows('Remote');
  ok('peer files root lists drives', driveRows.some((r) => /^[A-Z]:$/.test(r.n)), JSON.stringify(driveRows.map((r) => r.n)));
  await setVal('#remotePath', FS_VIRTUAL);
  await evalJS(`document.getElementById('remotePath').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(`document.getElementById('remotePath').value === ${JSON.stringify(FS_VIRTUAL)} && [...document.querySelectorAll('#bodyRemote .row .label')].some(n=>n.textContent==='sample.txt')`, 15000, 'peer fs dir');
  ok('remote files mode browses the peer machine', true);
  await shot('shot-e2e-2-remote-files.png');
  await click('#remoteSource button[data-src="store"]');
  await until(`document.getElementById('remotePath').value === '/' && [...document.querySelectorAll('#bodyRemote .row .label')].some(n=>n.textContent===${JSON.stringify(`${TAG}-seed`)})`, 12000, 'remote store back');
  ok('switching back to the remote store works', true);
  await shot('shot-e2e-2-two-nodes.png');

  // 4. remote -> local copy through the server (no browser relay)
  await click(`#bodyRemote .row[data-path="/${TAG}-remote.txt"] .c-check input`);
  await sleep(120);
  const leftState = await evalJS(`({disabled:document.getElementById('sendLeft').disabled,title:document.getElementById('sendLeft').title})`);
  ok('remote selection arms copy-to-local', leftState.disabled === false && leftState.title.includes('下载'), JSON.stringify(leftState));
  const d1 = await doneCount();
  await click('#sendLeft');
  await waitDone(d1 + 1);
  await until(`[...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent===${JSON.stringify(`${TAG}-remote.txt`)})`, 10000, 'local copy row');
  const emb = await nodeApi({ embedded: true });
  const got1 = await (await nodeGet(emb.session, `/${TAG}-remote.txt`)).text();
  ok('remote -> local bytes are server-side and intact', got1 === 'b-file\n', JSON.stringify(got1));

  // 5. local -> remote copy, including the double-click / busy guard
  await click(`#bodyLocal .row[data-path="/${localFile}"] .c-check input`);
  await sleep(120);
  const d2 = await doneCount();
  await evalJS(`(()=>{const b=document.getElementById('sendRight');b.click();b.click();return true})()`);
  await waitDone(d2 + 1);
  await sleep(600);
  ok('transfer lock prevents duplicate copies', (await doneCount()) === d2 + 1, `${d2} -> ${await doneCount()}`);
  const onB = fs.readFileSync(path.join(B_ROOT, localFile), 'utf8');
  ok('local -> remote bytes land on the peer disk', onB === 'from browser\n', JSON.stringify(onB));

  // 6. directory copy (server-side recursive)
  await click(`#bodyRemote .row[data-path="/${TAG}-seed"] .c-check input`);
  await sleep(120);
  const d3 = await doneCount();
  await click('#sendLeft');
  await waitDone(d3 + 1);
  await until(`[...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent===${JSON.stringify(`${TAG}-seed`)})`, 10000, 'local seed row');
  const gotSeed = await (await nodeGet(emb.session, `/${TAG}-seed/note.txt`)).text();
  ok('directory copy recreates the tree', gotSeed === 'b-seed\n', JSON.stringify(gotSeed));

  // 7. filter / sort / select-all
  await setVal('#filterRemote', 'big');
  await sleep(150);
  const filtered = await rows('Remote');
  ok('filter by name', filtered.length === 1 && filtered[0].n === `${TAG}-big.bin`, JSON.stringify(filtered.map((r) => r.n)));
  await setVal('#filterRemote', '');
  await sleep(150);
  await click('.sortable[data-sort="size"][data-pane="remote"]');
  await click('.sortable[data-sort="size"][data-pane="remote"]');
  await sleep(200);
  const bySize = (await rows('Remote')).filter((r) => r.d === '0');
  ok('size sort desc puts the 1 MB file first', bySize[0].n === `${TAG}-big.bin`, JSON.stringify(bySize.map((r) => r.n)));
  await click('#checkAllRemote');
  await sleep(150);
  const allSel = await evalJS(`({mixed:document.getElementById('checkAllRemote').indeterminate,count:document.querySelectorAll('#bodyRemote .row.selected').length,label:document.getElementById('sendLeftLabel').textContent,leftDisabled:document.getElementById('sendLeft').disabled})`);
  ok('select-all reflects on header and rows', !allSel.mixed && allSel.count >= 3 && allSel.leftDisabled === false && /接收/.test(allSel.label), JSON.stringify(allSel));
  await click('#checkAllRemote');
  await sleep(150);
  ok('select-all cleared', (await evalJS(`document.querySelectorAll('#bodyRemote .row.selected').length`)) === 0);

  // 8. navigation on both panes
  await click(`#bodyRemote .row[data-path="/${TAG}-seed"] .c-name`);
  await until(`document.getElementById('remotePath').value === ${JSON.stringify(`/${TAG}-seed`)}`);
  ok('remote enters a subdirectory', (await rows('Remote')).some((r) => r.n === 'note.txt'));
  await setVal('#remotePath', `/${TAG}-seed/deep`);
  await evalJS(`document.getElementById('remotePath').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(`document.getElementById('remotePath').value === ${JSON.stringify(`/${TAG}-seed/deep`)} && [...document.querySelectorAll('#bodyRemote .row .label')].some(n=>n.textContent==='inner.txt')`);
  ok('remote path bar opens any nested directory', true);
  await click('#remoteUp');
  await until(`document.getElementById('remotePath').value === ${JSON.stringify(`/${TAG}-seed`)}`);
  await click('#remoteUp');
  await until(`document.getElementById('remotePath').value === '/'`);
  await setVal('#localPath', `/${TAG}-seed`);
  await evalJS(`document.getElementById('localPath').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(`document.getElementById('localPath').value === ${JSON.stringify(`/${TAG}-seed`)} && [...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent==='note.txt')`);
  ok('local path input opens a directory', true);
  await click('#localUp');
  await until(`document.getElementById('localPath').value === '/'`);

  // 9. drag & drop across panes + same-side ignore
  const beforeDrop = await taskCount();
  await evalJS(`(()=>{const dt=new DataTransfer();dt.setData('application/x-davx',JSON.stringify({side:'remote',paths:['/${TAG}-remote.txt']}));
    document.getElementById('paneRemote').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true})()`);
  await sleep(700);
  ok('same-side drop ignored', (await taskCount()) === beforeDrop, `${beforeDrop} -> ${await taskCount()}`);
  await evalJS(`(()=>{const dt=new DataTransfer();dt.setData('application/x-davx',JSON.stringify({side:'local',paths:['/${localFile}']}));
    document.getElementById('paneRemote').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return true})()`);
  await until(`document.querySelectorAll('#tasksBody .task').length > ${beforeDrop}`, 10000, 'drop copy task');
  await sleep(800);
  ok('cross-side drop starts a server-side copy', (await taskCount()) === beforeDrop + 1, `${beforeDrop} -> ${await taskCount()}`);

  // 10. settings modal (web node: desktop-only controls hidden)
  await click('#btnSettings');
  await until(`document.getElementById('dlgSettings').open`, 10000, 'settings open');
  const sm = await evalJS(`({
    title: document.querySelector('#dlgSettings h3').textContent,
    nav: [...document.querySelectorAll('#settingsNav button')].map(b=>b.textContent),
    desktopHidden: document.querySelector('.desktop-only').hidden,
    webNote: !document.getElementById('webOnlyNote').hidden,
    mode: document.getElementById('aboutMode').textContent,
    runtime: document.getElementById('setRuntimeAddr').textContent
  })`);
  ok('settings modal opens with all sections', sm.title === '设置' && sm.nav.length === 8, JSON.stringify(sm));
  ok('web node hides desktop startup controls', sm.desktopHidden === true && sm.webNote === true && sm.mode === '网页节点', JSON.stringify(sm));
  await click('#settingsNav button[data-sec="transfer"]');
  await sleep(120);
  const tr = await evalJS(`({
    visible: ![...document.querySelectorAll('.settings-sec')].find(s=>s.dataset.sec==='transfer').hidden,
    conflict: document.getElementById('setConflict').value,
    concurrency: document.getElementById('setConcurrency').value
  })`);
  ok('settings sections switch and load values', tr.visible && tr.conflict === 'overwrite' && tr.concurrency === '2', JSON.stringify(tr));
  await click('#settingsCancel');
  await sleep(100);
  ok('settings closes without changes', !(await evalJS(`document.getElementById('dlgSettings').open`)));

  // 11. error state + recovery
  await setVal('#remotePath', '/missing-dir-xyz');
  await evalJS(`document.getElementById('remotePath').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await until(`document.querySelector('#bodyRemote .state h3')?.textContent === '无法读取目录'`);
  await shot('shot-e2e-3-error.png');
  await click('#bodyRemote .state button');
  await until(`document.getElementById('remotePath').value === '/'`);

  // 11. expired session recovery
  await evalJS(`(()=>{window.__realFetch=window.fetch;window.fetch=async(u,o)=>{
    if(String(u).startsWith('/api/list'))return new Response(JSON.stringify({error:'会话不存在或已失效，请重新连接'}),{status:401,headers:{'Content-Type':'application/json'}});
    return window.__realFetch(u,o)};return true})()`);
  await click('#btnRefreshAll');
  await until(`document.querySelector('#bodyRemote .state h3')?.textContent === '会话已失效'`);
  const expired = await evalJS(`({server:document.getElementById('serverName').textContent,label:document.querySelector('#bodyRemote .state button').textContent})`);
  ok('expired session prompts reconnect', expired.server === '未连接' && expired.label === '重新连接', JSON.stringify(expired));
  await click('#bodyRemote .state button');
  await until(`document.getElementById('dlgConnect').open`);
  ok('reconnect opens the dialog', true);
  await evalJS(`window.fetch=window.__realFetch;document.getElementById('dlgConnect').close();true`);

  await shot('shot-e2e-4-final.png');
  ok('no page errors', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 4)));

  // cleanup this node's store
  const rootList = await (await fetch(APP + 'api/list?path=/', { headers: { 'x-dav-session': emb.session } })).json();
  const mine = (rootList.items || []).filter((i) => i.name.startsWith(TAG)).map((i) => i.path);
  if (mine.length) {
    await fetch(APP + 'api/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dav-session': emb.session },
      body: JSON.stringify({ paths: mine }),
    });
  }
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  chrome?.kill();
  nodeB.kill();
  await sleep(300);
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.rmSync(B_ROOT, { recursive: true, force: true });
  fs.rmSync(FS_DIR, { recursive: true, force: true });
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} UI checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
