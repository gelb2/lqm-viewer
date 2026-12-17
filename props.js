// Shared low-poly meshes for trees and street furniture, drawn instanced (one draw per kind and tile).
// Vertex: position (m), normal, colour = 9 floats. Colour codes, decoded by the prop shaders:
//   r in [0, 1]   linear albedo
//   r < 0         foliage: the instance's species tint times -r
//   r in [2, 3)   sign face: a colour picked per instance
//   r >= 3        signal lamp, slot r - 3 (0 red, 1 amber, 2 green); one slot is lit per instance
// Points stand in a local frame whose +z points at the road (the instance yaw turns it), y up from the ground.

const STRIDE = 9;

function pushTri(out, a, b, c, n, col) {
  for (const p of [a, b, c]) out.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2]);
}
function faceNormal(a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const l = Math.hypot(...n) || 1;
  return [n[0] / l, n[1] / l, n[2] / l];
}
function tri(out, a, b, c, col) { pushTri(out, a, b, c, faceNormal(a, b, c), col); }
function quad(out, a, b, c, d, col) { tri(out, a, b, c, col); tri(out, a, c, d, col); }

/** Axis-aligned box [x0,x1]x[y0,y1]x[z0,z1]; `faces` may give a colour per face (-x, +x, -y, +y, -z, +z). */
function box(out, x0, x1, y0, y1, z0, z1, col, faces = {}) {
  const c = k => faces[k] ?? col;
  quad(out, [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], c('-x'));
  quad(out, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], c('+x'));
  quad(out, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], c('-y'));
  quad(out, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], c('+y'));
  quad(out, [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], c('-z'));
  quad(out, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], c('+z'));
}
/** Upright n-gon prism, radius r0 at y0 tapering to r1 at y1, with a top cap. */
function prism(out, cx, cz, r0, r1, y0, y1, sides, col, cap = true) {
  for (let i = 0; i < sides; i++) {
    const a0 = 2 * Math.PI * i / sides, a1 = 2 * Math.PI * (i + 1) / sides;
    const p = (a, r, y) => [cx + Math.sin(a) * r, y, cz + Math.cos(a) * r];
    const n = [Math.sin((a0 + a1) / 2), (r0 - r1) / Math.max(0.01, y1 - y0), Math.cos((a0 + a1) / 2)];
    const l = Math.hypot(...n), nn = [n[0] / l, n[1] / l, n[2] / l];
    pushTri(out, p(a0, r0, y0), p(a1, r0, y0), p(a1, r1, y1), nn, col);
    pushTri(out, p(a0, r0, y0), p(a1, r1, y1), p(a0, r1, y1), nn, col);
    if (cap) pushTri(out, p(a0, r1, y1), p(a1, r1, y1), [cx, y1, cz], [0, 1, 0], col);
  }
}
/** A beam between two points with a square section. */
function beam(out, a, b, r, col) {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], L = Math.hypot(...d);
  const u = [d[0] / L, d[1] / L, d[2] / L];
  const up = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  let s = [u[1] * up[2] - u[2] * up[1], u[2] * up[0] - u[0] * up[2], u[0] * up[1] - u[1] * up[0]];
  const sl = Math.hypot(...s); s = s.map(v => v / sl * r);
  const t = [u[1] * s[2] - u[2] * s[1], u[2] * s[0] - u[0] * s[2], u[0] * s[1] - u[1] * s[0]];
  const ring = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([i, j]) => [s[0] * i + t[0] * j, s[1] * i + t[1] * j, s[2] * i + t[2] * j]);
  for (let k = 0; k < 4; k++) {
    const o0 = ring[k], o1 = ring[(k + 1) % 4];
    quad(out, [a[0] + o0[0], a[1] + o0[1], a[2] + o0[2]], [a[0] + o1[0], a[1] + o1[1], a[2] + o1[2]],
      [b[0] + o1[0], b[1] + o1[1], b[2] + o1[2]], [b[0] + o0[0], b[1] + o0[1], b[2] + o0[2]], col);
  }
}

