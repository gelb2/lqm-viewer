import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const $ = id => document.getElementById(id);
const PACK = '/seoul.lqm';
const BLK = 65536, YMAX = 1024, TILE = 960, MARGIN = 160;
const YS = YMAX / 65535;
// projected tile pixel size -> detail scale (mip index); B[k] = boundary between scale k and k+1
const B = [720, 330, 160];
const INIT = { x: -11279.2, y: 255, z: 839.3 };   // 남산서울타워

// ---------- fetch instrumentation ----------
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

// ---------- pack ----------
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
      qScale: (tileMeters + 2 * MARGIN) / 65535,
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
  if (blockCache.size > 4000) { const first = blockCache.keys().next().value; blockCache.delete(first); }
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

// ---------- scene ----------
const stage = $('stage');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
stage.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0e13);
scene.fog = new THREE.Fog(0x0b0e13, 4800, 14000);
const camera = new THREE.PerspectiveCamera(50, 1, 10, 40000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.minPolarAngle = 0.02; controls.maxPolarAngle = 1.5; controls.minDistance = 25; controls.maxDistance = 11000;
controls.enableDamping = true; controls.dampingFactor = 0.12;
// map-viewer style: left-drag pan, right-drag orbit/tilt, wheel zoom toward cursor, two-finger touch
controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
controls.zoomToCursor = true;
controls.screenSpacePanning = false;
renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());
scene.add(new THREE.HemisphereLight(0xcfe0f2, 0x36332c, 1.25));
const sun = new THREE.DirectionalLight(0xfff0da, 2.1); sun.position.set(-300, 600, 380); scene.add(sun);
{
  const g = new THREE.Mesh(new THREE.PlaneGeometry(60000, 60000), new THREE.MeshBasicMaterial({ color: 0x0a0d12 }));
  g.rotation.x = -Math.PI / 2; g.position.y = -4; scene.add(g);
}
const outlineMat = new THREE.LineBasicMaterial({ color: 0x182231, transparent: true, opacity: 0.85 });
const hoverMat = new THREE.LineBasicMaterial({ color: 0x4ea1ff });
let hoverLine = null;

const DITHER = `
  float dth = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
  if (dth > uAlpha) discard;`;
