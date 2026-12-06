// GitHub-based updater state: checks the latest release, silently downloads the
// portable package, and leaves it for the Tauri shell to apply on next launch.
//
// The default path uses api.github.com + release asset endpoints because
// github.com/releases/... redirects are blocked on some networks. Setting
// DAVX_UPDATE_URL switches to a direct manifest URL (used by tests/mirrors).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetch as httpFetch, ProxyAgent } from 'undici';

const REPO = process.env.DAVX_UPDATE_REPO || 'thinkbugs/DavX';
const CUSTOM_URL = (process.env.DAVX_UPDATE_URL || '').trim();
const API_BASE = (process.env.DAVX_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '');
const LATEST_URL = CUSTOM_URL || `https://github.com/${REPO}/releases/latest/download/latest.json`;
const USER_AGENT = 'davx-updater';
const CHECK_TIMEOUT = 20000;
const DOWNLOAD_TIMEOUT = 2 * 60 * 60 * 1000;
const UPDATE_PROXY = (process.env.DAVX_UPDATE_PROXY || '').trim();
const proxyAgent = UPDATE_PROXY ? new ProxyAgent(UPDATE_PROXY) : undefined;

function versionParts(v) {
  return String(v || '').replace(/^v/i, '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
}

export function compareVersions(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function httpError(status) {
  return new Error(`HTTP ${status}`);
}

async function request(url, { accept = 'application/json', timeout = CHECK_TIMEOUT } = {}) {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const res = await httpFetch(current, {
      headers: { 'User-Agent': USER_AGENT, Accept: accept },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      dispatcher: proxyAgent,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) return res;
      try { await res.body?.cancel(); } catch { /* ignore */ }
      current = new URL(location, current).href;
      continue;
    }
    return res;
  }
  throw new Error('更新地址重定向过多');
}

function assetApi(asset) {
  return asset?.url || `${API_BASE}/repos/${REPO}/releases/assets/${asset?.id}`;
}

function zipNameFrom(url) {
  try {
    return path.posix.basename(new URL(url, 'https://davx.invalid').pathname);
  } catch {
    return '';
  }
}

export function createUpdater({ dataDir, currentVersion, desktop, platform = process.platform, autoCheck = true }) {
  const supported = platform === 'win32';
  const STATUS_PATH = path.join(dataDir, 'update-status.json');
  const PENDING_JSON = path.join(dataDir, 'pending-update.json');
  const pendingPathOf = (info) => {
    const name = String(info?.file || info?.zip || 'pending-update.zip');
    return path.join(dataDir, path.basename(name));
  };
  let busy = false;
  let autoTimer = null;
  let status = {
    current: currentVersion,
    latest: null,
    available: false,
    state: !desktop ? 'desktop-only' : supported ? 'idle' : 'unsupported',
    platform,
    checkedAt: null,
    downloadedAt: null,
    notes: '',
    error: '',
    desktop,
    pending: null,
  };

  function readPending() {
    try {
      if (!fs.existsSync(PENDING_JSON)) return null;
      const info = JSON.parse(fs.readFileSync(PENDING_JSON, 'utf8'));
      const filePath = pendingPathOf(info);
      if (!fs.existsSync(filePath)) return null;
      if (!info.version || compareVersions(info.version, currentVersion) <= 0) {
        fs.rmSync(filePath, { force: true });
        fs.rmSync(PENDING_JSON, { force: true });
        return null;
      }
      return { ...info, filePath };
    } catch {
      return null;
    }
  }

  function writeStatus() {
    const tmp = `${STATUS_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2));
    fs.renameSync(tmp, STATUS_PATH);
  }

  function loadStatus() {
    try {
      const old = JSON.parse(fs.readFileSync(STATUS_PATH, 'utf8'));
      status.current = currentVersion;
      status.latest = old.latest ?? null;
      status.notes = old.notes || '';
      status.checkedAt = old.checkedAt || null;
      status.downloadedAt = old.downloadedAt || null;
      status.desktop = desktop;
      status.available = !!(old.latest && compareVersions(old.latest, currentVersion) > 0);
    } catch { /* first run */ }
    const pending = readPending();
    status.pending = pending ? { version: pending.version, sha256: pending.sha256, file: path.basename(pending.filePath) } : null;
    if (pending) {
      status.state = 'downloaded';
      status.latest = pending.version;
      status.available = true;
      status.notes = pending.notes || status.notes;
    } else if (status.state === 'downloaded') {
      status.state = 'idle';
    } else if (!desktop) {
      status.state = 'desktop-only';
    }
    if (!desktop) status.state = status.state === 'current' ? 'current' : 'desktop-only';
    if (!supported) status.state = 'unsupported';
  }

  // Reads version/notes/hash and either a direct asset URL or an API asset descriptor.
  async function resolveRelease() {
    if (CUSTOM_URL) {
      const res = await request(CUSTOM_URL);
      if (res.status === 404) return { noRelease: true };
      if (!res.ok) throw httpError(res.status);
      const manifest = await res.json();
      return {
        latest: String(manifest.version || manifest.tag_name || '').replace(/^v/i, ''),
        notes: String(manifest.notes || manifest.body || '').slice(0, 4000),
        sha256: String(manifest.sha256 || '').toLowerCase(),
        directUrl: manifest.url || manifest.asset || '',
        asset: null,
        releaseNotes: '',
      };
    }

    const relRes = await request(`${API_BASE}/repos/${REPO}/releases/latest`, { accept: 'application/vnd.github+json' });
    if (relRes.status === 404) return { noRelease: true };
    if (!relRes.ok) throw httpError(relRes.status);
    const release = await relRes.json();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const manifestAsset = assets.find((a) => String(a.name || '').toLowerCase() === 'latest.json')
      || assets.find((a) => /\.json$/i.test(String(a.name || '')));
    if (!manifestAsset) throw new Error('发布信息缺少 latest.json');

    const manifestRes = await request(assetApi(manifestAsset), { accept: 'application/octet-stream' });
    if (!manifestRes.ok) throw new Error(`读取更新清单失败：HTTP ${manifestRes.status}`);
    const manifest = await manifestRes.json();
    const latest = String(manifest.version || release.tag_name || '').replace(/^v/i, '');
    const sha256 = String(manifest.sha256 || '').toLowerCase();
    const want = zipNameFrom(manifest.url || '');
    const payloadAsset = (want && assets.find((a) => a.name === want))
      || assets.find((a) => /\.exe$/i.test(String(a.name || '')))
      || assets.find((a) => /\.zip$/i.test(String(a.name || '')));
    if (!payloadAsset) throw new Error('发布信息缺少安装包');
    return {
      latest,
      notes: String(manifest.notes || release.body || '').slice(0, 4000),
      sha256,
      directUrl: '',
      asset: payloadAsset,
    };
  }

  async function check() {
    if (!supported) {
      status = { ...status, state: 'unsupported', error: '' };
      writeStatus();
      return status;
    }
    if (busy) return status;
    busy = true;
    status = { ...status, state: 'checking', error: '' };
    writeStatus();
    try {
      const rel = await resolveRelease();
      if (rel.noRelease) {
        status = { ...status, state: 'no-release', latest: null, available: false, checkedAt: new Date().toISOString() };
        writeStatus();
        return status;
      }
      const { latest, notes, sha256 } = rel;
      if (!latest) throw new Error('发布信息缺少版本号');
      status.latest = latest;
      status.notes = notes;
      status.checkedAt = new Date().toISOString();
      status.available = compareVersions(latest, currentVersion) > 0;

      if (!status.available) {
        const pending = readPending();
        if (pending && compareVersions(pending.version, currentVersion) <= 0) {
          await fsp.rm(pending.filePath, { force: true });
          await fsp.rm(PENDING_JSON, { force: true });
        }
        status.pending = readPending() ? { version: latest, sha256 } : null;
        status.state = 'current';
        writeStatus();
        return status;
      }

      const existing = readPending();
      if (existing && existing.version === latest && (!sha256 || existing.sha256 === sha256)) {
        status.state = 'downloaded';
        status.pending = { version: existing.version, sha256: existing.sha256, file: path.basename(existing.filePath) };
        status.downloadedAt = existing.downloadedAt || status.downloadedAt;
        writeStatus();
        return status;
      }

      if (!desktop) {
        status.state = 'available';
        writeStatus();
        return status;
      }
      if (!sha256) throw new Error('发布信息缺少 SHA-256');

      const remoteName = rel.asset ? String(rel.asset.name || '') : zipNameFrom(rel.directUrl || '');
      const ext = /\.exe$/i.test(remoteName) ? '.exe' : /\.zip$/i.test(remoteName) ? '.zip' : '.bin';
      const pendingFile = path.join(dataDir, `pending-update${ext}`);
      status.state = 'downloading';
      status.pending = { version: latest, sha256, file: path.basename(pendingFile) };
      writeStatus();

      let dl;
      if (rel.asset) {
        dl = await request(assetApi(rel.asset), { accept: 'application/octet-stream', timeout: DOWNLOAD_TIMEOUT });
      } else {
        if (!rel.directUrl) throw new Error('发布信息缺少下载地址');
        const url = new URL(rel.directUrl, LATEST_URL);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('下载地址协议不支持');
        dl = await request(url.href, { accept: 'application/octet-stream', timeout: DOWNLOAD_TIMEOUT });
      }
      if (!dl.ok || !dl.body) throw new Error(`下载失败：HTTP ${dl.status}`);

      const tmp = `${pendingFile}.tmp`;
      const hash = crypto.createHash('sha256');
      const hasher = new Transform({
        transform(chunk, _enc, cb) { hash.update(chunk); cb(null, chunk); },
      });
      await pipeline(Readable.fromWeb(dl.body), hasher, fs.createWriteStream(tmp));
      const got = hash.digest('hex');
      if (got !== sha256) {
        await fsp.rm(tmp, { force: true });
        throw new Error('更新包校验失败（SHA-256 不一致）');
      }
      await fsp.rename(tmp, pendingFile);
      const downloadedAt = new Date().toISOString();
      await fsp.writeFile(PENDING_JSON, JSON.stringify({
        version: latest, notes, sha256, file: path.basename(pendingFile), downloadedAt,
      }, null, 2));
      status.state = 'downloaded';
      status.downloadedAt = downloadedAt;
      status.pending = { version: latest, sha256, file: path.basename(pendingFile) };
      writeStatus();
    } catch (e) {
      status.state = 'error';
      status.error = e.message || String(e);
      writeStatus();
    } finally {
      busy = false;
    }
    return status;
  }

  loadStatus();

  if (desktop && autoCheck && supported) {
    autoTimer = setTimeout(() => { check().catch(() => {}); }, 6000);
    autoTimer.unref?.();
    const interval = setInterval(() => { check().catch(() => {}); }, 6 * 3600 * 1000);
    interval.unref?.();
  }

  return {
    check,
    status: () => ({ ...status }),
    pendingPaths: () => {
      const pending = readPending();
      return { file: pending ? pending.filePath : path.join(dataDir, 'pending-update.zip'), json: PENDING_JSON };
    },
    latestUrl: LATEST_URL,
  };
}