// ---------------------------------------------------------------- foliage
const ICO_V = (() => {
  const t = (1 + Math.sqrt(5)) / 2;
  return [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(v => { const l = Math.hypot(...v); return v.map(x => x / l); });
})();
const ICO_F = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
function icoTris(sub) {
  let f = ICO_F.map(t => t.map(i => ICO_V[i]));
  for (let s = 0; s < sub; s++) {
    const n = [];
    const mid = (a, b) => { const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], l = Math.hypot(...m); return m.map(x => x / l); };
    for (const [a, b, c] of f) { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); n.push([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]); }
    f = n;
  }
  return f;
}
// lumpy: each direction pushed in or out by a fixed pseudo-random amount, the same for every vertex sharing it
const lump = (d, seed) => 0.86 + 0.28 * (0.5 + 0.5 * Math.sin(d[0] * 7.1 + seed) * Math.sin(d[1] * 5.3 + seed * 1.7) * Math.cos(d[2] * 6.7 - seed));
function blob(out, c, r, sub, seed, shade = 1) {
  const col = [-shade, 0, 0];
  for (const t of icoTris(sub)) {
    const p = t.map(d => { const k = lump(d, seed); return [c[0] + d[0] * r[0] * k, c[1] + d[1] * r[1] * k, c[2] + d[2] * r[2] * k]; });
    const fn = faceNormal(p[0], p[1], p[2]);
    // half the face normal, half the radial one: lumps still read, but the crown shades as a rounded mass
    for (let i = 0; i < 3; i++) {
      const d = t[i], n = [d[0] / r[0] + fn[0], d[1] / r[1] + fn[1], d[2] / r[2] + fn[2]], l = Math.hypot(...n);
      out.push(p[i][0], p[i][1], p[i][2], n[0] / l, n[1] / l, n[2] / l, col[0], col[1], col[2]);
    }
  }
}
function lathe(out, prof, sides, col) {
  for (let k = 0; k + 1 < prof.length; k++) prism(out, 0, 0, prof[k][0], prof[k + 1][0], prof[k][1], prof[k + 1][1], sides, col, false);
}
const BARK = [0.10, 0.075, 0.055], PINE_BARK = [0.17, 0.075, 0.045];

/** Tree meshes for a 10 m tree (the instance scales them to its height), near and far detail. */
function treeMesh(shape, near) {
  const o = [], sub = near ? 1 : 0, tr = near ? 6 : 3;
  if (shape === 0) {
    prism(o, 0, 0, 0.24, 0.17, -0.4, 4.6, tr, BARK, false);
    blob(o, [0, 6.5, 0], [3.4, 3.0, 3.4], sub, 1.3);
    if (near) { blob(o, [1.6, 5.4, 0.8], [1.9, 1.6, 1.9], 0, 4.1, 0.9); blob(o, [-1.3, 5.7, -1.2], [2.0, 1.7, 2.0], 0, 2.2, 0.95); }
  } else if (shape === 1) {
    prism(o, 0, 0, 0.22, 0.14, -0.4, 4.0, tr, BARK, false);
    blob(o, [0, 6.3, 0], [2.1, 3.7, 2.1], sub, 2.7);
    if (near) blob(o, [0.5, 8.4, 0.3], [1.3, 1.6, 1.3], 0, 5.3, 1.05);
  } else if (shape === 2) {
    // pine: a long bare stem with flat, layered crowns off to one side
    prism(o, 0, 0, 0.22, 0.12, -0.4, 8.2, tr, PINE_BARK, false);
    blob(o, [0.5, 8.0, 0.1], [2.8, 1.3, 2.6], sub, 3.1);
    if (near) blob(o, [-0.9, 6.4, 0.5], [2.0, 1.0, 1.9], 0, 0.7, 0.85);
  } else {
    prism(o, 0, 0, 0.2, 0.15, -0.4, 1.6, tr, BARK, false);
    lathe(o, [[0.3, 1.2], [2.3, 2.0], [2.0, 4.0], [1.4, 6.5], [0.7, 8.6], [0.05, 10.2]], near ? 8 : 5, [-0.9, 0, 0]);
  }
  return o;
}