const uTime = { value: 0 };
const COMMON = `
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}
float lit(vec3 n) { return 0.58 + 0.24 * max(n.y, 0.0) + 0.52 * max(dot(n, normalize(uSun)), 0.0); }
`;
const VS = `
attribute float qx; attribute float qy; attribute float qz;
uniform vec3 uOrigin; uniform vec3 uScale;
varying vec3 vWorld; varying float vH;
void main() {
  vec3 p = uOrigin + vec3(qx, qy, qz) * uScale;
  vWorld = p; vH = qy * uScale.y;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;
const FS = `
precision highp float;
varying vec3 vWorld; varying float vH;
uniform vec3 uSun; uniform float uAlpha;
${COMMON}
void main() {
${DITHER}
  vec3 n = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  if (!gl_FrontFacing) n = -n;
  float t = clamp(vH / 70.0, 0.0, 1.0);
  vec3 base = mix(vec3(0.36, 0.41, 0.48), vec3(0.80, 0.86, 0.94), t);
  if (n.y > 0.7) base *= 0.85;
  gl_FragColor = vec4(base * lit(n), 1.0);
}`;
const VS2 = `
attribute float qx; attribute float qy; attribute float qz; attribute vec4 acolor;
uniform vec3 uOrigin; uniform vec3 uScale;
varying vec3 vWorld; varying vec4 vColor;
void main() {
  vec3 p = uOrigin + vec3(qx, qy, qz) * uScale;
  vWorld = p; vColor = acolor;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`;
const FS2 = `
precision highp float;
varying vec3 vWorld; varying vec4 vColor;
uniform vec3 uSun; uniform float uAlpha; uniform float uTime;
${COMMON}
void main() {
${DITHER}
  vec3 n = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  if (!gl_FrontFacing) n = -n;
  vec3 base = vColor.rgb;
  float mat = floor(vColor.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) {
    float g = vnoise(vWorld.xz * 0.35) * 0.6 + vnoise(vWorld.xz * 1.3) * 0.4;
    base *= 0.72 + 0.56 * g;
  } else if (mat > 1.5 && mat < 2.5) {
    float w = sin(vWorld.x * 0.055 + uTime * 1.25) * sin(vWorld.z * 0.048 - uTime * 0.95);
    float w2 = vnoise(vWorld.xz * 0.12 + vec2(uTime * 0.35, -uTime * 0.22));
    base = mix(base, vec3(0.30, 0.55, 0.80), 0.22 + 0.16 * w);
    base += vec3(0.35, 0.42, 0.50) * pow(max(0.0, w2 * 0.55 + w * 0.45), 5.0) * 0.55;
    gl_FragColor = vec4(base * (0.86 + 0.38 * max(n.y, 0.0)), 1.0);
    return;
  } else if (mat > 2.5 && mat < 4.5) {
    base *= 0.86 + 0.28 * vnoise(vWorld.xz * 1.8);
  }
  gl_FragColor = vec4(base * lit(n), 1.0);
}`;
const VS3 = `
varying vec3 vWorld; varying vec3 vN; varying float vH;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz; vN = normalize(mat3(modelMatrix) * normal); vH = position.y;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const FS3 = `
precision highp float;
varying vec3 vWorld; varying vec3 vN; varying float vH;
uniform vec3 uSun;
${COMMON}
void main() {
  vec3 n = normalize(vN);
  float t = clamp((vH - 5.0) / 90.0, 0.0, 1.0);
  vec3 base = mix(vec3(0.11, 0.13, 0.115), vec3(0.17, 0.20, 0.15), t);
  base *= 0.82 + 0.36 * (vnoise(vWorld.xz * 0.06) * 0.6 + vnoise(vWorld.xz * 0.25) * 0.4);
  gl_FragColor = vec4(base * lit(n), 1.0);
}`;
const SUN = new THREE.Vector3(-0.52, 0.78, 0.34);

// ---------- builders ----------
function sel() { return { terrain: $('l-terrain').checked, ground: $('l-ground').checked, trees: $('l-trees').checked, points: $('l-points').checked, near: $('l-near').checked, far: $('l-far').checked }; }

function buildTerrain(e, bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const cols = dv.getUint32(0, true), rows = dv.getUint32(4, true);
  const hs = new Uint16Array(bytes.buffer, bytes.byteOffset + 8, cols * rows);
  const tileM = e.tileMeters, spacing = tileM / (cols - 1);
  const pos = new Float32Array(cols * rows * 3), col = new Float32Array(cols * rows * 3);
  for (let iz = 0; iz < rows; iz++) for (let ix = 0; ix < cols; ix++) {
    const k = iz * cols + ix, h = hs[k] / 10;
    pos[k * 3] = ix * spacing; pos[k * 3 + 1] = h; pos[k * 3 + 2] = iz * spacing;
    col[k * 3] = 1; col[k * 3 + 1] = 1; col[k * 3 + 2] = 1;
  }
  const idx = new Uint16Array((cols - 1) * (rows - 1) * 6); let o = 0;
  for (let iz = 0; iz < rows - 1; iz++) for (let ix = 0; ix < cols - 1; ix++) {
    const a = iz * cols + ix, b = a + 1, c = a + cols, d = c + 1;
    idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({ uniforms: { uSun: { value: SUN } }, vertexShader: VS3, fragmentShader: FS3 }));
  mesh.frustumCulled = false;
  return mesh;
}

function buildColoredMesh(e, part, bytes) {
  const n = part.count, m = part.indexCount, base = bytes.byteOffset;
  const x = new Uint16Array(bytes.buffer, base, n), y = new Uint16Array(bytes.buffer, base + n * 2, n), z = new Uint16Array(bytes.buffer, base + n * 4, n);
  const col = new Uint8Array(bytes.buffer, base + n * 6, n * 4);
  const idx = new Uint16Array(bytes.buffer, base + n * 10, m);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('qx', new THREE.BufferAttribute(x, 1, false));
  geo.setAttribute('qy', new THREE.BufferAttribute(y, 1, false));
  geo.setAttribute('qz', new THREE.BufferAttribute(z, 1, false));
  geo.setAttribute('acolor', new THREE.BufferAttribute(col, 4, true));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(480, 250, 480), 1800);
  const mat = new THREE.ShaderMaterial({
    uniforms: { uOrigin: { value: new THREE.Vector3(e.originX - MARGIN, 0, e.originZ - MARGIN) }, uScale: { value: new THREE.Vector3(e.qScale, YS, e.qScale) }, uSun: { value: SUN }, uAlpha: { value: 1 }, uTime },
    vertexShader: VS2, fragmentShader: FS2, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false;
  return mesh;
}

function buildBuildingMesh(e, part, bytes) {
  const n = part.count, m = part.indexCount, base = bytes.byteOffset;
  const x = new Uint16Array(bytes.buffer, base, n), y = new Uint16Array(bytes.buffer, base + n * 2, n), z = new Uint16Array(bytes.buffer, base + n * 4, n);
  const idx = new Uint16Array(bytes.buffer, base + n * 6, m);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('qx', new THREE.BufferAttribute(x, 1, false));
  geo.setAttribute('qy', new THREE.BufferAttribute(y, 1, false));
  geo.setAttribute('qz', new THREE.BufferAttribute(z, 1, false));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(480, 40, 480), 1600);
  const mat = new THREE.ShaderMaterial({
    uniforms: { uOrigin: { value: new THREE.Vector3(e.originX - MARGIN, 0, e.originZ - MARGIN) }, uScale: { value: new THREE.Vector3(e.qScale, YS, e.qScale) }, uColor: { value: new THREE.Color(1, 1, 1) }, uMode: { value: 1 }, uSun: { value: SUN }, uAlpha: { value: 1 } },
    vertexShader: VS, fragmentShader: FS, side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat); mesh.frustumCulled = false;
  return mesh;
}

function buildTrees(td, bytes) {
  const n = Math.floor(bytes.byteLength / 8), base = bytes.byteOffset;
  const x = new Uint16Array(bytes.buffer, base, n), z = new Uint16Array(bytes.buffer, base + n * 2, n), y = new Uint16Array(bytes.buffer, base + n * 4, n);
  const sp = bytes.subarray(n * 6, n * 7), sc = bytes.subarray(n * 7, n * 8);
  const geo = new THREE.ConeGeometry(1.8, 5.6, 5, 1, true); geo.translate(0, 2.8, 0);
  const im = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff }), n); im.frustumCulled = false;
  const mtx = new THREE.Matrix4(), col = new THREE.Color(), Q = td.entry.qScale;
  const greens = [0x3b8a52, 0x479a5e, 0x337a49, 0x529f63, 0x3f9159, 0x4a9660];
  for (let i = 0; i < n; i++) {
    const s = 0.55 + sc[i] * 0.17;
    mtx.makeScale(s, s, s); mtx.setPosition(x[i] * Q - MARGIN, y[i] * YS, z[i] * Q - MARGIN);
    im.setMatrixAt(i, mtx); col.setHex(greens[sp[i] % 6]); im.setColorAt(i, col);
  }
  im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
  return im;
}
function buildPoints(td, bytes) {
  const n = Math.floor(bytes.byteLength / 8), base = bytes.byteOffset;
  const x = new Uint16Array(bytes.buffer, base, n), z = new Uint16Array(bytes.buffer, base + n * 2, n), y = new Uint16Array(bytes.buffer, base + n * 4, n);
  const kind = bytes.subarray(n * 6, n * 7);
  const geo = new THREE.SphereGeometry(1.3, 4, 2); geo.translate(0, 2.0, 0);
  const im = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: 0xffffff }), n); im.frustumCulled = false;
  const mtx = new THREE.Matrix4(), col = new THREE.Color(), Q = td.entry.qScale, colors = [0xffd166, 0x4ea1ff, 0xff5a5a];
  for (let i = 0; i < n; i++) {
    mtx.identity(); mtx.setPosition(x[i] * Q - MARGIN, y[i] * YS, z[i] * Q - MARGIN);
    im.setMatrixAt(i, mtx); col.setHex(colors[kind[i]] || 0xffffff); im.setColorAt(i, col);
  }
  im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
  return im;
}

