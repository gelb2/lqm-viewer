// Loaders for the two small gzip'd atlases beside the pack: the procedural leaf-spray card (leaf_atlas.lqa) and the
// angle-dependent tree impostors (tree_atlas.lqa, built by tools/bake_tree_impostors.mjs).
export const MAP_BASE = 'https://pub-1741ff347bb14909ae64d6bc052829f3.r2.dev';
async function fetchGz(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(url + ': ' + res.status);
  const buf = new Uint8Array(await res.arrayBuffer());
  onBytes?.(buf.byteLength);
  const raw = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  return new Uint8Array(raw);
}
const ascii = (b, at, s) => String.fromCharCode(...b.subarray(at, at + s.length)) === s;

export async function loadLeafAtlas(onBytes) {
  const raw = await fetchGz(MAP_BASE + '/leaf_atlas.lqa', onBytes);
  if (!ascii(raw, 0, 'LQLE')) throw new Error('leaf_atlas.lqa: bad magic');
  const size = raw[4] | (raw[5] << 8) | (raw[6] << 16) | (raw[7] << 24);
  return { size, data: raw.subarray(8, 8 + size * size * 4) };
}

export async function loadTreeAtlas(onBytes) {
  const raw = await fetchGz(MAP_BASE + '/tree_atlas.lqa', onBytes);
  if (!ascii(raw, 0, 'LQTA')) throw new Error('tree_atlas.lqa: bad magic');
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const cfg = {
    version: dv.getUint32(4, true), tile: dv.getUint32(8, true), az: dv.getUint32(12, true),
    el: dv.getUint32(16, true), shapes: dv.getUint32(20, true), elMin: dv.getFloat32(24, true),
    elMax: dv.getFloat32(28, true), centerY: dv.getFloat32(32, true), half: dv.getFloat32(36, true),
  };
  cfg.width = cfg.tile * cfg.az * cfg.shapes;
  cfg.height = cfg.tile * cfg.el;
  cfg.data = raw.subarray(40, 40 + cfg.width * cfg.height * 4);
  return cfg;
}
