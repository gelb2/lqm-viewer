// Pilot data is a planar subdivision, not a second surface over the terrain.
// All triangles share the original height planes, including at tile edges.
export function attachVectorGround(base, entry, bytes, renderer, invalidate) {
  if (entry.level !== 0 || entry.tz !== -1 || ![-12,-13].includes(entry.tx) ||
      new URLSearchParams(location.search).get('vectorGround') !== '1') return base;
  // The regular terrain remains drawable during download and on any error.
  const source = bytes.slice();
  const heights = new Uint16Array(source.buffer,source.byteOffset+8,81*81);
  let maxY = 0;
  for (const h of heights) maxY = Math.max(maxY,h/10);
  const release = base.destroy;
  let pending = false, detail = null, disposed = false;
  base.destroy = () => {
    disposed = true;
    detail?.destroy();
    release();
  };
  base.forEye = eye => {
    const dx = Math.max(0,Math.abs(eye[0]-entry.centerX)-480);
    const dz = Math.max(0,Math.abs(eye[2]-entry.centerZ)-480);
    const distance = Math.hypot(dx,dz,Math.max(0,eye[1]-maxY));
    if (distance > 520) return base;
    if (!pending) {
      pending = true;
      loadVectorGround(entry).then(vector => {
        if (disposed) return;
        detail = renderer.buildTerrain(entry,source,vector,base.surface);
        invalidate();
      }).catch(err => console.warn('Vector ground unavailable',err));
    }
    return distance <= 420 && detail ? detail : base;
  };
  return base;
}

async function loadVectorGround(entry) {
  const response = await fetch(`/.lqm-cache/vector/${entry.tx}_${entry.tz}.bin.gz`);
  if (!response.ok) throw Error('Bake pilot tiles with uv run vector_ground.py');
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
  return new VectorGround(await new Response(stream).arrayBuffer(), entry);
}

export class VectorGround {
  constructor(buffer, entry) {
    const view = new DataView(buffer);
    const count = view.getUint32(12,true), n = view.getUint32(16,true);
    if (view.getUint32(0,true) !== 0x31524756 || view.getInt32(4,true) !== entry.tx ||
        view.getInt32(8,true) !== entry.tz || !count || !n || n%3 ||
        buffer.byteLength !== 20+5*count+4*n) throw Error('Invalid vector tile');
    this.deltas = new Uint16Array(buffer,20,count*2);
    this.paint = new Uint8Array(buffer,20+4*count,count);
    this.idx = count <= 65535 ? new Uint16Array(n) : new Uint32Array(n);
    let index = 0;
    for (let i=0; i<n; i++) {
      index += view.getInt32(20+count*5+i*4,true);
      if (index<0 || index>=count) throw Error('Invalid vector index');
      this.idx[i] = index;
    }
  }
  drape(grid) {
    if (grid.length !== 81*81*6) throw Error('Unexpected terrain grid');
    const count = this.paint.length, verts = new Float32Array(7*count);
    let x=0, z=0;
    for (let i=0; i<count; i++) {
      x = (x+this.deltas[i]) & 65535;
      z = (z+this.deltas[i+count]) & 65535;
      if (x>61440 || z>61440) throw Error('Outside terrain grid');
      const col = Math.min(79,Math.floor(x/768)), row = Math.min(79,Math.floor(z/768));
      const u = x/768-col, v = z/768-row, lower = u+v<=1;
      const a = (row*81+col)*6, b = a+6, c = a+486, corner = lower ? a : c+6;
      const wb = lower ? u : 1-v, wc = lower ? v : 1-u;
      const o = i*7;
      verts[o] = x/64; verts[o+2] = z/64;
      for (const j of [1,3,4,5]) {
        verts[o+j] = grid[corner+j]*(1-wb-wc)+grid[b+j]*wb+grid[c+j]*wc;
      }
      // Normal.w defaults to 1 for legacy float32x3 buffers.
      verts[o+6] = this.paint[i]+2;
    }
    return {vdata:verts,idx:this.idx};
  }
}
