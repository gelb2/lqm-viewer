// LQM viewer — raw WebGPU/WGSL with automatic WebGL2/GLSL fallback (no Three.js)
const $ = id => document.getElementById(id);
const PACK = '/seoul.lqm';
const BLK = 65536, YMAX = 1024, TILE = 960, MARGIN = 160;
const B = [720, 330, 160];
const INIT = { x: -11279.2, y: 255, z: 839.3 };   // 남산서울타워
const FOV = 50 * Math.PI / 180;

// ---------------- math ----------------
const v3 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  len: a => Math.hypot(a[0], a[1], a[2]),
  norm: a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t],
};
function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far / (near - far), -1, 0, 0, (far * near) / (near - far), 0]);
}
function lookAt(eye, target, up) {
  const z = v3.norm(v3.sub(eye, target)), x = v3.norm(v3.cross(up, z)), y = v3.cross(z, x);
  return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -v3.dot(x, eye), -v3.dot(y, eye), -v3.dot(z, eye), 1]);
}
function matMul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
function offsetToSpherical(o) { const r = v3.len(o); return { r, theta: Math.atan2(o[0], o[2]), phi: Math.acos(Math.max(-1, Math.min(1, o[1] / r))) }; }
function sphericalToOffset(r, theta, phi) { return [r * Math.sin(phi) * Math.sin(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.cos(theta)]; }

// ---------------- fetch instrumentation ----------------
const stats = { bytes: 0, requests: 0 };
const origFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, init) => {
  const res = await origFetch(url, init);
  if (String(url) === PACK && res.status === 206) {
    const cr = res.headers.get('Content-Range');
    if (cr) { const [a, b] = cr.replace(/^bytes /, '').split('/')[0].split('-').map(Number); stats.bytes += b - a + 1; stats.requests++; updateHud(); }
  }
  return res;
};

// ---------------- pack reader ----------------
let header, dir = new Map(), leaves = [], table = [], blockCache = new Map();
async function bootPack() {
  const hb = new Uint8Array(await (await fetch(PACK, { headers: { Range: 'bytes=0-4095' } })).arrayBuffer());
  const dv = new DataView(hb.buffer);
  if (new TextDecoder().decode(hb.subarray(0, 4)) !== 'LQM1') throw new Error('LQM 팩이 아닙니다');
  header = {
    entryCount: dv.getUint32(20, true), dirOff: dv.getUint32(24, true), dirBytes: dv.getUint32(28, true),
    tableOff: dv.getUint32(32, true), tableBytes: dv.getUint32(36, true),
    dataStart: Number(dv.getBigUint64(40, true)), fileBytes: Number(dv.getBigUint64(48, true)),
  };
  const meta = new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${header.dirOff}-${header.tableOff + header.tableBytes - 1}` } })).arrayBuffer());
  const mdv = new DataView(meta.buffer);
  const count = mdv.getUint32(0, true);
  for (let i = 0; i < count; i++) {
    const p = 4 + i * 32;
    const level = mdv.getUint8(p), tx = mdv.getInt16(p + 2, true), tz = mdv.getInt16(p + 4, true);
    const tileMeters = TILE * (1 << level);
    const e = {
      key: `${level}_${tx}_${tz}`, level, tx, tz, tileMeters,
      originX: tx * tileMeters, originZ: tz * tileMeters, centerX: tx * tileMeters + tileMeters / 2, centerZ: tz * tileMeters + tileMeters / 2,
      qRange: tileMeters + 2 * MARGIN,
      partCount: mdv.getUint16(p + 6, true), flags: mdv.getUint16(p + 8, true),
      firstBlock: mdv.getUint32(p + 10, true), blockCount: mdv.getUint32(p + 14, true), payloadBytes: mdv.getUint32(p + 18, true),
    };
    dir.set(e.key, e);
    if (level === 0) leaves.push(e);
  }
  const tBase = header.tableOff - header.dirOff, nTables = Math.floor(header.tableBytes / 12);
  for (let i = 0; i < nTables; i++) {
    const p = tBase + i * 12;
    table.push({ rawLen: mdv.getUint32(p, true), storedLen: mdv.getUint32(p + 4, true), codec: mdv.getUint8(p + 8) });
  }
}
async function getBlock(i) {
  if (blockCache.has(i)) return blockCache.get(i);
  const m = table[i], off = header.dataStart + i * BLK;
  const buf = new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${off}-${off + m.storedLen - 1}` } })).arrayBuffer());
  let out = buf;
  if (m.codec === 1) { const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')); out = new Uint8Array(await new Response(stream).arrayBuffer()); }
  blockCache.set(i, out);
  if (blockCache.size > 4000) blockCache.delete(blockCache.keys().next().value);
  return out;
}
async function getBytes(absOff, len) {
  const out = new Uint8Array(len); let done = 0;
  while (done < len) {
    const pos = absOff + done, bi = Math.floor(pos / BLK), inBlk = pos - bi * BLK;
    const take = Math.min(len - done, BLK - inBlk), blk = await getBlock(bi);
    out.set(blk.subarray(inBlk, inBlk + take), done); done += take;
  }
  return out;
}
async function fetchPartBytes(e, part) {
  const payloadAbs = e.firstBlock * BLK, abs = payloadAbs + part.byteOffset;
  const b0 = Math.floor(abs / BLK), b1 = Math.floor((abs + part.byteLength - 1) / BLK);
  const need = [];
  for (let b = b0; b <= b1; b++) if (!blockCache.has(b)) need.push(getBlock(b));
  if (need.length) await Promise.all(need);
  return getBytes(abs, part.byteLength);
}
function parseParts(block) {
  const dv = new DataView(block.buffer, block.byteOffset);
  const pc = dv.getUint16(6, true), parts = [];
  for (let i = 0; i < pc; i++) {
    const p = 32 + i * 20;
    parts.push({ kind: dv.getUint8(p), pal: dv.getUint8(p + 1), scale: dv.getUint16(p + 2, true), count: dv.getUint32(p + 4, true), indexCount: dv.getUint32(p + 8, true), byteOffset: dv.getUint32(p + 12, true), byteLength: dv.getUint32(p + 16, true) });
  }
  return parts;
}

