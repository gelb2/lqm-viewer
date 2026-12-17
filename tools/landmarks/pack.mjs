// Packs the landmark meshes exported from the original game (export.mjs -> <rawdir>/<region>.{json,bin}) into
// landmarks.lqb for lqm-viewer (format in landmarks.js): welded, split into ~160 m chunks, each with full detail and
// two simplified levels, quantised to 16 bytes a vertex. Also writes the list of buildings the landmarks stand in
// for, which make_lqm.py leaves out of the pack.
// usage: node pack.mjs <rawdir> [out.lqb, default ../../landmarks.lqb] [replaced.json, default ../../landmarks_replaced.json]
//   env LQ_TILES: the original's tiles folder (game-map/public/cities/seoul/tiles), for the gate footprints
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { MeshoptSimplifier } from 'meshoptimizer';
await MeshoptSimplifier.ready;

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const rawDir = process.argv[2] || 'raw', outPath = process.argv[3] || here + '../../landmarks.lqb', replacedPath = process.argv[4] || here + '../../landmarks_replaced.json';
const CELL = 160;

// which exported meshes to keep: the old town's ordinary hanok houses stay as the pack's hip-roofed buildings
const keep = m => m.group !== 'oldtown' || m.name === 'Fortress wall' || m.name === 'Fortress wall cap';
// a class per group: how far each level shows (metres from the chunk's nearest point)
const CLASS = { tower: 0, civic: 1, village: 2, oldtown: 3, seoul: 2, hanok: 1 };

