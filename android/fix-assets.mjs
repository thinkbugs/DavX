import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node fix-assets.mjs <apk>');
  process.exit(1);
}
const buf = fs.readFileSync(file);
let eocd = -1;
for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
  if (buf.readUInt32LE(i) === 0x06054b50) {
    eocd = i;
    break;
  }
}
if (eocd < 0) throw new Error('no EOCD');
const count = buf.readUInt16LE(eocd + 10);
const cdOffset = buf.readUInt32LE(eocd + 16);
let p = cdOffset;
let patched = 0;
for (let n = 0; n < count; n++) {
  if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central header at ' + p);
  const nameLen = buf.readUInt16LE(p + 28);
  const extraLen = buf.readUInt16LE(p + 30);
  const commentLen = buf.readUInt16LE(p + 32);
  const localOff = buf.readUInt32LE(p + 42);
  for (let j = 0; j < nameLen; j++) {
    if (buf[p + 46 + j] === 0x5c) {
      buf[p + 46 + j] = 0x2f;
      patched++;
    }
  }
  if (buf.readUInt32LE(localOff) === 0x04034b50) {
    const lNameLen = buf.readUInt16LE(localOff + 26);
    for (let j = 0; j < lNameLen; j++) {
      if (buf[localOff + 30 + j] === 0x5c) {
        buf[localOff + 30 + j] = 0x2f;
        patched++;
      }
    }
  }
  p += 46 + nameLen + extraLen + commentLen;
}
fs.writeFileSync(file, buf);
console.log(`patched ${patched} backslash(es) across ${count} entries`);