// ---------------- shared CPU builders ----------------
function decodeTerrain(e, bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const cols = dv.getUint32(0, true), rows = dv.getUint32(4, true);
  const hs = new Uint16Array(bytes.buffer, bytes.byteOffset + 8, cols * rows);
  const tileM = e.tileMeters, spacing = tileM / (cols - 1);
  const vdata = new Float32Array(cols * rows * 6);
  for (let iz = 0; iz < rows; iz++) for (let ix = 0; ix < cols; ix++) {
    const k = iz * cols + ix, h = hs[k] / 10;
    const hx0 = hs[iz * cols + Math.max(0, ix - 1)] / 10, hx1 = hs[iz * cols + Math.min(cols - 1, ix + 1)] / 10;
    const hz0 = hs[Math.max(0, iz - 1) * cols + ix] / 10, hz1 = hs[Math.min(rows - 1, iz + 1) * cols + ix] / 10;
    const n = v3.norm([(hx0 - hx1) / (2 * spacing), 1, (hz0 - hz1) / (2 * spacing)]);
    const o = k * 6;
    vdata[o] = ix * spacing; vdata[o + 1] = h; vdata[o + 2] = iz * spacing;
    vdata[o + 3] = n[0]; vdata[o + 4] = n[1]; vdata[o + 5] = n[2];
  }
  const idx = new Uint16Array((cols - 1) * (rows - 1) * 6); let o = 0;
  for (let iz = 0; iz < rows - 1; iz++) for (let ix = 0; ix < cols - 1; ix++) {
    const a = iz * cols + ix, b = a + 1, c = a + cols, d = c + 1;
    idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d;
  }
  return { vdata, idx };
}
function decodeInstances(td, bytes, isTree) {
  const n = Math.floor(bytes.byteLength / 8), base = bytes.byteOffset;
  const x = new Uint16Array(bytes.buffer, base, n), z = new Uint16Array(bytes.buffer, base + n * 2, n), y = new Uint16Array(bytes.buffer, base + n * 4, n);
  const out = new Float32Array(n * 4), e = td.entry, R = e.qRange;
  if (isTree) {
    const sp = bytes.subarray(n * 6, n * 7), sc = bytes.subarray(n * 7, n * 8);
    for (let i = 0; i < n; i++) {
      out[i * 4] = e.originX - MARGIN + (x[i] / 65535) * R; out[i * 4 + 1] = (y[i] / 65535) * YMAX;
      out[i * 4 + 2] = e.originZ - MARGIN + (z[i] / 65535) * R; out[i * 4 + 3] = sp[i] * 100 + sc[i];
    }
  } else {
    const kind = bytes.subarray(n * 6, n * 7);
    for (let i = 0; i < n; i++) {
      out[i * 4] = e.originX - MARGIN + (x[i] / 65535) * R; out[i * 4 + 1] = (y[i] / 65535) * YMAX + 0.6;
      out[i * 4 + 2] = e.originZ - MARGIN + (z[i] / 65535) * R; out[i * 4 + 3] = kind[i];
    }
  }
  return out;
}
function staticCone() {
  const sides = 5, rad = 1.8, hgt = 5.6, out = [];
  for (let i = 0; i < sides; i++) {
    const a0 = 2 * Math.PI * i / sides, a1 = 2 * Math.PI * (i + 1) / sides;
    const p0 = [rad * Math.sin(a0), 0, rad * Math.cos(a0)], p1 = [rad * Math.sin(a1), 0, rad * Math.cos(a1)], ap = [0, hgt, 0];
    const n = v3.norm([Math.sin((a0 + a1) / 2), 0.45, Math.cos((a0 + a1) / 2)]);
    for (const p of [ap, p1, p0]) out.push(p[0], p[1], p[2], n[0], n[1], n[2]);
  }
  return new Float32Array(out);
}
function staticOcta() {
  const op = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const of = [[0, 2, 4], [4, 2, 1], [1, 2, 5], [5, 2, 0], [0, 4, 3], [4, 1, 3], [1, 5, 3], [5, 0, 3]];
  const out = [];
  for (const f of of) for (const i of f) { const p = op[i]; out.push(p[0], p[1] + 2.0, p[2], 0, 1, 0); }
  return new Float32Array(out);
}
const CONE_V = staticCone(), OCTA_V = staticOcta();

