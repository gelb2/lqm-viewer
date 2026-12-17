// Shared low-poly meshes for trees and street furniture, drawn instanced (one draw per kind and tile).
// Vertex: position (m), normal, colour = 9 floats. Colour codes, decoded by the prop shaders:
//   r in [0, 1]   linear albedo
//   r < 0         foliage: the instance's species tint times -r
//   r in (1, 2)   lamp or lit panel: albedo r - 1, giving off light after dark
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

const TREE_BARK = [0.088, 0.067, 0.048], TREE_PINE_BARK = [0.125, 0.062, 0.040];

/** Tapered limb between two points (radial normals, no caps). */
function limb(out, a, b, r0, r1, sides, col) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], L = Math.hypot(...u) || 1;
  const ux = u[0] / L, uy = u[1] / L, uz = u[2] / L;
  let ref = Math.abs(uy) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  let px = ref[1] * uz - ref[2] * uy, py = ref[2] * ux - ref[0] * uz, pz = ref[0] * uy - ref[1] * ux;
  const pl = Math.hypot(px, py, pz) || 1; px /= pl; py /= pl; pz /= pl;
  const qx = uy * pz - uz * py, qy = uz * px - ux * pz, qz = ux * py - uy * px;
  for (let i = 0; i < sides; i++) {
    const a0 = Math.PI * 2 * i / sides, a1 = Math.PI * 2 * (i + 1) / sides;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const n0 = [px * c0 + qx * s0, py * c0 + qy * s0, pz * c0 + qz * s0];
    const n1 = [px * c1 + qx * s1, py * c1 + qy * s1, pz * c1 + qz * s1];
    const nm = [n0[0] + n1[0], n0[1] + n1[1], n0[2] + n1[2]], nl = Math.hypot(...nm) || 1;
    const N = nm.map(v => v / nl);
    const P0 = [a[0] + n0[0] * r0, a[1] + n0[1] * r0, a[2] + n0[2] * r0];
    const P1 = [a[0] + n1[0] * r0, a[1] + n1[1] * r0, a[2] + n1[2] * r0];
    const P2 = [b[0] + n1[0] * r1, b[1] + n1[1] * r1, b[2] + n1[2] * r1];
    const P3 = [b[0] + n0[0] * r1, b[1] + n0[1] * r1, b[2] + n0[2] * r1];
    pushTri(out, P0, P1, P2, N, col); pushTri(out, P0, P2, P3, N, col);
  }
}

/** One leaf-spray card facing `dir`; vertex colour = [-shade, u, v] for the alpha-tested spray texture. */
function leafCard(out, c, dir, size, phase, shade) {
  const dl = Math.hypot(...dir) || 1, nx = dir[0] / dl, ny = dir[1] / dl, nz = dir[2] / dl;
  const ref = Math.abs(ny) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  let tx = ref[1] * nz - ref[2] * ny, ty = ref[2] * nx - ref[0] * nz, tz = ref[0] * ny - ref[1] * nx;
  const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
  const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
  const cs = Math.cos(phase), sn = Math.sin(phase);
  const rx = tx * cs + bx * sn, ry = ty * cs + by * sn, rz = tz * cs + bz * sn;
  const ux = -tx * sn + bx * cs, uy = -ty * sn + by * cs, uz = -tz * sn + bz * cs;
  let N = [nx * 0.78, ny * 0.78 + 0.28, nz * 0.78]; const nl = Math.hypot(...N) || 1; N = N.map(v => v / nl);
  const h = size * 0.5, corner = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const P = corner.map(([x, y]) => [c[0] + rx * x * h + ux * y * h, c[1] + ry * x * h + uy * y * h, c[2] + rz * x * h + uz * y * h]);
  const col = corner.map(([x, y]) => [-shade, (x + 1) / 2, (y + 1) / 2]);
  for (const tri of [[0, 1, 2], [0, 2, 3]]) for (const k of tri) {
    const p = P[k], cc = col[k];
    out.push(p[0], p[1], p[2], N[0], N[1], N[2], cc[0], cc[1], cc[2]);
  }
}

/** Leaf-spray cards around a clump centre (R = clump radius). */
function crownCards(out, cx, cy, cz, R, count, size, shadeBase, rnd, squash = 1, phaseJitter = 6.2832) {
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count, yy = 1 - 2 * t * 0.90;
    const rr = Math.sqrt(Math.max(0.01, 1 - yy * yy));
    const phi = i * 2.39996 + cx * 0.9 + cz * 1.1;
    let d = [Math.cos(phi) * rr, yy * 0.85 + 0.28, Math.sin(phi) * rr];
    const dl = Math.hypot(...d) || 1; d = d.map(v => v / dl);
    const pos = [cx + d[0] * R * 0.55, cy + d[1] * R * 0.40 * squash, cz + d[2] * R * 0.55];
    leafCard(out, pos, d, size * (0.82 + 0.34 * rnd()), rnd() * phaseJitter, shadeBase * (0.84 + 0.30 * rnd()));
  }
}

