// LQM pack access: HTTP Range block loader, header/dir/table, part decoding (CPU).
import { v3 } from './math.js';
import { MAP_URLS } from './mapfiles.js';

export const PACK = MAP_URLS.pack;
export const BLK = 65536, YMAX = 1024, TILE = 960, MARGIN = 160;

export const fetchRaw = globalThis.fetch.bind(globalThis);
// Cloudflare's R2 custom domain serializes concurrent Range requests that share one URL (a per-URL cache lock).
// A deterministic range tag gives every byte range its own cache key while staying reusable across reloads.
export function rangeUrl(url, range) {
  const m = /^bytes=(\d+)-(\d+)$/.exec(range || '');
  return m ? `${url}${url.includes('?') ? '&' : '?'}r=${m[1]}-${m[2]}` : url;
}
async function fetch(url, init) {
  const rangeHeader = init?.headers?.Range;
  const res = await fetchRaw(rangeUrl(url, rangeHeader), init);
  const range = res.headers.get('Content-Range')?.split('/')[0];
  if (res.status !== 206 || range !== rangeHeader?.replace('=', ' ')) {
    await res.body?.cancel();
    throw new Error('Invalid map Range response: ' + res.status);
  }
  return res;
}

export async function loadPackInfo() {
  const hb = new Uint8Array(await (await fetch(PACK, { headers: { Range: 'bytes=0-98303' } })).arrayBuffer());
  const dv = new DataView(hb.buffer);
  if (new TextDecoder().decode(hb.subarray(0, 4)) !== 'LQM1') throw new Error('LQM 팩이 아닙니다');
  const header = {
    entryCount: dv.getUint32(20, true), dirOff: dv.getUint32(24, true), dirBytes: dv.getUint32(28, true),
    tableOff: dv.getUint32(32, true), tableBytes: dv.getUint32(36, true),
    dataStart: Number(dv.getBigUint64(40, true)), fileBytes: Number(dv.getBigUint64(48, true)),
    overviewOffset: Number(dv.getBigUint64(96, true)), overviewSize: Number(dv.getBigUint64(104, true)),
    atlas: { off: Number(dv.getBigUint64(64, true)), stored: Number(dv.getBigUint64(72, true)), raw: Number(dv.getBigUint64(80, true)), codec: dv.getUint8(88) },
  };
  const end = header.tableOff + header.tableBytes;
  const meta = end <= hb.length ? hb.slice(header.dirOff, end) : new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${header.dirOff}-${header.tableOff + header.tableBytes - 1}` } })).arrayBuffer());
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
      baseBlocks: mdv.getUint32(p + 22, true),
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
// One contiguous gzip member for the entire city. Older packs leave the header fields zero.
export async function loadOverview({ header, leaves }) {
  const { overviewOffset: start, overviewSize: size } = header;
  if (!size) return null;
  const response = await fetch(PACK, { headers: { Range: `bytes=${start}-${start + size - 1}` } });
  if (response.status !== 206) throw new Error('Overview Range unavailable');
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const view = new DataView(raw.buffer);
  let cursor = 0;
  function read() {
    const value = view.getUint32(cursor, true);
    cursor += 4;
    return value;
  }
  const tiles = leaves.map(entry => {
    const directorySize = read(), count = read();
    const parts = parseParts(raw.subarray(cursor, cursor + directorySize));
    cursor += directorySize;
    const meshes = [];
    for (let i = 0; i < count; i++) {
      const kind = read(), vertices = read(), indexCount = read(), length = read();
      meshes.push({ kind, count: vertices, indexCount, bytes: raw.subarray(cursor, cursor + length) });
      cursor += Math.ceil(length / 4) * 4;
    }
    return { entry, parts, meshes };
  });
  if (cursor !== raw.length) throw new Error('Invalid overview length');
  return tiles;
}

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
  // blocks are stored back-to-back: block i starts at dataStart + prefix sum of storedLen
  const offsets = new Float64Array(table.length + 1);
  for (let i = 0; i < table.length; i++) offsets[i + 1] = offsets[i] + table[i].storedLen;
  const blockOff = i => header.dataStart + offsets[i];
  const CACHE_MAX = 1200;
  async function inflate(buf, codec) {
    if (codec !== 1) return buf;
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  // Load blocks [b0..b1]: each contiguous run of missing blocks is one HTTP Range request.
  async function loadBlocks(b0, b1) {
    let b = b0;
    while (b <= b1) {
      if (blockCache.has(b)) { b++; continue; }
      let end = b;
      while (end + 1 <= b1 && !blockCache.has(end + 1)) end++;
      const startOff = blockOff(b), endOff = blockOff(end + 1) - 1;
      const raw = new Uint8Array(await (await fetch(PACK, { headers: { Range: `bytes=${startOff}-${endOff}` } })).arrayBuffer());
      const parts = []; let pos = 0;
      for (let k = b; k <= end; k++) {
        const m = table[k];
        parts.push({ k, data: raw.subarray(pos, pos + m.storedLen), codec: m.codec });
        pos += m.storedLen;
      }
      const outs = await Promise.all(parts.map(async p => ({ k: p.k, out: await inflate(p.data, p.codec) })));
      for (const o of outs) {
        blockCache.set(o.k, o.out);
        if (blockCache.size > CACHE_MAX) blockCache.delete(blockCache.keys().next().value);
      }
      b = end + 1;
    }
  }
  async function getBlock(i) {
    if (!blockCache.has(i)) await loadBlocks(i, i);
    return blockCache.get(i);
  }
  // Fetch relative payload blocks [firstRel .. firstRel+count-1] of tile e in one request (if contiguous and missing).
  async function fetchBlocks(e, firstRel, count) {
    if (count <= 0) return;
    await loadBlocks(e.firstBlock + firstRel, e.firstBlock + firstRel + count - 1);
  }
  function slicePart(e, part) {
    const out = new Uint8Array(part.byteLength);
    const b0 = Math.floor(part.byteOffset / BLK);
    let k = b0, off = part.byteOffset - b0 * BLK, done = 0;
    while (done < part.byteLength) {
      const blk = blockCache.get(e.firstBlock + k);
      const take = Math.min(part.byteLength - done, blk.length - off);
      out.set(blk.subarray(off, off + take), done); done += take; k++; off = 0;
    }
    return out;
  }
  async function fetchPartBytes(e, part) {
    const b0 = Math.floor(part.byteOffset / BLK), b1 = Math.floor((part.byteOffset + part.byteLength - 1) / BLK);
    await loadBlocks(e.firstBlock + b0, e.firstBlock + b1);
    return slicePart(e, part);
  }
  // Fetch many parts of one tile; missing blocks from all parts are merged into contiguous Range runs.
  async function fetchParts(e, parts) {
    const missing = new Set();
    for (const p of parts) {
      if (!p) continue;
      const b0 = e.firstBlock + Math.floor(p.byteOffset / BLK);
      const b1 = e.firstBlock + Math.floor((p.byteOffset + p.byteLength - 1) / BLK);
      for (let k = b0; k <= b1; k++) if (!blockCache.has(k)) missing.add(k);
    }
    const need = [...missing].sort((a, b) => a - b), runs = [];
    for (let i = 0; i < need.length;) {
      let j = i;
      while (j + 1 < need.length && need[j + 1] === need[j] + 1) j++;
      runs.push([need[i], need[j]]);
      i = j + 1;
    }
    await Promise.all(runs.map(([a, b]) => loadBlocks(a, b)));
    return parts.map(p => p ? slicePart(e, p) : null);
  }
  return { blockCache, getBlock, loadBlocks, fetchBlocks, fetchPartBytes, fetchParts };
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
// a vertex of the ground: place, normal, and the paint of a close view (roads.js) or none
export const GROUND_FLOATS = 7, NO_PAINT = 1;
function terrainGrid(tileM, hs, cols, rows) {
  const spacing = tileM / (cols - 1);
  const vdata = new Float32Array(cols * rows * GROUND_FLOATS);
  for (let iz = 0; iz < rows; iz++) for (let ix = 0; ix < cols; ix++) {
    const k = iz * cols + ix, h = hs[k] / 10;
    const hx0 = hs[iz * cols + Math.max(0, ix - 1)] / 10, hx1 = hs[iz * cols + Math.min(cols - 1, ix + 1)] / 10;
    const hz0 = hs[Math.max(0, iz - 1) * cols + ix] / 10, hz1 = hs[Math.min(rows - 1, iz + 1) * cols + ix] / 10;
    const n = v3.norm([(hx0 - hx1) / (2 * spacing), 1, (hz0 - hz1) / (2 * spacing)]);
    const o = k * GROUND_FLOATS;
    vdata[o] = ix * spacing; vdata[o + 1] = h; vdata[o + 2] = iz * spacing;
    vdata[o + 3] = n[0]; vdata[o + 4] = n[1]; vdata[o + 5] = n[2]; vdata[o + 6] = NO_PAINT;
  }
  return vdata;
}
export function decodeTerrain(e, bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const cols = dv.getUint32(0, true), rows = dv.getUint32(4, true);
  const hs = new Uint16Array(bytes.buffer, bytes.byteOffset + 8, cols * rows);
  const vdata = terrainGrid(e.tileMeters, hs, cols, rows);
  const idx = new Uint16Array((cols - 1) * (rows - 1) * 6); let o = 0;
  for (let iz = 0; iz < rows - 1; iz++) for (let ix = 0; ix < cols - 1; ix++) {
    const a = iz * cols + ix, b = a + 1, c = a + cols, d = c + 1;
    idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d;
  }
  const own = hs.slice(), more = { vdata, idx, grid: () => terrainGrid(e.tileMeters, own, cols, rows), top: hs.reduce((a, b) => Math.max(a, b), 0) / 10 };
  // Optional plan after the elevation grid. RG = coverage and premultiplied material value.
  const off = 8 + hs.byteLength;
  if (off === bytes.length) return { ...more, size: 1, plan: new Uint8Array(2) };
  const size = dv.getUint32(off, true), runs = dv.getUint32(off + 4, true);
  if (![128,1024].includes(size) || off + 8 + runs*3 !== bytes.length) throw Error('Invalid terrain plan');
  const plan = new Uint16Array(size*size);
  let cursor = 0;
  for (let j = 0; j < runs; j++) {
    const value = bytes[off + 8 + runs*2 + j];
    const next = cursor + dv.getUint16(off + 8 + j*2, true);
    if (value) {
      const coverage = (value >> 6) + 1;
      const shade = (value & 63) - 1;
      plan.fill(Math.min(255, coverage*64) | ((shade*coverage) << 8), cursor, next);
    }
    cursor = next;
  }
  if (cursor !== plan.length) throw Error('Incomplete terrain plan');
  return { ...more, size, plan: new Uint8Array(plan.buffer) };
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