// ---------- persistent landmarks ----------
const landmarks = [];
async function loadLandmarks() {
  for (const e of dir.values()) {
    if (!(e.flags & 1)) continue;
    const first = await getBlock(e.firstBlock);
    const parts = parseParts(first).filter(p => p.kind === 4);
    for (const p of parts) {
      const bytes = await fetchPartBytes(e, p);
      const mesh = buildColoredMesh(e, p, bytes);
      scene.add(mesh); landmarks.push(mesh);
    }
  }
}

// ---------- tile store ----------
const tileData = new Map();
const loading = new Set(), queued = new Set(), queue = [];
const scaleJobs = new Map(); // key -> Set(scale)
let running = 0;
const fades = [];

function unloadTile(key) {
  const td = tileData.get(key); if (!td) return;
  scene.remove(td.group);
  td.group.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
  tileData.delete(key);
}

async function loadTileBase(e) {
  if (tileData.has(e.key)) return;
  const first = await getBlock(e.firstBlock);
  const parts = parseParts(first);
  const group = new THREE.Group(); group.position.set(e.originX, 0, e.originZ); scene.add(group);
  const td = { key: e.key, entry: e, group, parts, visuals: new Map(), scaleJobs: new Set(), activeScale: null, baseLoaded: false };
  tileData.set(e.key, td);
  const s0 = sel();
  const base = parts.filter(p => p.kind === 0 || p.kind === 2 || p.kind === 3 || p.kind === 5);
  for (const part of base) {
    if (tileData.get(e.key) !== td) return;
    if (part.kind === 0 && !s0.terrain) continue;
    if (part.kind === 5 && !s0.ground) continue;
    if (part.kind === 2 && !s0.trees) continue;
    if (part.kind === 3 && !s0.points) continue;
    const bytes = await fetchPartBytes(e, part);
    if (tileData.get(e.key) !== td) return;
    if (part.kind === 0) td.group.add(buildTerrain(e, bytes));
    else if (part.kind === 5) td.group.add(buildColoredMesh(e, part, bytes));
    else if (part.kind === 2) td.group.add(buildTrees(td, bytes));
    else if (part.kind === 3) td.group.add(buildPoints(td, bytes));
  }
  td.baseLoaded = true;
  schedule();
}