const seen = new Set(), meshes = [], replaced = new Map();
for (const f of readdirSync(rawDir).filter(f => f.endsWith('.json'))) {
  const meta = JSON.parse(readFileSync(`${rawDir}/${f}`, 'utf8')), bin = readFileSync(`${rawDir}/${f.replace('.json', '.bin')}`);
  for (const r of meta.replaced) replaced.set(r.sourceId, r);
  for (const m of meta.meshes) {
    if (!keep(m)) continue;
    let at = m.at;
    const take = (Ctor, n) => { const a = new Ctor(bin.buffer.slice(bin.byteOffset + at, bin.byteOffset + at + n * Ctor.BYTES_PER_ELEMENT)); at += n * Ctor.BYTES_PER_ELEMENT; return a; };
    const pos = take(Float32Array, m.nv * 3), nrm = take(Float32Array, m.nv * 3), col = take(Float32Array, m.nv * 3), fin = take(Float32Array, m.nv * 3);
    const idx = m.ni ? take(Uint32Array, m.ni) : null;
    // the same tile built while exporting two regions
    let sx = 0, sz = 0; for (let i = 0; i < m.nv; i++) { sx += pos[i * 3]; sz += pos[i * 3 + 2]; }
    const key = `${m.group}|${m.name}|${m.nv}|${(sx / m.nv).toFixed(1)}|${(sz / m.nv).toFixed(1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    meshes.push({ ...m, pos, nrm, col, fin, idx, region: meta.region });
  }
}
// the same place built in two region runs: positions differ by the runs' few centimetres of calibration, so a mesh
// whose sampled vertices all lie within 10 cm of another, larger mesh's vertices of the same group is a copy of it
const box = m => { const b = [Infinity, -Infinity, Infinity, -Infinity]; for (let i = 0; i < m.nv; i++) { b[0] = Math.min(b[0], m.pos[i * 3]); b[1] = Math.max(b[1], m.pos[i * 3]); b[2] = Math.min(b[2], m.pos[i * 3 + 2]); b[3] = Math.max(b[3], m.pos[i * 3 + 2]); } return b; };
for (const m of meshes) { m.box = box(m); m.tris = (m.idx ? m.idx.length : m.nv) / 3; }
const grids = new Map();
const gridOf = m => {
  if (grids.has(m)) return grids.get(m);
  const g = new Set();
  for (let i = 0; i < m.nv; i++) g.add(`${Math.round(m.pos[i * 3] * 4)},${Math.round(m.pos[i * 3 + 1] * 4)},${Math.round(m.pos[i * 3 + 2] * 4)}`);
  grids.set(m, g); return g;
};
const near = (g, x, y, z) => {
  const cx = Math.round(x * 4), cy = Math.round(y * 4), cz = Math.round(z * 4);
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) if (g.has(`${cx + a},${cy + b},${cz + c}`)) return true;
  return false;
};
const dropped = new Set();
const order = [...meshes].sort((a, b) => b.tris - a.tris);
for (let i = 0; i < order.length; i++) for (let j = i + 1; j < order.length; j++) {
  const a = order[i], b = order[j];
  if (dropped.has(a) || dropped.has(b) || a.group !== b.group || a.name !== b.name) continue;
  if (b.box[0] > a.box[1] + 1 || b.box[1] < a.box[0] - 1 || b.box[2] > a.box[3] + 1 || b.box[3] < a.box[2] - 1) continue;
  const g = gridOf(a), step = Math.max(1, Math.floor(b.nv / 60));
  let hit = 0, n = 0;
  for (let k = 0; k < b.nv; k += step) { n++; if (near(g, b.pos[k * 3], b.pos[k * 3 + 1], b.pos[k * 3 + 2])) hit++; }
  if (hit >= n * 0.9) { dropped.add(b); console.log('  copy: kept', a.group, a.name, a.tris, a.region, 'dropped', b.tris, b.region, `${hit}/${n}`); }
}
meshes.splice(0, meshes.length, ...meshes.filter(m => !dropped.has(m)));
console.log('meshes', meshes.length);

// ---- one welded triangle soup per class, triangles binned by cell
const lin2s = c => { c = Math.max(0, Math.min(1, c)); return Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055)); };
const flagsOf = (f) => {
  // finish: roughness, metalness, glow (> 0 lit at dusk, < 0 lamp)
  let a = 0;
  if (f[1] > 0.4) a |= 1;                 // metal
  if (f[0] < 0.35) a |= 2;                // glossy (glass, polished stone)
  if (f[2] > 0.05) a |= 4;                // glows at dusk
  if (f[2] < -0.05) a |= 8;               // lamp
  return a;
};
const bins = new Map();   // cellKey -> { cls, verts: Map(key -> index), v: [], tris: [] }
let inTris = 0;
for (const m of meshes) {
  const cls = CLASS[m.group] ?? 2;
  const nTri = (m.idx ? m.idx.length : m.nv) / 3;
  inTris += nTri;
  const vi = t => m.idx ? m.idx[t] : t;
  for (let t = 0; t < nTri; t++) {
    const a = vi(t * 3), b = vi(t * 3 + 1), c = vi(t * 3 + 2);
    const cx = (m.pos[a * 3] + m.pos[b * 3] + m.pos[c * 3]) / 3, cz = (m.pos[a * 3 + 2] + m.pos[b * 3 + 2] + m.pos[c * 3 + 2]) / 3;
    // skip degenerate triangles
    const ux = m.pos[b * 3] - m.pos[a * 3], uy = m.pos[b * 3 + 1] - m.pos[a * 3 + 1], uz = m.pos[b * 3 + 2] - m.pos[a * 3 + 2];
    const wx = m.pos[c * 3] - m.pos[a * 3], wy = m.pos[c * 3 + 1] - m.pos[a * 3 + 1], wz = m.pos[c * 3 + 2] - m.pos[a * 3 + 2];
    if (Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) < 1e-6) continue;
    const key = `${cls}|${Math.floor(cx / CELL)}|${Math.floor(cz / CELL)}|${m.group === 'tower' ? 'T' : ''}`;
    let bin = bins.get(key);
    if (!bin) bins.set(key, bin = { cls, group: m.group, verts: new Map(), v: [], tris: [] });
    const out = [];
    for (const k of [a, b, c]) {
      const p = [m.pos[k * 3], m.pos[k * 3 + 1], m.pos[k * 3 + 2]];
      let n = m.hasN ? [m.nrm[k * 3], m.nrm[k * 3 + 1], m.nrm[k * 3 + 2]] : null;
      if (!n || !(Math.hypot(...n) > 0.5)) { n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx]; const l = Math.hypot(...n) || 1; n = n.map(x => x / l); }
      const col = [lin2s(m.col[k * 3]), lin2s(m.col[k * 3 + 1]), lin2s(m.col[k * 3 + 2])];
      const fl = flagsOf([m.fin[k * 3], m.fin[k * 3 + 1], m.fin[k * 3 + 2]]);
      const qn = n.map(x => Math.round(x * 127));
      const vk = `${p.map(x => Math.round(x * 200)).join(',')}|${qn.join(',')}|${col.join(',')}|${fl}`;
      let id = bin.verts.get(vk);
      if (id === undefined) { id = bin.v.length; bin.verts.set(vk, id); bin.v.push({ p, n, col, fl }); }
      out.push(id);
    }
    if (out[0] !== out[1] && out[1] !== out[2] && out[0] !== out[2]) bin.tris.push(out[0], out[1], out[2]);
  }
}
console.log('triangles in', inTris, 'cells', bins.size);

// ---- per cell: levels of detail, then split into pieces under 65536 vertices
function simplify(bin, ratio, err, flags) {
  const nv = bin.v.length, P = new Float32Array(nv * 3), A = new Float32Array(nv * 6);
  bin.v.forEach((v, i) => { P.set(v.p, i * 3); A.set([v.n[0], v.n[1], v.n[2], v.col[0] / 255, v.col[1] / 255, v.col[2] / 255], i * 6); });
  const idx = new Uint32Array(bin.tris);
  const target = Math.max(3, Math.floor(idx.length * ratio / 3) * 3);
  const [out] = MeshoptSimplifier.simplifyWithAttributes(idx, P, 3, A, 6, [0.4, 0.4, 0.4, 1.2, 1.2, 1.2], null, target, err, flags);
  return out;
}
// level distances by class (metres from the chunk's bounding sphere): [full detail until, middle until, far until]
const RANGE = [[900, 3500, 30000], [250, 1400, 4500], [250, 800, 2200], [300, 1200, 3000]];
const encodeVerts = (verts, c, h) => {
  const vb = Buffer.alloc(verts.length * 16);
  verts.forEach((v, i) => {
    const o = i * 16;
    for (let k = 0; k < 3; k++) vb.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round((v.p[k] - c[k]) / h[k] * 32767))), o + k * 2);
    for (let k = 0; k < 3; k++) vb.writeInt8(Math.max(-127, Math.min(127, Math.round(v.n[k] * 127))), o + 8 + k);
    vb.writeUInt8(v.col[0], o + 12); vb.writeUInt8(v.col[1], o + 13); vb.writeUInt8(v.col[2], o + 14); vb.writeUInt8(v.fl, o + 15);
  });
  return vb;
};
// the vertices some index lists use, renumbered: [verts, lists of local indices, wide]
function compact(bin, lists) {
  const used = new Map(), verts = [];
  for (const idx of lists) for (const g of idx) if (!used.has(g)) { used.set(g, verts.length); verts.push(bin.v[g]); }
  const wide = verts.length > 65535;
  return [verts, lists.map(idx => { const l = wide ? new Uint32Array(idx.length) : new Uint16Array(idx.length); for (let i = 0; i < idx.length; i++) l[i] = used.get(idx[i]); return l; }), wide];
}
const pad4 = b => { const p = (4 - (b.length & 3)) & 3; return p ? Buffer.concat([b, Buffer.alloc(p)]) : b; };
const chunks = [], farParts = [], nearSegs = [];
let farLen = 0, outTris = [0, 0, 0], outVerts = [0, 0]; const byGroup = {};
for (const [key, bin] of bins) {
  if (!bin.tris.length) continue;
  const R = RANGE[bin.cls];
  // full detail drops what moves the surface under 5 cm; the others about two pixels where they take over
  // (a pixel is ~1/1000 of the distance), and small separate pieces (window frames, rails) go
  let l0 = simplify(bin, 0, 0.05, ['LockBorder', 'ErrorAbsolute']);
  if (l0.length < 3) l0 = new Uint32Array(bin.tris);
  const l1 = simplify(bin, 0, R[0] * 0.004, ['Prune', 'ErrorAbsolute']), l2 = simplify(bin, 0, R[1] * 0.003, ['Prune', 'ErrorAbsolute']);
  [l0, l1, l2].forEach((idx, li) => { outTris[li] += idx.length / 3; (byGroup[bin.group] ??= [0, 0, 0])[li] += idx.length / 3; });
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const t of l0) { const v = bin.v[t]; for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], v.p[k]); hi[k] = Math.max(hi[k], v.p[k]); } }
  const c = lo.map((l, k) => (l + hi[k]) / 2), h = lo.map((l, k) => Math.max(0.5, (hi[k] - l) / 2 * 1.0001));
  const ch = { group: bin.group, c, h, r: Math.hypot(...h) };
  // far level: in the section loaded at the start
  if (l2.length >= 3) {
    const [fv, [fi], fw] = compact(bin, [l2]);
    const vb = pad4(encodeVerts(fv, c, h)), ib = pad4(Buffer.from(fi.buffer));
    ch.far = { until: R[2], v: farLen, nv: fv.length, i: farLen + vb.length, ni: fi.length, i32: fw };
    farParts.push(vb, ib); farLen += vb.length + ib.length;
    outVerts[1] += fv.length;
  }
  // full and middle levels: one compressed segment, fetched when the camera comes near
  const [nv, [i0, i1], nw] = compact(bin, [l0, l1]);
  const vb = pad4(encodeVerts(nv, c, h)), ib0 = pad4(Buffer.from(i0.buffer)), ib1 = pad4(Buffer.from(i1.buffer));
  nearSegs.push(gzipSync(Buffer.concat([vb, ib0, ib1]), { level: 9 }));
  ch.near = { seg: nearSegs.length - 1, nv: nv.length, i32: nw, lv: [{ until: R[0], i: vb.length, ni: i0.length }, { until: R[1], i: vb.length + ib0.length, ni: i1.length }] };
  outVerts[0] += nv.length;
  chunks.push(ch);
}
console.log('levels tris', outTris, 'verts near/far', outVerts, 'chunks', chunks.length);
console.log('by group', JSON.stringify(byGroup));
// layout: 'LQLM' u32 2, u32 dirBytes, u32 farBytes | directory JSON (padded to 4) | gzip(far section) | near segments
const farGz = gzipSync(Buffer.concat(farParts), { level: 9 });
let dirJson, at;
for (let pass = 0; pass < 3; pass++) {
  // segment offsets depend on the directory's own length: settle it in a few passes
  const dirLen = dirJson ? dirJson.length : 0;
  at = 16 + dirLen + ((4 - ((16 + dirLen) & 3)) & 3) + farGz.length;
  for (const ch of chunks) { const s = nearSegs[ch.near.seg]; ch.near.off = at; ch.near.len = s.length; at += s.length; }
  dirJson = Buffer.from(JSON.stringify({ version: 2, farRaw: farLen, chunks }));
}
const head = Buffer.alloc(16); head.write('LQLM', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(dirJson.length, 8); head.writeUInt32LE(farGz.length, 12);
const dirPad = Buffer.alloc((4 - ((16 + dirJson.length) & 3)) & 3, 0x20);
const file = Buffer.concat([head, dirJson, dirPad, farGz, ...nearSegs]);
if (chunks.length && chunks[chunks.length - 1].near.off + chunks[chunks.length - 1].near.len !== file.length) throw new Error('segment offsets do not settle');
writeFileSync(outPath, file);
console.log('file', (file.length / 1e6).toFixed(2), 'MB: start', ((16 + dirJson.length + farGz.length) / 1e6).toFixed(2), 'MB (dir', (dirJson.length / 1e3).toFixed(0), 'kB, far', (farGz.length / 1e6).toFixed(2), 'MB)');
if (replacedPath) {
  // pack buildings the landmarks take the place of (not the ordinary hanok houses, which stay)
  const list = new Set([...replaced.values()].filter(r => r.roof !== 'hanok').map(r => r.sourceId).filter(Boolean));
  // the gates and pavilions stand where a hanok-roofed building is recorded: that one goes too (the ordinary hanok
  // houses stay). A building goes if its centre lies inside a gate model's footprint.
  const gates = meshes.filter(m => m.group === 'hanok').map(m => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < m.nv; i++) { x0 = Math.min(x0, m.pos[i * 3]); x1 = Math.max(x1, m.pos[i * 3]); z0 = Math.min(z0, m.pos[i * 3 + 2]); z1 = Math.max(z1, m.pos[i * 3 + 2]); }
    return [x0, x1, z0, z1];
  });
  const SRC = process.env.LQ_TILES || 'C:/workspace/LocationQuest/game-map/public/cities/seoul/tiles';
  for (const td of readdirSync(SRC).filter(d => /^-?\d+_-?\d+$/.test(d))) {
    const f = readdirSync(`${SRC}/${td}`).find(f => f.startsWith('structures-') && f.endsWith('.json.gz'));
    if (!f) continue;
    const [tx, tz] = td.split('_').map(Number), ox = tx * 960 + 480, oz = tz * 960 + 480;
    for (const b of JSON.parse(gunzipSync(readFileSync(`${SRC}/${td}/${f}`))).data.buildings || []) {
      if (b.roof !== 'hanok' || !b.ring || !b.sourceId) continue;
      let cx = 0, cz = 0; for (const [x, z] of b.ring) { cx += x; cz += z; } cx = cx / b.ring.length + ox; cz = cz / b.ring.length + oz;
      if (gates.some(([x0, x1, z0, z1]) => cx > x0 && cx < x1 && cz > z0 && cz < z1)) { list.add(b.sourceId); console.log('  gate replaces', b.sourceId, b.name || ''); }
    }
  }

  const out = [...list].sort();
  writeFileSync(replacedPath, JSON.stringify(out, null, 0));
  console.log('replaced buildings', out.length);
}