// ======================================================================
// WebGPU / WGSL backend
// ======================================================================
const WGSL_GLOBAL = `
struct Global {
  viewProj: mat4x4<f32>,
  camPos: vec4<f32>,
  sun: vec4<f32>,
  fog: vec4<f32>,
  fog2: vec4<f32>,
};
@group(0) @binding(0) var<uniform> G: Global;
struct Tile { origin: vec4<f32>, misc: vec4<f32> };
@group(1) @binding(0) var<uniform> T: Tile;
fn lit(n: vec3<f32>) -> f32 { return 0.58 + 0.24 * max(n.y, 0.0) + 0.52 * max(dot(n, normalize(G.sun.xyz)), 0.0); }
fn hash21(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453); }
fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2<f32>(1.0, 0.0)), u.x), mix(hash21(i + vec2<f32>(0.0, 1.0)), hash21(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
fn applyFog(c: vec3<f32>, w: vec3<f32>) -> vec3<f32> {
  let d = length(w - G.camPos.xyz);
  let f = clamp((d - G.fog.w) / max(G.fog2.x - G.fog.w, 1.0), 0.0, 1.0);
  return mix(c, G.fog.rgb, f);
}
fn ditherDiscard(p: vec2<f32>, alpha: f32) {
  let dth = fract(sin(dot(floor(p), vec2<f32>(12.9898, 78.233))) * 43758.5453);
  if (dth > alpha) { discard; }
}`;
const WGSL_BUILDING = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) h: f32 };
@vertex fn vs(@location(0) q: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  o.pos = G.viewProj * vec4<f32>(p, 1.0); o.wpos = p; o.h = p.y;
  return o;
}
@fragment fn fs(i: VSOut, @builtin(front_facing) ff: bool) -> @location(0) vec4<f32> {
  var n = normalize(cross(dpdx(i.wpos), dpdy(i.wpos)));
  if (!ff) { n = -n; }
  ditherDiscard(i.pos.xy, T.origin.w);
  let t = clamp(i.h / 70.0, 0.0, 1.0);
  var base = mix(vec3<f32>(0.36, 0.41, 0.48), vec3<f32>(0.80, 0.86, 0.94), t);
  if (n.y > 0.7) { base = base * 0.85; }
  return vec4<f32>(applyFog(base * lit(n), i.wpos), 1.0);
}`;
const WGSL_COLORED = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec4<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) col: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  o.pos = G.viewProj * vec4<f32>(p, 1.0); o.wpos = p; o.col = col;
  return o;
}
@fragment fn fs(i: VSOut, @builtin(front_facing) ff: bool) -> @location(0) vec4<f32> {
  var n = normalize(cross(dpdx(i.wpos), dpdy(i.wpos)));
  if (!ff) { n = -n; }
  ditherDiscard(i.pos.xy, T.origin.w);
  var base = i.col.rgb;
  let mat = floor(i.col.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) {
    let g = vnoise(i.wpos.xz * 0.35) * 0.6 + vnoise(i.wpos.xz * 1.3) * 0.4;
    base = base * (0.72 + 0.56 * g);
  } else if (mat > 1.5 && mat < 2.5) {
    let tm = G.sun.w;
    let w = sin(i.wpos.x * 0.055 + tm * 1.25) * sin(i.wpos.z * 0.048 - tm * 0.95);
    let w2 = vnoise(i.wpos.xz * 0.12 + vec2<f32>(tm * 0.35, -tm * 0.22));
    base = mix(base, vec3<f32>(0.30, 0.55, 0.80), 0.22 + 0.16 * w);
    base = base + vec3<f32>(0.35, 0.42, 0.50) * pow(max(0.0, w2 * 0.55 + w * 0.45), 5.0) * 0.55;
    return vec4<f32>(applyFog(base * (0.86 + 0.38 * max(n.y, 0.0)), i.wpos), 1.0);
  } else if (mat > 2.5 && mat < 4.5) {
    base = base * (0.86 + 0.28 * vnoise(i.wpos.xz * 1.8));
  }
  return vec4<f32>(applyFog(base * lit(n), i.wpos), 1.0);
}`;
const WGSL_TERRAIN = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) h: f32 };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>) -> VSOut {
  var o: VSOut;
  let wp = vec3<f32>(p.x + T.misc.x, p.y, p.z + T.misc.y);
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp; o.nrm = nrm; o.h = p.y;
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let n = normalize(i.nrm);
  let t = clamp((i.h - 5.0) / 90.0, 0.0, 1.0);
  var base = mix(vec3<f32>(0.11, 0.13, 0.115), vec3<f32>(0.17, 0.20, 0.15), t);
  base = base * (0.82 + 0.36 * (vnoise(i.wpos.xz * 0.06) * 0.6 + vnoise(i.wpos.xz * 0.25) * 0.4));
  return vec4<f32>(applyFog(base * lit(n), i.wpos), 1.0);
}`;
const WGSL_TREE = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) col: vec3<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let sp = floor(inst.w / 100.0 + 0.5);
  let sc = inst.w - sp * 100.0;
  let s = 0.55 + sc * 0.17;
  let wp = inst.xyz + p * s;
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp; o.nrm = nrm;
  let k = u32(sp) % 6u;
  var greens = array<vec3<f32>, 6>(vec3<f32>(0.23, 0.54, 0.32), vec3<f32>(0.28, 0.60, 0.37), vec3<f32>(0.20, 0.48, 0.29), vec3<f32>(0.32, 0.62, 0.39), vec3<f32>(0.25, 0.57, 0.35), vec3<f32>(0.29, 0.59, 0.38));
  o.col = greens[k];
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  return vec4<f32>(applyFog(i.col * (0.78 + 0.38 * lit(normalize(i.nrm))), i.wpos), 1.0);
}`;
const WGSL_POINT = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec3<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let wp = inst.xyz + p * 1.25;
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp;
  let k = u32(inst.w + 0.5);
  var cols = array<vec3<f32>, 3>(vec3<f32>(1.0, 0.82, 0.40), vec3<f32>(0.31, 0.63, 1.0), vec3<f32>(1.0, 0.35, 0.35));
  o.col = cols[min(k, 2u)];
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  return vec4<f32>(applyFog(i.col, i.wpos), 1.0);
}`;

async function makeWGPU(device) {
  const canvas = document.createElement('canvas');
  $('stage').appendChild(canvas);
  const fmt = navigator.gpu.getPreferredCanvasFormat();
  const ctx = canvas.getContext('webgpu');
  ctx.configure({ device, format: fmt, alphaMode: 'opaque' });
  const globalBGL = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
  const tileBGL = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [globalBGL, tileBGL] });
  const gubo = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const gbg = device.createBindGroup({ layout: globalBGL, entries: [{ binding: 0, resource: { buffer: gubo } }] });
  const mk = (code, vbl) => device.createRenderPipeline({
    layout, vertex: { module: device.createShaderModule({ code }), entryPoint: 'vs', buffers: vbl },
    fragment: { module: device.createShaderModule({ code }), entryPoint: 'fs', targets: [{ format: fmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: 4 },
  });
  const pBuilding = mk(WGSL_BUILDING, [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }] }]);
  const pColored = mk(WGSL_COLORED, [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }] }, { arrayStride: 4, attributes: [{ shaderLocation: 1, offset: 0, format: 'unorm8x4' }] }]);
  const pTerrain = mk(WGSL_TERRAIN, [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }] }]);
  const vblInst = [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }] }, { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }] }];
  const pTree = mk(WGSL_TREE, vblInst), pPoint = mk(WGSL_POINT, vblInst);
  const wbuf = (data, usage) => {
    const len = data.byteLength, size = Math.max(4, (len + 3) & ~3);
    const b = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    if (len === size) device.queue.writeBuffer(b, 0, data);
    else { const pad = new Uint8Array(size); pad.set(new Uint8Array(data.buffer, data.byteOffset, len)); device.queue.writeBuffer(b, 0, pad); }
    return b;
  };
  const coneVB = wbuf(CONE_V, GPUBufferUsage.VERTEX), octaVB = wbuf(OCTA_V, GPUBufferUsage.VERTEX);
  const gdata = new Float32Array(32);
  let msaaTex, depthTex, msaaView, depthView;
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h || !msaaTex) {
      canvas.width = w; canvas.height = h;
      if (msaaTex) msaaTex.destroy(); if (depthTex) depthTex.destroy();
      msaaTex = device.createTexture({ size: [w, h], sampleCount: 4, format: fmt, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      depthTex = device.createTexture({ size: [w, h], sampleCount: 4, format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      msaaView = msaaTex.createView(); depthView = depthTex.createView();
    }
  }
  return {
    kind: 'webgpu', canvas, resize,
    makeUbo(e, alpha = 1) {
      const buf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const data = new Float32Array([e.originX - MARGIN, e.originZ - MARGIN, e.qRange, alpha, e.originX, e.originZ, 0, 0]);
      device.queue.writeBuffer(buf, 0, data);
      const bg = device.createBindGroup({ layout: tileBGL, entries: [{ binding: 0, resource: { buffer: buf } }] });
      return { alpha, buf, bg, data, setAlpha(a) { this.alpha = a; this.data[3] = a; device.queue.writeBuffer(this.buf, 0, this.data); }, destroy() { this.buf.destroy(); } };
    },
    buildTerrain(e, bytes) {
      const { vdata, idx } = decodeTerrain(e, bytes);
      const vb = wbuf(vdata, GPUBufferUsage.VERTEX), ib = wbuf(idx, GPUBufferUsage.INDEX);
      return { type: 'terrain', vb, ib, indexCount: idx.length, destroy() { vb.destroy(); ib.destroy(); } };
    },
    buildColored(e, bytes, part) {
      const n = part.count, m = part.indexCount;
      const posVB = wbuf(bytes.subarray(0, n * 8), GPUBufferUsage.VERTEX), colVB = wbuf(bytes.subarray(n * 8, n * 12), GPUBufferUsage.VERTEX), ib = wbuf(bytes.subarray(n * 12, n * 12 + m * 2), GPUBufferUsage.INDEX);
      return { type: 'colored', posVB, colVB, ib, indexCount: m, destroy() { posVB.destroy(); colVB.destroy(); ib.destroy(); } };
    },
    buildBuilding(bytes, part) {
      const n = part.count, m = part.indexCount;
      const vb = wbuf(bytes.subarray(0, n * 8), GPUBufferUsage.VERTEX), ib = wbuf(bytes.subarray(n * 8, n * 8 + m * 2), GPUBufferUsage.INDEX);
      return { type: 'building', vb, ib, indexCount: m, destroy() { vb.destroy(); ib.destroy(); } };
    },
    buildTrees(td, bytes) { const vb = wbuf(decodeInstances(td, bytes, true), GPUBufferUsage.VERTEX); return { type: 'tree', vb, count: bytes.byteLength >> 3, destroy() { vb.destroy(); } }; },
    buildPoints(td, bytes) { const vb = wbuf(decodeInstances(td, bytes, false), GPUBufferUsage.VERTEX); return { type: 'point', vb, count: bytes.byteLength >> 3, destroy() { vb.destroy(); } }; },
    render(st) {
      const { eye, target, vp, now, tiles, landmarks } = st;
      gdata.set(vp, 0); gdata.set([eye[0], eye[1], eye[2], 1], 16); gdata.set([-0.52, 0.78, 0.34, now * 0.001], 20);
      gdata.set([0.043, 0.055, 0.075, 4800], 24); gdata.set([14000, 0, 0, 0], 28);
      device.queue.writeBuffer(gubo, 0, gdata);
      const swap = ctx.getCurrentTexture().createView();
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: msaaView, resolveTarget: swap, clearValue: { r: 0.043, g: 0.055, b: 0.075, a: 1 }, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      });
      pass.setBindGroup(0, gbg);
      let tris = 0;
      for (const td of tiles) {
        const bg = td.baseUbo.bg;
        if (td.terrain) { pass.setPipeline(pTerrain); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, td.terrain.vb); pass.setIndexBuffer(td.terrain.ib, 'uint16'); pass.drawIndexed(td.terrain.indexCount); tris += td.terrain.indexCount / 3; }
        if (td.ground) { pass.setPipeline(pColored); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, td.ground.posVB); pass.setVertexBuffer(1, td.ground.colVB); pass.setIndexBuffer(td.ground.ib, 'uint16'); pass.drawIndexed(td.ground.indexCount); tris += td.ground.indexCount / 3; }
        if (td.trees && td.trees.count) { pass.setPipeline(pTree); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, coneVB); pass.setVertexBuffer(1, td.trees.vb); pass.draw(CONE_V.length / 6, td.trees.count); tris += (CONE_V.length / 18) * td.trees.count; }
        if (td.points && td.points.count) { pass.setPipeline(pPoint); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, octaVB); pass.setVertexBuffer(1, td.points.vb); pass.draw(OCTA_V.length / 6, td.points.count); tris += (OCTA_V.length / 18) * td.points.count; }
        for (const recs of td.visuals.values()) for (const rec of recs) {
          if (rec.alpha <= 0.004) continue;
          pass.setPipeline(pBuilding); pass.setBindGroup(1, rec.ubo.bg); pass.setVertexBuffer(0, rec.res.vb); pass.setIndexBuffer(rec.res.ib, 'uint16');
          pass.drawIndexed(rec.res.indexCount); tris += rec.res.indexCount / 3;
        }
      }
      for (const lm of landmarks) {
        pass.setPipeline(pColored); pass.setBindGroup(1, lm.ubo.bg); pass.setVertexBuffer(0, lm.res.posVB); pass.setVertexBuffer(1, lm.res.colVB); pass.setIndexBuffer(lm.res.ib, 'uint16');
        pass.drawIndexed(lm.res.indexCount); tris += lm.res.indexCount / 3;
      }
      pass.end(); device.queue.submit([enc.finish()]);
      return tris;
    },
  };
}

// ======================================================================
// WebGL2 / GLSL ES 3.00 fallback backend
// ======================================================================
const GLS_PRE = `#version 300 es
precision highp float;
uniform mat4 uVP; uniform vec4 uCam; uniform vec4 uSun; uniform vec4 uFog; uniform vec4 uFog2; uniform vec4 uOrigin; uniform vec4 uMisc; uniform float uAlpha;
float lit(vec3 n) { return 0.58 + 0.24 * max(n.y, 0.0) + 0.52 * max(dot(n, normalize(uSun.xyz)), 0.0); }
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y); }
vec3 applyFog(vec3 c, vec3 w) { float d = length(w - uCam.xyz); return mix(c, uFog.rgb, clamp((d - uFog.w) / max(uFog2.x - uFog.w, 1.0), 0.0, 1.0)); }
`;
const GL_B_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos;
uniform mat4 uVP; uniform vec4 uOrigin;
out vec3 vW; out float vH;
void main() { vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vH = p.y; gl_Position = uVP * vec4(p, 1.0); }`;
const GL_B_FS = GLS_PRE + `
in vec3 vW; in float vH; out vec4 oC;
void main() {
  vec3 n = normalize(cross(dFdx(vW), dFdy(vW))); if (!gl_FrontFacing) n = -n;
  float dth = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
  if (dth > uOrigin.w) discard;
  float t = clamp(vH / 70.0, 0.0, 1.0);
  vec3 base = mix(vec3(0.36, 0.41, 0.48), vec3(0.80, 0.86, 0.94), t);
  if (n.y > 0.7) base *= 0.85;
  oC = vec4(applyFog(base * lit(n), vW), 1.0);
}`;
const GL_C_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aCol;
uniform mat4 uVP; uniform vec4 uOrigin;
out vec3 vW; out vec4 vCol;
void main() { vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vCol = aCol; gl_Position = uVP * vec4(p, 1.0); }`;
const GL_C_FS = GLS_PRE + `
in vec3 vW; in vec4 vCol; out vec4 oC;
void main() {
  vec3 n = normalize(cross(dFdx(vW), dFdy(vW))); if (!gl_FrontFacing) n = -n;
  vec3 base = vCol.rgb; float mat = floor(vCol.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) { float g = vnoise(vW.xz * 0.35) * 0.6 + vnoise(vW.xz * 1.3) * 0.4; base *= 0.72 + 0.56 * g; }
  else if (mat > 1.5 && mat < 2.5) {
    float tm = uSun.w;
    float w = sin(vW.x * 0.055 + tm * 1.25) * sin(vW.z * 0.048 - tm * 0.95);
    float w2 = vnoise(vW.xz * 0.12 + vec2(tm * 0.35, -tm * 0.22));
    base = mix(base, vec3(0.30, 0.55, 0.80), 0.22 + 0.16 * w);
    base += vec3(0.35, 0.42, 0.50) * pow(max(0.0, w2 * 0.55 + w * 0.45), 5.0) * 0.55;
    oC = vec4(applyFog(base * (0.86 + 0.38 * max(n.y, 0.0)), vW), 1.0); return;
  } else if (mat > 2.5 && mat < 4.5) { base *= 0.86 + 0.28 * vnoise(vW.xz * 1.8); }
  oC = vec4(applyFog(base * lit(n), vW), 1.0);
}`;
const GL_T_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm;
uniform mat4 uVP; uniform vec4 uMisc;
out vec3 vW; out vec3 vN; out float vH;
void main() { vec3 wp = vec3(aPos.x + uMisc.x, aPos.y, aPos.z + uMisc.y); vW = wp; vN = aNrm; vH = aPos.y; gl_Position = uVP * vec4(wp, 1.0); }`;
const GL_T_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in float vH; out vec4 oC;
void main() {
  vec3 n = normalize(vN); float t = clamp((vH - 5.0) / 90.0, 0.0, 1.0);
  vec3 base = mix(vec3(0.11, 0.13, 0.115), vec3(0.17, 0.20, 0.15), t);
  base *= 0.82 + 0.36 * (vnoise(vW.xz * 0.06) * 0.6 + vnoise(vW.xz * 0.25) * 0.4);
  oC = vec4(applyFog(base * lit(n), vW), 1.0);
}`;
const GL_TREE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aInst;
uniform mat4 uVP;
out vec3 vW; out vec3 vN; out vec3 vCol;
void main() {
  float sp = floor(aInst.w / 100.0 + 0.5); float sc = aInst.w - sp * 100.0; float s = 0.55 + sc * 0.17;
  vec3 wp = aInst.xyz + aPos * s; vW = wp; vN = aNrm;
  int k = int(mod(sp, 6.0));
  vec3 greens[6] = vec3[6](vec3(0.23,0.54,0.32), vec3(0.28,0.60,0.37), vec3(0.20,0.48,0.29), vec3(0.32,0.62,0.39), vec3(0.25,0.57,0.35), vec3(0.29,0.59,0.38));
  vCol = greens[k];
  gl_Position = uVP * vec4(wp, 1.0);
}`;
const GL_TREE_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in vec3 vCol; out vec4 oC;
void main() { oC = vec4(applyFog(vCol * (0.78 + 0.38 * lit(normalize(vN))), vW), 1.0); }`;
const GL_POINT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aInst;
uniform mat4 uVP;
out vec3 vW; out vec3 vCol;
void main() {
  vec3 wp = aInst.xyz + aPos * 1.25; vW = wp;
  int k = int(aInst.w + 0.5);
  vec3 cols[3] = vec3[3](vec3(1.0,0.82,0.40), vec3(0.31,0.63,1.0), vec3(1.0,0.35,0.35));
  vCol = cols[min(k, 2)];
  gl_Position = uVP * vec4(wp, 1.0);
}`;
const GL_POINT_FS = GLS_PRE + `
in vec3 vW; in vec3 vCol; out vec4 oC;
void main() { oC = vec4(applyFog(vCol, vW), 1.0); }`;

