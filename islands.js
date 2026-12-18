export async function loadIslands(renderer) {
  const url = typeof ISLAND_ASSET === 'undefined' ? '/islands.bin' : ISLAND_ASSET;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Island mesh HTTP ' + res.status);
  const raw = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const view = new DataView(raw);
  if (view.getUint32(0,true) !== 0x314c5349) throw new Error('Invalid island data');
  const batches = [];
  for (let off=4; off<raw.byteLength;) {
    const originX = view.getInt32(off,true)-480, originZ = view.getInt32(off+4,true)-480;
    const count = view.getUint32(off+8,true), indexCount = view.getUint32(off+12,true);
    const entry = {originX,originZ,tileMeters:960,qRange:1280};
    off += 16;
    const bytes = new Uint8Array(raw,off,count*12+indexCount*2);
    const ground = renderer.buildColored(entry,bytes,{count,indexCount});
    batches.push({entry,ground,baseUbo:renderer.makeUbo(entry,1),visuals:new Map()});
    off += bytes.length;
  }
  return batches;
}
