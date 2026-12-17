// Bakes angle-dependent 2D impostors for the instanced trees into tree_atlas.lqa.
// Each of the 4 tree shapes is rendered orthographically from 8 azimuths x 5 elevations into 64 px tiles
// (supersampled 2x). Lighting is the fixed day profile used by the viewer; the runtime multiplies the stored
// luminance by the per-instance species tint, so any tint works with the same atlas.
// Usage: node tools/bake_tree_impostors.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { treeMesh } from '../props.js';
import { LIGHT } from '../shading.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TILE = 64, SS = 2, S = TILE * SS, AZ = 8, EL = 5, SHAPES = 4;
const EL_MIN = -10 * Math.PI / 180, EL_MAX = Math.PI / 2;
const CENTER_Y = 5.4, HALF = 7.5, BAKE_SCALE = 5.0;   // HALF covers the widest crown (about 7 m from the stem)
const W = TILE * AZ * SHAPES, H = TILE * EL;

// leaf spray texture baked for the near trees (grey + alpha), sampled by the leaf cards
const leafRaw = gunzipSync(readFileSync(join(ROOT, 'leaf_atlas.lqa')));
if (leafRaw.toString('ascii', 0, 4) !== 'LQLE') throw new Error('leaf_atlas.lqa: bad magic');
const LSIZE = leafRaw.readUInt32LE(4), leafPx = leafRaw.subarray(8);
const leafSample = (u, v, out) => {
  const x = Math.min(LSIZE - 1.001, Math.max(0, u * (LSIZE - 1))), y = Math.min(LSIZE - 1.001, Math.max(0, v * (LSIZE - 1)));
  const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0;
  const at = (ix, iy) => ((Math.min(LSIZE - 1, iy)) * LSIZE + Math.min(LSIZE - 1, ix)) * 4;
  const i00 = at(x0, y0), i10 = at(x0 + 1, y0), i01 = at(x0, y0 + 1), i11 = at(x0 + 1, y0 + 1);
  for (let k = 0; k < 4; k++)
    out[k] = ((leafPx[i00 + k] * (1 - tx) + leafPx[i10 + k] * tx) * (1 - ty) + (leafPx[i01 + k] * (1 - tx) + leafPx[i11 + k] * tx) * ty) / 255;
};

const SUN = LIGHT.sunDir, SUN_COL = LIGHT.sun, HS = LIGHT.hemiSky, HG = LIGHT.hemiGround, ES = LIGHT.envSky, EG = LIGHT.envGround;
const ambient = (nx, ny, nz, out) => {
  const k = ny * 0.5 + 0.5;
  out[0] = HG[0] + (HS[0] - HG[0]) * k + EG[0] + (ES[0] - EG[0]) * k;
  out[1] = HG[1] + (HS[1] - HG[1]) * k + EG[1] + (ES[1] - EG[1]) * k;
  out[2] = HG[2] + (HS[2] - HG[2]) * k + EG[2] + (ES[2] - EG[2]) * k;
  for (let i = 0; i < 3; i++) out[i] += LIGHT.fill[i];   // the mist's scattered sunlight (shading.js ambient)
};
const encodeSRGB = c => { c = Math.min(1, Math.max(0, c)); return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; };

// supersampled buffers reused per view
const rBuf = new Float32Array(S * S * 3), zBuf = new Float32Array(S * S), cov = new Uint8Array(S * S);
const tileData = new Uint8Array(TILE * TILE * 4);
const atlas = new Uint8Array(W * H * 4);
const leafOut = new Float32Array(4);