function makeWGL() {
  const canvas = document.createElement('canvas');
  $('stage').appendChild(canvas);
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
  if (!gl) throw new Error('WebGL2를 사용할 수 없습니다');
  function prog(vs, fs) {
    const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('shader: ' + gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
    return { p, u };
  }
  const PB = prog(GL_B_VS, GL_B_FS), PC = prog(GL_C_VS, GL_C_FS), PT = prog(GL_T_VS, GL_T_FS), PTR = prog(GL_TREE_VS, GL_TREE_FS), PP = prog(GL_POINT_VS, GL_POINT_FS);
  const coneBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, coneBuf); gl.bufferData(gl.ARRAY_BUFFER, CONE_V, gl.STATIC_DRAW);
  const octaBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, octaBuf); gl.bufferData(gl.ARRAY_BUFFER, OCTA_V, gl.STATIC_DRAW);
  const buf = (target, data) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); return b; };
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  function instVao(geomBuf, instData) {
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, geomBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    const ib = buf(gl.ARRAY_BUFFER, instData);
    gl.bindBuffer(gl.ARRAY_BUFFER, ib);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
    return { vao, ib };
  }
  function setGlobals(P, vp, eye, now) {
    gl.useProgram(P.p);
    if (P.u.uVP) gl.uniformMatrix4fv(P.u.uVP, false, vp);
    if (P.u.uCam) gl.uniform4f(P.u.uCam, eye[0], eye[1], eye[2], 1);
    if (P.u.uSun) gl.uniform4f(P.u.uSun, -0.52, 0.78, 0.34, now * 0.001);
    if (P.u.uFog) gl.uniform4f(P.u.uFog, 0.043, 0.055, 0.075, 4800);
    if (P.u.uFog2) gl.uniform4f(P.u.uFog2, 14000, 0, 0, 0);
  }
  return {
    kind: 'webgl2', canvas, resize,
    makeUbo(e, alpha = 1) { return { alpha, e, setAlpha(a) { this.alpha = a; }, destroy() {} }; },
    buildTerrain(e, bytes) {
      const { vdata, idx } = decodeTerrain(e, bytes);
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const vb = buf(gl.ARRAY_BUFFER, vdata), ib = buf(gl.ELEMENT_ARRAY_BUFFER, idx);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      return { type: 'terrain', vao, vb, ib, indexCount: idx.length, destroy() { gl.deleteBuffer(vb); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
    },
    buildColored(e, bytes, part) {
      const n = part.count, m = part.indexCount;
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const posVB = buf(gl.ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset, n * 8));
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.UNSIGNED_SHORT, true, 8, 0);
      const colVB = buf(gl.ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset + n * 8, n * 4));
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 4, 0);
      const ib = buf(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset + n * 12, m * 2));
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      return { type: 'colored', vao, posVB, colVB, ib, indexCount: m, destroy() { gl.deleteBuffer(posVB); gl.deleteBuffer(colVB); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
    },
    buildBuilding(bytes, part) {
      const n = part.count, m = part.indexCount;
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const vb = buf(gl.ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset, n * 8));
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.UNSIGNED_SHORT, true, 8, 0);
      const ib = buf(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset + n * 8, m * 2));
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      return { type: 'building', vao, vb, ib, indexCount: m, destroy() { gl.deleteBuffer(vb); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
    },
    buildTrees(td, bytes) { const inst = decodeInstances(td, bytes, true); const { vao, ib } = instVao(coneBuf, inst); return { type: 'tree', vao, ib, count: bytes.byteLength >> 3, destroy() { gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } }; },
    buildPoints(td, bytes) { const inst = decodeInstances(td, bytes, false); const { vao, ib } = instVao(octaBuf, inst); return { type: 'point', vao, ib, count: bytes.byteLength >> 3, destroy() { gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } }; },
    render(st) {
      const { vp, eye, now, tiles, landmarks } = st;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0.043, 0.055, 0.075, 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
      let tris = 0;
      for (const td of tiles) {
        const e = td.entry, ox = e.originX - MARGIN, oz = e.originZ - MARGIN, qr = e.qRange;
        if (td.terrain) {
          setGlobals(PT, vp, eye, now); gl.uniform4f(PT.u.uMisc, e.originX, e.originZ, 0, 0);
          gl.bindVertexArray(td.terrain.vao); gl.drawElements(gl.TRIANGLES, td.terrain.indexCount, gl.UNSIGNED_SHORT, 0); tris += td.terrain.indexCount / 3;
        }
        if (td.ground) {
          setGlobals(PC, vp, eye, now); gl.uniform4f(PC.u.uOrigin, ox, oz, qr, 1);
          gl.bindVertexArray(td.ground.vao); gl.drawElements(gl.TRIANGLES, td.ground.indexCount, gl.UNSIGNED_SHORT, 0); tris += td.ground.indexCount / 3;
        }
        if (td.trees && td.trees.count) {
          setGlobals(PTR, vp, eye, now); gl.bindVertexArray(td.trees.vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, CONE_V.length / 6, td.trees.count); tris += (CONE_V.length / 18) * td.trees.count;
        }
        if (td.points && td.points.count) {
          setGlobals(PP, vp, eye, now); gl.bindVertexArray(td.points.vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, OCTA_V.length / 6, td.points.count); tris += (OCTA_V.length / 18) * td.points.count;
        }
        for (const recs of td.visuals.values()) for (const rec of recs) {
          if (rec.alpha <= 0.004) continue;
          setGlobals(PB, vp, eye, now); gl.uniform4f(PB.u.uOrigin, ox, oz, qr, rec.alpha);
          gl.bindVertexArray(rec.res.vao); gl.drawElements(gl.TRIANGLES, rec.res.indexCount, gl.UNSIGNED_SHORT, 0); tris += rec.res.indexCount / 3;
        }
      }
      for (const lm of landmarks) {
        const e = lm.e, r = lm.res;
        setGlobals(PC, vp, eye, now); gl.uniform4f(PC.u.uOrigin, e.originX - MARGIN, e.originZ - MARGIN, e.qRange, 1);
        gl.bindVertexArray(r.vao); gl.drawElements(gl.TRIANGLES, r.indexCount, gl.UNSIGNED_SHORT, 0); tris += r.indexCount / 3;
      }
      gl.bindVertexArray(null);
      return tris;
    },
  };
}