function enqueueScale(td, s, prio) {
  if (td.visuals.has(s) || td.scaleJobs.has(s)) return;
  const jk = `${td.key}:${s}`;
  if (queued.has(jk)) return;
  queued.add(jk); queue.push({ type: 'scale', td, s, prio, jk });
}

async function runScaleJob(td, s) {
  if (tileData.get(td.key) !== td || td.visuals.has(s)) return;
  td.scaleJobs.add(s);
  try {
    const parts = td.parts.filter(p => p.kind === 1 && ((s === 0 && p.pal === 0) || (s > 0 && p.pal === 1 && p.scale === s)));
    const meshes = [];
    for (const p of parts) {
      if (tileData.get(td.key) !== td) return;
      const bytes = await fetchPartBytes(td.entry, p);
      if (tileData.get(td.key) !== td) return;
      const mesh = buildBuildingMesh(td.entry, p, bytes);
      mesh.visible = false; td.group.add(mesh); meshes.push(mesh);
    }
    td.visuals.set(s, meshes);
    if (tileData.get(td.key) !== td) return;
    updateHud();
    const want = desiredScaleFor(td);
    if (want === s) activateScale(td, s, true);
  } finally { td.scaleJobs.delete(s); }
}

function activateScale(td, s, animate) {
  if (td.activeScale === s) return;
  const now = performance.now();
  const old = td.activeScale;
  const next = td.visuals.get(s) || [];
  for (const m of next) {
    m.visible = true;
    m.material.uniforms.uAlpha.value = animate ? 0 : 1;
    if (animate) fades.push({ mesh: m, from: 0, to: 1, start: now, dur: 230, remove: false });
  }
  if (old !== null && td.visuals.has(old)) {
    const olds = td.visuals.get(old);
    for (const m of olds) {
      if (animate) fades.push({ mesh: m, from: 1, to: 0, start: now, dur: 230, remove: true, td, scale: old });
      else m.visible = false;
    }
    if (!animate) { for (const m of olds) td.group.remove(m); td.visuals.delete(old); }
    else {
      // after fade completes, dispose old scale (see render loop); delete from visuals lazily after 260ms
      setTimeout(() => {
        if (tileData.get(td.key) !== td) return;
        const list = td.visuals.get(old);
        if (list && td.activeScale !== old) {
          for (const m of list) { td.group.remove(m); m.geometry.dispose(); m.material.dispose(); }
          td.visuals.delete(old);
        }
      }, 280);
    }
  }
  td.activeScale = s;
  updateHud();
}

