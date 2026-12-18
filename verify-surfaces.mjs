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

// A far building keeps one outline at every scale: each vertex of the streamed S2 whose building is drawn to the
// horizon (last level 3, in its word) is in the overview too, and the overview holds no others.
let retained = 0;
for (const {entry,parts,meshes} of tiles) {
  const keys = (bytes,count,out) => {
    const dv = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for (let i=0; i<count*16; i+=16) if (dv.getUint16(i+14,true)>>8 === 3) out.push(Buffer.from(bytes.subarray(i,i+16)).toString('base64'));
    return out;
  };
  const far = [], near = [];
  for (const m of meshes.filter(m => m.kind === 1)) { const n=far.length; keys(m.bytes,m.count,far); assert.equal(far.length-n,m.count,entry.key); }
  for (const p of parts.filter(p => p.kind === 1 && p.scale === 2)) keys(await reader.fetchPartBytes(entry,p),p.count,near);
  assert.deepEqual(near.sort(),far.sort(),entry.key);
  retained += far.length;
}
assert.ok(retained>0);
console.log(retained,'skyline vertices matched');