let R = null; // active backend
async function pickBackend() {
  if (navigator.gpu) {
    try {
      const ad = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })) || (await navigator.gpu.requestAdapter());
      if (ad) { const dev = await ad.requestDevice(); return await makeWGPU(dev); }
    } catch (e) { console.warn('WebGPU 초기화 실패, WebGL2로 전환:', e); }
  }
  return makeWGL();
}

// ---------------- landmarks (persistent) ----------------
const landmarks = [];
async function loadLandmarks() {
  for (const e of dir.values()) {
    if (!(e.flags & 1)) continue;
    const first = await getBlock(e.firstBlock);
    for (const p of parseParts(first).filter(p => p.kind === 4)) {
      const bytes = await fetchPartBytes(e, p);
      landmarks.push({ e, res: R.buildColored(e, bytes, p), ubo: R.makeUbo(e, 1) });
    }
  }
}

// ---------------- tile store ----------------
const tileData = new Map();
const loading = new Set(), queued = new Set(), queue = [];
let running = 0;
const fades = [];
function sel() { return { terrain: $('l-terrain').checked, ground: $('l-ground').checked, trees: $('l-trees').checked, points: $('l-points').checked, near: $('l-near').checked, far: $('l-far').checked }; }

function unloadTile(key) {
  const td = tileData.get(key); if (!td) return;
  if (td.terrain) td.terrain.destroy();
  if (td.ground) td.ground.destroy();
  if (td.trees) td.trees.destroy();
  if (td.points) td.points.destroy();
  if (td.baseUbo) td.baseUbo.destroy();
  for (const list of td.visuals.values()) for (const rec of list) { rec.res.destroy(); rec.ubo.destroy(); rec.alpha = 0; }
  tileData.delete(key);
}

