// davx front-end: both panes are WebDAV views (this node's embedded store on
// the left, another node on the right). Transfers are server-side copies, so
// the browser only orchestrates — it never relays file bytes between nodes.

/* ------------------------------------------------------------------ utils */
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

function fmtSize(n) {
  if (n == null) return '—';
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

function fmtDate(d) {
  if (!d) return '—';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return '—';
  const p = (v) => String(v).padStart(2, '0');
  return `${x.getFullYear()}/${p(x.getMonth() + 1)}/${p(x.getDate())}`;
}

const ICON_FOLDER = '<svg class="ico folder" viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
const ICON_FILE = '<svg class="ico file" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm0 2.5L18.5 9H14V4.5z"/></svg>';

const appState = {
  settings: null,
  runtime: null,
  restartRequired: [],
  nextLaunch: [],
  remotesEdit: [],
  editingRemote: '',
  accountsEdit: [],
  editingMember: '',
  themeMedia: null,
};

function showToast(msg) {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

function applyTheme(theme, remember = true) {
  const system = theme === 'system';
  const resolved = system
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : theme;
  document.documentElement.dataset.theme = resolved;
  if (remember) localStorage.setItem('davx.theme', theme);
  if (appState.themeMedia) {
    appState.themeMedia.removeEventListener('change', onSystemTheme);
    appState.themeMedia = null;
  }
  if (system) {
    appState.themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
    appState.themeMedia.addEventListener('change', onSystemTheme);
  }
}

function onSystemTheme() {
  if (appState.settings?.ui?.theme === 'system') applyTheme('system', false);
}

async function mapLimit(items, limit, fn) {
  const list = items.slice();
  const n = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  let cursor = 0;
  const workers = Array.from({ length: n }, async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      await fn(list[idx], idx);
    }
  });
  await Promise.all(workers);
}

// Avoid a light flash before /api/settings arrives.
applyTheme(localStorage.getItem('davx.theme') || 'system', false);

/* -------------------------------------------------------------- transfer queue */
const queue = {
  items: [],
  seq: 0,
  add(task) {
    const t = { id: ++this.seq, progress: 0, status: 'pending', ...task };
    this.items.push(t);
    renderTasks();
    return t;
  },
  update(t, patch) {
    const before = t.status;
    Object.assign(t, patch);
    renderTasks();
    if (t.status === before) return;
    const active = this.items.some((x) => x.status === 'running' || x.status === 'pending');
    if (document.hidden || !document.hasFocus()) {
      if (t.status === 'error') {
        desktopNotify('DavX 传输失败', `${t.name}${t.error ? '：' + t.error : ''}`);
      } else if (t.status === 'done' && !active) {
        const done = this.items.filter((x) => x.status === 'done').length;
        desktopNotify('DavX 传输完成', done > 1 ? `${done} 个文件已完成` : `${t.name} 已完成`);
      }
    }
  },
  clearDone() { this.items = this.items.filter((t) => t.status === 'running' || t.status === 'pending'); renderTasks(); },
};

function renderTasks() {
  const body = $('tasksBody');
  const sum = $('tasksSummary');
  const total = queue.items.length;
  const running = queue.items.filter((t) => t.status === 'running').length;
  const failed = queue.items.filter((t) => t.status === 'error').length;
  if (!total) { sum.textContent = '· 暂无任务'; }
  else {
    const bits = [`· 共 ${total}`];
    if (running) bits.push(`进行中 ${running}`);
    if (failed) bits.push(`失败 ${failed}`);
    sum.textContent = bits.join(' · ');
  }
  body.innerHTML = '';
  for (const t of queue.items.slice().reverse()) {
    const row = el('div', `task ${t.status}`);
    row.append(
      Object.assign(el('div', 'name', t.name), { title: t.name }),
      (() => { const b = el('div', 'bar'); const i = el('i'); i.style.width = `${Math.round(t.progress * 100)}%`; b.append(i); return b; })(),
      el('div', 'meta', t.status === 'error' ? '失败'
        : t.status === 'done' ? '完成'
          : t.status === 'skipped' ? '已跳过'
            : t.status === 'pending' ? '等待中'
              : `${Math.round(t.progress * 100)}%`),
      (() => {
        const a = el('div', 'act');
        if (t.status === 'error') a.append(el('span', 'meta', t.error || ''));
        return a;
      })(),
    );
    body.append(row);
  }
  scheduleTrayStatus();
}

/* ------------------------------------------------------- desktop tray bridge */
const desktopInvoke = (() => {
  const internals = window.__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === 'function' ? internals.invoke.bind(internals) : null;
})();
let trayTimer = null;
let trayText = '';

function traySummary() {
  const running = queue.items.filter((t) => t.status === 'running');
  const pending = queue.items.filter((t) => t.status === 'pending');
  const done = queue.items.filter((t) => t.status === 'done').length;
  const failed = queue.items.filter((t) => t.status === 'error').length;
  if (running.length) {
    const pct = running.reduce((a, t) => a + (Number(t.progress) || 0), 0) / running.length;
    return `传输中 ${running.length} 个 · ${Math.round(pct * 100)}%`;
  }
  if (pending.length) return `等待传输 ${pending.length} 个`;
  if (queue.items.length) return `最近完成 ${done}${failed ? ` · 失败 ${failed}` : ''}`;
  return '';
}

function pushTrayStatus(force = false) {
  if (!desktopInvoke) return;
  const text = traySummary();
  if (!force && text === trayText) return;
  trayText = text;
  desktopInvoke('tray_set_status', { text }).catch(() => {});
}

function scheduleTrayStatus() {
  if (!desktopInvoke || trayTimer) return;
  trayTimer = setTimeout(() => { trayTimer = null; pushTrayStatus(); }, 350);
}

function desktopNotify(title, body) {
  if (!desktopInvoke) return;
  desktopInvoke('desktop_notify', { title, body }).catch(() => {});
}

/* ------------------------------------------------------------------ panes */
const paneEls = {
  local: { body: 'bodyLocal', table: 'tableLocal', path: 'localPath', count: 'countLocal', filter: 'filterLocal', checkAll: 'checkAllLocal', up: 'localUp', go: 'localGo', root: 'paneLocal', sortablePane: 'local', head: '本机' },
  remote: { body: 'bodyRemote', table: 'tableRemote', path: 'remotePath', count: 'countRemote', filter: 'filterRemote', checkAll: 'checkAllRemote', up: 'remoteUp', go: 'remoteGo', root: 'paneRemote', sortablePane: 'remote', head: '远端' },
};

const panes = {
  local: {
    side: 'local', session: null, webdavUrl: '', cwd: '/', items: [], selected: new Set(), filter: '', sort: { key: 'name', dir: 1 },
    source: 'node', fsPath: '', nodeCwd: '/', home: '', parent: null, roots: [], localFs: false,
  },
  remote: { side: 'remote', session: null, storeSession: null, filesSession: null, source: 'store', label: '', cwd: '/', items: [], selected: new Set(), filter: '', sort: { key: 'name', dir: 1 } },
};

const ids = (side) => paneEls[side];
const pane = (side) => panes[side];

let busy = false;

