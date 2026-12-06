// GitHub-based updater state: checks the latest release manifest, silently
// downloads the portable package, and leaves it for the Tauri shell to apply
// on the next launch.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REPO = process.env.DAVX_UPDATE_REPO || 'thinkbugs/DavX';
const LATEST_URL = process.env.DAVX_UPDATE_URL || `https://github.com/${REPO}/releases/latest/download/latest.json`;
const USER_AGENT = 'davx-updater';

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

export function createUpdater({ dataDir, currentVersion, desktop, autoCheck = true }) {
  const STATUS_PATH = path.join(dataDir, 'update-status.json');
  const PENDING_ZIP = path.join(dataDir, 'pending-update.zip');
  const PENDING_JSON = path.join(dataDir, 'pending-update.json');
  let busy = false;
  let autoTimer = null;
  let status = {
    current: currentVersion,
    latest: null,
    available: false,
    state: desktop ? 'idle' : 'desktop-only',
    checkedAt: null,
    downloadedAt: null,
    notes: '',
    error: '',
    desktop,
    pending: null,
  };

  function readPending() {
    try {
      if (!fs.existsSync(PENDING_JSON) || !fs.existsSync(PENDING_ZIP)) return null;
      const info = JSON.parse(fs.readFileSync(PENDING_JSON, 'utf8'));
      if (!info.version || compareVersions(info.version, currentVersion) <= 0) {
        fs.rmSync(PENDING_ZIP, { force: true });
        fs.rmSync(PENDING_JSON, { force: true });
        return null;
      }
      return info;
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
    status.pending = pending ? { version: pending.version, sha256: pending.sha256, zip: path.basename(PENDING_ZIP) } : null;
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
  }

  async function check() {
    if (busy) return status;
    busy = true;
    status = { ...status, state: 'checking', error: '' };
    writeStatus();
    try {
      const res = await fetch(LATEST_URL, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 404) {
        status = { ...status, state: 'no-release', latest: null, available: false, checkedAt: new Date().toISOString() };
        writeStatus();
        return status;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = await res.json();
      const latest = String(manifest.version || manifest.tag_name || '').replace(/^v/i, '');
      const notes = String(manifest.notes || manifest.body || '').slice(0, 4000);
      const assetUrl = manifest.url || manifest.asset || '';
      const sha256 = String(manifest.sha256 || '').toLowerCase();
      if (!latest) throw new Error('发布信息缺少版本号');
      status.latest = latest;
      status.notes = notes;
      status.checkedAt = new Date().toISOString();
      status.available = compareVersions(latest, currentVersion) > 0;

      if (!status.available) {
        const pending = readPending();
        if (pending && compareVersions(pending.version, currentVersion) <= 0) {
          await fsp.rm(PENDING_ZIP, { force: true });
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
        status.pending = { version: existing.version, sha256: existing.sha256, zip: path.basename(PENDING_ZIP) };
        status.downloadedAt = existing.downloadedAt || status.downloadedAt;
        writeStatus();
        return status;
      }

      if (!desktop) {
        status.state = 'available';
        writeStatus();
        return status;
      }
      if (!assetUrl) throw new Error('发布信息缺少下载地址');
      if (!sha256) throw new Error('发布信息缺少 SHA-256');
      const url = new URL(assetUrl, LATEST_URL);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('下载地址协议不支持');

      status.state = 'downloading';
      status.pending = { version: latest, sha256 };
      writeStatus();

      const tmp = `${PENDING_ZIP}.tmp`;
      const dl = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30 * 60 * 1000) });
      if (!dl.ok || !dl.body) throw new Error(`下载失败：HTTP ${dl.status}`);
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
      await fsp.rename(tmp, PENDING_ZIP);
      const downloadedAt = new Date().toISOString();
      await fsp.writeFile(PENDING_JSON, JSON.stringify({
        version: latest, notes, sha256, zip: path.basename(PENDING_ZIP), downloadedAt,
      }, null, 2));
      status.state = 'downloaded';
      status.downloadedAt = downloadedAt;
      status.pending = { version: latest, sha256, zip: path.basename(PENDING_ZIP) };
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

  if (desktop && autoCheck) {
    autoTimer = setTimeout(() => { check().catch(() => {}); }, 6000);
    autoTimer.unref?.();
    const interval = setInterval(() => { check().catch(() => {}); }, 6 * 3600 * 1000);
    interval.unref?.();
  }

  return {
    check,
    status: () => ({ ...status }),
    pendingPaths: () => ({ zip: PENDING_ZIP, json: PENDING_JSON }),
    latestUrl: LATEST_URL,
  };
}