async function loadTileBase(e) {
  if (tileData.has(e.key)) return;
  const first = await getBlock(e.firstBlock);
  const parts = parseParts(first);
  const td = { key: e.key, entry: e, parts, visuals: new Map(), scaleJobs: new Set(), activeScale: null, baseLoaded: false, baseUbo: R.makeUbo(e, 1) };
  tileData.set(e.key, td);
  const s0 = sel();
  for (const part of parts.filter(p => p.kind === 0 || p.kind === 2 || p.kind === 3 || p.kind === 5)) {
    if (tileData.get(e.key) !== td) return;
    if (part.kind === 0 && !s0.terrain) continue;
    if (part.kind === 5 && !s0.ground) continue;
    if (part.kind === 2 && !s0.trees) continue;
    if (part.kind === 3 && !s0.points) continue;
    const bytes = await fetchPartBytes(e, part);
    if (tileData.get(e.key) !== td) return;
    if (part.kind === 0) td.terrain = R.buildTerrain(e, bytes);
    else if (part.kind === 5) td.ground = R.buildColored(e, bytes, part);
    else if (part.kind === 2) td.trees = R.buildTrees(td, bytes);
    else if (part.kind === 3) td.points = R.buildPoints(td, bytes);
  }
  td.baseLoaded = true;
  schedule();
}
function enqueueScale(td, s, prio) {
  if (td.visuals.has(s) || td.scaleJobs.has(s)) return;
  const jk = `s:${td.key}:${s}`;
  if (queued.has(jk)) return;
  queued.add(jk); queue.push({ type: 'scale', td, s, prio, jk });
}
async function runScaleJob(td, s) {
  if (tileData.get(td.key) !== td || td.visuals.has(s)) return;
  td.scaleJobs.add(s);
  try {
    const parts = td.parts.filter(p => p.kind === 1 && ((s === 0 && p.pal === 0) || (s > 0 && p.pal === 1 && p.scale === s)));
    const recs = [];
    for (const p of parts) {
      if (tileData.get(td.key) !== td) return;
      const bytes = await fetchPartBytes(td.entry, p);
      if (tileData.get(td.key) !== td) return;
      recs.push({ res: R.buildBuilding(bytes, p), ubo: R.makeUbo(td.entry, 0), alpha: 0 });
    }
    if (tileData.get(td.key) !== td) return;
    td.visuals.set(s, recs);
    updateHud();
    if (desiredScaleFor(td) === s) activateScale(td, s, true);
  } finally { td.scaleJobs.delete(s); }
}
function setRecAlpha(rec, a) { rec.alpha = a; rec.ubo.setAlpha(a); }
function activateScale(td, s, animate) {
  if (td.activeScale === s) return;
  const now = performance.now(), prev = td.activeScale;
  const next = td.visuals.get(s) || [];
  for (const rec of next) {
    setRecAlpha(rec, animate ? 0 : 1);
    if (animate) fades.push({ rec, from: 0, to: 1, start: now, dur: 230 });
  }
  if (prev !== null && td.visuals.has(prev) && prev !== s) {
    const olds = td.visuals.get(prev);
    for (const rec of olds) {
      if (animate) fades.push({ rec, from: 1, to: 0, start: now, dur: 230 });
      else setRecAlpha(rec, 0);
    }
    if (animate) setTimeout(() => {
      if (tileData.get(td.key) !== td || td.activeScale === prev) return;
      const list = td.visuals.get(prev);
      if (list) { for (const rec of list) { rec.res.destroy(); rec.ubo.destroy(); } td.visuals.delete(prev); }
    }, 290);
  }
  td.activeScale = s;
  updateHud();
}

