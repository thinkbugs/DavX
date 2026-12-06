import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

process.on('uncaughtException', (e) => {
  console.error('[davx] uncaught', (e && e.stack) || e);
});
process.on('unhandledRejection', (e) => {
  console.error('[davx] unhandled', (e && e.stack) || e);
});

const data = process.env.HOME || process.env.DAVX_DATA_DIR || process.cwd();
fs.mkdirSync(data, { recursive: true });

const tokenFile = path.join(data, 'ui-token.txt');
let token = '';
try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* first run */ }
if (!token) {
  token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, token);
}

process.env.DAVX_UI_TOKEN = token;
process.env.DAVX_PORT_FILE = path.join(data, 'node-port.txt');
process.env.DAVX_CONFIG = path.join(data, 'config.json');
process.env.DAVX_DESKTOP = '1';
process.env.DAVX_PLATFORM = 'android';
process.env.DAVX_ANDROID = '1';

const externalFiles = process.env.DAVX_ANDROID_FILES
  || '/storage/emulated/0/Android/data/com.davx.app/files';
if (fs.existsSync(externalFiles)) process.env.DAVX_ANDROID_FILES = externalFiles;

console.log('[davx] android node starting, data=' + data);
await import('./server/index.js');
