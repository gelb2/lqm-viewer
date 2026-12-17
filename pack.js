// LQM pack access: HTTP Range block loader, header/dir/table, part decoding (CPU).
import { v3 } from './math.js';

export const PACK = '/seoul.lqm';
export const BLK = 65536, YMAX = 1024, TILE = 960, MARGIN = 160;

let statsListener = null;
export function setStatsListener(fn) { statsListener = fn; }
const origFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, init) => {
  const res = await origFetch(url, init);
  if (String(url) === PACK && res.status === 206) {
    const cr = res.headers.get('Content-Range');
    if (cr) {
      const [a, b] = cr.replace(/^bytes /, '').split('/')[0].split('-').map(Number);
      statsListener?.(b - a + 1);
    }
  }
  return res;
};
export const fetchRaw = origFetch;

export async function loadPackInfo() {
  const hb = new Uint8Array(await (await fetch(PACK, { headers: { Range: 'bytes=0-4095' } })).arrayBuffer());
  const dv = new DataView(hb.buffer);
  if (new TextDecoder().decode(hb.subarray(0, 4)) !== 'LQM1') throw new Error('LQM 팩이 아닙니다');
  const header = {
    entryCount: dv.getUint32(20, true), dirOff: dv.getUint32(24, true), dirBytes: dv.getUint32(28, true),
    tableOff: dv.getUint32(32, true), tableBytes: dv.getUint32(36, true),
    dataStart: Number(dv.getBigUint64(40, true)), fileBytes: Number(dv.getBigUint64(48, true)),
    atlas: { off: Number(dv.getBigUint64(64, true)), stored: Number(dv.getBigUint64(72, true)), raw: Number(dv.getBigUint64(80, true)), codec: dv.getUint8(88) },
  };
  const meta = new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${header.dirOff}-${header.tableOff + header.tableBytes - 1}` } })).arrayBuffer());
  const mdv = new DataView(meta.buffer);
  const count = mdv.getUint32(0, true);
  const dir = new Map(), leaves = [];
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
  const table = [];
  const tBase = header.tableOff - header.dirOff, nTables = Math.floor(header.tableBytes / 12);
  for (let i = 0; i < nTables; i++) {
    const p = tBase + i * 12;
    table.push({ rawLen: mdv.getUint32(p, true), storedLen: mdv.getUint32(p + 4, true), codec: mdv.getUint8(p + 8) });
  }
  return { header, dir, leaves, table };
}

// Facade texture atlas: two RGBA8 sRGB texture arrays (walls + roofs) with full mip chains.
export async function loadAtlas(header) {
  const a = header.atlas;
  const buf = new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${a.off}-${a.off + a.stored - 1}` } })).arrayBuffer());
  const raw = a.codec === 1 ? new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()) : buf;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (new TextDecoder().decode(raw.subarray(0, 4)) !== 'LQA1') throw new Error('아틀라스 형식 오류');
  const wallSize = dv.getUint32(4, true), wallLayers = dv.getUint32(8, true), roofSize = dv.getUint32(12, true), roofLayers = dv.getUint32(16, true);
  const wallLevels = dv.getUint32(20, true), roofLevels = dv.getUint32(24, true);
  const horW = dv.getUint32(28, true), horH = dv.getUint32(32, true), horLevels = dv.getUint32(36, true);
  const elMin = dv.getFloat32(44, true), elMax = dv.getFloat32(48, true);
  let off = 60;
  const walls = [], roofs = [];
  for (let lv = 0; lv < wallLevels; lv++) {
    const w = wallSize >> lv, row = [];
    for (let l = 0; l < wallLayers; l++) { row.push(raw.subarray(off, off + w * w * 4)); off += w * w * 4; }
    walls.push(row);
  }
  for (let lv = 0; lv < roofLevels; lv++) {
    const w = roofSize >> lv, row = [];
    for (let l = 0; l < roofLayers; l++) { row.push(raw.subarray(off, off + w * w * 4)); off += w * w * 4; }
    roofs.push(row);
  }
  let horizon = null;
  if (horLevels > 0) {
    const mips = [];
    for (let lv = 0; lv < horLevels; lv++) {
      const w = Math.max(1, horW >> lv), h = Math.max(1, horH >> lv);
      mips.push(raw.subarray(off, off + w * h * 4)); off += w * h * 4;
    }
    horizon = { w: horW, h: horH, levels: horLevels, elMin, elMax, mips };
  }
  return { wallSize, wallLayers, roofSize, roofLayers, wallLevels, roofLevels, walls, roofs, horizon };
}