// ---------------- camera + map controls ----------------
const cam = { target: [INIT.x, INIT.y + 5, INIT.z], offset: [200, 235, 400], near: 10, far: 40000 };
const ORB_UP = [0, 1, 0];
let canvas = null;
function camPos() { return v3.add(cam.target, cam.offset); }
function camDist() { return v3.len(cam.offset); }
function updateClip() {
  const d = camDist(), nearT = Math.max(2, Math.min(120, d * 0.015));
  if (Math.abs(cam.near - nearT) > cam.near * 0.05) { cam.near = nearT; cam.far = Math.max(8000, d * 7); }
}
function cameraRay(px, py) {
  const w = canvas.clientWidth, h = canvas.clientHeight, eye = camPos(), fwd = v3.norm(v3.sub(cam.target, eye));
  const right = v3.norm(v3.cross(fwd, ORB_UP)), upv = v3.cross(right, fwd);
  const nx = (px / w) * 2 - 1, ny = 1 - (py / h) * 2, th = Math.tan(FOV / 2), asp = w / h;
  return { eye, dir: v3.norm(v3.add(fwd, v3.add(v3.scale(right, nx * th * asp), v3.scale(upv, ny * th)))) };
}
function groundAt(clientX, clientY) {
  if (!canvas) return null;
  const r = canvas.getBoundingClientRect(), { eye, dir } = cameraRay(clientX - r.left, clientY - r.top);
  if (Math.abs(dir[1]) < 1e-6) return null;
  const t = (cam.target[1] - eye[1]) / dir[1];
  return t > 0 ? v3.add(eye, v3.scale(dir, t)) : null;
}
let fly = null, mode2D = false;
const saved3D = { theta: -0.43, phi: 1.06 };
const HOME_T = [INIT.x, INIT.y + 5, INIT.z], HOME_O = [200, 235, 400];
function flyTo(tT, tO, dur = 520) { fly = { sT: [...cam.target], sO: [...cam.offset], tT: [...tT], tO: [...tO], t0: performance.now(), dur }; }
function homeView() { mode2D = false; flyTo(HOME_T, HOME_O); }
function zoomBy(f) {
  const r = Math.max(25, Math.min(11000, camDist() * f));
  flyTo(cam.target, v3.scale(v3.norm(cam.offset), r), 220);
}
function northUp() {
  const o = cam.offset, rxz = Math.hypot(o[0], o[2]);
  flyTo(cam.target, rxz < 1e-3 ? [0, o[1], 0.001] : [0, o[1], rxz], 420);
}
function toggle2D() {
  const r = camDist(), sph = offsetToSpherical(cam.offset);
  if (!mode2D) {
    saved3D.theta = sph.theta; saved3D.phi = sph.phi; mode2D = true;
    const rr = Math.min(r, 6500); flyTo(cam.target, [0, rr, rr * 0.0008], 520);
  } else { mode2D = false; flyTo(cam.target, sphericalToOffset(r, saved3D.theta, saved3D.phi), 520); }
}
function applyClickInputs() {
  $('c-in').onclick = () => zoomBy(0.7);
  $('c-out').onclick = () => zoomBy(1.4);
  $('c-home').onclick = homeView;
  $('c-tilt').onclick = toggle2D;
  $('c-full').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else $('stage').requestFullscreen?.(); };
  $('compass').onclick = northUp;
  $('b-center').onclick = homeView;
  $('b-reset').onclick = async () => {
    for (const key of [...tileData.keys()]) unloadTile(key);
    stats.bytes = 0; stats.requests = 0; blockCache.clear(); queue.length = 0; queued.clear();
    await origFetch('/log/reset'); updateHud(); schedule();
  };
  for (const id of ['l-terrain', 'l-near', 'l-far', 'l-ground', 'l-trees', 'l-points']) $(id).addEventListener('change', () => {
    for (const key of [...tileData.keys()]) unloadTile(key);
    schedule();
  });
}
let drag = null;
function bindPointer() {
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('pointerdown', e => { fly = null; drag = { x: e.clientX, y: e.clientY, button: e.button, moved: false }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect();
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) > 3) drag.moved = true;
      if (drag.moved) {
        if (drag.button === 0) {
          const wpp = 2 * camDist() * Math.tan(FOV / 2) / canvas.clientHeight;
          const eye = camPos(), fwd = v3.norm(v3.sub(cam.target, eye)), flat = v3.norm([fwd[0], 0, fwd[2]]);
          const right = v3.norm(v3.cross(flat, ORB_UP));
          cam.target = v3.add(cam.target, v3.add(v3.scale(right, -dx * wpp), v3.scale(flat, dy * wpp)));
          drag.x = e.clientX; drag.y = e.clientY;
        } else {
          const sph = offsetToSpherical(cam.offset);
          sph.theta -= dx * 0.005; sph.phi = Math.max(0.02, Math.min(1.5, sph.phi - dy * 0.005));
          cam.offset = sphericalToOffset(sph.r, sph.theta, sph.phi);
          drag.x = e.clientX; drag.y = e.clientY;
        }
      }
    }
    const pt = groundAt(e.clientX, e.clientY);
    if (pt) {
      const tx = Math.floor(pt[0] / TILE), tz = Math.floor(pt[2] / TILE), id = dir.has(`0_${tx}_${tz}`) ? `${tx}_${tz}` : '–';
      const lon = 127.115856032 + pt[0] * 1.131498262144e-05, lat = 37.558879749 - pt[2] * 9.010523463290e-06;
      $('coord').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}  |  tile ${id}`;
    }
  });
  canvas.addEventListener('pointerup', () => { drag = null; });
  canvas.addEventListener('wheel', e => {
    e.preventDefault(); fly = null;
    const P = groundAt(e.clientX, e.clientY), f = Math.exp(e.deltaY * 0.0012);
    let nr = Math.max(25, Math.min(11000, camDist() * f)); const realF = nr / camDist();
    if (P && realF !== 1) { cam.target = v3.add(P, v3.scale(v3.sub(cam.target, P), realF)); cam.offset = v3.scale(cam.offset, realF); }
    else cam.offset = v3.scale(cam.offset, realF);
  }, { passive: false });
  canvas.addEventListener('dblclick', e => {
    const P = groundAt(e.clientX, e.clientY); if (!P) return;
    flyTo([P[0], cam.target[1], P[2]], v3.scale(v3.norm(cam.offset), Math.max(25, camDist() * 0.55)), 480);
  });
}
const keys = new Set();
function bindKeys() {
  window.addEventListener('keydown', e => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    keys.add(e.code);
    if (e.code === 'Home') { homeView(); e.preventDefault(); }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') zoomBy(0.7);
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') zoomBy(1.4);
    if (e.code === 'KeyC') northUp();
  });
  window.addEventListener('keyup', e => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());
}
function applyKeys(dt) {
  if (!keys.size) return;
  const eye = camPos(), fwd = v3.norm(v3.sub(cam.target, eye)), flat = v3.norm([fwd[0], 0, fwd[2]]), right = v3.norm(v3.cross(flat, ORB_UP));
  const sp = camDist() * 0.85 * dt, d = [0, 0, 0], add = (v, s) => { d[0] += v[0] * s; d[1] += v[1] * s; d[2] += v[2] * s; };
  if (keys.has('KeyW') || keys.has('ArrowUp')) add(flat, sp);
  if (keys.has('KeyS') || keys.has('ArrowDown')) add(flat, -sp);
  if (keys.has('KeyD') || keys.has('ArrowRight')) add(right, sp);
  if (keys.has('KeyA') || keys.has('ArrowLeft')) add(right, -sp);
  if (d[0] || d[1] || d[2]) cam.target = v3.add(cam.target, d);
  let rot = 0, tilt = 0;
  if (keys.has('KeyQ')) rot += 1.4 * dt; if (keys.has('KeyE')) rot -= 1.4 * dt;
  if (keys.has('KeyR')) tilt -= 0.9 * dt; if (keys.has('KeyF')) tilt += 0.9 * dt;
  if (rot || tilt) { const sph = offsetToSpherical(cam.offset); cam.offset = sphericalToOffset(sph.r, sph.theta + rot, Math.max(0.02, Math.min(1.5, sph.phi + tilt))); }
}
function updateFly(now) {
  if (!fly) return;
  const t = Math.min(1, (now - fly.t0) / fly.dur), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  cam.target = v3.lerp(fly.sT, fly.tT, e); cam.offset = v3.lerp(fly.sO, fly.tO, e);
  if (t >= 1) fly = null;
}
function updateMapUi() {
  if (!canvas) return;
  const o = cam.offset, r = camDist(); if (!(r > 0)) return;
  const yaw = Math.atan2(-o[0], o[2]);
  $('compassRot').style.transform = `rotate(${-yaw}rad)`;
  const deg = ((yaw * 180 / Math.PI) % 360 + 360) % 360;
  $('compassTxt').textContent = `${Math.round(deg)}°`;
  if (mode2D && Math.acos(Math.max(-1, Math.min(1, o[1] / r))) > 0.18) mode2D = false;
  $('c-tilt').textContent = mode2D ? '3D' : '2D';
  const H = canvas.clientHeight || 900, mpp = 2 * r * Math.tan(FOV / 2) / H;
  const raw = mpp * 90, pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const nice = [1, 2, 5, 10].map(k => k * pow).find(v => v >= raw) || 10 * pow;
  $('sb-label').textContent = nice >= 1000 ? (nice / 1000) + ' km' : nice + ' m';
  $('sb-line').style.width = Math.round(nice / mpp) + 'px';
}

// ---------------- scale index + scheduler ----------------
function tilePx(e) {
  const H = canvas?.clientHeight || 900, f = H / (2 * Math.tan(FOV / 2));
  return e.tileMeters * f / Math.max(v3.len(v3.sub(camPos(), [e.centerX, 25, e.centerZ])), 1);
}
function distTo(e) { return v3.len(v3.sub(camPos(), [e.centerX, 25, e.centerZ])); }
function inFrustum(e, vp, eye) {
  if (eye[0] > e.originX - 120 && eye[0] < e.originX + e.tileMeters + 120 && eye[2] > e.originZ - 120 && eye[2] < e.originZ + e.tileMeters + 120) return true;
  const y0 = -150, y1 = 450;
  for (let i = 0; i < 8; i++) {
    const x = e.originX + ((i & 1) ? e.tileMeters : 0), z = e.originZ + ((i & 2) ? e.tileMeters : 0), y = (i & 4) ? y1 : y0;
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12], cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
    const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14], cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    if (cw > 0 && cx >= -cw && cx <= cw && cy >= -cw && cy <= cw && cz >= 0 && cz <= cw) return true;
  }
  return false;
}
function desiredScaleFor(td) {
  const s = sel(), px = tilePx(td.entry);
  let sc;
  if (td.activeScale === null) sc = px >= B[0] ? 0 : px >= B[1] ? 1 : px >= B[2] ? 2 : 3;
  else { sc = td.activeScale; while (sc > 0 && px >= B[sc - 1] * 1.15) sc--; while (sc < 3 && px < B[sc] * 0.85) sc++; }
  if (!s.near) sc = Math.max(sc, 1);
  if (!s.far) sc = Math.min(sc, 0);
  return sc;
}
function schedule() {
  if (!header || !R) return;
  const eye = camPos(), view = lookAt(eye, cam.target, ORB_UP), proj = perspective(FOV, (canvas.clientWidth || 16) / (canvas.clientHeight || 9), cam.near, cam.far);
  const vp = matMul(proj, view);
  const vis = [];
  for (const e of leaves) { const d = distTo(e); if (d > 9000) continue; if (!inFrustum(e, vp, eye)) continue; vis.push({ e, d }); }
  vis.sort((a, b) => a.d - b.d);
  const capped = vis.slice(0, 90), visSet = new Set(capped.map(v => v.e.key));
  for (const key of [...tileData.keys()]) if (!visSet.has(key)) unloadTile(key);
  for (const { e, d } of capped) {
    if (!tileData.has(e.key)) { const jk = 'tile:' + e.key; if (!loading.has(e.key) && !queued.has(jk)) { queued.add(jk); queue.push({ type: 'tile', e, prio: d, jk }); } }
  }
  const s = sel();
  for (const { e, d } of capped) {
    const td = tileData.get(e.key); if (!td || !td.baseLoaded) continue;
    const want = desiredScaleFor(td);
    if (td.activeScale !== want) enqueueScale(td, want, (td.activeScale === null || Math.abs(want - td.activeScale) >= 2 ? 0 : 1e6) + d);
    const px = tilePx(e);
    if (want < 3 && px < B[want] * 1.35) enqueueScale(td, want + 1, 3e6 + d);
    if (want > 0 && px > B[want - 1] * 0.88) enqueueScale(td, want - 1, 3.5e6 + d);
    if (s.far && want !== 3 && !td.visuals.has(3) && td.activeScale !== 3) enqueueScale(td, 3, 4e6 + d);
  }
  queue.sort((a, b) => a.prio - b.prio);
  pumpQueue(); updateHud();
}
async function pumpQueue() {
  while (running < 3 && queue.length) {
    const job = queue.shift(); queued.delete(job.jk);
    if (job.type === 'tile') {
      if (tileData.has(job.e.key) || loading.has(job.e.key)) continue;
      loading.add(job.e.key); running++;
      loadTileBase(job.e).catch(console.error).finally(() => { loading.delete(job.e.key); running--; pumpQueue(); });
    } else {
      const td = job.td;
      if (tileData.get(td.key) !== td || td.visuals.has(job.s) || td.scaleJobs.has(job.s)) continue;
      running++; runScaleJob(td, job.s).catch(console.error).finally(() => { running--; pumpQueue(); });
    }
  }
}

// ---------------- HUD / log ----------------
function updateHud() {
  if (!header) return;
  const byScale = [0, 0, 0, 0];
  for (const td of tileData.values()) if (td.activeScale !== null) byScale[td.activeScale]++;
  $('s-total').textContent = (header.fileBytes / 1e6).toFixed(2) + ' MB (저장 블록 ' + (table.reduce((a, m) => a + m.storedLen, 0) / 1e6).toFixed(2) + ' MB)';
  $('s-fetched').textContent = stats.bytes >= 1e6 ? (stats.bytes / 1e6).toFixed(2) + ' MB' : (stats.bytes / 1e3).toFixed(1) + ' KB';
  const r = stats.bytes / header.fileBytes;
  $('s-ratio').textContent = (r * 100).toFixed(2) + '%';
  $('s-bar').style.width = Math.min(100, r * 100) + '%';
  $('s-req').textContent = stats.requests + '회';
  $('s-tiles').textContent = `${tileData.size} / ${dir.size}`;
  $('s-lod').textContent = `S0 ${byScale[0]} · S1 ${byScale[1]} · S2 ${byScale[2]} · S3 ${byScale[3]} | 큐 ${queue.length + running}`;
}
async function pollLog() {
  try {
    const res = await origFetch('/log'); const { requests } = await res.json();
    const last = requests.slice(-14).reverse();
    $('log').innerHTML = last.map(r => `#${String(r.n).padStart(3)} ${String(r.start).padStart(9)}-${String(r.end).padStart(9)}  ${(r.bytes >= 1024 ? (r.bytes / 1024).toFixed(1) + ' KB' : r.bytes + ' B').padStart(9)}`).join('\n');
  } catch {}
}

