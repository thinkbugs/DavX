import path from 'node:path';

const MIME = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export function mimeForName(name) {
  return MIME[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

// Content types that are safe to render inline from the app origin.
export function safePreviewType(raw) {
  const t = String(raw || '').split(';')[0].trim().toLowerCase();
  if (t.startsWith('image/') && t !== 'image/svg+xml') return t;
  if (t === 'application/pdf') return t;
  if (t.startsWith('audio/') || t.startsWith('video/')) return t;
  if (t.startsWith('text/') || t === 'application/json' || t === 'application/xml' || t === 'application/javascript') {
    return 'text/plain; charset=utf-8';
  }
  return 'application/octet-stream';
}