async function api(path, opts = {}, session = null) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(session ? { 'x-dav-session': session } : {}),
      ...(opts.headers || {}),
    },
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function setHead(side, show) {
  const t = $(ids(side).table);
  if (t) t.classList.toggle('no-head', !show);
}

function visibleItems(items, filter, sort) {
  const q = filter.trim().toLowerCase();
  const out = q ? items.filter((i) => i.name.toLowerCase().includes(q)) : items.slice();
  out.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let r = 0;
    if (sort.key === 'name') r = a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
    else if (sort.key === 'size') r = (a.size ?? -1) - (b.size ?? -1);
    else if (sort.key === 'mtime') r = (a.mtime ? +new Date(a.mtime) : 0) - (b.mtime ? +new Date(b.mtime) : 0);
    return r * sort.dir;
  });
  return out;
}

function syncSortHeaders(side) {
  const st = pane(side).sort;
  document.querySelectorAll(`.sortable[data-pane="${side}"]`).forEach((b) => {
    const on = b.dataset.sort === st.key;
    b.classList.toggle('active', on);
    const caret = b.querySelector('.caret');
    if (caret) caret.textContent = on && st.dir === -1 ? 'v' : '^';
  });
}

function syncCheckAll(side) {
  const src = pane(side);
  const box = $(ids(side).checkAll);
  const vis = visibleItems(src.items, src.filter, src.sort);
  const picked = vis.filter((i) => src.selected.has(i.path)).length;
  box.checked = vis.length > 0 && picked === vis.length;
  box.indeterminate = picked > 0 && picked < vis.length;
}

function updateSendState() {
  const rn = panes.remote.selected.size;
  const ln = panes.local.selected.size;
  const right = $('sendRight');
  const left = $('sendLeft');
  if (right && left) {
    right.disabled = busy || ln === 0;
    left.disabled = busy || rn === 0;
    right.title = ln ? `发送到远端（已选 ${ln} 项）` : '发送到远端：先在左侧勾选文件';
    left.title = rn ? `下载到本机（已选 ${rn} 项）` : '下载到本机：先在右侧勾选文件';
    $('sendRightLabel').textContent = ln ? `发送 ${ln}` : '发送';
    $('sendLeftLabel').textContent = rn ? `接收 ${rn}` : '接收';
  }
  syncCheckAll('local');
  syncCheckAll('remote');
}

function renderLoading(side) {
  setHead(side, false);
  $(ids(side).body).innerHTML = '<div class="state"><p>正在读取目录…</p></div>';
}

function renderEmpty(side, title, desc, actionLabel, action) {
  setHead(side, false);
  const p = pane(side);
  p.items = [];
  p.selected.clear();
  const box = el('div', 'state');
  box.append(el('h3', null, title), el('p', null, desc));
  if (actionLabel) {
    const b = el('button', 'btn-ghost', actionLabel);
    b.onclick = action || (() => $('dlgConnect').showModal());
    box.append(b);
  }
  const body = $(ids(side).body);
  body.innerHTML = '';
  body.append(box);
  $(ids(side).count).textContent = '目录不可用';
  updateSendState();
}

async function paneLoad(side, path) {
  const p = pane(side);
  if (side === 'local' && p.source === 'fs') return fsLoad(path);
  if (!p.session) {
    if (side === 'remote') {
      renderEmpty('remote', '未连接', '连接另一台 WebDAV 节点（例如另一台 DavX）。', '连接远端', () => $('dlgConnect').showModal());
    }
    return;
  }
  renderLoading(side);
  try {
    const data = await api(`/api/list?path=${encodeURIComponent(path)}`, {}, p.session);
    p.cwd = data.path;
    if (side === 'local') {
      p.nodeCwd = data.path;
      if (p.source !== 'fs') markLocalSource('node');
    }
    p.items = data.items;
    p.selected.clear();
    $(ids(side).path).value = data.path;
    renderPane(side);
  } catch (e) {
    if (/会话/.test(e.message)) {
      p.session = null;
      if (side === 'local') {
        renderEmpty('local', '本机会话已失效', '请重试重新连接本机存储。', '重试', bootLocal);
      } else {
        updateServerName();
        renderEmpty('remote', '会话已失效', '远端服务已重启或会话过期，请重新连接。', '重新连接', () => $('dlgConnect').showModal());
      }
    } else {
      renderEmpty(side, '无法读取目录', `${e.message}。请检查路径和访问权限后刷新。`, '打开主目录', () => paneLoad(side, '/'));
    }
    $(ids(side).count).textContent = '目录不可用';
  }
}

function renderPane(side) {
  const p = pane(side);
  const body = $(ids(side).body);
  const vis = visibleItems(p.items, p.filter, p.sort);
  body.innerHTML = '';
  setHead(side, true);
  if (!p.items.length) {
    const box = el('div', 'state');
    box.append(el('h3', null, '空目录'), el('p', null, '这个目录下还没有任何文件。'));
    body.append(box);
  }
  for (const it of vis) body.append(makeRow(it, side));
  body.scrollTop = 0;
  $(ids(side).count).textContent = `${vis.length} 项`;
  syncSortHeaders(side);
  updateSendState();
}

function makeRow(item, side) {
  const row = el('div', 'row');
  row.dataset.path = item.path;
  row.dataset.dir = item.isDir ? '1' : '0';

  const check = el('span', 'c-check');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = pane(side).selected.has(item.path);
  row.classList.toggle('selected', cb.checked);
  cb.onclick = (e) => {
    e.stopPropagation();
    toggleSelected(side, item.path, cb.checked);
    row.classList.toggle('selected', cb.checked);
    updateSendState();
  };
  check.append(cb);

  const name = el('span', 'c-name');
  name.innerHTML = item.isDir ? ICON_FOLDER : ICON_FILE;
  name.append(Object.assign(el('span', 'label', item.name), { title: item.name }));

  row.append(check, name, el('span', 'c-date', fmtDate(item.mtime)), el('span', 'c-size', fmtSize(item.size)));

  row.onclick = () => {
    if (item.isDir) { paneLoad(side, item.path); return; }
    cb.checked = !cb.checked;
    cb.onclick({ stopPropagation() {} });
  };
  row.ondblclick = () => { if (!item.isDir) preview(item, side); };

  row.draggable = true;
  row.ondragstart = (e) => {
    const set = pane(side).selected;
    const paths = set.size > 1 && set.has(item.path) ? [...set] : [item.path];
    e.dataTransfer.setData('application/x-davx', JSON.stringify({ side, paths }));
    e.dataTransfer.effectAllowed = 'copy';
    $(ids(side).root).classList.add('dragging');
  };
  row.ondragend = () => {
    $('paneLocal').classList.remove('dragging');
    $('paneRemote').classList.remove('dragging');
    $('paneLocal').classList.remove('drop-target');
    $('paneRemote').classList.remove('drop-target');
  };
  return row;
}

function toggleSelected(side, path, on) {
  const set = pane(side).selected;
  on ? set.add(path) : set.delete(path);
}

/* --------------------------------------------------------------- transfers */
async function runTransfer(fn) {
  if (busy) return;
  busy = true;
  updateSendState();
  try { await fn(); }
  finally { busy = false; updateSendState(); }
}

function joinPath(dir, name) {
  return (dir === '/' ? '' : dir) + '/' + name;
}