// ---------------- render loop ----------------
function renderFrame(now) {
  updateFly(now);
  if (!fly) applyKeys(1 / 60);
  updateClip();
  for (let i = fades.length - 1; i >= 0; i--) {
    const f = fades[i], t = Math.min(1, (now - f.start) / f.dur);
    setRecAlpha(f.rec, f.from + (f.to - f.from) * t);
    if (t >= 1) { setRecAlpha(f.rec, f.to); fades.splice(i, 1); }
  }
  const w = canvas.clientWidth, h = canvas.clientHeight, eye = camPos();
  const vp = matMul(perspective(FOV, w / h, cam.near, cam.far), lookAt(eye, cam.target, ORB_UP));
  const tiles = [...tileData.values()].filter(td => td.baseLoaded);
  const lms = landmarks.map(l => ({ e: l.e, res: l.res, ubo: l.ubo }));
  return R.render({ eye, target: cam.target, vp, now, tiles, landmarks: lms });
}

// ---------------- boot ----------------
(async function boot() {
  await bootPack();
  R = await pickBackend();
  canvas = R.canvas;
  bindPointer(); bindKeys(); applyClickInputs();
  R.resize(); window.addEventListener('resize', () => R.resize());
  await loadLandmarks();
  cam.target = [...HOME_T]; cam.offset = [...HOME_O];
  updateHud(); schedule();
  $('msg').textContent = `렌더러: ${R.kind === 'webgpu' ? 'WebGPU / WGSL' : 'WebGL2 (폴백) / GLSL'}`;
  let lastSched = 0, lastLog = 0;
  function frame(now) {
    const tris = renderFrame(now);
    updateMapUi();
    if (now - lastSched > 140) {
      lastSched = now; schedule();
      $('s-draw').textContent = `${Math.round(tris).toLocaleString()} tris · ${tileData.size} tiles`;
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0; for (const td of tileData.values()) { if (td.activeScale === 0) s0++; else if (td.activeScale === 1) s1++; else if (td.activeScale === 2) s2++; else if (td.activeScale === 3) s3++; }
      $('msg').textContent = `${R.kind === 'webgpu' ? 'WebGPU/WGSL' : 'WebGL2 폴백'} · 스케일 밉체인: 타일 ${tileData.size} (S0 ${s0} · S1 ${s1} · S2 ${s2} · S3 ${s3}) · 로딩 ${running} · 랜드마크 ${landmarks.length} · 거리 ${camDist() | 0}m`;
    }
    if (now - lastLog > 700) { lastLog = now; pollLog(); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  window.__v = { tileData, dir, leaves, header, stats, cam, blockCache, table, landmarks, schedule, tilePx, desiredScaleFor, INIT, camPos, camDist, get backend() { return R?.kind; } };
})().catch(err => { console.error(err); $('msg').textContent = '오류: ' + (err?.message || err); });