function renderView(geom, az, el) {
  zBuf.fill(-1e9); cov.fill(0); rBuf.fill(0);
  const ce = Math.cos(el), se = Math.sin(el);
  const d = [Math.sin(az) * ce, se, Math.cos(az) * ce];
  let rx = d[2], ry = 0, rz = -d[0];           // right = normalize(cross(up0, d)) = (d.z, 0, -d.x)
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-4) { rx = 1; ry = 0; rz = 0; rl = 1; }
  rx /= rl; ry /= rl; rz /= rl;
  const ux = d[1] * rz - d[2] * ry, uy = d[2] * rx - d[0] * rz, uz = d[0] * ry - d[1] * rx; // up = cross(d, right)
  const proj = p => {
    const px = p[0], py = p[1] - CENTER_Y, pz = p[2];
    return [(px * rx + py * ry + pz * rz) / HALF, (px * ux + py * uy + pz * uz) / HALF, px * d[0] + py * d[1] + pz * d[2]];
  };
  for (let t = 0; t < geom.length; t += 27) {
    // vertex layout: 9 floats each; 3 vertices per triangle (pushTri)
    const leaf = geom[t + 6] < 0;
    const p0 = proj(geom.subarray ? geom.subarray(t, t + 3) : [geom[t], geom[t + 1], geom[t + 2]]);
    const p1 = proj([geom[t + 9], geom[t + 10], geom[t + 11]]);
    const p2 = proj([geom[t + 18], geom[t + 19], geom[t + 20]]);
    const x0 = (p0[0] + 1) * 0.5 * S, y0 = (1 - p0[1]) * 0.5 * S;
    const x1 = (p1[0] + 1) * 0.5 * S, y1 = (1 - p1[1]) * 0.5 * S;
    const x2 = (p2[0] + 1) * 0.5 * S, y2 = (1 - p2[1]) * 0.5 * S;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2))), maxX = Math.min(S - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2))), maxY = Math.min(S - 1, Math.ceil(Math.max(y0, y1, y2)));
    const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
    if (Math.abs(den) < 1e-9) continue;
    const inv = 1 / den;
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5, py = y + 0.5;
      const w0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) * inv;
      const w1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) * inv;
      const w2 = 1 - w0 - w1;
      if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
      const z = w0 * p0[2] + w1 * p1[2] + w2 * p2[2];
      const o = y * S + x;
      if (z <= zBuf[o]) continue;
      let nx = w0 * geom[t + 3] + w1 * geom[t + 12] + w2 * geom[t + 21];
      let ny = w0 * geom[t + 4] + w1 * geom[t + 13] + w2 * geom[t + 22];
      let nz = w0 * geom[t + 5] + w1 * geom[t + 14] + w2 * geom[t + 23];
      const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
      const ly = w0 * geom[t + 1] + w1 * geom[t + 10] + w2 * geom[t + 19];
      const amb = [0, 0, 0]; ambient(nx, ny, nz, amb);
      let r, g, b;
      if (leaf) {
        const u = w0 * geom[t + 7] + w1 * geom[t + 16] + w2 * geom[t + 25];
        const v = w0 * geom[t + 8] + w1 * geom[t + 17] + w2 * geom[t + 26];
        const shade = -(w0 * geom[t + 6] + w1 * geom[t + 15] + w2 * geom[t + 24]);
        leafSample(u, v, leafOut);
        if (leafOut[3] < 0.34) continue;
        const ao = 0.5 + 0.5 * Math.min(1, Math.max(0, (ly - 2.5) / 6.5));
        const wrap = Math.max((nx * SUN[0] + ny * SUN[1] + nz * SUN[2] + 0.4) / 1.4, 0);
        const alb = leafOut[0] * 1.75 * shade * ao, alb1 = leafOut[1] * 1.75 * shade * ao, alb2 = leafOut[2] * 1.75 * shade * ao;
        r = (SUN_COL[0] * wrap * 0.9 + amb[0]) * alb;
        g = (SUN_COL[1] * wrap * 0.9 + amb[1]) * alb1;
        b = (SUN_COL[2] * wrap * 0.9 + amb[2]) * alb2;
      } else {
        // bark: neutral dark grey; the runtime species tint multiplies the whole sprite at this distance
        const ndl = Math.max(0, nx * SUN[0] + ny * SUN[1] + nz * SUN[2]);
        const k = 0.42;
        r = (SUN_COL[0] * ndl + amb[0]) * k; g = (SUN_COL[1] * ndl + amb[1]) * k; b = (SUN_COL[2] * ndl + amb[2]) * k;
      }
      zBuf[o] = z; cov[o] = 1; rBuf[o * 3] = r; rBuf[o * 3 + 1] = g; rBuf[o * 3 + 2] = b;
    }
  }
  // downsample SSxSS -> TILE tile (premultiplied average, sRGB-encoded radiance / BAKE_SCALE)
  for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const o = (y * SS + sy) * S + x * SS + sx;
      if (cov[o]) { r += rBuf[o * 3]; g += rBuf[o * 3 + 1]; b += rBuf[o * 3 + 2]; n++; }
    }
    const o = (y * TILE + x) * 4;
    if (n) { r /= n; g /= n; b /= n; }
    tileData[o] = Math.round(encodeSRGB(r / BAKE_SCALE) * 255);
    tileData[o + 1] = Math.round(encodeSRGB(g / BAKE_SCALE) * 255);
    tileData[o + 2] = Math.round(encodeSRGB(b / BAKE_SCALE) * 255);
    tileData[o + 3] = Math.round(n / (SS * SS) * 255);
  }
  return tileData;
}

const t0 = Date.now();
for (let shape = 0; shape < SHAPES; shape++) {
  const geom = treeMesh(shape, true);
  console.log('shape', shape, 'tris', geom.length / 27);
  for (let a = 0; a < AZ; a++) {
    const az = -Math.PI + (a + 0.5) / AZ * Math.PI * 2;
    for (let e = 0; e < EL; e++) {
      const el = EL_MIN + (e + 0.5) / EL * (EL_MAX - EL_MIN);
      const tile = renderView(geom, az, el);
      const col = shape * AZ + a, row = e;
      for (let y = 0; y < TILE; y++) {
        const src = y * TILE * 4;
        const dst = ((row * TILE + y) * W + col * TILE) * 4;
        atlas.set(tile.subarray(src, src + TILE * 4), dst);
      }
    }
  }
}
const head = Buffer.alloc(40);
head.write('LQTA', 0, 'ascii'); head.writeUInt32LE(1, 4); head.writeUInt32LE(TILE, 8); head.writeUInt32LE(AZ, 12);
head.writeUInt32LE(EL, 16); head.writeUInt32LE(SHAPES, 20); head.writeFloatLE(EL_MIN, 24); head.writeFloatLE(EL_MAX, 28);
head.writeFloatLE(CENTER_Y, 32); head.writeFloatLE(HALF, 36);
const raw = Buffer.concat([head, Buffer.from(atlas)]);
const gz = gzipSync(raw, { level: 9 });
writeFileSync(join(ROOT, 'tree_atlas.lqa'), gz);
console.log(`tree_atlas.lqa ${gz.length} bytes (raw ${raw.length}, ${W}x${H}, ${Date.now() - t0} ms)`);