export function makeBlockReader(header, table) {
  const blockCache = new Map();
  async function getBlock(i) {
    if (blockCache.has(i)) return blockCache.get(i);
    const m = table[i], off = header.dataStart + i * BLK;
    const buf = new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${off}-${off + m.storedLen - 1}` } })).arrayBuffer());
    let out = buf;
    if (m.codec === 1) {
      const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
      out = new Uint8Array(await new Response(stream).arrayBuffer());
    }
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
    const abs = e.firstBlock * BLK + part.byteOffset;
    const b0 = Math.floor(abs / BLK), b1 = Math.floor((abs + part.byteLength - 1) / BLK);
    const need = [];
    for (let b = b0; b <= b1; b++) if (!blockCache.has(b)) need.push(getBlock(b));
    if (need.length) await Promise.all(need);
    return getBytes(abs, part.byteLength);
  }
  return { blockCache, getBlock, getBytes, fetchPartBytes };
}

export function parseParts(block) {
  const dv = new DataView(block.buffer, block.byteOffset);
  const pc = dv.getUint16(6, true), parts = [];
  for (let i = 0; i < pc; i++) {
    const p = 32 + i * 20;
    parts.push({ kind: dv.getUint8(p), pal: dv.getUint8(p + 1), scale: dv.getUint16(p + 2, true), count: dv.getUint32(p + 4, true), indexCount: dv.getUint32(p + 8, true), byteOffset: dv.getUint32(p + 12, true), byteLength: dv.getUint32(p + 16, true) });
  }
  return parts;
}

// ---- CPU decoders (shared by both GPU backends) ----
export function decodeTerrain(e, bytes) {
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
/** Tree or point instances: x, y, z (world metres) and w = byte6 * 256 + byte7 (see make_lqm.py), plus the kind of
 * each (tree shape, or furniture kind), which the bake has sorted into contiguous runs. */
export function decodeInstances(td, bytes, isTree) {
  const n = Math.floor(bytes.byteLength / 8), base = bytes.byteOffset;
  const x = new Uint16Array(bytes.buffer, base, n), z = new Uint16Array(bytes.buffer, base + n * 2, n), y = new Uint16Array(bytes.buffer, base + n * 4, n);
  const b6 = bytes.subarray(n * 6, n * 7), b7 = bytes.subarray(n * 7, n * 8);
  const out = new Float32Array(n * 4), kinds = new Uint8Array(n), e = td.entry, R = e.qRange, lift = isTree ? 0.4 : 0.75;
  for (let i = 0; i < n; i++) {
    out[i * 4] = e.originX - MARGIN + (x[i] / 65535) * R; out[i * 4 + 1] = (y[i] / 65535) * YMAX + lift;
    out[i * 4 + 2] = e.originZ - MARGIN + (z[i] / 65535) * R; out[i * 4 + 3] = b6[i] * 256 + b7[i];
    kinds[i] = isTree ? b6[i] >> 4 : b6[i];
  }
  return { inst: out, kinds };
}
export function staticCone() {
  const sides = 5, rad = 1.8, hgt = 5.6, out = [];
  for (let i = 0; i < sides; i++) {
    const a0 = 2 * Math.PI * i / sides, a1 = 2 * Math.PI * (i + 1) / sides;
    const p0 = [rad * Math.sin(a0), 0, rad * Math.cos(a0)], p1 = [rad * Math.sin(a1), 0, rad * Math.cos(a1)], ap = [0, hgt, 0];
    const n = v3.norm([Math.sin((a0 + a1) / 2), 0.45, Math.cos((a0 + a1) / 2)]);
    for (const p of [ap, p1, p0]) out.push(p[0], p[1], p[2], n[0], n[1], n[2]);
  }
  return new Float32Array(out);
}
export function staticOcta() {
  const op = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const of = [[0, 2, 4], [4, 2, 1], [1, 2, 5], [5, 2, 0], [0, 4, 3], [4, 1, 3], [1, 5, 3], [5, 0, 3]];
  const out = [];
  for (const f of of) for (const i of f) { const p = op[i]; out.push(p[0], p[1] + 2.0, p[2], 0, 1, 0); }
  return new Float32Array(out);
}