// ---------------------------------------------------------------- street furniture
const STEEL = [0.30, 0.31, 0.32], LIGHT_GREY = [0.55, 0.56, 0.57], DARK = [0.035, 0.037, 0.04], GLASS = [0.05, 0.06, 0.07];
function lampMesh() {
  const o = [];
  prism(o, 0, 0, 0.12, 0.07, -0.7, 8.1, 6, STEEL);
  beam(o, [0, 7.9, 0], [0, 8.35, 1.9], 0.05, STEEL);
  box(o, -0.17, 0.17, 8.18, 8.38, 1.75, 2.55, LIGHT_GREY, { '-y': [0.9, 0.86, 0.75] });
  return o;
}
function stopMesh() {
  const o = [], roof = [0.24, 0.26, 0.28];
  box(o, -2.6, 2.6, 2.45, 2.62, -1.35, 0.45, roof);
  for (const x of [-2.5, 2.5]) for (const z of [-1.25, 0.3]) box(o, x - 0.05, x + 0.05, -0.7, 2.45, z - 0.05, z + 0.05, STEEL);
  box(o, -2.5, 2.5, 0.25, 2.35, -1.28, -1.22, GLASS);
  box(o, 2.45, 2.55, 0.25, 2.35, -1.2, 0.2, [0.75, 0.74, 0.70]);               // lit advertising panel
  box(o, -2.0, 1.6, 0.38, 0.45, -1.15, -0.75, [0.30, 0.18, 0.10]);             // bench
  prism(o, -3.2, 0.2, 0.05, 0.05, -0.7, 2.9, 4, STEEL);
  box(o, -3.5, -2.9, 2.2, 2.9, 0.16, 0.24, [0.02, 0.17, 0.22]);               // route board
  return o;
}
function signalMesh() {
  const o = [];
  prism(o, 0, 0, 0.15, 0.11, -0.7, 6.3, 6, STEEL);
  beam(o, [0, 6.05, 0], [0, 6.05, 5.8], 0.09, STEEL);
  // a horizontal three-lamp head across the lane, its lenses facing the traffic that comes along the road (-x)
  box(o, -0.18, 0.18, 5.5, 5.95, 4.1, 5.7, DARK);
  for (let s = 0; s < 3; s++) {
    const z = 4.38 + s * 0.52;
    quad(o, [-0.19, 5.58, z - 0.17], [-0.19, 5.58, z + 0.17], [-0.19, 5.87, z + 0.17], [-0.19, 5.87, z - 0.17], [3 + s, 0, 0]);
    box(o, -0.32, -0.18, 5.88, 5.91, z - 0.2, z + 0.2, DARK);                 // visor
  }
  // pedestrian head on the pole
  box(o, -0.3, -0.12, 2.3, 3.0, -0.16, 0.16, DARK);
  return o;
}
function signMesh() {
  const o = [];
  prism(o, 0, 0, 0.04, 0.04, -0.7, 2.95, 4, LIGHT_GREY);
  box(o, -0.04, 0.0, 2.2, 2.9, -0.35, 0.35, LIGHT_GREY, { '-x': [2, 0, 0] });
  return o;
}
function hydrantMesh() {
  const o = [], red = [0.42, 0.03, 0.02];
  prism(o, 0, 0, 0.15, 0.14, -0.7, 0.62, 8, red);
  prism(o, 0, 0, 0.18, 0.06, 0.62, 0.82, 8, red);
  box(o, -0.27, 0.27, 0.32, 0.44, -0.06, 0.06, red);
  return o;
}
function subwayMesh() {
  const o = [], frame = [0.52, 0.53, 0.55];
  box(o, -1.4, 1.4, 2.55, 2.75, -2.4, 2.4, frame);
  box(o, -1.4, -1.3, 0.0, 2.55, -2.4, 2.4, GLASS);
  box(o, 1.3, 1.4, 0.0, 2.55, -2.4, 2.4, GLASS);
  box(o, -1.4, 1.4, 0.0, 2.55, -2.4, -2.3, GLASS);
  box(o, -1.3, 1.3, 2.3, 2.55, 2.3, 2.4, [0.70, 0.52, 0.10]);                   // line-colour band over the mouth
  return o;
}
function benchMesh() {
  const o = [], wood = [0.30, 0.18, 0.10];
  box(o, -0.8, 0.8, 0.4, 0.46, -0.22, 0.22, wood);
  box(o, -0.8, 0.8, 0.5, 0.85, -0.26, -0.21, wood);
  for (const x of [-0.7, 0.7]) box(o, x - 0.04, x + 0.04, -0.7, 0.42, -0.2, 0.2, STEEL);
  return o;
}
function powerBoxMesh() {
  const o = [];
  box(o, -0.45, 0.45, -0.7, 1.25, -0.25, 0.25, [0.40, 0.43, 0.38]);
  return o;
}