async function copySelected(fromSide) {
  const from = pane(fromSide);
  const toSide = fromSide === 'local' ? 'remote' : 'local';
  const to = pane(toSide);
  const localFsSource = fromSide === 'local' && from.source === 'fs';
  const localFsDest = toSide === 'local' && to.source === 'fs';

  if (localFsSource) {
    if (!to.session) { $('dlgConnect').showModal(); return; }
  } else if (localFsDest) {
    if (!from.session) return;
    if (!to.home && to.localFs) await loadRoots();
  } else {
    if (!from.session) return;
    if (!to.session) {
      if (toSide === 'remote') { $('dlgConnect').showModal(); return; }
      await bootLocal();
      if (!to.session) return;
    }
  }

  const picked = from.items.filter((i) => from.selected.has(i.path));
  const jobs = picked.map((it) => ({
    it,
    task: queue.add({ name: it.isDir ? `${it.name}/` : it.name, status: 'pending' }),
  }));
  const limit = appState.settings?.transfer?.concurrency || 2;
  await mapLimit(jobs, limit, async ({ it, task }) => {
    queue.update(task, { status: 'running' });
    try {
      let res;
      if (localFsSource) {
        res = await api('/api/local/copy', {
          method: 'POST',
          body: JSON.stringify({
            direction: 'upload',
            localPath: it.path,
            toSession: to.session,
            toDir: to.cwd,
          }),
        }, null);
      } else if (localFsDest) {
        res = await api('/api/local/copy', {
          method: 'POST',
          body: JSON.stringify({
            direction: 'download',
            fromSession: from.session,
            fromPath: it.path,
            toDir: to.cwd,
          }),
        }, null);
      } else {
        res = await api('/api/copy', {
          method: 'POST',
          body: JSON.stringify({
            fromSession: from.session,
            fromPath: it.path,
            toSession: to.session,
            toPath: joinPath(to.cwd, it.name),
          }),
        }, null);
      }
      if (res && res.skipped) queue.update(task, { progress: 1, status: 'skipped' });
      else {
        if (res && res.path) task.name = res.path.split('/').pop() + (it.isDir ? '/' : '');
        queue.update(task, { progress: 1, status: 'done' });
      }
    } catch (e) {
      queue.update(task, { status: 'error', error: e.message });
    }
  });
  from.selected.clear();
  renderPane(fromSide);
  if (appState.settings?.transfer?.autoRefresh !== false) {
    if (localFsDest) await fsLoad(to.cwd);
    else await paneLoad(toSide, to.cwd);
  } else {
    renderTasks();
  }
}

