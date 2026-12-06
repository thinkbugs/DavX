// Desktop smoke: launch the Tauri exe, inspect the real WebView2, capture
// window + page screenshots, then close and prove the Node sidecar is gone.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HERE = process.cwd();
const REPO = path.resolve(HERE, '..');
const EXE = path.join(HERE, 'src-tauri', 'target', 'debug', 'davx-desktop.exe');
const DOCS = path.join(REPO, 'docs');
const TEST_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-test-data-'));
const STORE = path.join(TEST_DATA, 'data');
const FS_TEST = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-verify-fs-'));
fs.writeFileSync(path.join(FS_TEST, 'sample.txt'), 'desktop-fs\n');
for (let i = 1; i <= 40; i++) fs.writeFileSync(path.join(FS_TEST, `f${String(i).padStart(2, '0')}.txt`), 'x');
const CDP_PORT = 9224;
const TAG = `desk-${Date.now().toString(36)}`;
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail });
  if (!cond) console.log(`FAIL  ${name}  ${detail}`);
};

if (!fs.existsSync(EXE)) {
  console.error(`missing exe: ${EXE}`);
  process.exit(1);
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(500, () => { s.destroy(); resolve(false); });
  });
}

let child;
let peer;
let peerRoot = '';
let ws;
try {
  child = spawn(EXE, [], {
    detached: false,
    stdio: 'ignore',
    env: {
      ...process.env,
      DAVX_APP_DATA: TEST_DATA,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT} --remote-allow-origins=*`,
    },
  });
  ok('desktop process launched', !!child.pid, String(child.pid));

  let target;
  for (let i = 0; i < 120 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && /127\.0\.0\.1/.test(t.url || ''));
    } catch { /* webview not up yet */ }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error('WebView2 CDP target never appeared');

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
  const until = async (expr, timeout = 15000, label = expr) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await evalJS(expr)) return true;
      await sleep(120);
    }
    throw new Error(`timeout waiting for ${label}`);
  };
  await send('Page.enable');
  await send('Runtime.enable');

  await until(`document.readyState === 'complete' && !!document.getElementById('localDavHint')`);
  await until(`!document.getElementById('localSource').hidden && /^[A-Za-z]:/.test(document.getElementById('localPath').value)`, 20000, 'local files default');

  const ui = await evalJS(`({
    title: document.title,
    href: location.href,
    localPath: document.getElementById('localPath').value,
    hint: document.getElementById('localDavHint').textContent,
    sourceVisible: !document.getElementById('localSource').hidden,
    fsActive: document.querySelector('#localSource button[data-src="fs"]').classList.contains('active'),
    roots: !document.getElementById('localRoots').hidden,
    remoteTitle: document.querySelector('#bodyRemote .state h3')?.textContent || '',
    sendRightDisabled: document.getElementById('sendRight').disabled,
    sendLeftDisabled: document.getElementById('sendLeft').disabled
  })`);
  ok('window loads the DavX UI', ui.title === 'DavX · 文件传输' && /^[A-Za-z]:/.test(ui.localPath), JSON.stringify(ui));
  ok('desktop token is stripped from the address', !ui.href.includes('_davx_token'), ui.href);
  ok('desktop defaults to browsing the machine', ui.sourceVisible && ui.fsActive && ui.roots, JSON.stringify(ui));
  ok('remote pane starts disconnected', ui.remoteTitle === '未连接' && ui.sendRightDisabled && ui.sendLeftDisabled, JSON.stringify(ui));
  const bottom = await evalJS(`(()=>{const t=document.querySelector('.tasks').getBoundingClientRect();
    return {top:Math.round(t.top),bottom:Math.round(t.bottom),h:Math.round(t.height),inner:innerHeight,text:document.getElementById('tasksSummary').textContent}})()`);
  ok('bottom task panel is fully visible', bottom.h >= 40 && bottom.bottom <= bottom.inner, JSON.stringify(bottom));

  await evalJS(`(()=>{const p=document.getElementById('localPath');
    p.value=${JSON.stringify(FS_TEST)};
    p.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));return true})()`);
  await until(`[...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent==='sample.txt')`, 12000, 'local fs sample');
  ok('desktop can open any local directory', true);
  const scrolled = await evalJS(`(()=>{const b=document.getElementById('bodyLocal');b.scrollTop=250;
    return {top:b.scrollTop,client:b.clientHeight,total:b.scrollHeight,page:window.scrollY,topbar:Math.round(document.querySelector('.topbar').getBoundingClientRect().top)}})()`);
  ok('desktop file list scrolls inside its pane', scrolled.total > scrolled.client && scrolled.top > 0 && scrolled.page === 0 && scrolled.topbar >= 0, JSON.stringify(scrolled));
  const fsShot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(DOCS, 'shot-desktop-fs.png'), Buffer.from(fsShot.data, 'base64'));

  await evalJS(`document.querySelector('#localSource button[data-src="node"]').click()`);
  await until(`document.getElementById('localPath').value === '/'`, 15000, 'node store');
  const nodeUi = await evalJS(`({
    hint: document.getElementById('localDavHint').textContent,
    active: document.querySelector('#localSource button[data-src="node"]').classList.contains('active'),
    error: document.querySelector('#bodyLocal .state h3')?.textContent || ''
  })`);
  ok('node store reachable from the source toggle', nodeUi.active && /\/dav\/$/.test(nodeUi.hint) && !/不可用|无法读取/.test(nodeUi.error), JSON.stringify(nodeUi));

  const origin = new URL(ui.href).origin;
  const noAuth = await fetch(origin + '/');
  ok('node still refuses anonymous access', noAuth.status === 401, String(noAuth.status));
  await noAuth.arrayBuffer();
  const basic = Buffer.from('davx:davx').toString('base64');
  const withAuth = await fetch(origin + '/', { headers: { Authorization: `Basic ${basic}` } });
  ok('DAV credentials still work', withAuth.status === 200, String(withAuth.status));
  await withAuth.arrayBuffer();
  const dav = await fetch(origin + '/dav/', { method: 'OPTIONS', headers: { Authorization: `Basic ${basic}` } });
  ok('embedded /dav answers OPTIONS', dav.status === 200 && /1/.test(dav.headers.get('dav') || ''), `${dav.status}`);
  await dav.arrayBuffer();

  // upload through the real WebView (drag & drop) and confirm it lands on disk
  const fileName = `${TAG}-desktop.txt`;
  await evalJS(`(()=>{
    const dt=new DataTransfer();
    dt.items.add(new File(['desktop-webview\\n'], ${JSON.stringify(fileName)}, {type:'text/plain'}));
    document.getElementById('paneLocal').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));
    return true})()`);
  await until(`[...document.querySelectorAll('#bodyLocal .row .label')].some(n=>n.textContent===${JSON.stringify(fileName)})`, 15000, 'uploaded row');
  await until(`[...document.querySelectorAll('#tasksBody .task')].some(t=>t.classList.contains('done'))`, 15000, 'upload task done');
  const onDisk = fs.readFileSync(path.join(STORE, fileName), 'utf8');
  ok('WebView upload reaches the desktop store', onDisk === 'desktop-webview\n', JSON.stringify(onDisk));

  // second plain davx node: drive a server-side copy from the real desktop UI
  const peerPort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  peerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'davx-peer-'));
  peer = spawn(process.execPath, [path.join(REPO, 'server', 'index.js')], {
    cwd: REPO,
    stdio: 'ignore',
    env: { ...process.env, PORT: String(peerPort), DAVX_HOST: '127.0.0.1', DAVX_ROOT: peerRoot },
  });
  let peerReady = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${peerPort}/`, { headers: { Authorization: `Basic ${basic}` } });
      if (r.status === 200) { peerReady = true; break; }
    } catch { /* starting */ }
    await sleep(150);
  }
  ok('peer davx node started', peerReady, String(peerPort));

  await evalJS(`document.getElementById('btnConnect').click()`);
  await until(`document.getElementById('dlgConnect').open`);
  await evalJS(`(()=>{const f=document.getElementById('connectForm');
    f.baseUrl.value=${JSON.stringify(`http://127.0.0.1:${peerPort}/dav/`)};
    f.username.value='davx';f.password.value='davx';return true})()`);
  await evalJS(`document.getElementById('btnConnectSubmit').click()`);
  await until(`!document.getElementById('dlgConnect').open && document.getElementById('serverName').textContent.includes(':${peerPort}')`, 12000, 'peer connect');
  ok('desktop connects to another davx node', true);

  const doneBefore = await evalJS(`document.querySelectorAll('#tasksBody .task.done').length`);
  const checkSel = `#bodyLocal .row[data-path="${'/' + fileName}"] .c-check input`;
  await evalJS(`(()=>{const n=document.querySelector(${JSON.stringify(checkSel)});n.click();return true})()`);
  await evalJS(`document.getElementById('sendRight').click()`);
  await until(`document.querySelectorAll('#tasksBody .task.done').length > ${doneBefore}`, 15000, 'peer copy task');
  await until(`[...document.querySelectorAll('#bodyRemote .row .label')].some(n=>n.textContent===${JSON.stringify(fileName)})`, 10000, 'peer row');
  const peerFile = fs.readFileSync(path.join(peerRoot, fileName), 'utf8');
  ok('desktop -> peer copy is server-side and intact', peerFile === 'desktop-webview\n', JSON.stringify(peerFile));

  // settings: live changes apply + persist; desktop-only startup controls exist
  await evalJS(`document.getElementById('btnSettings').click()`);
  await until(`document.getElementById('dlgSettings').open`, 10000, 'settings open');
  const sm = await evalJS(`({
    mode: document.getElementById('aboutMode').textContent,
    desktopVisible: !document.querySelector('.desktop-only').hidden,
    nav: [...document.querySelectorAll('#settingsNav button')].map(b=>b.textContent)
  })`);
  ok('desktop settings expose startup controls', sm.desktopVisible === true && sm.mode.includes('客户端') && sm.nav.length === 8, JSON.stringify(sm));

  await evalJS(`document.querySelector('#settingsNav button[data-sec="about"]').click()`);
  await until(`document.getElementById('updateCheck') && !document.getElementById('updateCheck').hidden`, 10000, 'about update card');
  const up = await evalJS(`({
    current: document.getElementById('updateCurrent').textContent,
    latest: document.getElementById('updateLatest').textContent,
    state: document.getElementById('updateState').textContent,
    button: document.getElementById('updateCheck').textContent
  })`);
  ok('about exposes GitHub update card', up.button.includes('检查更新') && up.current.trim().length > 0 && up.state.trim().length > 0, JSON.stringify(up));

  await evalJS(`document.querySelector('#settingsNav button[data-sec="storage"]').click()`);
  await until(`!document.getElementById('setShareWrap').hidden && document.getElementById('setSharePick').options.length > 1`, 10000, 'share picker');
  ok('storage settings offer a share-location picker', true);

  await evalJS(`document.querySelector('#settingsNav button[data-sec="members"]').click()`);
  await evalJS(`document.getElementById('memberRootPick').click()`);
  await until(`document.getElementById('dlgFolderPick').open`, 10000, 'folder picker');
  await until(`document.getElementById('fsPickPath').value.trim().length > 0`, 10000, 'picker initial dir');
  await sleep(350);
  await evalJS(`(()=>{const p=document.getElementById('fsPickPath');
    p.value=${JSON.stringify(FS_TEST)};
    p.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));return true})()`);
  await until(`document.getElementById('fsPickPath').value === ${JSON.stringify(FS_TEST)} && document.getElementById('fsPickList').textContent.trim().length > 0`, 10000, 'picker lists the test dir');
  await evalJS(`document.getElementById('fsPickChoose').click()`);
  await until(`document.getElementById('memberRootPath').value === ${JSON.stringify(FS_TEST)} && !document.getElementById('dlgFolderPick').open`, 10000, 'picked folder');
  await evalJS(`(()=>{
    document.getElementById('memberUser').value=${JSON.stringify(`${TAG}-member`)};
    document.getElementById('memberPass').value='member-pass';
    document.getElementById('memberPass2').value='member-pass';
    document.getElementById('memberReadonly').checked=true;
    document.getElementById('memberRootName').value='sample-root';
    document.getElementById('memberRootAdd').click();
    document.getElementById('memberSave').click();
    return true})()`);
  await evalJS(`(()=>{
    document.getElementById('memberUser').value=${JSON.stringify(`${TAG}-member2`)};
    document.getElementById('memberPass').value='member2-pass';
    document.getElementById('memberPass2').value='member2-pass';
    document.getElementById('memberReadonly').checked=false;
    document.getElementById('memberRootName').value='write-root';
    document.getElementById('memberRootPath').value=${JSON.stringify(FS_TEST)};
    document.getElementById('memberRootAdd').click();
    document.getElementById('memberSave').click();
    return true})()`);
  const memberCount = await evalJS(`document.querySelectorAll('#memberList .remote-item').length`);
  ok('settings lists multiple members', memberCount === 2, String(memberCount));

  await evalJS(`(()=>{
    document.getElementById('setTheme').value='dark';
    document.getElementById('setConflict').value='skip';
    document.getElementById('setConcurrency').value='3';
    document.getElementById('setAutoRefresh').checked=false;
    document.getElementById('setRemoteFiles').checked=true;
    document.querySelector('#settingsNav button[data-sec="remotes"]').click();
    return true})()`);
  await evalJS(`(()=>{
    document.getElementById('remoteName').value=${JSON.stringify(`${TAG}-peer`)};
    document.getElementById('remoteUrl').value=${JSON.stringify(`http://127.0.0.1:${peerPort}/dav/`)};
    document.getElementById('remoteUser').value='davx';
    document.getElementById('remoteAdd').click();
    return true})()`);
  await evalJS(`document.getElementById('settingsSave').click()`);
  await until(`document.getElementById('settingsMsg').textContent.includes('已保存')`, 12000, 'settings saved');
  await sleep(400);
  const applied = await evalJS(`({theme:document.documentElement.dataset.theme, msg:document.getElementById('settingsMsg').textContent})`);
  ok('live settings apply immediately', applied.theme === 'dark', JSON.stringify(applied));
  const ownFiles = await fetch(`${origin}/files/`, { method: 'OPTIONS', headers: { Authorization: `Basic ${basic}` } });
  ok('security toggle enables the files channel live', ownFiles.status === 200 && ownFiles.headers.get('x-davx-files') === '1', String(ownFiles.status));
  await ownFiles.arrayBuffer();
  const memberAuth = 'Basic ' + Buffer.from(`${TAG}-member:member-pass`).toString('base64');
  const mOpt = await fetch(`${origin}/files/`, { method: 'OPTIONS', headers: { Authorization: memberAuth } });
  const mRoot = await fetch(`${origin}/files/`, { method: 'PROPFIND', headers: { Authorization: memberAuth, Depth: '1' } });
  const mText = await mRoot.text();
  const mGet = await fetch(`${origin}/files/sample-root/sample.txt`, { headers: { Authorization: memberAuth } });
  ok('member account created in settings browses its share', mOpt.status === 200 && mRoot.status === 207 && mText.includes('sample-root') && (await mGet.text()).startsWith('desktop-fs'), `${mOpt.status}/${mRoot.status}`);
  await mOpt.arrayBuffer();
  const mPut = await fetch(`${origin}/files/sample-root/new.txt`, { method: 'PUT', headers: { Authorization: memberAuth }, body: 'x' });
  ok('settings-created read-only member cannot write', mPut.status === 403, String(mPut.status));
  await mPut.arrayBuffer();
  const member2Auth = 'Basic ' + Buffer.from(`${TAG}-member2:member2-pass`).toString('base64');
  const m2Root = await fetch(`${origin}/files/`, { method: 'PROPFIND', headers: { Authorization: member2Auth, Depth: '1' } });
  const m2Text = await m2Root.text();
  const m2Put = await fetch(`${origin}/files/write-root/member2.txt`, { method: 'PUT', headers: { Authorization: member2Auth }, body: 'member2-write' });
  ok('second member has independent share and write access', m2Root.status === 207 && m2Text.includes('write-root') && m2Put.status === 201
    && fs.readFileSync(path.join(FS_TEST, 'member2.txt'), 'utf8').startsWith('member2-write'), `${m2Root.status}/${m2Put.status}`);
  await m2Put.arrayBuffer();

  await evalJS(`document.querySelector('#settingsNav button[data-sec="members"]').click()`);
  const listCount = await evalJS(`document.querySelectorAll('#memberList .remote-item').length`);
  const firstLink = await evalJS(`document.querySelector('#memberList .link-btn')?.textContent || ''`);
  ok('member list exposes edit/delete controls', listCount === 2 && firstLink === '编辑', `${listCount}/${firstLink}`);
  const memberShot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(DOCS, 'shot-settings-members.png'), Buffer.from(memberShot.data, 'base64'));

  await evalJS(`(()=>{const row=[...document.querySelectorAll('#memberList .remote-item')].find(r=>(r.querySelector('.rname')?.textContent||'').trim().startsWith(${JSON.stringify(`${TAG}-member ·`)}));
    [...row.querySelectorAll('.link-btn')].find(b=>b.textContent==='编辑').click();return true})()`);
  await evalJS(`(()=>{
    document.getElementById('memberUser').value=${JSON.stringify(`${TAG}-member1b`)};
    document.getElementById('memberReadonly').checked=false;
    document.getElementById('memberSave').click();
    return true})()`);
  await evalJS(`document.getElementById('settingsSave').click()`);
  await sleep(900);
  const oldAfterEdit = await fetch(`${origin}/files/`, { method: 'OPTIONS', headers: { Authorization: memberAuth } });
  const newMemberAuth = 'Basic ' + Buffer.from(`${TAG}-member1b:member-pass`).toString('base64');
  const newOpt = await fetch(`${origin}/files/`, { method: 'OPTIONS', headers: { Authorization: newMemberAuth } });
  const newPut = await fetch(`${origin}/files/sample-root/edited-write.txt`, { method: 'PUT', headers: { Authorization: newMemberAuth }, body: 'edited' });
  ok('owner can edit a member username and read-only flag', oldAfterEdit.status === 401 && newOpt.status === 200 && newPut.status === 201, `${oldAfterEdit.status}/${newOpt.status}/${newPut.status}`);
  await Promise.all([oldAfterEdit.arrayBuffer(), newOpt.arrayBuffer(), newPut.arrayBuffer()]);

  await evalJS(`document.querySelector('#settingsNav button[data-sec="members"]').click()`);
  await evalJS(`(()=>{const row=[...document.querySelectorAll('#memberList .remote-item')].find(r=>(r.querySelector('.rname')?.textContent||'').trim().startsWith(${JSON.stringify(`${TAG}-member2 ·`)}));
    [...row.querySelectorAll('.link-btn')].find(b=>b.textContent==='删除').click();return true})()`);
  await evalJS(`document.getElementById('settingsSave').click()`);
  await sleep(900);
  const afterDelete = await fetch(`${origin}/files/`, { method: 'OPTIONS', headers: { Authorization: member2Auth } });
  const remaining = await evalJS(`document.querySelectorAll('#memberList .remote-item').length`);
  ok('owner can delete a member from the UI', afterDelete.status === 401 && remaining === 1, `${afterDelete.status}/${remaining}`);
  await afterDelete.arrayBuffer();

  await evalJS(`document.getElementById('settingsClose').click()`);
  await sleep(200);
  await evalJS(`document.getElementById('btnSettings').click()`);
  await until(`document.getElementById('dlgSettings').open`, 8000, 'settings reopen');
  await sleep(400);
  const persisted = await evalJS(`({
    theme: document.getElementById('setTheme').value,
    conflict: document.getElementById('setConflict').value,
    concurrency: document.getElementById('setConcurrency').value,
    autoRefresh: document.getElementById('setAutoRefresh').checked,
    remotes: document.getElementById('remoteList').textContent
  })`);
  ok('settings persist across reopen', persisted.theme === 'dark' && persisted.conflict === 'skip'
    && persisted.concurrency === '3' && persisted.autoRefresh === false && persisted.remotes.includes(TAG), JSON.stringify(persisted));

  const probePort = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  await evalJS(`document.querySelector('#settingsNav button[data-sec="network"]').click()`);
  await evalJS(`(()=>{
    document.getElementById('setPortMode').value='fixed';
    document.getElementById('setPort').hidden=false;
    document.getElementById('setPort').value='${probePort}';
    document.getElementById('settingsSave').click();
    return true})()`);
  await until(`document.getElementById('settingsMsg').textContent.includes('端口')`, 12000, 'port restart hint');
  const restartHint = await evalJS(`({visible:!document.getElementById('settingsRestart').hidden, msg:document.getElementById('settingsMsg').textContent})`);
  ok('restart-required change offers an in-app restart', restartHint.visible === true && restartHint.msg.includes('端口'), JSON.stringify(restartHint));
  await evalJS(`(()=>{
    document.getElementById('setPortMode').value='auto';
    document.getElementById('setPort').hidden=true;
    document.getElementById('settingsSave').click();
    return true})()`);
  await until(`document.getElementById('settingsRestart').hidden === true`, 12000, 'restart hint cleared');
  ok('reverting the port clears the restart hint', true);

  await evalJS(`document.getElementById('settingsClose').click()`);

  await evalJS(`document.getElementById('btnConnect').click()`);
  await until(`document.getElementById('dlgConnect').open`);
  const preset = await evalJS(`({visible:!document.getElementById('connectPresetWrap').hidden, count:document.getElementById('connectPreset').options.length})`);
  ok('saved remote appears in the connect dialog', preset.visible && preset.count >= 2, JSON.stringify(preset));
  await evalJS(`document.getElementById('dlgConnect').close()`);

  await evalJS(`document.getElementById('btnSettings').click()`);
  await until(`document.getElementById('dlgSettings').open`);
  await evalJS(`document.querySelector('#settingsNav button[data-sec="transfer"]').click()`);
  await sleep(250);
  const sshot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(DOCS, 'shot-desktop-settings.png'), Buffer.from(sshot.data, 'base64'));
  ok('settings screenshot captured', true);

  await evalJS(`document.getElementById('settingsClose').click()`);

  const reset = await fetch(`${origin}/api/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transfer: { conflict: 'overwrite', concurrency: 2, autoRefresh: true },
      ui: { theme: 'system' },
      remotes: [],
    }),
  });
  ok('live settings reset for the next launch', reset.ok, String(reset.status));
  await reset.arrayBuffer();
  await evalJS(`localStorage.setItem('davx.theme','system'); true`);

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(DOCS, 'shot-desktop-webview.png'), Buffer.from(shot.data, 'base64'));
  ok('webview screenshot captured', true);

  // real window capture (title bar included)
  const ps1 = path.join(os.tmpdir(), `davx-shot-${process.pid}.ps1`);
  const png = path.join(DOCS, 'shot-desktop-window.png');
  fs.writeFileSync(ps1, String.raw`
param([int]$AppPid, [string]$Out)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$p = Get-Process -Id $AppPid
for ($i=0; $i -lt 60 -and $p.MainWindowHandle -eq 0; $i++) { Start-Sleep -Milliseconds 200; $p.Refresh() }
$h = $p.MainWindowHandle
if ($h -eq 0) { Write-Output "NO_WINDOW"; exit 2 }
[W]::ShowWindow($h, 9) | Out-Null
[W]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 600
$r = New-Object W+RECT
[W]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "RECT=$($r.Left),$($r.Top),$w,$hh HANDLE=$h"
`);
  let rect = '';
  try {
    rect = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-AppPid', String(child.pid), '-Out', png], { encoding: 'utf8' }).trim();
  } catch (e) {
    rect = `capture failed: ${e.message}`;
  }
  ok('real window captured', fs.existsSync(png) && fs.statSync(png).size > 20000, rect);
  ok('window title from OS', rect.includes('HANDLE='), rect);

  ok('no page errors', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 3)));

  const tray = await evalJS(`(async()=>{const inv=window.__TAURI_INTERNALS__?.invoke; if(!inv) return {no:true, keys:Object.keys(window.__TAURI_INTERNALS__||{})};
    try {
      await inv('tray_set_status',{text:'测试传输 1/2 · 50%'});
      const s=await inv('desktop_state');
      await inv('tray_set_status',{text:''});
      return s;
    } catch(e) { return {error:String(e), stack:String(e?.stack||'')}; }})()`);
  ok('tray bridge and status update work', tray && tray.tray === true && tray.background === true && tray.status === '测试传输 1/2 · 50%', JSON.stringify(tray));

  // close via WM_CLOSE: hide to tray, keep the sidecar alive
  const closePs = path.join(os.tmpdir(), `davx-close-${process.pid}.ps1`);
  fs.writeFileSync(closePs, `
$p = Get-Process -Id ${child.pid}
$closed = $p.CloseMainWindow()
Start-Sleep -Milliseconds 800
Write-Output "closed=$closed exited=$($p.HasExited)"
`);
  const closeOut = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', closePs], { encoding: 'utf8' }).trim();
  await sleep(1000);
  const port = Number(new URL(ui.href).port);
  const stillUp = await portOpen(port);
  const hidden = await evalJS(`(async()=> (await window.__TAURI_INTERNALS__.invoke('desktop_state')).visible)()`);
  ok('closing the window hides to tray and keeps the node running', stillUp && hidden === false, `${closeOut} port=${port} visible=${hidden}`);

  await evalJS(`(async()=>{await window.__TAURI_INTERNALS__.invoke('quit_app'); return true})()`);
  for (let i = 0; i < 25 && child.exitCode === null; i++) await sleep(150);
  const gone = !(await portOpen(port));
  ok('quit from tray stops the node sidecar', gone && child.exitCode !== null, `port=${port} exit=${child.exitCode}`);

  // remove the test upload from the desktop store
  try { fs.rmSync(path.join(STORE, fileName), { force: true }); } catch { /* ignore */ }
  fs.rmSync(ps1, { force: true });
  fs.rmSync(closePs, { force: true });
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try {
    if (child && child.exitCode === null) {
      child.kill();
    }
  } catch { /* ignore */ }
  try { if (peer && peer.exitCode === null) peer.kill(); } catch { /* ignore */ }
  if (peerRoot) fs.rmSync(peerRoot, { recursive: true, force: true });
  fs.rmSync(FS_TEST, { recursive: true, force: true });
  try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  try {
    if (fs.existsSync(STORE)) {
      for (const n of fs.readdirSync(STORE)) {
        if (n.startsWith(TAG)) fs.rmSync(path.join(STORE, n), { recursive: true, force: true });
      }
    }
  } catch { /* ignore */ }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n${pass}/${results.length} desktop checks passed`);
if (pass !== results.length) {
  for (const r of results.filter((x) => !x.pass)) console.log(` - ${r.name}: ${r.detail}`);
  process.exitCode = 1;
}