/** Tree meshes for a ~10 m unit tree (instances scale them to their height), near and far detail. Trunks and limbs
 * are tapered tubes; crowns are leaf-spray cards sampled from the generated leaf atlas. */
export function treeMesh(shape, near) {
  const out = [];
  let seed = (shape + 1) * 7919 + (near ? 17 : 104729);
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const bark = TREE_BARK;
  if (shape === 0) {
    // round broadleaf: low fork, spreading limbs, rounded clumps at the tips and top
    if (near) {
      limb(out, [0, -0.4, 0], [0.08, 2.3, 0], 0.34, 0.22, 5, bark);
      limb(out, [0.08, 2.3, 0], [0, 4.3, 0], 0.22, 0.15, 5, bark);
    } else limb(out, [0, -0.4, 0], [0, 4.0, 0], 0.30, 0.14, 4, bark);
    const tips = [];
    const limbs = near ? 5 : 0;
    for (let i = 0; i < limbs; i++) {
      const a = i / limbs * Math.PI * 2 + rnd() * 0.5, rootY = 2.5 + rnd() * 1.6, reach = 3.0 + rnd() * 0.9;
      const sx = Math.cos(a), sz = Math.sin(a);
      const root = [0.07 * sx, rootY, 0.07 * sz];
      const elbow = [sx * reach * 0.45, rootY + 1.25 + rnd() * 0.6, sz * reach * 0.45];
      const tip = [sx * reach, 6.1 + rnd() * 1.4, sz * reach];
      limb(out, root, elbow, 0.13, 0.065, 4, bark); limb(out, elbow, tip, 0.065, 0.022, 3, bark);
      tips.push([tip[0], tip[1] + 0.15, tip[2], 1.75 + rnd() * 0.3]);
    }
    tips.push([0.05, 8.6, 0, 2.0], [0.0, 6.9, 0.0, 2.1]);
    if (near) for (const [x, y, z, R] of tips) crownCards(out, x, y, z, R, 8, R * 2.2, 0.86, rnd);
    else {
      crownCards(out, 0.05, 8.3, 0, 2.3, 5, 4.4, 0.86, rnd);
      for (let i = 0; i < 5; i++) {
        const a = i / 5 * Math.PI * 2 + 0.4;
        crownCards(out, Math.cos(a) * 2.9, 6.8 + (i % 2) * 0.5, Math.sin(a) * 2.9, 1.9, 3, 3.8, 0.84, rnd);
      }
    }
  } else if (shape === 1) {
    // upright oval (ginkgo): narrow tall crown stacked along the axis
    if (near) {
      limb(out, [0, -0.4, 0], [0, 2.6, 0], 0.30, 0.20, 5, bark);
      limb(out, [0, 2.6, 0], [0, 4.6, 0], 0.20, 0.14, 5, bark);
    } else limb(out, [0, -0.4, 0], [0, 4.4, 0], 0.28, 0.13, 4, bark);
    const clumps = near
      ? [[0.03, 4.5, 0.02, 1.20], [0.0, 5.9, 0.0, 1.42], [-0.04, 7.3, 0.03, 1.40], [0.02, 8.6, -0.02, 1.18], [0.0, 9.5, 0, 0.78]]
      : [[0.0, 5.2, 0.0, 1.65], [0.0, 7.2, 0.0, 1.60], [0.0, 8.8, 0.0, 1.15]];
    if (near) {
      for (let i = 0; i < 4; i++) {
        const a = i / 4 * Math.PI * 2 + rnd() * 0.5, reach = 1.05 + rnd() * 0.4;
        const sx = Math.cos(a), sz = Math.sin(a), rootY = 3.3 + rnd() * 1.1;
        const root = [0, rootY, 0], elbow = [sx * reach * 0.45, rootY + 1.25, sz * reach * 0.45], tip = [sx * reach, 7.2 + rnd() * 1.2, sz * reach];
        limb(out, root, elbow, 0.10, 0.055, 3, bark); limb(out, elbow, tip, 0.055, 0.02, 3, bark);
      }
      for (const [x, y, z, R] of clumps) crownCards(out, x, y, z, R * 1.25, 8, R * 2.5, 0.86, rnd);
    } else for (const [x, y, z, R] of clumps) crownCards(out, x, y, z, R * 1.25, 5, R * 2.6, 0.86, rnd);
  } else if (shape === 2) {
    // pine: bare stem, a few high spreading branches, flattened tufted crown
    if (near) {
      limb(out, [0, -0.4, 0], [0.18, 4.0, 0.08], 0.27, 0.16, 5, TREE_PINE_BARK);
      limb(out, [0.18, 4.0, 0.08], [0.08, 7.8, 0.0], 0.16, 0.085, 4, TREE_PINE_BARK);
    } else limb(out, [0, -0.4, 0], [0.10, 7.6, 0.02], 0.24, 0.09, 4, TREE_PINE_BARK);
    const clumps = [];
    const limbs = near ? 4 : 0;
    for (let i = 0; i < limbs; i++) {
      const a = i / limbs * Math.PI * 2 + rnd() * 0.7, rootY = 5.2 + rnd() * 2.2, reach = 2.3 + rnd() * 0.8;
      const sx = Math.cos(a), sz = Math.sin(a);
      const root = [0.15 - rootY * 0.016, rootY, 0.06 - rootY * 0.01];
      const elbow = [sx * reach * 0.55, rootY + 0.55 + rnd() * 0.35, sz * reach * 0.55];
      const tip = [sx * reach, rootY + 0.85 + rnd() * 0.45, sz * reach];
      limb(out, root, elbow, 0.085, 0.045, 3, TREE_PINE_BARK); limb(out, elbow, tip, 0.045, 0.018, 3, TREE_PINE_BARK);
      clumps.push([tip[0], tip[1] + 0.15, tip[2], 1.45 + rnd() * 0.25]);
    }
    clumps.push([0.08, 9.0, 0.0, 1.7]);
    if (near) for (const [x, y, z, R] of clumps) crownCards(out, x, y, z, R, 7, R * 2.2, 0.84, rnd, 0.58);
    else {
      crownCards(out, 0.08, 8.8, 0, 1.8, 4, 4.0, 0.84, rnd, 0.6);
      crownCards(out, 2.1, 8.0, 0.9, 1.5, 3, 3.5, 0.82, rnd, 0.6);
      crownCards(out, -2.0, 7.7, -0.9, 1.5, 3, 3.5, 0.82, rnd, 0.6);
      crownCards(out, 0.3, 7.2, 2.0, 1.4, 3, 3.3, 0.82, rnd, 0.6);
      crownCards(out, -0.4, 7.4, -2.0, 1.4, 3, 3.3, 0.82, rnd, 0.6);
    }
  } else {
    // cone (conifer): short trunk and stacked whorls of drooping leaf cards
    const tiers = [[2.05, 2.6], [3.55, 2.25], [5.0, 1.85], [6.4, 1.42], [7.7, 0.98], [8.9, 0.55]];
    if (near) {
      limb(out, [0, -0.4, 0], [0, 2.6, 0], 0.24, 0.13, 4, bark);
      tiers.forEach(([y, R], ti) => {
        for (let k = 0; k < 7; k++) {
          const a = k / 7 * Math.PI * 2 + ti * 0.95 + rnd() * 0.35;
          const sx = Math.cos(a), sz = Math.sin(a);
          const pos = [sx * R * 0.42, y + (rnd() - 0.5) * 0.35, sz * R * 0.42];
          const dir = [sx, 0.34 + ti * 0.04, sz];
          leafCard(out, pos, dir, R * 1.45 * (0.86 + 0.28 * rnd()), (rnd() - 0.5) * 0.5, 0.86 * (0.84 + 0.3 * rnd()));
        }
      });
    } else {
      limb(out, [0, -0.4, 0], [0, 2.4, 0], 0.22, 0.12, 4, bark);
      tiers.forEach(([y, R], ti) => {
        for (let k = 0; k < 3; k++) {
          const a = k / 3 * Math.PI * 2 + ti * 0.7;
          const sx = Math.cos(a), sz = Math.sin(a);
          leafCard(out, [sx * R * 0.35, y, sz * R * 0.35], [sx, 0.35, sz], R * 2.15, (rnd() - 0.5) * 0.4, 0.86 * (0.88 + 0.22 * rnd()));
        }
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- street furniture
const STEEL = [0.30, 0.31, 0.32], LIGHT_GREY = [0.55, 0.56, 0.57], DARK = [0.035, 0.037, 0.04], GLASS = [0.05, 0.06, 0.07];
function lampMesh() {
  const o = [];
  prism(o, 0, 0, 0.12, 0.07, -0.7, 8.1, 6, STEEL);
  beam(o, [0, 7.9, 0], [0, 8.35, 1.9], 0.05, STEEL);
  box(o, -0.17, 0.17, 8.18, 8.38, 1.75, 2.55, LIGHT_GREY, { '-y': [1.9, 0.86, 0.75] });
  return o;
}
function stopMesh() {
  const o = [], roof = [0.24, 0.26, 0.28];
  box(o, -2.6, 2.6, 2.45, 2.62, -1.35, 0.45, roof);
  for (const x of [-2.5, 2.5]) for (const z of [-1.25, 0.3]) box(o, x - 0.05, x + 0.05, -0.7, 2.45, z - 0.05, z + 0.05, STEEL);
  box(o, -2.5, 2.5, 0.25, 2.35, -1.28, -1.22, GLASS);
  box(o, 2.45, 2.55, 0.25, 2.35, -1.2, 0.2, [1.75, 0.74, 0.70]);               // lit advertising panel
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
export const TREE_NEAR = 200, TREE_FAR = 1800, TREE_FADE = 24;
// one summer green: the kinds differ only a little in shade, pines and other needles darker and bluer (the original's
// summer palette is likewise one green, each kind between two close tones)
export const TREE_TINTS = [
  [0.044, 0.086, 0.027], [0.050, 0.092, 0.026], [0.046, 0.088, 0.028], [0.040, 0.080, 0.026], [0.042, 0.084, 0.030],
  [0.044, 0.082, 0.028], [0.030, 0.062, 0.028], [0.032, 0.064, 0.030], [0.046, 0.080, 0.028],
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
function finishGroup(g) {
  g.x = (g.x0 + g.x1) / 2; g.y = (g.y0 + g.y1) / 2 + 5; g.z = (g.z0 + g.z1) / 2;
  g.r = Math.hypot(g.x1 - g.x0, g.y1 - g.y0 + 20, g.z1 - g.z0) / 2;
  g.hr = Math.hypot(g.x1 - g.x0, g.z1 - g.z0) / 2;
  return g;
}
export function instanceGroups(kinds, inst, cx, cz) {
  const groups = [];
  for (let i = 0; i < kinds.length; i++) {
    const x = inst[i * 4], y = inst[i * 4 + 1], z = inst[i * 4 + 2], cell = cellOf(x - cx, z - cz), k = kinds[i];
    let g = groups[groups.length - 1];
    if (!g || g.kind !== k || g.cell !== cell) { g = { kind: k, cell, first: i, count: 0, x0: x, x1: x, y0: y, y1: y, z0: z, z1: z }; groups.push(g); }
    g.count++;
    g.x0 = Math.min(g.x0, x); g.x1 = Math.max(g.x1, x); g.y0 = Math.min(g.y0, y); g.y1 = Math.max(g.y1, y); g.z0 = Math.min(g.z0, z); g.z1 = Math.max(g.z1, z);
  }
  return groups.map(finishGroup);
}
/** Trees carry two nested group levels over the same sorted instances: coarse 4x4 cells (240 m) for far impostor
 * draws, and fine 16x16 cells (60 m) for near 3D draws, so only trees around the eye pay for near geometry. */
export function treeGroups(kinds, inst, cx, cz) {
  const fine = [];
  for (let i = 0; i < kinds.length; i++) {
    const x = inst[i * 4], y = inst[i * 4 + 1], z = inst[i * 4 + 2], k = kinds[i];
    const lx = x - cx, lz = z - cz;
    const fx = Math.min(15, Math.max(0, Math.floor((lx + 480) / 60))), fz = Math.min(15, Math.max(0, Math.floor((lz + 480) / 60)));
    const coarse = (fz >> 2) * 4 + (fx >> 2), fineIdx = fz * 16 + fx;
    let g = fine[fine.length - 1];
    if (!g || g.kind !== k || g.coarse !== coarse || g.fine !== fineIdx) { g = { kind: k, coarse, fine: fineIdx, first: i, count: 0, x0: x, x1: x, y0: y, y1: y, z0: z, z1: z }; fine.push(g); }
    g.count++;
    g.x0 = Math.min(g.x0, x); g.x1 = Math.max(g.x1, x); g.y0 = Math.min(g.y0, y); g.y1 = Math.max(g.y1, y); g.z0 = Math.min(g.z0, z); g.z1 = Math.max(g.z1, z);
  }
  fine.forEach(finishGroup);
  const groups = [];
  for (const f of fine) {
    let g = groups[groups.length - 1];
    if (!g || g.kind !== f.kind || g.cell !== f.coarse) { g = { kind: f.kind, cell: f.coarse, first: f.first, count: 0, x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, z0: f.z0, z1: f.z1 }; groups.push(g); }
    g.count += f.count;
    g.x0 = Math.min(g.x0, f.x0); g.x1 = Math.max(g.x1, f.x1); g.y0 = Math.min(g.y0, f.y0); g.y1 = Math.max(g.y1, f.y1); g.z0 = Math.min(g.z0, f.z0); g.z1 = Math.max(g.z1, f.z1);
  }
  groups.forEach(finishGroup);
  return { groups, fineGroups: fine };
}
