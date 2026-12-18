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
const {loadPackInfo,loadOverview,makeBlockReader,decodeTerrain,GROUND_FLOATS} = await import('./pack.js');
const {decodeRoads} = await import('./roads.js');
const info = await loadPackInfo();
const reader = makeBlockReader(info.header,info.table);
const tiles = await loadOverview(info);
assert.equal(tiles.length,info.leaves.length);
let strokes = 0, streets = 0, decks = 0, litCells = 0, forestCells = 0;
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
    assert.equal(full.vdata[(z*4*81+x*4)*GROUND_FLOATS+1],far.vdata[(z*21+x)*GROUND_FLOATS+1]);
  // the close view's ground: the whole tile once, no cracks, every corner on the terrain grid
  {
    const part = parts.find(p=>p.kind===7), letters = new Set();
    const road = decodeRoads(await reader.fetchPartBytes(entry,part),full.vdata,c=>letters.add(c).size-1);
    const v = road.ground, at = i => [v[i*GROUND_FLOATS],v[i*GROUND_FLOATS+2]], open = new Set();
    let area = 0;
    for (let i=0;i<road.index.length;i+=3) {
      const t = [...road.index.subarray(i,i+3)].map(at);
      for (let k=0;k<3;k++) {
        const [x,z] = t[k], [u,w] = t[(k+1)%3];
        area += x*w-z*u;
        if ((x===u && x%960===0) || (z===w && z%960===0)) continue;
        const p = x*4194304+z*64, q = u*4194304+w*64;
        if (!open.delete(q+':'+p)) open.add(p+':'+q);
      }
    }
    assert.equal(area,-2*960*960,entry.key); assert.equal(open.size,0,entry.key+' has cracks');
    for (let i=0;i<v.length;i+=GROUND_FLOATS) if (v[i]%12===0 && v[i+2]%12===0)
      assert.ok(Math.abs(v[i+1]-full.vdata[(v[i+2]/12*81+v[i]/12)*GROUND_FLOATS+1])<1e-3);
    assert.ok(road.strokes.every(Number.isFinite));
    strokes += road.count; streets++;
  }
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
console.log({litCells,forestCells,streets,strokes});
console.log(tiles.length+' surface pairs checked, '+decks+' asphalt vertices retained');

// A far building keeps one outline at every scale: each vertex of the streamed S2 whose building is drawn to the
// horizon (last level 3, in its word) is in the overview too, and the overview holds no others.
let retained = 0;
for (const {entry,parts,meshes} of tiles) {
  const keys = (bytes,count,out) => {
    const dv = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    for (let i=0; i<count*16; i+=16) if ((dv.getUint16(i+14,true)>>8 & 3) === 3) out.push(Buffer.from(bytes.subarray(i,i+16)).toString('base64'));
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
// Hannam north: the riverside road is below the deck, never a ramp onto it.
{
  const {entry,parts,meshes}=tiles.find(t=>t.entry.tx===-10 && t.entry.tz===3);
  const part=parts.find(p=>p.kind===5);
  const full={...part,bytes:await reader.fetchPartBytes(entry,part)};
  for(const m of [full,...meshes.filter(m=>m.kind===5)]) {
    const dv=new DataView(m.bytes.buffer,m.bytes.byteOffset,m.bytes.length);
    const heights=[];
    for(let i=0;i<m.count;i++) {
      if(dv.getUint8(m.count*8+i*4+3)!==10) continue;
      const x=entry.centerX-640+dv.getUint16(i*8,true)*1280/65535;
      const z=entry.centerZ-640+dv.getUint16(i*8+4,true)*1280/65535;
      if(Math.abs(x+9310)<55 && Math.abs(z-3240)<35)
        heights.push(dv.getUint16(i*8+2,true)*1024/65535);
    }
    assert.ok(heights.length>5 && heights.every(h=>Math.abs(h-24.29)<.02),'Hannam deck over riverside road');
  }
}