// ---------- scale index + streaming scheduler ----------
const _proj = new THREE.Matrix4(), frustum = new THREE.Frustum(), _box = new THREE.Box3(), _c = new THREE.Vector3();
function pow2(n) { return Math.pow(2, n); }
function tilePx(e) {
  const H = renderer.domElement.clientHeight || 900;
  const f = H / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  _c.set(e.centerX, 25, e.centerZ);
  const d = Math.max(camera.position.distanceTo(_c), 1);
  return e.tileMeters * f / d;
}
function distTo(e) { _c.set(e.centerX, 25, e.centerZ); return camera.position.distanceTo(_c); }
function tileVisible(e) {
  _box.min.set(e.originX, -150, e.originZ); _box.max.set(e.originX + e.tileMeters, 450, e.originZ + e.tileMeters);
  return frustum.intersectsBox(_box);
}
function desiredScaleFor(td) {
  const s = sel();
  const px = tilePx(td.entry);
  let cur = td.activeScale;
  let sc;
  if (cur === null) sc = px >= B[0] ? 0 : px >= B[1] ? 1 : px >= B[2] ? 2 : 3;
  else {
    sc = cur;
    while (sc > 0 && px >= B[sc - 1] * 1.15) sc--;
    while (sc < 3 && px < B[sc] * 0.85) sc++;
  }
  if (!s.near) sc = Math.max(sc, 1);
  if (!s.far) sc = Math.min(sc, 0);
  return sc;
}
let lastHud = '';
function updateHud() {
  if (!header) return;
  const byScale = [0, 0, 0, 0];
  for (const td of tileData.values()) if (td.activeScale !== null) byScale[td.activeScale]++;
  $('s-total').textContent = (header.fileBytes / 1e6).toFixed(2) + ' MB (저장 블록 ' + (table.reduce((a, m) => a + m.storedLen, 0) / 1e6).toFixed(2) + ' MB)';
  $('s-fetched').textContent = (stats.bytes >= 1e6 ? (stats.bytes / 1e6).toFixed(2) + ' MB' : (stats.bytes / 1e3).toFixed(1) + ' KB');
  const r = stats.bytes / header.fileBytes;
  $('s-ratio').textContent = (r * 100).toFixed(2) + '%';
  $('s-bar').style.width = Math.min(100, r * 100) + '%';
  $('s-req').textContent = stats.requests + '회';
  $('s-tiles').textContent = `${tileData.size} / ${dir.size}`;
  $('s-lod').textContent = `S0 ${byScale[0]} · S1 ${byScale[1]} · S2 ${byScale[2]} · S3 ${byScale[3]} | 큐 ${queue.length + running}`;
}
function schedule() {
  if (!header) return;
  camera.updateMatrixWorld();
  _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  frustum.setFromProjectionMatrix(_proj);
  const vis = [];
  for (const e of leaves) {
    const d = distTo(e);
    if (d > 9000) continue;
    if (!tileVisible(e)) continue;
    vis.push({ e, d });
  }
  vis.sort((a, b) => a.d - b.d);
  const capped = vis.slice(0, 90);
  const visSet = new Set(capped.map(v => v.e.key));
  for (const key of [...tileData.keys()]) if (!visSet.has(key)) unloadTile(key);
  for (const { e, d } of capped) {
    const td = tileData.get(e.key);
    if (!td) {
      if (!loading.has(e.key) && !queued.has('tile:' + e.key)) { queued.add('tile:' + e.key); queue.push({ type: 'tile', e, prio: d, jk: 'tile:' + e.key }); }
    }
  }
  const s = sel();
  for (const { e, d } of capped) {
    const td = tileData.get(e.key);
    if (!td || !td.baseLoaded) continue;
    const want = desiredScaleFor(td);
    td.targetScale = want;
    if (td.activeScale !== want) enqueueScale(td, want, (td.activeScale === null || Math.abs(want - td.activeScale) >= 2 ? 0 : 1e6) + d);
    // prefetch the neighbouring scale when close to its threshold
    const px = tilePx(e);
    if (want < 3 && px < B[want] * 1.35) enqueueScale(td, want + 1, 3e6 + d);
    if (want > 0 && px > B[want - 1] * 0.88) enqueueScale(td, want - 1, 3.5e6 + d);
    if (s.far && want !== 3 && !td.visuals.has(3) && td.activeScale !== 3) enqueueScale(td, 3, 4e6 + d);
  }
  queue.sort((a, b) => a.prio - b.prio);
  pumpQueue();
  const hud = [...tileData.values()].map(t => t.key + ':' + t.activeScale).join(',') + '|' + stats.requests + '|' + queue.length;
  if (hud !== lastHud) { lastHud = hud; updateHud(); }
}
async function pumpQueue() {
  while (running < 3 && queue.length) {
    const job = queue.shift();
    queued.delete(job.jk || `${job.td.key}:${job.s}`);
    if (job.type === 'tile') {
      if (tileData.has(job.e.key) || loading.has(job.e.key)) continue;
      loading.add(job.e.key); running++;
      loadTileBase(job.e).catch(console.error).finally(() => { loading.delete(job.e.key); running--; pumpQueue(); });
    } else {
      const td = job.td;
      if (tileData.get(td.key) !== td || td.visuals.has(job.s) || td.scaleJobs.has(job.s)) continue;
      running++;
      runScaleJob(td, job.s).catch(console.error).finally(() => { running--; pumpQueue(); });
    }
  }
}

