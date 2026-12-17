import { MARGIN } from './pack.js';

// Compact 16-byte district records live after the LQB3 water indices.
// Expand once into spatial batches shared by WebGPU and WebGL2.
export function buildSkyline(bytes, renderer, area) {
  if (bytes.length < 8 || new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true) !== 0x31594b53) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset + 8, bytes.length - 8);
  if (view.byteLength % 16) throw new Error('Incomplete skyline');
  const groups = new Map();
  const span = 3840;
  for (let offset = 0; offset < view.byteLength; offset += 16) {
    const x = view.getInt32(offset, true), z = view.getInt32(offset + 4, true);
    if (area.hidden(x, z)) continue;
    const originX = Math.floor(x / span) * span, originZ = Math.floor(z / span) * span;
    const key = originX + ',' + originZ;
    if (!groups.has(key)) groups.set(key, { originX, originZ, offsets: [] });
    groups.get(key).offsets.push(offset);
  }
  const batches = [];
  for (const { originX, originZ, offsets } of groups.values()) {
    const entry = { originX, originZ, tileMeters: span, qRange: span + 2 * MARGIN };
    const baseUbo = renderer.makeUbo(entry, 1);
    for (let i = 0; i < offsets.length; i += 5000) {
      const rows = offsets.slice(i, i + 5000);
      const ground = makeMesh(renderer, entry, view, rows);
      batches.push({ entry, ground, baseUbo, visuals: new Map() });
    }
  }
  return batches;
}

const walls = [[150,148,142], [100,125,140], [134,136,134], [147,133,122]];
const roofs = [[147,147,140], [128,138,140], [113,133,148], [127,127,113]];
const faces = [0,1,5,0,5,4, 1,2,6,1,6,5, 2,3,7,2,7,6, 3,0,4,3,4,7, 8,9,10,8,10,11];
function makeMesh(renderer, entry, view, rows) {
  const count = rows.length * 12, indexCount = rows.length * faces.length;
  const bytes = new Uint8Array(count * 12 + indexCount * 2);
  const pos = new Uint16Array(bytes.buffer, 0, count * 4);
  const indices = new Uint16Array(bytes.buffer, count * 12);
  const scale = 65535 / entry.qRange;
  rows.forEach((offset, i) => {
    const x = view.getInt32(offset, true) - entry.originX + MARGIN;
    const z = view.getInt32(offset + 4, true) - entry.originZ + MARGIN;
    const base = view.getUint16(offset + 8, true), top = view.getUint16(offset + 10, true);
    const angle = view.getUint8(offset + 14) * Math.PI / 128;
    const cs = Math.cos(angle), sn = Math.sin(angle);
    const style = view.getUint8(offset + 15), family = style >> 5;
    for (let j = 0; j < 12; j++) {
      const k = (i * 12 + j) * 4;
      const u = view.getUint8(offset + 12) * ((j % 4 === 1 || j % 4 === 2) ? .5 : -.5);
      const v = view.getUint8(offset + 13) * ((j % 4 < 2) ? -.5 : .5);
      pos[k] = Math.round((x + cs*u - sn*v) * scale);
      pos[k+1] = Math.round((j < 4 ? base : top) * 65535 / 10240);
      pos[k+2] = Math.round((z + sn*u + cs*v) * scale);
      const color = j < 8 ? walls[family] : roofs[family];
      // Darker lower floors approximate ambient occlusion between neighbouring blocks.
      const exposure = j < 4 ? 0.66 : 1;
      for (let c = 0; c < 3; c++) {
        bytes[count*8+k+c] = Math.round((color[c] + (style & 31) - 16) * exposure);
      }
      bytes[count*8+k+3] = j < 8 ? 8 : 0;
    }
    for (let j = 0; j < faces.length; j++) indices[i*faces.length+j] = i*12 + faces[j];
  });
  return renderer.buildColored(entry, bytes, { count, indexCount });
}

// Reject only batches entirely beyond a frustum plane, even at grazing angles.
export function skylineVisible(entry, vp) {
  const x = entry.originX + entry.tileMeters / 2, z = entry.originZ + entry.tileMeters / 2;
  const radius = entry.tileMeters / 2 + 50;
  for (let i = 0; i < 3; i++) {
    for (const sign of [-1, 1]) {
      const a = vp[3] + sign*vp[i], b = vp[7] + sign*vp[i+4], c = vp[11] + sign*vp[i+8];
      const d = vp[15] + sign*vp[i+12];
      if (a*x + c*z + d + Math.max(0,b*1024) + radius*(Math.abs(a)+Math.abs(c)) < 0) return false;
    }
  }
  return true;
}
