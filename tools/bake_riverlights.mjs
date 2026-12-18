// Writes riverlights.js: the lights that stand in the Han at night (glitter.js), from the baked map. Street lamps by
// the river where they are, and the windows of the tall buildings along it as a few lights a building. Run after
// re-baking seoul.lqm if lamps or buildings by the river changed.
import { readFileSync, writeFileSync } from 'node:fs';
const root = new URL('../', import.meta.url), data = readFileSync(new URL('seoul.lqm', root));
globalThis.fetch = async (_, { headers }) => {
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
  return new Response(data.subarray(+a, +b + 1), { status: 206, headers: { 'Content-Range': `bytes ${a}-${b}/${data.length}` } });
};
const { loadPackInfo, loadOverview, makeBlockReader, decodeInstances, MARGIN } = await import('../pack.js');
const info = await loadPackInfo(), reader = makeBlockReader(info.header, info.table), tiles = await loadOverview(info);

// the river: water on a 20 m grid, the largest pieces of it
const G = 20, water = new Map(), key = (i, j) => (i + 8192) * 16384 + j + 8192;
for (const { entry, parts } of tiles) {
  const part = parts.find(p => p.kind === 5); if (!part) continue;
  const b = await reader.fetchPartBytes(entry, part), dv = new DataView(b.buffer, b.byteOffset, b.byteLength), n = part.count;
  const q = (entry.tileMeters ?? 960) + 2 * MARGIN, at = i => [entry.originX - MARGIN + dv.getUint16(i * 8, true) * q / 65535, dv.getUint16(i * 8 + 2, true) * 1024 / 65535, entry.originZ - MARGIN + dv.getUint16(i * 8 + 4, true) * q / 65535];
  for (let k = n * 12; k + 6 <= b.byteLength; k += 6) {
    const t = [0, 2, 4].map(o => dv.getUint16(k + o, true)); if (b[n * 8 + t[0] * 4 + 3] !== 2) continue;
    const [A, B, C] = t.map(at), area = (B[0] - A[0]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[0] - A[0]); if (!area) continue;
    for (let i = Math.floor(Math.min(A[0], B[0], C[0]) / G); i <= Math.max(A[0], B[0], C[0]) / G; i++) for (let j = Math.floor(Math.min(A[2], B[2], C[2]) / G); j <= Math.max(A[2], B[2], C[2]) / G; j++) {
      const x = (i + .5) * G, z = (j + .5) * G, u = ((B[0] - x) * (C[2] - z) - (B[2] - z) * (C[0] - x)) / area, v = ((C[0] - x) * (A[2] - z) - (C[2] - z) * (A[0] - x)) / area;
      if (u >= 0 && v >= 0 && u + v <= 1) water.set(key(i, j), A[1]);
    }
  }
}
const seen = new Set(), river = new Map(); let pieces = [];
for (const k0 of water.keys()) {
  if (seen.has(k0)) continue;
  const piece = [k0]; seen.add(k0);
  for (let i = 0; i < piece.length; i++) for (const d of [1, -1, 16384, -16384]) { const k = piece[i] + d; if (water.has(k) && !seen.has(k)) { seen.add(k); piece.push(k); } }
  pieces.push(piece);
}
pieces = pieces.filter(p => p.length * G * G > 400000);
for (const p of pieces) for (const k of p) river.set(k, water.get(k));
const ys = [...river.values()].sort((a, b) => a - b);
console.log('river pieces', pieces.map(p => p.length), 'height', ys[0], ys[ys.length >> 1], ys.at(-1));
const shore = (x, z, reach) => {
  const ci = Math.floor(x / G), cj = Math.floor(z / G), r = Math.ceil(reach / G); let best = 1e9;
  for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) if (river.has(key(ci + i, cj + j))) best = Math.min(best, Math.hypot(i, j) * G);
  return best;
};
const level = ys[ys.length >> 1], out = [];
const hash = (a, b) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return s - Math.floor(s); };
for (const td of tiles) {
  const { entry, parts, meshes } = td, near = [];
  for (let x = 0; x <= 960; x += 240) for (let z = 0; z <= 960; z += 240) near.push(shore(entry.originX + x, entry.originZ + z, 600));
  if (Math.min(...near) > 600) continue;
  for (const part of parts.filter(p => p.kind === 3)) {
    const { inst, kinds } = decodeInstances({ entry }, await reader.fetchPartBytes(entry, part), false); let last = [];
    for (let i = 0; i < kinds.length; i++) {
      if (kinds[i] !== 0) continue;
      const x = inst[i * 4], y = inst[i * 4 + 1], z = inst[i * 4 + 2];
      if (shore(x, z, 140) > 140 || last.some(l => Math.hypot(l[0] - x, l[1] - z) < 22)) continue;
      last.push([x, z]); out.push([x, z, y + 8 - level, hash(x, z) < 0.72 ? 10 : 11]);
    }
  }
  // tall buildings: by 60 m cells, the highest roof and the mean place of its corners
  const cells = new Map();
  for (const m of meshes.filter(m => m.kind === 1)) {
    const dv = new DataView(m.bytes.buffer, m.bytes.byteOffset, m.bytes.byteLength), q = 960 + 2 * MARGIN;
    for (let i = 0; i < m.count; i++) {
      const x = entry.originX - MARGIN + dv.getUint16(i * 16, true) * q / 65535, y = dv.getUint16(i * 16 + 2, true) * 1024 / 65535 - level, z = entry.originZ - MARGIN + dv.getUint16(i * 16 + 4, true) * q / 65535;
      const k = Math.floor(x / 60) + ',' + Math.floor(z / 60), c = cells.get(k) ?? { x: 0, z: 0, n: 0, top: -1e9, foot: 1e9 };
      c.x += x; c.z += z; c.n++; c.top = Math.max(c.top, y); c.foot = Math.min(c.foot, y); cells.set(k, c);
    }
  }
  for (const c of cells.values()) {
    const x = c.x / c.n, z = c.z / c.n; if (c.top - c.foot < 24 || shore(x, z, 420) > 420) continue;
    for (let k = 0; k < (c.top - c.foot > 60 ? 2 : 1); k++) { const h = hash(x + k, z); out.push([x + h * 16 - 8, z + hash(z, x + k) * 16 - 8, c.foot + (c.top - c.foot) * (0.25 + 0.6 * h), hash(x, z + k) < 0.55 ? 12 : 13]); }
  }
}
const bytes = new Uint8Array(out.length * 6), dv = new DataView(bytes.buffer);
out.forEach(([x, z, h, c], i) => { dv.setInt16(i * 6, Math.round(x), true); dv.setInt16(i * 6 + 2, Math.round(z), true); bytes[i * 6 + 4] = Math.max(3, Math.min(255, Math.round(h))); bytes[i * 6 + 5] = c; });
const count = c => out.filter(o => o[3] === c).length;
console.log('lights', out.length, 'sodium', count(10), 'white', count(11), 'windows', count(12) + count(13), 'x', Math.min(...out.map(o => o[0])), Math.max(...out.map(o => o[0])));
writeFileSync(new URL('riverlights.js', root), `// Generated by tools/bake_riverlights.mjs - do not edit by hand.\nexport const RIVER_LEVEL = ${level.toFixed(3)};\nexport const RIVER_LIGHTS = '${Buffer.from(bytes).toString('base64')}';   // x, z: int16 metres; height over the river: uint8; kind: uint8\n`);