// ---------- interaction ----------
const raycaster = new THREE.Raycaster(), ndc = new THREE.Vector2(), plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hitPt = new THREE.Vector3();
function groundAt(clientX, clientY) {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.x = ((clientX - r.left) / r.width) * 2 - 1; ndc.y = -((clientY - r.top) / r.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  return raycaster.ray.intersectPlane(plane, hitPt) ? hitPt.clone() : null;
}
function ensureHover() {
  if (hoverLine) return hoverLine;
  const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(TILE, 0, 0), new THREE.Vector3(TILE, 0, TILE), new THREE.Vector3(0, 0, TILE)]);
  hoverLine = new THREE.LineLoop(geo, hoverMat); hoverLine.visible = false; scene.add(hoverLine); return hoverLine;
}
let drag = null;
renderer.domElement.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, moved: false, button: e.button }; });
renderer.domElement.addEventListener('pointermove', e => {
  if (drag && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 4) drag.moved = true;
  const pt = groundAt(e.clientX, e.clientY);
  if (pt) {
    const tx = Math.floor(pt.x / TILE), tz = Math.floor(pt.z / TILE), hl = ensureHover();
    if (dir.has(`0_${tx}_${tz}`)) { hl.position.set(tx * TILE, 1.2, tz * TILE); hl.visible = true; } else hl.visible = false;
    const lon = 127.115856032 + pt.x * 1.131498262144e-05, lat = 37.558879749 - pt.z * 9.010523463290e-06;
    $('coord').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}  ?  tile ${tx}_${tz}`;
  }
});
renderer.domElement.addEventListener('pointerup', e => { drag = null; });
renderer.domElement.addEventListener('pointerdown', () => { fly = null; }, true);
renderer.domElement.addEventListener('wheel', () => { fly = null; }, { capture: true, passive: true });
renderer.domElement.addEventListener('dblclick', e => {
  const pt = groundAt(e.clientX, e.clientY); if (!pt) return;
  const t = new THREE.Vector3(pt.x, 15, pt.z), o = camera.position.clone().sub(controls.target);
  const r = Math.max(controls.minDistance, o.length() * 0.55);
  flyTo(t, o.clone().setLength(r), 480);
});

// ---------- map controls: fly-to, buttons, compass, keys, scale ----------
let fly = null, mode2D = false;
const saved3D = { theta: -0.43, phi: 1.06 };
const HOME_T = new THREE.Vector3(INIT.x, INIT.y + 5, INIT.z), HOME_O = new THREE.Vector3(200, 235, 400);
function flyTo(tT, tO, dur = 520) {
  fly = { sT: controls.target.clone(), sO: camera.position.clone().sub(controls.target), tT: tT.clone(), tO: tO.clone(), t0: performance.now(), dur };
}
function homeView() { mode2D = false; flyTo(HOME_T, HOME_O); }
function zoomBy(f) {
  const o = camera.position.clone().sub(controls.target);
  const r = Math.max(controls.minDistance, Math.min(controls.maxDistance, o.length() * f));
  flyTo(controls.target.clone(), o.setLength(r), 220);
}
function northUp() {
  const o = camera.position.clone().sub(controls.target);
  flyTo(controls.target.clone(), new THREE.Vector3(0, o.y, Math.hypot(o.x, o.z)), 420);
}
function toggle2D() {
  const o = camera.position.clone().sub(controls.target);
  const sph = new THREE.Spherical().setFromVector3(o);
  if (!mode2D) {
    saved3D.theta = sph.theta; saved3D.phi = sph.phi; mode2D = true;
    const r = Math.min(sph.radius, 6500);
    flyTo(controls.target.clone(), new THREE.Vector3(0, r, r * 0.0008), 520);
  } else {
    mode2D = false;
    const no = new THREE.Vector3().setFromSpherical(new THREE.Spherical(sph.radius, saved3D.phi, saved3D.theta));
    flyTo(controls.target.clone(), no, 520);
  }
}
$('c-in').onclick = () => zoomBy(0.7);
$('c-out').onclick = () => zoomBy(1.4);
$('c-home').onclick = homeView;
$('c-tilt').onclick = toggle2D;
$('c-full').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else stage.requestFullscreen?.(); };
$('compass').onclick = northUp;
$('b-center').onclick = homeView;

const keys = new Set();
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

function applyKeys(dt) {
  if (!keys.size) return;
  const fwd = new THREE.Vector3(); camera.getWorldDirection(fwd); fwd.y = 0;
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1); fwd.normalize();
  const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
  const dist = camera.position.distanceTo(controls.target);
  const sp = dist * 0.85 * dt, delta = new THREE.Vector3();
  if (keys.has('KeyW') || keys.has('ArrowUp')) delta.addScaledVector(fwd, sp);
  if (keys.has('KeyS') || keys.has('ArrowDown')) delta.addScaledVector(fwd, -sp);
  if (keys.has('KeyD') || keys.has('ArrowRight')) delta.addScaledVector(right, sp);
  if (keys.has('KeyA') || keys.has('ArrowLeft')) delta.addScaledVector(right, -sp);
  if (delta.lengthSq() > 0) { controls.target.add(delta); camera.position.add(delta); }
  let rot = 0, tilt = 0;
  if (keys.has('KeyQ')) rot += 1.4 * dt;
  if (keys.has('KeyE')) rot -= 1.4 * dt;
  if (keys.has('KeyR')) tilt -= 0.9 * dt;
  if (keys.has('KeyF')) tilt += 0.9 * dt;
  if (rot || tilt) {
    const sph = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
    sph.theta += rot; sph.phi = Math.max(controls.minPolarAngle, Math.min(controls.maxPolarAngle, sph.phi + tilt));
    camera.position.copy(controls.target).add(new THREE.Vector3().setFromSpherical(sph));
  }
}
function updateMapUi() {
  const o = camera.position.clone().sub(controls.target);
  const r = o.length(); if (!(r > 0)) return;
  const yaw = Math.atan2(-o.x, o.z);
  $('compassRot').style.transform = `rotate(${-yaw}rad)`;
  const deg = ((THREE.MathUtils.radToDeg(yaw) % 360) + 360) % 360;
  $('compassTxt').textContent = `${Math.round(deg)}?`;
  if (mode2D && Math.acos(Math.min(1, Math.max(-1, o.y / r))) > 0.18) mode2D = false;
  $('c-tilt').textContent = mode2D ? '3D' : '2D';
  const H = renderer.domElement.clientHeight || 900;
  const mpp = 2 * r * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / H;
  const raw = mpp * 90, pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const nice = [1, 2, 5, 10].map(k => k * pow).find(v => v >= raw) || 10 * pow;
  $('sb-label').textContent = nice >= 1000 ? (nice / 1000) + ' km' : nice + ' m';
  $('sb-line').style.width = Math.round(nice / mpp) + 'px';
}
$('b-reset').onclick = async () => {
  for (const key of [...tileData.keys()]) unloadTile(key);
  stats.bytes = 0; stats.requests = 0; blockCache.clear(); queue.length = 0; queued.clear();
  await origFetch('/log/reset'); updateHud(); schedule();
};
for (const id of ['l-terrain', 'l-near', 'l-far', 'l-ground', 'l-trees', 'l-points']) $(id).addEventListener('change', () => {
  for (const key of [...tileData.keys()]) unloadTile(key);
  schedule();
});
let lastLogPoll = 0;
async function pollLog() {
  try {
    const res = await origFetch('/log'); const { requests } = await res.json();
    const last = requests.slice(-14).reverse();
    $('log').innerHTML = last.map(r => `#${String(r.n).padStart(3)} ${String(r.start).padStart(9)}-${String(r.end).padStart(9)}  ${(r.bytes >= 1024 ? (r.bytes / 1024).toFixed(1) + ' KB' : r.bytes + ' B').padStart(9)}`).join('\n');
  } catch {}
}