async function uploadOne(file, side) {
  const p = pane(side);
  const fsTarget = side === 'local' && p.source === 'fs';
  const task = queue.add({ name: file.name, status: 'running' });
  try {
    const data = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const endpoint = fsTarget ? '/api/local/upload' : '/api/upload';
      xhr.open('PUT', `${endpoint}?dir=${encodeURIComponent(p.cwd)}&name=${encodeURIComponent(file.name)}`);
      if (!fsTarget) xhr.setRequestHeader('x-dav-session', p.session);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) queue.update(task, { progress: e.loaded / e.total }); };
      xhr.onload = () => {
        let body = null;
        try { body = JSON.parse(xhr.responseText || '{}'); } catch { body = null; }
        if (xhr.status >= 200 && xhr.status < 400) resolve(body || {});
        else if (xhr.status === 409 && body && body.skipped) resolve({ skipped: true });
        else reject(new Error((body && body.error) || `HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.send(file);
    });
    if (data.skipped) {
      queue.update(task, { progress: 1, status: 'skipped' });
      return;
    }
    if (data.path) task.name = data.path.split('/').pop();
    queue.update(task, { progress: 1, status: 'done' });
  } catch (e) {
    queue.update(task, { status: 'error', error: e.message });
  }
}

async function uploadFiles(files, side) {
  const p = pane(side);
  const fsTarget = side === 'local' && p.source === 'fs';
  if (!fsTarget && !p.session) {
    if (side === 'remote') { $('dlgConnect').showModal(); return; }
    await bootLocal();
    if (!p.session) return;
  }
  if (fsTarget && !p.cwd) {
    await loadRoots();
    await fsLoad(p.fsPath || p.home);
    if (!p.cwd) return;
  }
  const limit = appState.settings?.transfer?.concurrency || 2;
  await mapLimit(files, limit, (f) => uploadOne(f, side));
  if (appState.settings?.transfer?.autoRefresh !== false) {
    if (fsTarget) await fsLoad(p.cwd);
    else await paneLoad(side, p.cwd);
  } else {
    renderTasks();
  }
}

/* ------------------------------------------------------------- connect flow */
function updateServerName() {
  const r = pane('remote');
  const tag = $('serverName');
  if (r.session) {
    tag.textContent = r.label || '已连接';
    tag.classList.add('ok');
  } else {
    tag.textContent = '未连接';
    tag.classList.remove('ok');
  }
}

function markRemoteSource(src) {
  const r = pane('remote');
  r.source = src;
  document.querySelectorAll('#remoteSource button').forEach((b) => b.classList.toggle('active', b.dataset.src === src));
  $('remoteSource').hidden = !r.filesSession;
  $('remoteRole').hidden = !!r.filesSession;
}

async function setRemoteSource(src) {
  const r = pane('remote');
  if (busy) return;
  if (src === 'files' && !r.filesSession) return;
  r.session = src === 'files' ? r.filesSession : r.storeSession;
  r.selected.clear();
  r.filter = '';
  $('filterRemote').value = '';
  markRemoteSource(src);
  await paneLoad('remote', '/');
}

async function doConnect(baseUrl, username, password) {
  const data = await api('/api/connect', {
    method: 'POST',
    body: JSON.stringify({ baseUrl, username, password }),
  }, null);
  const r = pane('remote');
  r.storeSession = data.session;
  r.filesSession = data.filesSession || null;
  r.session = data.session;
  r.source = 'store';
  markRemoteSource('store');
  r.label = (() => { try { return new URL(baseUrl).host; } catch { return baseUrl; } })();
  updateServerName();
  if (data.filesDisabled) showToast('远端节点未开启「允许其他节点浏览本机文件」');
  await paneLoad('remote', '/');
}

let localBooting = false;
async function bootLocal() {
  if (localBooting) return;
  localBooting = true;
  const p = pane('local');
  renderLoading('local');
  try {
    const data = await api('/api/connect', {
      method: 'POST',
      body: JSON.stringify({ embedded: true }),
    }, null);
    p.session = data.session;
    p.webdavUrl = data.webdavUrl || '';
    $('localDavHint').textContent = p.webdavUrl ? `WebDAV ${p.webdavUrl}` : '';
    $('localDavHint').title = p.webdavUrl || '';
    localBooting = false;
    await paneLoad('local', '/');
  } catch (e) {
    p.session = null;
    renderEmpty('local', '本机服务不可用', `${e.message}。请确认服务已启动后重试。`, '重试', bootLocal);
  } finally {
    localBooting = false;
  }
}

/* -------------------------------------------------------------- drag & drop */
function wireDropZone(paneEl, side) {
  paneEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    paneEl.classList.add('drop-target');
  });
  paneEl.addEventListener('dragleave', (e) => {
    if (!paneEl.contains(e.relatedTarget)) paneEl.classList.remove('drop-target');
  });
  paneEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    paneEl.classList.remove('drop-target');
    const raw = e.dataTransfer.getData('application/x-davx');
    if (raw) {
      const payload = JSON.parse(raw);
      if (payload.side === side) return;
      const src = pane(payload.side);
      src.selected = new Set(payload.paths);
      renderPane(payload.side);
      await runTransfer(() => copySelected(payload.side));
      return;
    }
    const files = [...(e.dataTransfer.files || [])];
    if (files.length) await runTransfer(() => uploadFiles(files, side));
  });
}

function preview(item, side) {
  if (item.isDir) return;
  if (side === 'local' && pane('local').source === 'fs') {
    window.open(`/api/local/preview?path=${encodeURIComponent(item.path)}`, '_blank');
    return;
  }
  const p = pane(side);
  window.open(`/api/preview?path=${encodeURIComponent(item.path)}&session=${encodeURIComponent(p.session)}`, '_blank');
}

/* ---------------------------------------------------------------- settings */
const RESTART_LABELS = {
  'server.host': '监听地址',
  'server.port': '端口',
  'server.root': '存储目录',
  'server.auth': '认证开关',
  'server.username': '用户名',
  'server.password': '密码',
  'desktop.startMinimized': '启动时最小化',
};

async function loadSettings() {
  try {
    const data = await api('/api/settings', {}, null);
    appState.settings = data.settings;
    appState.runtime = data.runtime;
    appState.restartRequired = data.restartRequired || [];
    appState.nextLaunch = data.nextLaunch || [];
    applyTheme(data.settings.ui.theme || 'system');
    refreshPresets();
    const l = pane('local');
    l.localFs = !!data.runtime?.localFs;
    $('localSource').hidden = !l.localFs;
    $('localRole').hidden = l.localFs;
    if (data.runtime?.webdavUrl) {
      $('localDavHint').textContent = `WebDAV ${data.runtime.webdavUrl}`;
      $('localDavHint').title = data.runtime.webdavUrl;
    }
    if (!l.localFs && l.source === 'fs') setLocalSource('node');
  } catch (e) {
    showToast(`读取设置失败：${e.message}`);
  }
}

function markLocalSource(src) {
  const p = pane('local');
  p.source = src;
  document.querySelectorAll('#localSource button').forEach((b) => b.classList.toggle('active', b.dataset.src === src));
  $('localRoots').hidden = src !== 'fs';
  $(ids('local').path).placeholder = src === 'fs' ? '输入绝对路径，按回车打开' : '输入路径，按回车打开';
}

async function loadRoots() {
  const p = pane('local');
  if (p.roots.length) return;
  try {
    const data = await api('/api/local/roots', {}, null);
    p.home = data.home || p.home;
    p.roots = [...(data.special || []), ...(data.roots || [])];
    renderRoots();
  } catch (e) {
    showToast(`无法读取磁盘列表：${e.message}`);
  }
}

async function loadSharePicker() {
  const wrap = $('setShareWrap');
  if (!wrap) return;
  if (!appState.runtime?.localFs) {
    wrap.hidden = true;
    return;
  }
  try {
    const data = await api('/api/local/roots', {}, null);
    const sel = $('setSharePick');
    sel.innerHTML = '';
    const ph = document.createElement('option');
    ph.value = '';
    ph.textContent = '选择盘符或常用目录…';
    sel.append(ph);
    for (const r of [...(data.special || []), ...(data.roots || [])]) {
      const o = document.createElement('option');
      o.value = r.path;
      o.textContent = `${r.label}  ${r.path}`;
      sel.append(o);
    }
    const cur = $('setRoot').value;
    sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
    wrap.hidden = false;
  } catch {
    wrap.hidden = true;
  }
}

function renderRoots() {
  const sel = $('localRoots');
  sel.innerHTML = '';
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = '磁盘/位置';
  sel.append(ph);
  for (const r of pane('local').roots) {
    const o = document.createElement('option');
    o.value = r.path;
    o.textContent = r.label;
    sel.append(o);
  }
  syncRootsValue();
}

function syncRootsValue() {
  const p = pane('local');
  const sel = $('localRoots');
  sel.value = p.roots.some((r) => r.path === p.cwd) ? p.cwd : '';
}

async function fsLoad(target) {
  const p = pane('local');
  if (!p.localFs) return;
  renderLoading('local');
  try {
    const data = await api(`/api/local/list?path=${encodeURIComponent(target || p.home || '')}`, {}, null);
    markLocalSource('fs');
    p.fsPath = data.path;
    p.cwd = data.path;
    p.parent = data.parent;
    p.home = p.home || data.home || data.path;
    p.items = data.items;
    p.selected.clear();
    $(ids('local').path).value = data.path;
    renderPane('local');
    syncRootsValue();
  } catch (e) {
    renderEmpty('local', '无法读取目录', e.message, '主目录', () => fsLoad(p.home));
    $(ids('local').count).textContent = '目录不可用';
  }
}

async function setLocalSource(src) {
  const p = pane('local');
  if (src === 'fs' && !p.localFs) src = 'node';
  markLocalSource(src);
  if (src === 'fs') {
    await loadRoots();
    await fsLoad(p.fsPath || p.home);
  } else {
    if (!p.session) await bootLocal();
    else await paneLoad('local', p.nodeCwd || '/');
  }
}

function setSettingsMsg(text, kind = '') {
  const n = $('settingsMsg');
  n.textContent = text || '';
  n.className = `settings-msg${kind ? ` ${kind}` : ''}`;
}

function switchSettingsSection(sec) {
  document.querySelectorAll('#settingsNav button').forEach((b) => b.classList.toggle('active', b.dataset.sec === sec));
  document.querySelectorAll('.settings-sec').forEach((s) => { s.hidden = s.dataset.sec !== sec; });
  if (sec === 'about') loadUpdateStatus().catch(() => {});
}

let updatePollTimer = null;

function renderUpdate(s) {
  if (!s) return;
  const labels = {
    idle: '等待检查',
    checking: '正在检查…',
    downloading: `发现新版本 v${s.latest}，后台下载中…`,
    downloaded: `已下载 v${s.latest}，下次启动客户端时安装`,
    available: `发现新版本 v${s.latest}${s.desktop ? '' : '（桌面客户端会自动下载）'}`,
    current: '已是最新版本',
    'no-release': '暂无发布版本',
    error: `检查失败：${s.error || '未知错误'}`,
    'desktop-only': '自动更新仅桌面客户端',
    unsupported: 'macOS 首版请手动下载新版 DMG',
  };
  const stateEl = $('updateState');
  stateEl.textContent = labels[s.state] || s.state || '—';
  stateEl.className = 'update-state';
  if (['current', 'downloaded'].includes(s.state)) stateEl.classList.add('ok');
  if (['error', 'available'].includes(s.state)) stateEl.classList.add('warn');
  $('updateCurrent').textContent = s.current || '—';
  $('updateLatest').textContent = s.latest || '—';
  $('updateNotes').textContent = s.notes || '';
  $('updateCheck').disabled = s.state === 'checking' || s.state === 'downloading' || s.state === 'unsupported';
}

async function loadUpdateStatus() {
  try {
    const s = await api('/api/update/status', {}, null);
    renderUpdate(s);
    return s;
  } catch (e) {
    const stateEl = $('updateState');
    stateEl.textContent = `无法读取更新状态：${e.message}`;
    stateEl.className = 'update-state warn';
    return null;
  }
}

function pollUpdate() {
  if (updatePollTimer) clearInterval(updatePollTimer);
  const started = Date.now();
  updatePollTimer = setInterval(async () => {
    const s = await loadUpdateStatus();
    const busyState = s && ['checking', 'downloading'].includes(s.state);
    if (!busyState || Date.now() - started > 30 * 60 * 1000) {
      clearInterval(updatePollTimer);
      updatePollTimer = null;
    }
  }, 1200);
}

async function checkUpdate() {
  try {
    $('updateCheck').disabled = true;
    await api('/api/update/check', { method: 'POST' }, null);
    await loadUpdateStatus();
    pollUpdate();
  } catch (e) {
    const stateEl = $('updateState');
    stateEl.textContent = `检查失败：${e.message}`;
    stateEl.className = 'update-state warn';
  }
}

function populateSettings() {
  const s = appState.settings;
  const r = appState.runtime || {};
  if (!s) return;
  const win = (r.platform || 'win32') === 'win32';
  $('startupCard').hidden = !win;
  $('startupNote').hidden = !win;
  $('updatePlatformNote').hidden = win;
  $('updateWinNote').hidden = !win;
  $('androidRestartNote').hidden = (r.platform || '') !== 'android';
  $('setTheme').value = s.ui.theme;
  $('setAuth').checked = !!s.server.auth;
  $('setRemoteFiles').checked = !!s.security?.allowRemoteFiles;
  $('setUser').value = s.server.username;
  $('setPass').value = '';
  $('setPass2').value = '';

  const host = s.server.host;
  if (host === '127.0.0.1') $('setHostMode').value = 'local';
  else if (host === '0.0.0.0') $('setHostMode').value = 'lan';
  else { $('setHostMode').value = 'custom'; $('setHostCustom').value = host; }
  $('setHostCustomWrap').hidden = $('setHostMode').value !== 'custom';

  const port = Number(s.server.port) || 0;
  $('setPortMode').value = port === 0 ? 'auto' : 'fixed';
  $('setPort').value = port === 0 ? '' : String(port);
  $('setPort').hidden = port === 0;

  $('setRoot').value = s.server.root;
  loadSharePicker();
  $('setConflict').value = s.transfer.conflict;
  $('setConcurrency').value = String(s.transfer.concurrency);
  $('setAutoRefresh').checked = !!s.transfer.autoRefresh;
  $('setAutostart').checked = !!s.desktop.autostart;
  $('setStartMin').checked = !!s.desktop.startMinimized;

  $('setRuntimeAddr').textContent = `${r.host || host}:${r.port || port}`;
  $('setRuntimeDav').textContent = r.webdavUrl || '—';
  $('aboutVersion').textContent = r.version || '—';
  $('aboutMode').textContent = r.desktop ? (r.supervised ? 'Windows 客户端' : '桌面节点') : '网页节点';
  $('aboutAddr').textContent = `${r.host || host}:${r.port || port}`;
  $('aboutDav').textContent = r.webdavUrl || '—';
  $('aboutConfig').textContent = r.configPath || '—';
  $('aboutStore').textContent = r.storePath || s.server.root;
  document.querySelectorAll('.desktop-only').forEach((n) => { n.hidden = !r.desktop; });
  $('webOnlyNote').hidden = !!r.desktop;

  appState.remotesEdit = JSON.parse(JSON.stringify(s.remotes || []));
  appState.editingRemote = '';
  appState.accountsEdit = JSON.parse(JSON.stringify(s.accounts || []));
  $('memberOwner').textContent = s.server.username;
  $('memberRootPick').hidden = !appState.runtime?.localFs;
  resetMemberForm();
  renderMembers();
  resetRemoteForm();
  renderRemotes();
  $('settingsRestart').hidden = true;
  setSettingsMsg('');
  if (r.desktop && !r.supervised) {
    setSettingsMsg('桌面节点未受客户端托管，部分修改需手动重启。');
  }
}

function resetRemoteForm() {
  appState.editingRemote = '';
  $('remoteName').value = '';
  $('remoteUrl').value = '';
  $('remoteUser').value = '';
  $('remoteFormTitle').textContent = '添加远端';
  $('remoteAdd').textContent = '添加';
}

function renderRemotes() {
  const box = $('remoteList');
  box.innerHTML = '';
  if (!appState.remotesEdit.length) {
    box.append(el('div', 'remote-empty', '还没有保存的地址'));
    return;
  }
  for (const r of appState.remotesEdit) {
    const row = el('div', 'remote-item');
    const meta = el('div', 'rmeta');
    meta.append(
      el('div', 'rname', r.name || r.url),
      el('div', 'rurl', `${r.url}${r.username ? ` · ${r.username}` : ''}`),
    );
    const acts = el('div', 'ractions');
    const edit = el('button', 'link-btn', '编辑');
    edit.type = 'button';
    edit.onclick = () => editRemote(r.id);
    const del = el('button', 'link-btn', '删除');
    del.type = 'button';
    del.onclick = () => {
      appState.remotesEdit = appState.remotesEdit.filter((x) => x.id !== r.id);
      if (appState.editingRemote === r.id) resetRemoteForm();
      renderRemotes();
    };
    acts.append(edit, del);
    row.append(meta, acts);
    box.append(row);
  }
}

function editRemote(id) {
  const r = appState.remotesEdit.find((x) => x.id === id);
  if (!r) return;
  appState.editingRemote = id;
  $('remoteName').value = r.name || '';
  $('remoteUrl').value = r.url;
  $('remoteUser').value = r.username || '';
  $('remoteFormTitle').textContent = '编辑远端';
  $('remoteAdd').textContent = '保存';
}

function addRemote() {
  const name = $('remoteName').value.trim();
  const url = $('remoteUrl').value.trim();
  const username = $('remoteUser').value.trim();
  if (!url) { setSettingsMsg('请填写远端地址', 'warn'); return; }
  let parsed;
  try { parsed = new URL(url); } catch { setSettingsMsg('地址格式不正确', 'warn'); return; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    setSettingsMsg('只支持 http/https 地址', 'warn');
    return;
  }
  const id = appState.editingRemote || (crypto.randomUUID ? crypto.randomUUID() : `r${Date.now()}`);
  const profile = { id, name: name || parsed.host, url, username };
  if (appState.editingRemote) {
    appState.remotesEdit = appState.remotesEdit.map((x) => (x.id === id ? profile : x));
  } else {
    appState.remotesEdit = [profile, ...appState.remotesEdit];
  }
  resetRemoteForm();
  renderRemotes();
  setSettingsMsg('已加入地址簿，点底部「保存」生效');
}

let memberRoots = [];
let fsPick = { path: '', parent: null, roots: [] };

function syncFsRootValue() {
  const sel = $('fsPickRoots');
  sel.value = fsPick.roots.some((r) => r.path === fsPick.path) ? fsPick.path : '';
}

function renderFsRoots() {
  const sel = $('fsPickRoots');
  sel.innerHTML = '';
  for (const r of fsPick.roots) {
    const o = document.createElement('option');
    o.value = r.path;
    o.textContent = `${r.label}  ${r.path}`;
    sel.append(o);
  }
  syncFsRootValue();
}

function renderFsPickList(items) {
  const box = $('fsPickList');
  box.innerHTML = '';
  const dirs = items.filter((i) => i.isDir).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
  if (!dirs.length) {
    box.append(el('div', 'remote-empty', '此目录下没有子目录，可直接「选择此目录」'));
    return;
  }
  for (const d of dirs) {
    const b = el('button', 'picker-row');
    b.type = 'button';
    b.innerHTML = ICON_FOLDER;
    b.append(el('span', 'label', d.name));
    b.onclick = () => fsPickLoad(d.path);
    box.append(b);
  }
}

async function fsPickLoad(path) {
  try {
    const data = await api(`/api/local/list?path=${encodeURIComponent(path || '')}`, {}, null);
    fsPick.path = data.path;
    fsPick.parent = data.parent;
    $('fsPickPath').value = data.path;
    renderFsPickList(data.items || []);
    syncFsRootValue();
  } catch (e) {
    showToast(`无法读取目录：${e.message}`);
  }
}

async function openFolderPicker() {
  if (!appState.runtime?.localFs) {
    showToast('当前页面无法浏览本机目录，请直接输入绝对路径');
    return;
  }
  $('dlgFolderPick').showModal();
  try {
    const data = await api('/api/local/roots', {}, null);
    fsPick.roots = [...(data.special || []), ...(data.roots || [])];
    if (!fsPick.home) fsPick.home = data.home || '';
    renderFsRoots();
  } catch (e) {
    showToast(`无法读取磁盘列表：${e.message}`);
  }
  const typed = $('memberRootPath').value.trim();
  const start = typed || (pane('local').source === 'fs' ? pane('local').cwd : '') || fsPick.home || '';
  await fsPickLoad(start);
}

function choosePickedFolder() {
  const path = $('fsPickPath').value.trim() || fsPick.path;
  if (!path) { showToast('请先进入一个目录'); return; }
  $('memberRootPath').value = path;
  if (!$('memberRootName').value.trim()) {
    $('memberRootName').value = path.split(/[\/]/).filter(Boolean).pop() || '';
  }
  $('dlgFolderPick').close();
  setSettingsMsg('已填入目录，点「添加目录」加入授权列表', 'ok');
}


function renderMembers() {
  const box = $('memberList');
  box.innerHTML = '';
  $('memberEmpty').hidden = appState.accountsEdit.length > 0;
  for (const a of appState.accountsEdit) {
    const row = el('div', 'remote-item');
    const meta = el('div', 'rmeta');
    meta.append(
      el('div', 'rname', `${a.username}${a.readOnly ? ' · 只读' : ' · 读写'}`),
      el('div', 'rurl', a.roots && a.roots.length
        ? a.roots.map((r) => `${r.name} → ${r.path}`).join('；')
        : '仅共享存储（未授权本机目录）'),
    );
    const acts = el('div', 'ractions');
    const edit = el('button', 'link-btn', '编辑');
    edit.type = 'button';
    edit.onclick = () => editMember(a.id);
    const del = el('button', 'link-btn', '删除');
    del.type = 'button';
    del.onclick = () => {
      appState.accountsEdit = appState.accountsEdit.filter((x) => x.id !== a.id);
      if (appState.editingMember === a.id) resetMemberForm();
      renderMembers();
      setSettingsMsg('已移除，点底部「保存」生效', 'warn');
    };
    acts.append(edit, del);
    row.append(meta, acts);
    box.append(row);
  }
}

function renderMemberRoots() {
  const box = $('memberRoots');
  box.innerHTML = '';
  if (!memberRoots.length) {
    box.append(el('div', 'remote-empty', '还没有授权目录（该成员只能访问共享存储）'));
    return;
  }
  memberRoots.forEach((r, i) => {
    const row = el('div', 'remote-item');
    const meta = el('div', 'rmeta');
    meta.append(el('div', 'rname', r.name), el('div', 'rurl', r.path));
    const acts = el('div', 'ractions');
    const del = el('button', 'link-btn', '移除');
    del.type = 'button';
    del.onclick = () => { memberRoots.splice(i, 1); renderMemberRoots(); };
    acts.append(del);
    row.append(meta, acts);
    box.append(row);
  });
}

function resetMemberForm() {
  appState.editingMember = '';
  memberRoots = [];
  $('memberUser').value = '';
  $('memberPass').value = '';
  $('memberPass2').value = '';
  $('memberReadonly').checked = false;
  $('memberRootName').value = '';
  $('memberRootPath').value = '';
  $('memberFormTitle').textContent = '添加成员';
  $('memberSave').textContent = '加入列表';
  renderMemberRoots();
}

function editMember(id) {
  const a = appState.accountsEdit.find((x) => x.id === id);
  if (!a) return;
  appState.editingMember = id;
  memberRoots = JSON.parse(JSON.stringify(a.roots || []));
  $('memberUser').value = a.username;
  $('memberPass').value = '';
  $('memberPass2').value = '';
  $('memberReadonly').checked = !!a.readOnly;
  $('memberFormTitle').textContent = '编辑成员';
  $('memberSave').textContent = '更新列表';
  renderMemberRoots();
}

function addMemberRoot() {
  const p = $('memberRootPath').value.trim();
  if (!p) { setSettingsMsg('请先填写目录路径，或点「选择…」浏览本机目录', 'warn'); $('memberRootPath').focus(); return; }
  const name = $('memberRootName').value.trim() || p.split(/[\/]/).filter(Boolean).pop() || '目录';
  if (memberRoots.some((r) => r.name === name)) { setSettingsMsg('目录名称重复', 'warn'); return; }
  memberRoots.push({ name, path: p });
  $('memberRootName').value = '';
  $('memberRootPath').value = '';
  renderMemberRoots();
}

function saveMember() {
  const username = $('memberUser').value.trim();
  const p1 = $('memberPass').value;
  const p2 = $('memberPass2').value;
  if (!username) { setSettingsMsg('请填写成员用户名', 'warn'); return; }
  const owner = appState.settings?.server?.username || '';
  if (username === owner) { setSettingsMsg('不能与所有者账号同名', 'warn'); return; }
  if (appState.accountsEdit.some((a) => a.username === username && a.id !== appState.editingMember)) {
    setSettingsMsg('成员用户名重复', 'warn');
    return;
  }
  if (p1 !== p2) { setSettingsMsg('两次输入的密码不一致', 'warn'); return; }
  if (!appState.editingMember && !p1) { setSettingsMsg('新成员需要设置密码', 'warn'); return; }
  if (p1 && (p1.length < 4 || p1.length > 128)) { setSettingsMsg('密码长度需为 4-128', 'warn'); return; }
  const acc = {
    id: appState.editingMember || (crypto.randomUUID ? crypto.randomUUID() : `m${Date.now()}`),
    username,
    readOnly: $('memberReadonly').checked,
    roots: JSON.parse(JSON.stringify(memberRoots)),
  };
  if (p1) acc.password = p1;
  if (appState.editingMember) {
    appState.accountsEdit = appState.accountsEdit.map((a) => (a.id === acc.id ? acc : a));
  } else {
    appState.accountsEdit = [acc, ...appState.accountsEdit];
  }
  resetMemberForm();
  renderMembers();
  setSettingsMsg('已加入列表，点底部「保存」生效', 'warn');
}

function collectSettingsPatch() {
  const hostMode = $('setHostMode').value;
  const host = hostMode === 'local' ? '127.0.0.1'
    : hostMode === 'lan' ? '0.0.0.0'
      : $('setHostCustom').value.trim();
  if (!host) { setSettingsMsg('请填写自定义监听 IP', 'warn'); return null; }
  const portMode = $('setPortMode').value;
  const port = portMode === 'auto' ? 0 : Number($('setPort').value);
  if (portMode === 'fixed' && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    setSettingsMsg('端口需为 1-65535', 'warn');
    return null;
  }
  const username = $('setUser').value.trim();
  if (!username) { setSettingsMsg('用户名不能为空', 'warn'); return null; }
  const root = $('setRoot').value.trim();
  if (!root) { setSettingsMsg('存储目录不能为空', 'warn'); return null; }
  const pass = $('setPass').value;
  const pass2 = $('setPass2').value;
  if (pass !== pass2) { setSettingsMsg('两次输入的密码不一致', 'warn'); return null; }
  const patch = {
    server: { host, port, root, auth: $('setAuth').checked, username },
    transfer: {
      conflict: $('setConflict').value,
      concurrency: Number($('setConcurrency').value),
      autoRefresh: $('setAutoRefresh').checked,
    },
    ui: { theme: $('setTheme').value },
    security: { allowRemoteFiles: $('setRemoteFiles').checked },
    accounts: appState.accountsEdit.map((a) => {
      const out = { id: a.id, username: a.username, readOnly: !!a.readOnly, roots: a.roots.map((r) => ({ name: r.name, path: r.path })) };
      if (a.password) out.password = a.password;
      return out;
    }),
    remotes: appState.remotesEdit,
  };
  if (pass) patch.server.password = pass;
  if (appState.runtime?.desktop && appState.runtime?.platform === 'win32') {
    patch.desktop = { autostart: $('setAutostart').checked, startMinimized: $('setStartMin').checked };
  }
  return patch;
}

async function requestRestart() {
  $('restartMask').hidden = false;
  try {
    await api('/api/settings/restart', { method: 'POST' }, null);
  } catch (e) {
    $('restartMask').hidden = true;
    setSettingsMsg(e.message, 'warn');
  }
}

async function saveSettings() {
  const patch = collectSettingsPatch();
  if (!patch) return;
  $('settingsSave').disabled = true;
  setSettingsMsg('正在保存…');
  try {
    const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }, null);
    appState.settings = res.settings;
    appState.runtime = res.runtime;
    appState.restartRequired = res.restartRequired || [];
    appState.nextLaunch = res.nextLaunch || [];
    applyTheme(res.settings.ui.theme);
    refreshPresets();
    populateSettings();
    const restart = res.restartRequired || [];
    const next = res.nextLaunch || [];
    if (restart.length) {
      const labels = restart.map((k) => RESTART_LABELS[k] || k).join('、');
      setSettingsMsg(`已保存；${labels} 需重启后生效`, 'warn');
      if (appState.runtime?.desktop && appState.runtime?.supervised) {
        $('settingsRestart').hidden = false;
      }
    } else if (next.length) {
      setSettingsMsg('已保存，将在下次启动时生效', 'ok');
      showToast('设置已保存');
    } else {
      setSettingsMsg('已保存', 'ok');
      showToast('设置已保存');
    }
  } catch (e) {
    setSettingsMsg(`保存失败：${e.message}`, 'warn');
  } finally {
    $('settingsSave').disabled = false;
  }
}

async function openSettings() {
  try {
    const data = await api('/api/settings', {}, null);
    appState.settings = data.settings;
    appState.runtime = data.runtime;
    appState.restartRequired = data.restartRequired || [];
    appState.nextLaunch = data.nextLaunch || [];
  } catch (e) {
    showToast(`无法读取设置：${e.message}`);
    return;
  }
  populateSettings();
  switchSettingsSection('general');
  if (appState.restartRequired.length) {
    const labels = appState.restartRequired.map((k) => RESTART_LABELS[k] || k).join('、');
    setSettingsMsg(`待重启生效：${labels}`, 'warn');
    if (appState.runtime?.desktop && appState.runtime?.supervised) $('settingsRestart').hidden = false;
  }
  $('dlgSettings').showModal();
}

function refreshPresets() {
  const remotes = appState.settings?.remotes || [];
  const wrap = $('connectPresetWrap');
  const sel = $('connectPreset');
  if (!wrap || !sel) return;
  wrap.hidden = !remotes.length;
  sel.innerHTML = '';
  sel.classList.add('is-placeholder');
  if (!remotes.length) return;
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = '选择已保存地址…';
  sel.append(empty);
  for (const r of remotes) {
    const opt = document.createElement('option');
    opt.value = r.id;
    opt.textContent = `${r.name} · ${r.url}`;
    sel.append(opt);
  }
}

async function rememberRemote(baseUrl, username) {
  try {
    const list = JSON.parse(JSON.stringify(appState.settings?.remotes || []));
    const url = new URL(baseUrl).toString();
    if (list.some((r) => r.url === url && (r.username || '') === (username || ''))) return;
    const id = crypto.randomUUID ? crypto.randomUUID() : `r${Date.now()}`;
    list.unshift({ id, name: new URL(baseUrl).host, url, username: username || '' });
    const res = await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ remotes: list }) }, null);
    appState.settings = res.settings;
    refreshPresets();
    showToast('已记住远端地址');
  } catch (e) {
    showToast(`记住地址失败：${e.message}`);
  }
}

async function openFolder(target) {
  try {
    await api('/api/settings/open', { method: 'POST', body: JSON.stringify({ target }) }, null);
  } catch (e) {
    showToast(e.message);
  }
}

/* ------------------------------------------------------------------- wiring */
$('btnRefreshAll').onclick = () => {
  paneLoad('local', pane('local').cwd);
  if (pane('remote').session) paneLoad('remote', pane('remote').cwd);
};
$('btnConnect').onclick = () => {
  refreshPresets();
  $('connectPreset').value = '';
  $('connectPreset').classList.add('is-placeholder');
  $('dlgConnect').showModal();
};
$('sendRight').onclick = () => runTransfer(() => copySelected('local'));
$('sendLeft').onclick = () => runTransfer(() => copySelected('remote'));

for (const side of ['local', 'remote']) {
  const p = pane(side);
  const elIds = ids(side);
  $(elIds.up).onclick = () => {
    if (side === 'local' && p.source === 'fs') {
      if (p.parent) fsLoad(p.parent);
      return;
    }
    if (!p.session) return;
    const up = p.cwd === '/' ? '/' : p.cwd.slice(0, p.cwd.lastIndexOf('/')) || '/';
    paneLoad(side, up);
  };
  $(elIds.go).onclick = () => {
    const fallback = side === 'local' && p.source === 'fs' ? (p.fsPath || p.home || '') : '/';
    paneLoad(side, $(elIds.path).value || fallback);
  };
  $(elIds.path).onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    const fallback = side === 'local' && p.source === 'fs' ? (p.fsPath || p.home || '') : '/';
    paneLoad(side, e.target.value || fallback);
  };
  $(elIds.filter).oninput = (e) => { p.filter = e.target.value; renderPane(side); };
  $(elIds.checkAll).onchange = (e) => {
    p.selected.clear();
    if (e.target.checked) visibleItems(p.items, p.filter, p.sort).forEach((i) => p.selected.add(i.path));
    renderPane(side);
  };
  wireDropZone($(elIds.root), side);
}

document.querySelectorAll('.sortable').forEach((b) => {
  b.onclick = () => {
    const st = pane(b.dataset.pane).sort;
    if (st.key === b.dataset.sort) st.dir *= -1; else { st.key = b.dataset.sort; st.dir = 1; }
    renderPane(b.dataset.pane);
  };
});

$('tasksToggle').onclick = () => {
  const b = $('tasksToggle');
  b.setAttribute('aria-expanded', b.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');
};

$('remoteSource').onclick = (e) => {
  const btn = e.target.closest('button[data-src]');
  if (btn) setRemoteSource(btn.dataset.src);
};
$('localSource').onclick = (e) => {
  const btn = e.target.closest('button[data-src]');
  if (btn) setLocalSource(btn.dataset.src);
};
$('localRoots').onchange = (e) => {
  if (e.target.value) fsLoad(e.target.value);
};
$('btnSettings').onclick = openSettings;
$('updateCheck').onclick = checkUpdate;
$('setAutostart').addEventListener('change', (e) => {
  if (e.target.checked && $('setStartMin')) $('setStartMin').checked = true;
});
$('settingsClose').onclick = () => $('dlgSettings').close();
$('settingsCancel').onclick = () => $('dlgSettings').close();
$('settingsSave').onclick = saveSettings;
$('settingsRestart').onclick = requestRestart;
$('settingsNav').onclick = (e) => {
  const btn = e.target.closest('button[data-sec]');
  if (btn) switchSettingsSection(btn.dataset.sec);
};
$('setHostMode').onchange = () => {
  $('setHostCustomWrap').hidden = $('setHostMode').value !== 'custom';
  if ($('setHostMode').value === 'custom') $('setHostCustom').focus();
};
$('setPortMode').onchange = () => {
  $('setPort').hidden = $('setPortMode').value !== 'fixed';
  if (!$('setPort').hidden) $('setPort').focus();
};
$('setSharePick').onchange = (e) => {
  if (!e.target.value) return;
  $('setRoot').value = e.target.value;
  setSettingsMsg('已填入共享位置，保存并重启后远端才能浏览该目录', 'warn');
};
$('setCopyDav').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('setRuntimeDav').textContent || '');
    showToast('已复制 WebDAV 地址');
  } catch { showToast('复制失败'); }
};
$('setOpenStore').onclick = () => openFolder('store');
$('setOpenConfig').onclick = () => openFolder('config');
$('setOpenLogs').onclick = () => openFolder('logs');
$('remoteAdd').onclick = addRemote;
$('memberRootPick').onclick = openFolderPicker;
$('fsPickChoose').onclick = choosePickedFolder;
$('fsPickCancel').onclick = () => $('dlgFolderPick').close();
$('fsPickClose').onclick = () => $('dlgFolderPick').close();
$('fsPickUp').onclick = () => { if (fsPick.parent) fsPickLoad(fsPick.parent); };
$('fsPickRoots').onchange = (e) => { if (e.target.value) fsPickLoad(e.target.value); };
$('fsPickPath').onkeydown = (e) => { if (e.key === 'Enter') fsPickLoad(e.target.value || ''); };
$('memberRootAdd').onclick = addMemberRoot;
$('memberSave').onclick = saveMember;
$('memberReset').onclick = resetMemberForm;
$('remoteReset').onclick = resetRemoteForm;

$('connectPreset').onchange = (e) => {
  e.target.classList.toggle('is-placeholder', !e.target.value);
  const r = (appState.settings?.remotes || []).find((x) => x.id === e.target.value);
  if (!r) return;
  const form = $('connectForm');
  form.baseUrl.value = r.url;
  form.username.value = r.username || '';
  form.password.value = '';
};

$('connectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (e.submitter && e.submitter.value === 'cancel') {
    $('dlgConnect').close();
    return;
  }
  const fd = new FormData(e.target);
  const baseUrl = fd.get('baseUrl');
  if (!baseUrl) return;
  $('connectErr').textContent = '';
  $('btnConnectSubmit').disabled = true;
  try {
    const username = fd.get('username') || '';
    await doConnect(baseUrl, username, fd.get('password') || '');
    $('dlgConnect').close();
    if (window.matchMedia('(max-width: 720px)').matches) setMobileSide('remote');
    if ($('connectRemember').checked) await rememberRemote(baseUrl, username);
  } catch (err) {
    $('connectErr').textContent = err.message;
  } finally {
    $('btnConnectSubmit').disabled = false;
  }
});

// The desktop shell authenticates the WebView with a one-shot query token;
// drop it from the address bar/history now that the cookie is set.
if (new URLSearchParams(location.search).has('_davx_token')) {
  history.replaceState(null, '', location.pathname);
}

// boot
function setMobileSide(side) {
  const s = side === 'remote' ? 'remote' : 'local';
  document.body.classList.toggle('mobile-local', s === 'local');
  document.body.classList.toggle('mobile-remote', s === 'remote');
  for (const b of document.querySelectorAll('#mobileSwitch button')) b.classList.toggle('active', b.dataset.side === s);
}
$('mobileSwitch')?.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-side]');
  if (b) setMobileSide(b.dataset.side);
});
for (const side of ['local', 'remote']) {
  const input = $(`upload${side === 'local' ? 'Local' : 'Remote'}Input`);
  document.querySelectorAll(`[data-upload="${side}"]`).forEach((b) => {
    b.onclick = () => input.click();
  });
  input.onchange = () => {
    const files = [...input.files];
    input.value = '';
    if (files.length) runTransfer(() => uploadFiles(files, side));
  };
}
setMobileSide('local');
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
window.scrollTo(0, 0);
renderTasks();
pushTrayStatus(true);
renderEmpty('remote', '未连接', '连接另一台 WebDAV 节点（例如另一台 DavX）。', '连接远端', () => $('dlgConnect').showModal());
renderLoading('local');
loadSettings().then(async () => {
  const p = pane('local');
  const r = appState.runtime;
  if (r?.desktop && p.localFs) {
    await setLocalSource('fs');
  } else {
    await bootLocal();
    if (p.localFs) markLocalSource('node');
    else {
      $('localRole').hidden = false;
      $('localSource').hidden = true;
    }
  }
}).catch(async () => {
  await bootLocal();
}).finally(() => {
  setTimeout(() => {
    window.scrollTo(0, 0);
    document.querySelectorAll('.tbody').forEach((b) => { b.scrollTop = 0; });
  }, 150);
});
