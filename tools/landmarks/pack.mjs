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
const CLASS = { tower: 0, yeouido: 0, civic: 1, village: 2, oldtown: 3, seoul: 2, hanok: 1 };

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
function simplify(bin, ratio, err, flags, tris = bin.tris) {
  const nv = bin.v.length, P = new Float32Array(nv * 3), A = new Float32Array(nv * 6);
  bin.v.forEach((v, i) => { P.set(v.p, i * 3); A.set([v.n[0], v.n[1], v.n[2], v.col[0] / 255, v.col[1] / 255, v.col[2] / 255], i * 6); });
  const idx = new Uint32Array(tris);
  if (idx.length < 3) return idx;
  const target = Math.max(3, Math.floor(idx.length * ratio / 3) * 3);
  const [out] = MeshoptSimplifier.simplifyWithAttributes(idx, P, 3, A, 6, [0.4, 0.4, 0.4, 1.2, 1.2, 1.2], null, target, err, flags);
  return out;
}
// ---- hidden layers: the originals lay faces a few centimetres over others (a wooden deck 1.2 cm over a roof, a stone
// coping 2 cm proud of the wall it caps, planks over planks), or twice in one plane. Drawn two-sided, such pairs trade
// places from frame to frame as soon as the depth buffer cannot tell their gap. Left out, at every level:
// - a face with another face of the same facing in front of it, between STACK_MIN and STACK along its own normal,
//   at its centre and three points near its corners (so it is covered there, not merely crossed);
// - one of two faces of the same facing in one plane (the later), and a downward face in the plane of an upward one
//   (the bottom of a slab of no thickness: from above it fights the top, from below it is under the ground).
// - a face only partly in the plane of an earlier one (the same coping laid twice, its corners a few centimetres
//   apart and its quad cut along the other diagonal) is pushed SINK back along its normal, so the earlier one is what
//   shows where both lie.
// Faces facing each other across a gap both stay: each is what is seen from its own side.
// Models of different groups overlap too (a stone post of the city set in the cap of the fortress wall), so the faces
// of one cell are tested against every bin of the cell and the edges of its neighbours'. Decisions are made on the
// original positions and applied after every cell is done.
const STACK = 0.03, STACK_MIN = 0.0015, SINK = 0.01;
function hiddenLayers(own, around, lo, hi) {
  const src = [];   // [bin, face index]
  for (const bin of around) {
    const mine = own.includes(bin), V = bin.v, T = bin.tris;
    for (let t = 0; t < T.length / 3; t++) {
      if (!mine) {
        let near = true;
        for (const ax of [0, 2]) {
          const c = [V[T[t * 3]].p[ax], V[T[t * 3 + 1]].p[ax], V[T[t * 3 + 2]].p[ax]];
          if (Math.max(...c) < lo[ax / 2] - 1 || Math.min(...c) > hi[ax / 2] + 1) near = false;
        }
        if (!near) continue;
      }
      src.push([bin, t, mine]);
    }
  }
  const nt = src.length, tri = new Float64Array(nt * 9), nrm = new Float64Array(nt * 3), rank = new Float64Array(nt);
  for (let t = 0; t < nt; t++) {
    const [bin, f] = src[t], V = bin.v, T = bin.tris;
    rank[t] = bin.rank * 2 ** 26 + f;
    for (let k = 0; k < 3; k++) tri.set(V[T[f * 3 + k]].p, t * 9 + k * 3);
    const q = t * 9;
    const ux = tri[q + 3] - tri[q], uy = tri[q + 4] - tri[q + 1], uz = tri[q + 5] - tri[q + 2];
    const wx = tri[q + 6] - tri[q], wy = tri[q + 7] - tri[q + 1], wz = tri[q + 8] - tri[q + 2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    // facing: the side the model's own normals point to
    let sx = 0, sy = 0, sz = 0; for (let k = 0; k < 3; k++) { const n = V[T[f * 3 + k]].n; sx += n[0]; sy += n[1]; sz += n[2]; }
    if (nx * sx + ny * sy + nz * sz < 0) { nx = -nx; ny = -ny; nz = -nz; }
    nrm[t * 3] = nx; nrm[t * 3 + 1] = ny; nrm[t * 3 + 2] = nz;
  }
  // uniform grids over the faces' boxes: 0.5 m cells, and 8 m cells for the faces too large for those (whole roofs)
  const G = 0.5, WIDE = 8, grid = new Map(), wide = new Map(), cellKey = (i, j, k) => (i * 73856093) ^ (j * 19349663) ^ (k * 83492791);
  for (let t = 0; t < nt; t++) {
    const q = t * 9; let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < 9; k++) { lo[k % 3] = Math.min(lo[k % 3], tri[q + k]); hi[k % 3] = Math.max(hi[k % 3], tri[q + k]); }
    const span = g => [lo.map(x => Math.floor((x - STACK) / g)), hi.map(x => Math.floor((x + STACK) / g))];
    let [a, b] = span(G), into = grid;
    if ((b[0] - a[0] + 1) * (b[1] - a[1] + 1) * (b[2] - a[2] + 1) > 4096) { [a, b] = span(WIDE); into = wide; }
    for (let i = a[0]; i <= b[0]; i++) for (let j = a[1]; j <= b[1]; j++) for (let k = a[2]; k <= b[2]; k++) {
      const key = cellKey(i, j, k); let l = into.get(key); if (!l) into.set(key, l = []); l.push(t);
    }
  }
  // what lies in front of point o of face t along its normal: 2 hidden (a same-facing face in the window), 1 the same
  // plane (same facing, earlier face; or an upward face for a downward t), 0 nothing
  const probe = (t, ox, oy, oz) => {
    const nx = nrm[t * 3], ny = nrm[t * 3 + 1], nz = nrm[t * 3 + 2];
    let best = 0;
    for (const [cells, g] of [[grid, G], [wide, WIDE]]) for (const f of cells.get(cellKey(Math.floor(ox / g), Math.floor(oy / g), Math.floor(oz / g))) ?? []) {
      if (f === t) continue;
      const mx = nrm[f * 3], my = nrm[f * 3 + 1], mz = nrm[f * 3 + 2], dn = nx * mx + ny * my + nz * mz;
      if (Math.abs(dn) < 0.995) continue;
      const q = f * 9;
      // distance along t's normal to f's plane
      const d = ((tri[q] - ox) * mx + (tri[q + 1] - oy) * my + (tri[q + 2] - oz) * mz) / dn;
      if (d < -STACK_MIN || d > STACK) continue;
      const coplanar = d <= STACK_MIN;
      if (coplanar ? !(dn > 0 ? rank[f] < rank[t] : ny < -0.99) : dn < 0) continue;
      // the point carried onto f's plane, inside f?
      const px = ox + nx * d, py = oy + ny * d, pz = oz + nz * d;
      const ax = tri[q], ay = tri[q + 1], az = tri[q + 2];
      const v0x = tri[q + 6] - ax, v0y = tri[q + 7] - ay, v0z = tri[q + 8] - az, v1x = tri[q + 3] - ax, v1y = tri[q + 4] - ay, v1z = tri[q + 5] - az;
      const v2x = px - ax, v2y = py - ay, v2z = pz - az;
      const d00 = v0x * v0x + v0y * v0y + v0z * v0z, d01 = v0x * v1x + v0y * v1y + v0z * v1z, d11 = v1x * v1x + v1y * v1y + v1z * v1z;
      const d20 = v2x * v0x + v2y * v0y + v2z * v0z, d21 = v2x * v1x + v2y * v1y + v2z * v1z, den = d00 * d11 - d01 * d01;
      if (den < 1e-14) continue;
      const u = (d11 * d20 - d01 * d21) / den, v = (d00 * d21 - d01 * d20) / den;
      if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
      best = Math.max(best, coplanar ? 1 : 2);
      if (best === 2) return best;
    }
    return best;
  };
  const keep = new Map(own.map(b => [b, []])), sink = []; let hidden = 0, same = 0;
  for (let t = 0; t < nt; t++) {
    if (!src[t][2]) continue;
    const [bin, fi] = src[t], T = bin.tris;
    const q = t * 9, cx = (tri[q] + tri[q + 3] + tri[q + 6]) / 3, cy = (tri[q + 1] + tri[q + 4] + tri[q + 7]) / 3, cz = (tri[q + 2] + tri[q + 5] + tri[q + 8]) / 3;
    // covered: at the centre and near each corner; partly in another's plane: at any of those or the edges' middles
    let worst = 2, any = 0;
    for (let s = 0; s < 4; s++) {
      const k = s === 0 ? 0 : 0.85, w = s === 0 ? 0 : (s - 1) * 3;
      const r = probe(t, cx + (tri[q + w] - cx) * k, cy + (tri[q + w + 1] - cy) * k, cz + (tri[q + w + 2] - cz) * k);
      worst = Math.min(worst, r); any = Math.max(any, r);
    }
    // a large face: also every ~2 m across it, so a few pieces lying on it do not pass for a cover
    const side = Math.max(...[0, 3, 6].map(i => { const j = (i + 3) % 9; return Math.hypot(tri[q + i] - tri[q + j], tri[q + i + 1] - tri[q + j + 1], tri[q + i + 2] - tri[q + j + 2]); }));
    const div = side > 4 ? Math.min(40, Math.ceil(side / 2)) : 0;
    for (let i = 0; i < div && (worst > 0 || any < 1); i++) for (let j = 0; i + j < div; j++) {
      const u = (i + 1 / 3) / div, v = (j + 1 / 3) / div, w = 1 - u - v;
      const r = probe(t, tri[q] * w + tri[q + 3] * u + tri[q + 6] * v, tri[q + 1] * w + tri[q + 4] * u + tri[q + 7] * v, tri[q + 2] * w + tri[q + 5] * u + tri[q + 8] * v);
      worst = Math.min(worst, r); any = Math.max(any, r);
    }
    for (let s = 0; s < 3 && worst < 1 && any < 1; s++) {
      const a = s * 3, b = ((s + 1) % 3) * 3;
      const mx = (tri[q + a] + tri[q + b]) / 2, my = (tri[q + a + 1] + tri[q + b + 1]) / 2, mz = (tri[q + a + 2] + tri[q + b + 2]) / 2;
      any = Math.max(any, probe(t, cx + (mx - cx) * 0.9, cy + (my - cy) * 0.9, cz + (mz - cz) * 0.9));
    }
    if (worst === 2) hidden++; else if (worst === 1) same++;
    else { keep.get(bin).push(T[fi * 3], T[fi * 3 + 1], T[fi * 3 + 2]); if (any >= 1) for (let k = 0; k < 3; k++) sink.push([bin.v[T[fi * 3 + k]], nrm[t * 3], nrm[t * 3 + 1], nrm[t * 3 + 2]]); }
  }
  return { keep, sink, hidden, same };
}
// ---- stacked layers: a roof and the painted soffit 20 cm under it (or a ceiling under a roof) cannot both survive a
// simplification coarser than their gap: whichever moves comes through the other. A coarser level leaves out the
// lower of such layers: a face lying within 60 degrees of level whose centre and four inner points all have another
// face straight above them, closer than `gap`. Walls are never touched, nor a face partly in the open (the roof
// between its tile ridges). Only the cell's own faces count, so a model split by a cell edge keeps more, never less.
function layerTracer(bin) {
  const T = bin.tris, nt = T.length / 3, V = bin.v;
  const tri = new Float32Array(nt * 9);
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) tri.set(V[T[t * 3 + k]].p, t * 9 + k * 3);
  const order = new Uint32Array(nt).map((_, i) => i), cen = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) cen[t * 3 + k] = (tri[t * 9 + k] + tri[t * 9 + 3 + k] + tri[t * 9 + 6 + k]) / 3;
  // bounding volume hierarchy, median split on the longest axis; leaves hold up to 4 faces
  const box = [], kid = [];
  const build = (lo, hi) => {
    const id = box.length, b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = lo; i < hi; i++) { const o = order[i] * 9; for (let j = 0; j < 9; j++) { const k = j % 3; if (tri[o + j] < b[k]) b[k] = tri[o + j]; if (tri[o + j] > b[k + 3]) b[k + 3] = tri[o + j]; } }
    box.push(b); kid.push(null);
    if (hi - lo <= 4) { kid[id] = [-1 - lo, hi - lo]; return id; }
    const ax = [0, 1, 2].reduce((m, k) => b[k + 3] - b[k] > b[m + 3] - b[m] ? k : m, 0);
    order.set(Array.from(order.subarray(lo, hi)).sort((x, y) => cen[x * 3 + ax] - cen[y * 3 + ax]), lo);
    const mid = (lo + hi) >> 1, l = build(lo, mid), r = build(mid, hi);
    kid[id] = [l, r];
    return id;
  };
  build(0, nt);
  const B = new Float32Array(box.length * 6); box.forEach((b, i) => B.set(b, i * 6));
  const K = new Int32Array(kid.length * 2); kid.forEach((k, i) => { K[i * 2] = k[0]; K[i * 2 + 1] = k[1]; });
  const stack = new Int32Array(256);
  // the nearest face straight above (ox, oy, oz), other than `self`, within `far`: its distance, or Infinity
  const above = (ox, oy, oz, self, far) => {
    let best = far, sp = 0; stack[sp++] = 0;
    while (sp) {
      const n = stack[--sp], o = n * 6;
      if (ox < B[o] || ox > B[o + 3] || oz < B[o + 2] || oz > B[o + 5] || B[o + 4] < oy || B[o + 1] > oy + best) continue;
      const a = K[n * 2], c = K[n * 2 + 1];
      if (a >= 0) { stack[sp++] = a; stack[sp++] = c; continue; }
      for (let i = -1 - a, e = i + c; i < e; i++) {
        const f = order[i]; if (f === self) continue;
        const q = f * 9;
        const ax = tri[q], az = tri[q + 2], bx = tri[q + 3] - ax, bz = tri[q + 5] - az, cx = tri[q + 6] - ax, cz = tri[q + 8] - az;
        const det = bx * cz - bz * cx; if (Math.abs(det) < 1e-9) continue;
        const px = ox - ax, pz = oz - az, u = (px * cz - pz * cx) / det, v = (bx * pz - bz * px) / det;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const y = tri[q + 1] + u * (tri[q + 4] - tri[q + 1]) + v * (tri[q + 7] - tri[q + 1]), d = y - oy;
        if (d > 0.02 && d < best) best = d;
      }
    }
    return best;
  };
  // per face: how far the farthest of its five points is from the face above it (Infinity: open, or not level)
  const cover = new Float32Array(nt).fill(Infinity), REACH = 4;
  for (let t = 0; t < nt; t++) {
    const q = t * 9;
    const ux = tri[q + 3] - tri[q], uy = tri[q + 4] - tri[q + 1], uz = tri[q + 5] - tri[q + 2];
    const wx = tri[q + 6] - tri[q], wy = tri[q + 7] - tri[q + 1], wz = tri[q + 8] - tri[q + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    if (Math.abs(ny) < 0.5 * Math.hypot(nx, ny, nz)) continue;   // steeper than 60 degrees: a wall
    let worst = 0;
    for (let s = 0; s < 5 && worst < Infinity; s++) {
      const w = s === 0 ? -1 : (s - 1) % 3, k = s === 4 ? 0.33 : 0.66;
      const ox = w < 0 ? cen[t * 3] : cen[t * 3] + (tri[q + w * 3] - cen[t * 3]) * k;
      const oy = w < 0 ? cen[t * 3 + 1] : cen[t * 3 + 1] + (tri[q + w * 3 + 1] - cen[t * 3 + 1]) * k;
      const oz = w < 0 ? cen[t * 3 + 2] : cen[t * 3 + 2] + (tri[q + w * 3 + 2] - cen[t * 3 + 2]) * k;
      worst = Math.max(worst, above(ox, oy, oz, t, REACH));
    }
    cover[t] = worst;
  }
  // the faces to keep at a level whose error is `err`
  return err => { const gap = Math.min(REACH, Math.max(0.3, err * 1.5)), keep = []; for (let t = 0; t < nt; t++) if (!(cover[t] < gap)) keep.push(T[t * 3], T[t * 3 + 1], T[t * 3 + 2]); return keep; };
}
// level distances by class (metres from the chunk's bounding sphere): [full detail until, middle until, far until]
const RANGE = [[900, 3500, 30000], [250, 1400, 4500], [250, 800, 2200], [300, 1200, 3000]];
// simplification error of the middle and far levels, per metre of distance where each takes over: the far level is
// finer, or posts thinner than its error (a pavilion's) are pruned and leave the roof floating
const PX = [+(process.env.LM_PX1 || 0.002), +(process.env.LM_PX2 || 0.0012)];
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
let farLen = 0, outTris = [0, 0, 0], outVerts = [0, 0], hiddenTris = [0, 0]; const byGroup = {};
let hiddenNear = [0, 0, 0];
{
  const cells = new Map(); let rank = 0;
  for (const [key, bin] of bins) {
    bin.rank = rank++;
    const [, ix, iz] = key.split('|').map(Number), ck = `${ix}|${iz}`;
    if (!cells.has(ck)) cells.set(ck, { ix, iz, bins: [] });
    cells.get(ck).bins.push(bin);
  }
  const keeps = [], sinks = [];
  for (const c of cells.values()) {
    const around = [];
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) { const n = cells.get(`${c.ix + dx}|${c.iz + dz}`); if (n) around.push(...n.bins); }
    const h = hiddenLayers(c.bins, around, [c.ix * CELL, c.iz * CELL], [(c.ix + 1) * CELL, (c.iz + 1) * CELL]);
    keeps.push(h.keep); sinks.push(...h.sink); hiddenNear[0] += h.hidden; hiddenNear[1] += h.same;
  }
  for (const k of keeps) for (const [bin, tris] of k) bin.tris = tris;
  // each vertex of a face to sink moves once, back along that face's normal
  const moved = new Set();
  for (const [v, nx, ny, nz] of sinks) { if (moved.has(v)) continue; moved.add(v); v.p = [v.p[0] - nx * SINK, v.p[1] - ny * SINK, v.p[2] - nz * SINK]; }
  hiddenNear[2] = moved.size;
}
for (const [key, bin] of bins) {
  if (!bin.tris.length) continue;
  const R = RANGE[bin.cls];
  // full detail drops what moves the surface under 5 cm; the others about a pixel where they take over (a pixel is
  // ~1/1000 of the distance; PX leaves room for screens with more than one pixel per CSS pixel), and small separate
  // pieces (window frames, rails) go.
  let l0 = simplify(bin, 0, 0.05, ['LockBorder', 'ErrorAbsolute']);
  if (l0.length < 3) l0 = new Uint32Array(bin.tris);
  // the tower is seen from below across the city: its layers all stay
  const layers = bin.group === 'tower' ? () => bin.tris : layerTracer(bin), e1 = R[0] * PX[0], e2 = R[1] * PX[1];
  const open1 = layers(e1), open2 = layers(e2);
  hiddenTris[0] += (bin.tris.length - open1.length) / 3; hiddenTris[1] += (bin.tris.length - open2.length) / 3;
  const l1 = simplify(bin, 0, e1, ['Prune', 'ErrorAbsolute'], open1), l2 = simplify(bin, 0, e2, ['Prune', 'ErrorAbsolute'], open2);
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
console.log('faces under a few cm of another / in the plane of another, left out; vertices of faces partly in the plane of another, sunk', hiddenNear);
console.log('lower layers left out of the middle / far levels', hiddenTris);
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
  const SRC = process.env.LQ_TILES || new URL('../../../LocationQuest/game-map/public/cities/seoul/tiles/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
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