// kind -> how far away it is still drawn (m). The shader fades the last 15 % with a dither.
export const POINT_FAR = [600, 400, 500, 260, 150, 300, 150, 180];
export const TREE_NEAR = 300, TREE_FAR = 1800;
export const TREE_TINTS = [
  [0.050, 0.085, 0.030], [0.080, 0.108, 0.032], [0.060, 0.090, 0.034], [0.052, 0.082, 0.030], [0.048, 0.080, 0.034],
  [0.045, 0.072, 0.030], [0.028, 0.050, 0.026], [0.024, 0.046, 0.028], [0.066, 0.068, 0.030],
];
export const SIGN_COLS = [[0.015, 0.09, 0.40], [0.78, 0.76, 0.72], [0.55, 0.04, 0.03], [0.80, 0.55, 0.02]];

/** All meshes in one vertex array, with each mesh's [firstVertex, vertexCount]. */
export function buildPropMeshes() {
  const all = [], ranges = { treeNear: [], treeFar: [], point: [] };
  const add = list => { const first = all.length / STRIDE; all.push(...list); return [first, list.length / STRIDE]; };
  for (let s = 0; s < 4; s++) { ranges.treeNear.push(add(treeMesh(s, true))); ranges.treeFar.push(add(treeMesh(s, false))); }
  for (const m of [lampMesh, stopMesh, signalMesh, signMesh, hydrantMesh, subwayMesh, benchMesh, powerBoxMesh]) ranges.point.push(add(m()));
  return { data: new Float32Array(all), ranges, stride: STRIDE * 4 };
}

/** The tile's 4x4 cell (240 m) of a point at tile-local x, z (make_lqm.py _cell). */
const cellOf = (lx, lz) => Math.min(3, Math.max(0, Math.floor((lz + 480) / 240))) * 4 + Math.min(3, Math.max(0, Math.floor((lx + 480) / 240)));

/** Contiguous runs of one kind in one cell, as the bake sorted them: [{ kind, first, count, x, y, z, r }], with the
 * centre and radius of the run's instances for culling. `inst` holds x, y, z, w per instance in world metres. */
export function instanceGroups(kinds, inst, cx, cz) {
  const groups = [];
  for (let i = 0; i < kinds.length; i++) {
    const x = inst[i * 4], y = inst[i * 4 + 1], z = inst[i * 4 + 2], cell = cellOf(x - cx, z - cz), k = kinds[i];
    let g = groups[groups.length - 1];
    if (!g || g.kind !== k || g.cell !== cell) { g = { kind: k, cell, first: i, count: 0, x0: x, x1: x, y0: y, y1: y, z0: z, z1: z }; groups.push(g); }
    g.count++;
    g.x0 = Math.min(g.x0, x); g.x1 = Math.max(g.x1, x); g.y0 = Math.min(g.y0, y); g.y1 = Math.max(g.y1, y); g.z0 = Math.min(g.z0, z); g.z1 = Math.max(g.z1, z);
  }
  for (const g of groups) {
    g.x = (g.x0 + g.x1) / 2; g.y = (g.y0 + g.y1) / 2 + 5; g.z = (g.z0 + g.z1) / 2;
    g.r = Math.hypot(g.x1 - g.x0, g.y1 - g.y0 + 20, g.z1 - g.z0) / 2;
  }
  return groups;
}
