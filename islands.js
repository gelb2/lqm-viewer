export async function loadIslands(renderer) {
  const url = typeof ISLAND_ASSET === 'undefined' ? '/islands.bin' : ISLAND_ASSET;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Island mesh HTTP ' + res.status);
  const raw = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const view = new DataView(raw);
  if (view.getUint32(0,true) !== 0x334c5349) throw new Error('Invalid island data');
  const batches = [];
  for (let off=4; off<raw.byteLength;) {
    const originX = view.getInt32(off,true)-480, originZ = view.getInt32(off+4,true)-480;
    const count = view.getUint32(off+8,true), indexCount = view.getUint32(off+12,true), treeCount = view.getUint32(off+16,true);
    const glowCount = view.getUint32(off+20,true), glowIndex = view.getUint32(off+24,true);
    const entry = {originX,originZ,centerX:originX+480,centerZ:originZ+480,tileMeters:960,qRange:1280};
    off += 28;
    const bytes = new Uint8Array(raw,off,count*12+indexCount*2);
    const ground = renderer.buildColored(entry,bytes,{count,indexCount});
    off += bytes.length + 3 & ~3;
    const trees = treeCount ? renderer.buildTrees({entry},new Uint8Array(raw,off,treeCount*8)) : null;
    off += treeCount*8;
    const light = new Uint8Array(raw,off,glowCount*12+glowIndex*2);
    const glow = glowIndex ? renderer.buildColored(entry,light,{count:glowCount,indexCount:glowIndex}) : null;
    off += light.length + 3 & ~3;
    batches.push({entry,ground,trees,glow,baseUbo:renderer.makeUbo(entry,1),visuals:new Map()});
  }
  return batches;
}