// ---------- boot ----------
function resize() { const w = stage.clientWidth, h = stage.clientHeight; renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); }
window.addEventListener('resize', resize);

(async function boot() {
  resize();
  await bootPack();
  // tile grid outline
  const pts = [];
  for (const e of leaves) {
    const x = e.originX, z = e.originZ;
    pts.push(new THREE.Vector3(x, 0, z), new THREE.Vector3(x + TILE, 0, z), new THREE.Vector3(x + TILE, 0, z), new THREE.Vector3(x + TILE, 0, z + TILE), new THREE.Vector3(x + TILE, 0, z + TILE), new THREE.Vector3(x, 0, z + TILE), new THREE.Vector3(x, 0, z + TILE), new THREE.Vector3(x, 0, z));
  }
  scene.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), outlineMat));
  await loadLandmarks();
  controls.target.copy(HOME_T);
  camera.position.copy(HOME_T).add(HOME_O);
  controls.update();
  updateHud(); schedule();

  let lastSched = 0, lastLog = 0, lastFrame = performance.now();
  renderer.setAnimationLoop(() => {
    const nowF = performance.now();
    const dt = Math.min(0.05, (nowF - lastFrame) / 1000); lastFrame = nowF;
    if (fly) {
      const t = Math.min(1, (nowF - fly.t0) / fly.dur), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      controls.target.copy(fly.sT.clone().lerp(fly.tT, e));
      camera.position.copy(controls.target).add(fly.sO.clone().lerp(fly.tO, e));
      if (t >= 1) fly = null;
    } else applyKeys(dt);
    controls.update();
    updateMapUi();
    const camDist = camera.position.distanceTo(controls.target);
    const nearT = Math.max(2, Math.min(120, camDist * 0.015));
    if (Math.abs(camera.near - nearT) > camera.near * 0.05) { camera.near = nearT; camera.far = Math.max(8000, camDist * 7); camera.updateProjectionMatrix(); }
    // dithered crossfade updates
    const now = performance.now();
    for (let i = fades.length - 1; i >= 0; i--) {
      const f = fades[i];
      const t = Math.min(1, (now - f.start) / f.dur);
      f.mesh.material.uniforms.uAlpha.value = f.from + (f.to - f.from) * t;
      if (t >= 1) { f.mesh.material.uniforms.uAlpha.value = f.to; if (f.remove) { f.mesh.visible = false; } fades.splice(i, 1); }
    }
    uTime.value = now * 0.001;
    renderer.render(scene, camera);
    if (now - lastSched > 140) {
      lastSched = now; schedule();
      $('s-draw').textContent = `${renderer.info.render.triangles.toLocaleString()} tris · ${renderer.info.render.calls} calls`;
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0; for (const td of tileData.values()) { if (td.activeScale === 0) s0++; else if (td.activeScale === 1) s1++; else if (td.activeScale === 2) s2++; else if (td.activeScale === 3) s3++; }
      $('msg').textContent = `스케일 밉체인: 타일 ${tileData.size} (S0 ${s0} · S1 ${s1} · S2 ${s2} · S3 ${s3}) · 로딩 ${running} · 랜드마크 ${landmarks.length} · 거리 ${(camDist | 0).toLocaleString()}m`;
    }
    if (now - lastLog > 700) { lastLog = now; pollLog(); }
  });
  window.__v = { tileData, dir, leaves, header, stats, camera, controls, blockCache, table, landmarks, schedule, tilePx, desiredScaleFor, INIT };
})().catch(err => { console.error(err); $('msg').textContent = '오류: ' + err.message; });
