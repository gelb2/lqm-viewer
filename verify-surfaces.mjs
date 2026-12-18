import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Exercise the real loader on each embedded overview and streamed terrain part.
const data = readFileSync(new URL('./seoul.lqm', import.meta.url));
globalThis.fetch = async (_, { headers }) => {
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
  assert.ok(+a <= +b && +b < data.length);
  return new Response(data.subarray(+a, +b+1), {status:206,
    headers:{'Content-Range':'bytes '+a+'-'+b+'/'+data.length}});
};
const {loadPackInfo,loadOverview,makeBlockReader,decodeTerrain} = await import('./pack.js');
const info = await loadPackInfo();
const reader = makeBlockReader(info.header,info.table);
const tiles = await loadOverview(info);
assert.equal(tiles.length,info.leaves.length);
let decks = 0, litCells = 0, forestCells = 0;
for (const {entry,parts,meshes} of tiles) {
  const covers = meshes.filter(m=>m.kind===6);
  assert.equal(covers.length,1,entry.key);
  assert.equal(covers[0].bytes.length,2*128*128);
  for (const cell of covers[0].bytes.subarray(0,128*128)) {
    if (cell & 15) litCells++;
    if (cell >> 4) forestCells++;
  }
  const part = parts.find(p=>p.kind===0);
  const raw = await reader.fetchPartBytes(entry,part);
  const full = decodeTerrain(entry,raw);
  const far = decodeTerrain(entry,meshes.find(p=>p.kind===0).bytes);
  assert.equal(full.size,1024);
  assert.equal(far.size,128);
  if(entry.tx===-12 && entry.tz===0) {
    for(const {size,plan} of [full,far]) {
      const at = (x,z) => 2*(Math.floor((189.061+x)*size/960)+size*Math.floor((801.416+z)*size/960));
      for(const [x,z] of [[0,0],[-7,0],[15,6]]) {
        assert.deepEqual([...plan.slice(at(x,z),at(x,z)+2)],[255,96], 'pavilion underpaint '+size);
      }
      assert.notEqual(plan[at(38,4)+1],96,'outside the plaza');
    }
  }
  for (let z=0;z<21;z++) for(let x=0;x<21;x++)
    assert.equal(full.vdata[(z*4*81+x*4)*6+1],far.vdata[(z*21+x)*6+1]);
  const ground = parts.find(p=>p.kind===5);
  if (ground) {
    const bytes = await reader.fetchPartBytes(entry,ground);
    for(let k=0;k<ground.count;k++){
      const mat=bytes[ground.count*8+4*k+3];
      if(mat===3) decks++;
      // Pedestrian decks and bridge markings also use materials 4 and 5.
      const red = bytes[ground.count*8+4*k];
      assert.ok(mat!==1 && !(mat===4 && red===143),entry.key+' has a raised park or plaza');
    }
  }
}
assert.ok(decks>0);
assert.ok(litCells>0 && forestCells>0);
console.log({litCells,forestCells});
console.log(tiles.length+' surface pairs checked, '+decks+' asphalt vertices retained');

// S2 and overview boxes store twelve 16-byte vertices per building.
// Check the complete vertex payload, allowing one quantization step at thresholds.
let retained = 0, biggest = 0;
for (const {entry,parts,meshes} of tiles) {
  const far = new Set();
  const key = (bytes,i) => Buffer.from(bytes.subarray(i,i+192)).toString('base64');
  for (const m of meshes.filter(m => m.kind === 1)) {
    for (let i=0; i<m.count*16; i+=192) far.add(key(m.bytes,i));
  }
  let added = 0;
  for (const p of parts.filter(p => p.kind === 1 && p.scale === 2)) {
    const bytes = await reader.fetchPartBytes(entry,p);
    const dv = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for (let i=0; i<p.count*16; i+=192) {
      const span = (a,b) => dv.getUint16(i+b,true)-dv.getUint16(i+a,true);
      const h = span(2,66)*1024/65535;
      const area = span(0,16)*span(4,36)*(entry.qRange/65535)**2;
      if (h>=24.02 || (h>=15.02 && area>=302) || area>=703) {
        assert.ok(far.has(key(bytes,i)),entry.key);
        retained++;
        if(h<39.98 && area<698) added++;
      }
    }
  }
  if (added>biggest) { biggest=added; console.log(entry.key,added,entry.centerX,entry.centerZ); }
}
console.log(retained,'skyline boxes matched');
