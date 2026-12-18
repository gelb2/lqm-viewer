// Puts the chunks of one landmark file into another, in place of those of the same groups it had (format in ../../landmarks.js).
// usage: node join.mjs <add.lqb> [landmarks.lqb, default ../../landmarks.lqb]
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const addPath = process.argv[2], path = process.argv[3] || here + '../../landmarks.lqb';
function open(p) {
  const f = readFileSync(p), dirLen = f.readUInt32LE(8), farLen = f.readUInt32LE(12), farAt = 16 + dirLen + ((4 - ((16 + dirLen) & 3)) & 3);
  if (f.toString('latin1', 0, 4) !== 'LQLM' || f.readUInt32LE(4) !== 2) throw new Error(p + ': not a landmark file');
  return { f, chunks: JSON.parse(f.toString('utf8', 16, 16 + dirLen)).chunks, far: gunzipSync(f.subarray(farAt, farAt + farLen)) };
}
const base = open(path), add = open(addPath), groups = new Set(add.chunks.map(c => c.group));
const rows = [...base.chunks.filter(c => !groups.has(c.group)).map(c => [base, c]), ...add.chunks.map(c => [add, c])];
const farParts = [], segs = [], chunks = []; let farRaw = 0;
for (const [src, c] of rows) {
  const ch = structuredClone(c);
  if (ch.far) {
    const end = ch.far.i + ch.far.ni * (ch.far.i32 ? 4 : 2), part = src.far.subarray(ch.far.v, end + 3 & ~3);
    ch.far.i += farRaw - ch.far.v; ch.far.v = farRaw; farParts.push(part); farRaw += part.length;
  }
  segs.push(src.f.subarray(c.near.off, c.near.off + c.near.len)); ch.near.seg = chunks.length; chunks.push(ch);
}
const farGz = gzipSync(Buffer.concat(farParts), { level: 9 });
let dir = Buffer.alloc(0), at = 0;
for (let pass = 0; pass < 4; pass++) {   // the offsets depend on the directory's own length
  at = 16 + dir.length + ((4 - ((16 + dir.length) & 3)) & 3) + farGz.length;
  for (const ch of chunks) { ch.near.off = at; at += ch.near.len; }
  dir = Buffer.from(JSON.stringify({ version: 2, farRaw, chunks }));
}
const head = Buffer.alloc(16); head.write('LQLM', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(dir.length, 8); head.writeUInt32LE(farGz.length, 12);
const file = Buffer.concat([head, dir, Buffer.alloc((4 - ((16 + dir.length) & 3)) & 3, 0x20), farGz, ...segs]), last = chunks.at(-1).near;
if (last.off + last.len !== file.length) throw new Error('segment offsets do not settle');
writeFileSync(path, file); console.log(chunks.length, 'chunks,', add.chunks.length, 'of them from', addPath, (file.length / 1e6).toFixed(2), 'MB');
