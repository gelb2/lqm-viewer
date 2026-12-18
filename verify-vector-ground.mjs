import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {VectorGround} from './vector-ground.js';

// Run after uv run vector_ground.py. Check the wire format and the rendered
// subdivision, including edges shared across different material attributes.
for (const tx of [-12,-13]) {
  const path = new URL(`./.lqm-cache/vector/${tx}_-1.bin.gz`,import.meta.url);
  const bytes = Uint8Array.from(gunzipSync(readFileSync(path)));
  const data = new VectorGround(bytes.buffer,{tx,tz:-1});
  const grid = new Float32Array(81*81*6);
  for (let i=0;i<81*81;i++) grid[i*6+1]=(i%81)*3+Math.floor(i/81);
  const {vdata:v,idx} = data.drape(grid);
  const edges = new Map();
  let area = 0;
  for (let i=0;i<idx.length;i+=3) {
    const tri = [idx[i]*7,idx[i+1]*7,idx[i+2]*7];
    for (let k=0;k<3;k++) {
      const a=tri[k], b=tri[(k+1)%3];
      const x=v[a], z=v[a+2], u=v[b], w=v[b+2];
      assert.equal(v[a+6],v[b+6]);
      assert.ok(Math.abs(v[a+1]-(3*x+z)/12)<0.0001);
      area += x*w-z*u;
      if ((x===u && (x===0 || x===960)) || (z===w && (z===0 || z===960))) continue;
      const p=x*4194304+z*64, q=u*4194304+w*64;
      if (!edges.delete(q+':'+p)) {
        assert.ok(!edges.has(p+':'+q));
        edges.set(p+':'+q,true);
      }
    }
  }
  assert.equal(area,-2*960*960);
  assert.equal(edges.size,0,'unpaired edges');
  console.log(tx,idx.length/3,'triangles, no cracks');
}
