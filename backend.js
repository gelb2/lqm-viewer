// Rendering backends: WebGPU/WGSL (primary) and WebGL2/GLSL ES 3.00 (automatic fallback).
import { v3 } from './math.js';
import { GROUND_FLOATS, MARGIN, decodeTerrain, decodeInstances } from './pack.js';
import { buildPropMeshes, instanceGroups, treeGroups, POINT_FAR, TREE_NEAR, TREE_FAR, TREE_FADE, TREE_TINTS, SIGN_COLS } from './props.js';
import { WGSL_WATER, GLSL_WATER, WGSL_WET, GLSL_WET, waveMips } from './water.js';
import { glitterLights, glitterWGSL, glitterGLFS, glitterStripGL, GLITTER_GL_VS } from './glitter.js';
import { GROUND_WGSL, GROUND_GLSL, STROKE_LAYOUT, strokeWGSL, STROKE_GL_VS, strokeGLFS } from './roads.js';
import { glowWGSL, glowGLFS, GLOW_GL_VS } from './glow.js';
import { LITE } from './pace.js';
import { WGSL_FACADE, GLSL_FACADE, wordMips } from './facade.js';
import { makePostWGPU, makePostGL, POST_ON, SKY_DIST } from './post.js';
import { WGSL_HASH, WGSL_LIGHT, GLSL_LIGHT, lightAt, packLight, clearOf, dynWGSL, LIGHT_VEC4S, START } from './shading.js';
// after dark (scaled by the clock's STREET_ON / FLOOD_ON): the light a lamp head gives off, the light the street lamps
// leave on the roads and the floodlights on the landmarks (radiance per albedo)
// night lights, each switched on its own (shading.js switchOn, lampOn): a lamp head by its instance, the floodlights
// by landmark, the light on the ground in pools (litGround)
const LAMP_HEAD = id => `(6.0 * lampOn(STREET_ON, ${id}))`, LIT_K = '0.6',
  FLOOD = o => `(vec3(1.4, 1.064, 0.672) * switchOn(FLOOD_ON, hash21(${o}.xz * 0.013)))`,
  STREET = p => `(vec3(0.45, 0.36, 0.252) * litGround(${p}.xz).x)`,
  // the sodium light on a carriageway, as the terrain shader puts it on the roads painted in its plan (the same
  // pools and noise), so a road built as a mesh, a bridge deck above all, reads at night as the road it joins
  ROAD = p => `(vec3(1.0, 0.54, 0.19) * litGround(${p}.xz).x * (0.052 + 0.22 * pow(vnoise(${p}.xz * 0.06) * 0.6 + vnoise(${p}.xz * 0.25) * 0.4, 2.0)))`;
// the light when the viewer passes none: the clock's start (?time=day|dusk|night, else the morning)
const DEFAULT_LIGHT = lightAt(START[(/[?&]time=(day|dusk|night)\b/.exec(globalThis.location?.search || '') || [0, 'dawn'])[1]]);
const PROPS = buildPropMeshes();
// Bridge night palettes (make_lqm.py BRIDGE_PALETTE): warm white, cool white, gold, blue, violet, cyan, teal-green,
// amber, (8: a rainbow drifting along the deck), red
const BRIDGE_PAL = [[1.0, 0.80, 0.58], [0.78, 0.88, 1.0], [1.0, 0.68, 0.28], [0.22, 0.48, 1.0], [0.62, 0.34, 1.0],
  [0.25, 0.88, 1.0], [0.28, 1.0, 0.62], [1.0, 0.52, 0.18], [1.0, 1.0, 1.0], [1.0, 0.22, 0.16]];
// The light of bridge structure (materials 11 girder, 12 pier, 13 arch) after dark, added to its daylight shading:
// aux = (height within the part 0..1, palette). Girders carry a line of LEDs along their top edge over a soft wash;
// piers are lit up from the waterline and the deck's underside glows over them; arch ribs are floodlit. Each bridge
// comes on as a whole, at its own moment as the street lights do. fwv: fwidth(aux.x), taken in uniform control flow.
// W: WGSL or GLSL.
const bridgeLight = W => {
  const v3 = W ? 'vec3<f32>' : 'vec3', f = W ? 'f32' : 'float', L = W ? 'let' : 'float', V = W ? 'let' : 'vec3';
  const pal = BRIDGE_PAL.map((c, i) => `${i ? 'else ' : ''}if (id < ${i}.5) { c = ${v3}(${c.map(x => x.toFixed(2)).join(', ')}); }`).join(' ');
  return `${W ? 'fn bridgeLight(alb: vec3<f32>, n: vec3<f32>, w: vec3<f32>, aux: vec2<f32>, fwv: f32, mat: f32) -> vec3<f32>' : 'vec3 bridgeLight(vec3 alb, vec3 n, vec3 w, vec2 aux, float fwv, float mat)'} {
  ${L} id = aux.y; ${L} v = aux.x;
  ${W ? 'var c = vec3<f32>(1.0);' : 'vec3 c = vec3(1.0);'}
  ${pal}
  if (id > 7.5 && id < 8.5) { c = 0.5 + 0.5 * cos(6.2832 * (fract((w.x * 0.6 + w.z * 0.8) * 0.0025 - G_TIME * 0.02) + ${v3}(0.0, 0.33, 0.67))); }
  ${L} on = switchOn(STREET_ON, 0.05 + 0.6 * fract(id * 0.37 + floor(w.x / 400.0) * 0.13 + floor(w.z / 400.0) * 0.29));
  if (on <= 0.0) { return ${v3}(0.0); }
  if (mat > 14.5) {
    // Sebit curtain walls have a lit spandrel and darker glazing between ribs.
    ${L} band = 0.28 + 0.55 * v + 0.2 * cos(dot(w.xz, ${v3.replace('3','2')}(0.8,1.3)));
    return (c * band + ${v3}(0.03,0.06,0.09)) * on;
  }
  if (mat > 13.5) {
    // the fountain's water, lit from the nozzles: brightest there, paling into spray
    return (c * mix(1.5, 0.7, v) + ${v3}(0.03)) * on;
  }
  if (mat < 11.5) {
    // girder: the LED line, its mean once it is thinner than a pixel, and a wash over the face below it
    ${L} fw = max(fwv, 1e-4);
    ${L} line = smoothstep(0.80 - fw, 0.80 + fw, v) * (1.0 - smoothstep(0.90 - fw, 0.90 + fw, v));
    // out of reach of a pixel, the line still reads as a line of light across the river
    ${L} led = mix(line, 0.30, smoothstep(0.05, 0.25, fw));
    return (c * (3.6 * led) + alb * c * (0.9 * v * v)) * on;
  }
  if (mat < 12.5) {
    // pier: uplights at the foot, fading up the shaft; the underside of the deck catches it
    ${V} up = mix(${v3}(1.0, 0.86, 0.66), c, 0.65);
    return alb * (up * 1.9 * exp(-2.2 * v) + c * 0.9 * max(-n.y, 0.0) * step(0.99, v)) * on;
  }
  // arch: floodlit, brighter towards the crown
  return alb * mix(${v3}(1.0, 0.9, 0.8), c, 0.5) * (2.4 + 2.4 * v) * on;
}
`;
};
const f3 = (v, t) => `vec3${t}(${v.map(x => x.toFixed(4)).join(', ')})`;
const arrW = (name, rows) => `var ${name} = array<vec3<f32>, ${rows.length}>(${rows.map(r => f3(r, '<f32>')).join(', ')});`;
const arrG = (name, rows) => `vec3 ${name}[${rows.length}] = vec3[${rows.length}](${rows.map(r => f3(r, '')).join(', ')});`;
const fl = v => v.toFixed(1);
/** Grey leaf-spray card texture (RGBA, 256 px): leaf shapes with alpha cutout and vein shading. Tinted per tree kind. */
export function makeLeafPixels() {
  const S = 256, cv = document.createElement('canvas'); cv.width = cv.height = S;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, S, S);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const leaf = (x, y, angle, len, tone) => {
    ctx.save(); ctx.translate(x, y); ctx.rotate(angle);
    const g = Math.round(155 + tone * 85);
    ctx.fillStyle = `rgb(${g},${g},${g})`;
    ctx.beginPath(); ctx.moveTo(0, 0);
    ctx.bezierCurveTo(len * 0.22, -len * 0.42, len * 0.70, -len * 0.34, len, 0);
    ctx.bezierCurveTo(len * 0.70, len * 0.34, len * 0.22, len * 0.42, 0, 0);
    ctx.fill();
    ctx.strokeStyle = 'rgba(80,80,80,0.5)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(len * 0.88, 0); ctx.stroke();
    ctx.restore();
  };
  for (let twig = 0; twig < 9; twig++) {
    const a = twig / 9 * Math.PI * 2 + 0.25 + (rnd() - 0.5) * 0.5, reach = 62 + rnd() * 24;
    for (let step = 5; step >= 0; step--) {
      const along = 8 + step / 5 * reach, x = 128 + Math.cos(a) * along, y = 128 + Math.sin(a) * along;
      for (const side of [-1, 1]) leaf(x, y, a + side * (0.60 + rnd() * 0.55), 19 + rnd() * 10, rnd());
      if (step === 0) leaf(x, y, a, 23 + rnd() * 8, rnd());
    }
  }
  for (let k = 0; k < 22; k++) leaf(128 + (rnd() - 0.5) * 52, 128 + (rnd() - 0.5) * 52, rnd() * 6.2832, 17 + rnd() * 10, rnd());
  return ctx.getImageData(0, 0, S, S).data;
}
// One resident canopy and light map shared by both terrain resolutions.
function unpackCover(bytes) {
  const n = 128*128;
  if (bytes.length !== n*2 && bytes.length !== n) throw Error('Invalid city cover');
  const rgba = new Uint8Array(n*4);
  for (let i=0; i<n; i++) {
    rgba[4*i] = (bytes[i] >> 4)*17;
    rgba[4*i+1] = (bytes[i] & 15)*17;
    const roof = bytes[n+i] || 0;
    const coverage = (roof >> 4)*17;
    rgba[4*i+2] = coverage;
    rgba[4*i+3] = Math.round(coverage * ((roof >> 1)&7)/7);
  }
  return rgba;
}

/** Box-filtered mip chain for an RGBA8 texture of any size (alpha-weighted colour so edges do not darken). */
function mipChainRGBA(data, w0, h0 = w0) {
  const levels = [{ w: w0, h: h0, data: new Uint8Array(data) }];
  let w = w0, h = h0;
  while (w > 1 || h > 1) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), prev = levels[levels.length - 1], src = prev.data, out = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const sx = Math.min(w - 1, x * 2 + dx), sy = Math.min(h - 1, y * 2 + dy), i = (sy * w + sx) * 4, al = src[i + 3] / 255;
        r += src[i] * al; g += src[i + 1] * al; b += src[i + 2] * al; a += al;
      }
      const o = (y * nw + x) * 4;
      out[o] = a > 0 ? r / a : 0; out[o + 1] = a > 0 ? g / a : 0; out[o + 2] = a > 0 ? b / a : 0; out[o + 3] = a * 63.75;
    }
    levels.push({ w: nw, h: nh, data: out }); w = nw; h = nh;
  }
  return levels;
}
// signal lamps when lit (radiance before tone mapping) and the share of signals showing red / amber / green
const LAMPS = [[4.5, 0.35, 0.15], [4.2, 2.3, 0.25], [0.25, 3.6, 2.0]];
/** Issues the prop draws of one tile through `draw`, one per kind and 240 m cell, skipping cells that lie behind
 * the camera or too far away for that kind (the shader fades and switches detail per instance within a cell).
 * Returns the triangles submitted. */
export const PROP_STATS = { tris: 0, acc: 0 };   // triangles the props submitted last frame (for measuring)
function visibleCell(g, vp) {
  // the cell's bounding sphere against the four side planes of the view volume (built from rows of the clip matrix)
  const R = i => [vp[i], vp[4 + i], vp[8 + i], vp[12 + i]], r0 = R(0), r1 = R(1), r3 = R(3);
  for (const [a, sg] of [[r0, 1], [r0, -1], [r1, 1], [r1, -1]]) {
    const n = [r3[0] + sg * a[0], r3[1] + sg * a[1], r3[2] + sg * a[2]], d = r3[3] + sg * a[3];
    if (n[0] * g.x + n[1] * g.y + n[2] * g.z + d < -g.r * Math.hypot(n[0], n[1], n[2])) return false;
  }
  return true;
}
function propDraws(td, eye, draw, vp, impostor = false) {
  let tris = 0;
  const dist = g => Math.max(0, Math.hypot(eye[0] - g.x, eye[2] - g.z) - g.r);
  const distG = g => Math.max(0, Math.hypot(eye[0] - g.x, eye[2] - g.z) - (g.hr ?? g.r));
  const nearCell = g => Math.hypot(eye[0]-g.x, eye[1]-g.y, eye[2]-g.z) - g.r < TREE_NEAR + TREE_FADE;
  if (td.trees && td.trees.count) {
    if (impostor) {
      // far impostors: one 2-triangle quad per instance, grouped per coarse 240 m cell
      for (const g of td.trees.groups) {
        if (distG(g) >= TREE_FAR || !visibleCell(g, vp)) continue;
        const r = PROPS.ranges.treeFar[g.kind]; draw('tree', false, r, g, td.trees); tris += 2 * g.count;
      }
      // near 3D meshes: fine 60 m cells, so only the trees actually around the eye submit their leaf cards
      for (const g of td.trees.fineGroups) {
        if (!nearCell(g) || !visibleCell(g, vp)) continue;
        const r = PROPS.ranges.treeNear[g.kind]; draw('tree', true, r, g, td.trees); tris += r[1] / 3 * g.count;
      }
    } else for (const g of td.trees.groups) {
      const d = distG(g);
      if (d >= TREE_FAR || !visibleCell(g, vp)) continue;
      if (nearCell(g)) { const r = PROPS.ranges.treeNear[g.kind]; draw('tree', true, r, g, td.trees); tris += r[1] / 3 * g.count; }
      const r = PROPS.ranges.treeFar[g.kind]; draw('tree', false, r, g, td.trees); tris += r[1] / 3 * g.count;
    }
  }
  if (td.points && td.points.count) for (const g of td.points.groups) {
    if (dist(g) >= (POINT_FAR[g.kind] ?? 0) || !visibleCell(g, vp)) continue;
    const r = PROPS.ranges.point[g.kind]; draw('point', false, r, g, td.points); tris += r[1] / 3 * g.count;
  }
  PROP_STATS.acc += tris;
  return tris;
}
/** The view-projection the shaders use: it takes positions relative to the eye (p - eye), its translation the eye's
 * own image, worked out in double precision. Projecting world positions (x near -11 km) in f32 left about a millimetre
 * of rounding in every vertex's depth, and after the perspective divide layers a centimetre apart (a deck on a roof)
 * traded places as the camera moved. */
const relVP = new Float32Array(16);
// stars and the moon: none until the sun is 8 degrees under the horizon, all from 14
const nightSkyVis = light => (1-(light.overcast??0)) * Math.min(1, Math.max(0, (-(light.elevation ?? 90) - 8) / 6));
function relativeVP(vp, eye) {
  relVP.set(vp);
  for (let r = 0; r < 4; r++) relVP[12 + r] = vp[r] * eye[0] + vp[4 + r] * eye[1] + vp[8 + r] * eye[2] + vp[12 + r];
  return relVP;
}
/** Issues the draws of the ported landmarks: each chunk in view at the level its distance calls for. The full and
 * middle levels are drawn once they have arrived; until then, and past them, the far level. Returns the triangles. */
export const LANDMARK_STATS = { tris: 0, chunks: 0 };
function landmarkDraws(set, eye, vp, draw) {
  let tris = 0, chunks = 0;
  for (const ch of set.chunks) {
    const d = Math.max(0, Math.hypot(eye[0] - ch.c[0], eye[1] - ch.c[1], eye[2] - ch.c[2]) - ch.r);
    let lv = null, vb = null;
    if (ch.near && d < ch.near.levels[1].until) { lv = d < ch.near.levels[0].until ? ch.near.levels[0] : ch.near.levels[1]; vb = ch.near; }
    else if (ch.far && d < ch.far.until) { lv = ch.far; vb = ch.far; }
    if (!lv || !lv.ni || !visibleCell({ x: ch.c[0], y: ch.c[1], z: ch.c[2], r: ch.r }, vp)) continue;
    chunks++;
    draw(ch, vb, lv); tris += lv.ni / 3;
  }
  LANDMARK_STATS.tris = tris; LANDMARK_STATS.chunks = chunks;
  return tris;
}
// ======================================================================
// WebGPU / WGSL backend
// ======================================================================
const WGSL_GLOBAL = `
struct Global {
  viewProj: mat4x4<f32>,
  camPos: vec4<f32>,
  sun: vec4<f32>,
  fog: vec4<f32>,
  fog2: vec4<f32>,
  L: array<vec4<f32>, ${LIGHT_VEC4S}>,
};
@group(0) @binding(0) var<uniform> G: Global;
struct Tile { origin: vec4<f32>, misc: vec4<f32> };
@group(1) @binding(0) var<uniform> T: Tile;
${WGSL_HASH}
${WGSL_LIGHT}
fn ditherDiscard(p: vec2<f32>, alpha: f32) {
  let dth = fract(sin(dot(floor(p), vec2<f32>(12.9898, 78.233))) * 43758.5453);
  if (dth > alpha) { discard; }
}`;
const WGSL_BUILDING = WGSL_GLOBAL + WGSL_FACADE + `
@group(0) @binding(1) var tWalls: texture_2d_array<f32>;
@group(0) @binding(2) var tRoofs: texture_2d_array<f32>;
@group(0) @binding(3) var atlasSamp: sampler;
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) h: f32, @location(2) fac: vec4<f32>, @location(3) rel: vec3<f32>, @location(4) occ: vec3<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) fac: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  // overlapping footprints in the source data leave walls a few millimetres apart; pulling each building
  // towards the camera by its own step (seed & 7, 1.2 cm each) makes one of them win every pixel
  let sb = (u32(fac.z * 65535.0 + 0.5) >> 6u) & 7u;
  let pz = p + normalize(G.camPos.xyz - p) * (f32(sb) * 0.012);
  o.pos = G.viewProj * vec4<f32>(pz - G.camPos.xyz, 1.0); o.wpos = p; o.h = q.y * 1024.0; o.fac = fac; o.rel = p - G.camPos.xyz;
  let oc = u32(q.w * 65535.0 + 0.5);
  o.occ = vec3<f32>(f32(oc & 63u) / 63.0, f32((oc >> 6u) & 31u) / 31.0, f32(oc >> 11u) + 1.0);
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  // every derivative and texture read happens here, in uniform control flow, before any branch or discard.
  // The face normal comes from the camera-relative position: world coordinates near x = -11700 m only resolve
  // to a millimetre in f32, which close up is as large as a pixel's step and speckles the normal.
  let n = faceCamRel(normalize(cross(dpdx(i.rel), dpdy(i.rel))), i.rel);
  let m = u32(i.fac.z * 65535.0 + 0.5);
  let matId = i32(m & 63u);
  let seedU = (m >> 6u) & 1023u;
  let kw = u32(i.fac.w * 65535.0 + 0.5);
  let kind = kw & 3u; let fam = (kw >> 2u) & 7u; let gf = (kw >> 5u) & 3u; let roofLine = f32(kw >> 8u);
  let wuv = i.fac.xy * 655.35 - vec2<f32>(16.0, 8.0);      // bays, storeys
  let fw = fwidth(wuv); let gx = dpdx(wuv); let gy = dpdy(wuv); let relX = dpdx(i.rel); let relY = dpdy(i.rel);
  let tP = select(wuv / 3.0, wuv / vec2<f32>(5.0, 3.0), fam == 5u);
  let cWall = textureSampleGrad(tWalls, atlasSamp, tP, clamp(matId, 0, 12), dpdx(tP), dpdy(tP)).rgb;
  let ruv = i.fac.xy * 3276.75;                              // metres (+640)
  let roofP = select(ruv / 8.0, ruv / 4.0, matId >= 28);
  let cRoof = textureSampleGrad(tRoofs, atlasSamp, roofP, clamp(matId - 12, 0, 21), dpdx(roofP), dpdy(roofP)).rgb;
  // along the wall: x + z, or x - z on the walls that run across that (a 45 degree one would see no change in it)
  let along = select(i.wpos.x + i.wpos.z, i.wpos.x - i.wpos.z, n.x * n.z > 0.05);
  let paneFade = smoothstep(0.30, 0.85, max(select(fwidth(i.wpos.x + i.wpos.z), fwidth(i.wpos.x - i.wpos.z), n.x * n.z > 0.05) / 4.0, fwidth(i.wpos.y) / 3.3));
  let unresolved = smoothstep(1.5,5.0,length(fwidth(i.rel)));
  // Walls, roofs and all box LODs share a stable building phase.
  let phase = select(seedU & 63u, (kw >> 2u) & 63u, kind == 2u);
  let mask = 0.68 * (f32(phase)+0.5)/64.0 + 0.32 * fract(52.9829189 * fract(dot(floor(i.pos.xy), vec2<f32>(0.06711056, 0.00583715))));
  if (mask < T.misc.w || mask >= T.origin.w) { discard; }
  OCC = wallOcc(i.occ, wuv.y, kind == 0u);
  let V = normalize(-i.rel);
  // the wall's own frame: which way along it the bays count up, and how many metres a bay and a storey are
  let right = normalize(vec3<f32>(n.z, 0.0, -n.x) + vec3<f32>(1e-5, 0.0, 0.0));
  let ds = vec2<f32>(dot(relX, right), dot(relY, right)); let dy = vec2<f32>(relX.y, relY.y);
  let perBay = dot(ds, ds) / (dot(ds, vec2<f32>(gx.x, gy.x)) + 1e-12); let perStorey = dot(dy, dy) / (dot(dy, vec2<f32>(gx.y, gy.y)) + 1e-12);
  READ = select(-1.0, 1.0, perBay > 0.0);
  var rad: vec3<f32>;
  if (kind == 2u) { rad = shade(i.fac.xyz, n) + WIN_GLOW * 0.5 * (1.0 - abs(n.y)); }
  else if (kind == 1u) { rad = shade(cRoof, n); }
  else { rad = facade(wuv, fw, gx, gy, cWall, f32(matId), f32(seedU), f32(fam), f32(gf), roofLine, n, right * READ, clamp(vec2<f32>(abs(perBay), abs(perStorey)), vec2<f32>(0.5), vec2<f32>(12.0)), V); }
  // World-anchored window clusters survive the switch from boxes to facades.
  // None on a wall without windows: the gable of a slab of flats, also when it is a box (make_lqm.py FAR_BLANK).
  var panes = select(1.0, 0.0, (kw & 1024u) != 0u);
  if (kind == 0u) { panes = windowAt(wuv, fw, f32(fam), f32(gf), f32(seedU), n); }
  if (kind != 1u && panes > 0.001 && (kind == 2u || LAMPS > 0.001) && abs(n.y) < 0.6) {
    let uv = vec2<f32>(along, i.wpos.y) / vec2<f32>(4.0,3.3);
    let seed = hash21(floor(uv));
    let delta = abs(fract(uv) - vec2<f32>(0.5));
    let pane = 1.0 - smoothstep(0.15,0.39,max(delta.x,delta.y*1.36));
    // Keep the same window grid on proxy walls by day. Average subpixel panes to avoid shimmer.
    if (kind == 2u) {
      let coverage = mix(pane, 0.22, paneFade);
      let glass = rad * vec3<f32>(0.23, 0.31, 0.38) + (HEMI_SKY + ENV_SKY) * 0.065;
      rad = mix(rad, glass, coverage * mix(0.96 - 0.21 * seed, 0.85, paneFade));
    }
    if (LAMPS > 0.001) {
      let far = smoothstep(180.0,710.0,length(i.rel));
      let lit = smoothstep(0.64,0.72,seed);
      let hue = mix(vec3<f32>(1.0,0.63,0.30),vec3<f32>(0.60,0.81,1.0),step(0.88,seed));
      // Subpixel windows merge into a neighbourhood glow instead of sparkling on pan.
      let rooms = hue * (0.018 * LAMPS + lit * switchOn(LAMPS, (1.0 - seed) / 0.36) * (pane * 1.05 + 0.05));
      let block = vec3<f32>(0.046,0.029,0.015) * (0.5 + vnoise(i.wpos.xz / 26.0));
      let cluster = uv * 0.29;
      let groupSeed = hash21(floor(cluster));
      let off = fract(cluster) - vec2<f32>(0.5);
      let spot = exp(-dot(off,off)*29.0) * smoothstep(0.48,0.79,groupSeed);
      let windows = block * LAMPS + spot * switchOn(LAMPS, (1.0 - groupSeed) / 0.52) * mix(vec3<f32>(1.3,0.74,0.29), vec3<f32>(0.67,0.9,1.1),step(0.86,groupSeed));
      rad = rad + panes * far * mix(rooms, windows, unresolved);
    }
  }
  if (WETNESS > 0.001) {
    rad = rad*(1.0-0.11*WETNESS) + SKY_HOR*WETNESS*(0.012+0.085*pow(1.0-clamp(dot(n,V),0.0,1.0),4.0));
  }
  return finish(rad, i.wpos, i.pos.xy);
}`;
// the lit bridges: x, z of either end, palette, height of their lights over the river
const SPANS = [
  [-18325,1300,-19000,2010,1,13],[-16505,1700,-17075,2820,9,9],
  [-15330,2400,-15955,2870,1,11],[-14555,3210,-15340,3730,6,4],
  [-10722,4466,-10360,5390,8,14],[-11736,4860,-11925,5790,4,13],[-13690,4200,-14060,4960,2,12],[-9355,3180,-8810,3920,7,17],
  [-8740,1750,-8160,2930,5,16],[-7080,1850,-7210,2870,3,16],
  [-5060,2920,-5380,3600,7,15],[-4335,3010,-4660,3980,4,10],
  [-2430,3350,-1930,4180,3,15]
];
// Approximate the lit spans as line sources in map metres. Reuse the water
// shader's reflected ray and wave normal instead of rendering a second scene.
function spanReflection(wg) {
  const v = wg ? 'vec2<f32>' : 'vec2', rgb = wg ? 'vec3<f32>' : 'vec3';
  const L = wg ? 'let' : 'float', U = wg ? 'let' : 'vec2';
  return `${wg ? 'var sebit = vec3<f32>(0.0);' : 'vec3 sebit = vec3(0.0);'}
  if (STREET_ON > 0.01 && p.y > 900.0 && p.y < 5850.0) {
    ${U} ray = R.xz / max(0.16,R.y);
    if (abs(p.x + 10650.0) < 230.0 && abs(p.y - 5190.0) < 230.0) {
      ${U} q = p + ray*13.0;
      ${L} a = length(q-${v}(-10691.0,5234.0))/36.0;
      ${L} b = length(q-${v}(-10698.0,5143.0))/23.0;
      ${L} d = length(q-${v}(-10599.0,5150.0))/31.0;
      sebit = STREET_ON * (0.17+0.72*F) * (${rgb}(0.62,0.34,1.0)/(1.0+a*a*a*a)
        + ${rgb}(0.25,0.88,1.0)/(1.0+b*b*b*b) + ${rgb}(1.0,0.68,0.28)/(1.0+d*d*d*d));
    }
    ${SPANS.map(([x,z,X,Z,id,h])=>{
      const tint=id===8 ? `(0.5 + 0.5*cos(6.2832*(dot(p,${v}(0.6,0.8))*0.0025 - tm*0.02 + ${rgb}(0.0,0.33,0.67))))` : `${rgb}(${BRIDGE_PAL[id].map(c=>c.toFixed(2)).join(',')})`;
      return `if (abs(p.x - ${((x+X)/2).toFixed(1)}) < ${(Math.abs(X-x)/2+220).toFixed(1)}) {
        ${U} delta = p - ${v}(${x}.0,${z}.0) + ray * ${h}.0;
        ${U} axis = ${v}(${X-x}.0,${Z-z}.0);
        ${L} gap = length(delta - axis*clamp(dot(delta,axis)/dot(axis,axis),0.0,1.0));
        ${L} d = (gap - 15.0) / (5.0 + 10.0*wind);
        return sebit + ${tint} * (STREET_ON * 0.45 * (0.08 + 0.65*F) / (1.0+d*d));
      }`;
    }).join(' else ')}
  }
  return sebit;`;
}
// the basemap's river lies under the surveyed one and shows only beyond it: it mirrors no more than the sky
const farWater = code => code.replace(/PREV(_EYE|\.eye)\.w > 0\.5 && F > 0\.024/, 'F > 2.0');
const waterWithLights = wg => (wg
  ? 'fn spanLight(p:vec2<f32>, R:vec3<f32>, wind:f32, F:f32, tm:f32) -> vec3<f32> {'
  : 'vec3 spanLight(vec2 p, vec3 R, float wind, float F, float tm) {')
  + spanReflection(wg) + '}\n'
  + (wg ? WGSL_WATER : GLSL_WATER).replace('+ spec;', '+ spec + spanLight(p,R,wind,F,tm) * (1.0 - 0.45 * met);');
const WGSL_COLORED = WGSL_GLOBAL + waterWithLights(true) + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec4<f32>, @location(2) rel: vec3<f32>, @location(3) nrm: vec3<f32>, @location(4) aux: vec2<f32> };
${bridgeLight(true).replaceAll('G_TIME', 'G.sun.w')}
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) col: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  let nw = u32(q.w * 65535.0 + 0.5);
  var nrm = vec3<f32>(0.0);
  // bridge structure: the word holds palette and height within the part, not a normal
  let bridge = col.a * 255.0 > 10.5;
  o.aux = select(vec2<f32>(0.0), vec2<f32>(f32(nw & 255u) / 255.0, f32(nw >> 8u)), bridge);
  if (nw != 0u && !bridge) {
    let nx = f32(nw & 255u) / 127.5 - 1.0;
    let nz = f32((nw >> 8u) & 255u) / 127.5 - 1.0;
    nrm = vec3<f32>(nx, sqrt(max(0.0001, 1.0 - nx * nx - nz * nz)), nz);
  }
  o.pos = G.viewProj * vec4<f32>(p - G.camPos.xyz, 1.0); o.wpos = p; o.col = col; o.rel = p - G.camPos.xyz; o.nrm = nrm;
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  var n = faceCamRel(normalize(cross(dpdx(i.rel), dpdy(i.rel))), i.rel);
  if (dot(i.nrm, i.nrm) > 0.25) { n = faceCamRel(normalize(i.nrm), i.rel); }
  let fw2 = fwidth(i.wpos.xz); let wdx = dpdx(i.wpos.xz); let wdy = dpdy(i.wpos.xz);
  ditherDiscard(i.pos.xy, T.origin.w);
  var alb = srgb2lin(i.col.rgb);
  let mat = floor(i.col.a * 255.0 + 0.5);
  let floorWidth = fwidth(i.wpos.y);
  let fwAux = fwidth(i.aux.x);
  if (mat == 8.0) {
    let glass = smoothstep(0.1, 0.24, fract(i.wpos.y / 3.1)) * (1.0 - smoothstep(0.65, 0.83, fract(i.wpos.y / 3.1)));
    alb = alb * mix(vec3<f32>(1.0), vec3<f32>(0.51, 0.62, 0.72), mix(glass, 0.55, smoothstep(0.5, 2.8, floorWidth)));
  } else if (mat > 0.5 && mat < 1.5) {
    let g = vnoise(i.wpos.xz * 0.35) * 0.6 + vnoise(i.wpos.xz * 1.3) * 0.4;
    alb = mix(vec3<f32>(dot(alb, vec3<f32>(0.2126, 0.7152, 0.0722))), alb, 0.72) * 0.85 * (0.72 + 0.56 * g);
  } else if (mat > 1.5 && mat < 2.5) {
    return finish(waterRad(alb, i.wpos, i.rel, wdx, wdy, G.sun.w), i.wpos, i.pos.xy);
  } else if ((mat > 2.5 && mat < 4.5) || (mat > 9.5 && mat < 10.5)) {
    // asphalt and paving; a bridge deck (10) is the road it carries, lit as the roads are
    alb = alb * (0.86 + 0.24 * vnoise(i.wpos.xz * 1.8)) * (0.94 + 0.12 * vnoise(i.wpos.xz * 0.07));
  } else if (mat > 5.5 && mat < 6.5) {
    // concrete: weathering in vertical runs, slightly darker low down
    alb = alb * (0.84 + 0.24 * vnoise(i.wpos.xz * 0.9 + vec2<f32>(0.0, i.wpos.y * 0.15))) * (0.9 + 0.1 * vnoise(i.wpos.xz * 0.05));
  } else if (mat > 10.5) {
    // bridge structure: concrete (steel for the arch) by day, its lights after dark
    var day: vec3<f32>;
    if (mat > 12.5) {
      let R = reflect(normalize(i.rel), n);
      day = shade(alb, n) + SUN_COL * 0.06 * pow(max(dot(R, SUN_DIR), 0.0), 24.0);
    } else {
      alb = alb * (0.84 + 0.24 * vnoise(i.wpos.xz * 0.9 + vec2<f32>(0.0, i.wpos.y * 0.15))) * (0.9 + 0.1 * vnoise(i.wpos.xz * 0.05));
      day = shade(alb, n);
    }
    if (mat > 13.5 && mat < 14.5) {
      // Banpo fountain: runs after dark only. Streams fall along the sheet (aux.x), breaking up into spray below.
      let flow = vnoise(vec2<f32>(dot(i.wpos.xz, vec2<f32>(0.359, 0.933)) * 2.6, i.aux.x * 7.0 - G.sun.w * 1.6)) * 0.65
        + vnoise(vec2<f32>(dot(i.wpos.xz, vec2<f32>(0.359, 0.933)) * 0.7 + 31.0, i.aux.x * 3.0 - G.sun.w * 0.9)) * 0.35;
      let streams = mix(smoothstep(0.34, 0.66, flow), 0.5, smoothstep(0.12, 0.5, max(fw2.x, fw2.y)));
      let cover = STREET_ON * streams * mix(0.85, 0.34, i.aux.x) * (1.0 - smoothstep(0.86, 1.0, i.aux.x));
      if (fract(52.9829189 * fract(dot(floor(i.pos.xy), vec2<f32>(0.06711056, 0.00583715)))) >= cover) { discard; }
      day = day * 0.08;
    }
    return finish(day + bridgeLight(alb, n, i.wpos, i.aux, fwAux, mat), i.wpos, i.pos.xy);
  } else if (mat > 8.5 && mat < 9.5) {
    // bridge lamp head: grey metal in daylight, sodium-warm lamp after the street lights come on
    let on = lampOn(STREET_ON, hash21(floor(i.wpos.xz / 24.0)));
    return finish(shade(alb, n) + vec3<f32>(1.0, 0.72, 0.42) * 6.5 * on, i.wpos, i.pos.xy);
  } else if (mat > 6.5 && mat < 7.5) {
    let R = reflect(normalize(i.rel), n);
    return finish(shade(alb, n) + SUN_COL * 0.06 * pow(max(dot(R, SUN_DIR), 0.0), 24.0), i.wpos, i.pos.xy);
  }
  let road = (mat > 2.5 && mat < 3.5) || (mat > 9.5 && mat < 10.5);
  if (road) { alb = alb * (1.0-0.30*WETNESS); } else if (mat > 3.5 && mat < 4.5) { alb = alb * (1.0-0.28*WETNESS); }   // wet ground darkens
  var rad = shade(alb, n) + select(alb * ${STREET('i.wpos')} * select(0.0, 0.35 + 0.65 * pow(vnoise(i.wpos.xz / 14.0), 2.0), mat > 3.5 && mat < 4.5), ${ROAD('i.wpos')}, road);
  if (WETNESS > 0.01 && mat > 2.5 && (mat < 4.5 || road)) { rad = wetGround(rad, i.wpos, WETNESS * select(0.55, 1.0, road)); }
  return finish(rad, i.wpos, i.pos.xy);
}`;
// Landmarks: positions relative to the chunk centre (T.origin.xyz) in units of its half-extent (T.misc.xyz), smooth
// normals from the original models, two-sided (the originals draw both sides), a sun glint on metal and glass.
const WGSL_LANDMARK = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) col: vec4<f32>, @location(3) rel: vec3<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) n: vec4<f32>, @location(2) col: vec4<f32>) -> VSOut {
  var o: VSOut;
  let rel = (T.origin.xyz - G.camPos.xyz) + q.xyz * T.misc.xyz;
  let p = G.camPos.xyz + rel;
  o.pos = G.viewProj * vec4<f32>(rel, 1.0); o.wpos = p; o.nrm = n.xyz; o.col = col; o.rel = rel;
  return o;
}
// Box-filtered periodic pulse [lo, hi] with pixel footprint w = fwidth(uv): exact mean once a period is under a pixel.
fn pulsePrim(t: f32, lo: f32, hi: f32) -> f32 {
  return floor(t) * (hi - lo) + clamp(fract(t) - lo, 0.0, hi - lo);
}
fn boxPulse(u: f32, lo: f32, hi: f32, w: f32) -> f32 {
  let ww = max(w, 1e-5);
  return (pulsePrim(u + ww * 0.5, lo, hi) - pulsePrim(u - ww * 0.5, lo, hi)) / ww;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  var n = normalize(i.nrm);
  if (dot(n, i.rel) > 0.0) { n = -n; }
  let fl = u32(i.col.a * 255.0 + 0.5);
  var alb = srgb2lin(i.col.rgb);
  let wp = i.wpos;
  let V = -normalize(i.rel);
  let R = reflect(-V, n);
  let F = pow(1.0 - max(dot(n, V), 0.0), 5.0);
  let glint = max(dot(R, SUN_DIR), 0.0);
  let paneUV = vec2<f32>(select(wp.x, wp.z, abs(n.x) > abs(n.z)) / 3.2, wp.y / 3.8) + vec2<f32>(0.013);
  let paneFW = max(fwidth(paneUV), vec2<f32>(1e-4));
  var rad: vec3<f32>;
  if ((fl & 12u) != 0u) {
    // window glass: a dim room behind it, the sky mirrored more as the view grazes, a sharp glint of the sun
    rad = shade(alb, n) * 0.30 + skyRad(R) * (0.08 + 0.80 * F) + SUN_COL * 0.30 * pow(glint, 220.0);
    // after dark: about half the windows lit, each its own (cells of a storey by a bay), warm or white; lamps always
    // one window per storey and bay, fixed in the world so folded and faceted skins (두산타워) keep one grid across
    // their kinks: a dark frame and spandrel round each pane, a quarter of the rooms lit, brighter towards the ceiling,
    // some seen through blinds; once a window is under a few pixels, its mean
    let q = floor(wp / vec3<f32>(3.2, 3.8, 3.2) + vec3<f32>(0.013));
    let h = hash21(q.xz * 0.37 + vec2<f32>(q.y * 1.71 + 5.1, q.y * 0.53 + 1.3));
    let fv = fract(paneUV.y);
    let pane = boxPulse(paneUV.x, 0.07, 0.93, paneFW.x) * boxPulse(paneUV.y, 0.18, 0.86, paneFW.y);
    let far = smoothstep(0.12, 0.45, max(paneFW.x, paneFW.y));
    let blind = step(0.62, fract(h * 13.0));
    let slats = mix(0.72 + 0.28 * boxPulse(fv * 18.0, 0.5, 1.0, paneFW.y * 18.0), 0.86, far);
    let tone = select(vec3<f32>(1.0, 0.72, 0.42), vec3<f32>(0.82, 0.90, 1.0), fract(h * 41.0) < 0.5);
    let room = tone * mix((0.35 + 0.65 * smoothstep(0.18, 0.86, fv)) * pane, 0.47, far) * mix(1.0, 0.45 * slats, blind);
    let on = switchOn(LAMPS, (1.0 - h) / 0.25) * (0.35 + 0.65 * fract(h * 23.0));
    rad = rad * mix(1.0, 0.55, (1.0 - pane) * (1.0 - far));
    rad = rad + select(room * on * ${LIT_K}, vec3<f32>(1.0, 0.70, 0.36) * ${LIT_K} * 1.8 * lampOn(STREET_ON, h), (fl & 8u) != 0u) * (1.0 - F);
  } else if ((fl & 1u) != 0u) {
    // metal: the sky and the sun mirrored in the metal's own colour, less light scattered
    rad = shade(alb, n) * 0.6 + alb * (skyRad(R) * (0.35 + 0.5 * F) + SUN_COL * 0.8 * pow(glint, 64.0));
  } else if ((fl & 2u) != 0u) {
    // polished stone, glazed tile
    rad = shade(alb, n) * (1.0 - 0.3 * F) + skyRad(R) * (0.04 + 0.5 * F) + SUN_COL * 0.15 * pow(glint, 64.0);
  } else {
    // paint and stone weather: broad stains, streaks running down, each patch a shade apart
    let worn = vnoise(vec2<f32>(wp.x + wp.z, wp.y * 0.3) * 0.7) * 0.6 + vnoise(wp.xz * 0.15 + vec2<f32>(wp.y * 0.05)) * 0.4;
    rad = shade(alb * (0.90 + 0.20 * worn), n);
  }
  // after dark the landmarks are floodlit from the ground: warm on the walls, fading up their first storeys
  if ((fl & 12u) == 0u) {
    rad = rad + alb * ${FLOOD('T.origin')} * exp(-max(wp.y - (T.origin.y - T.misc.y), 0.0) / 14.0) * (1.0 - 0.7 * abs(n.y));
  }
  if (WETNESS > 0.001) {
    rad = rad*(1.0-0.11*WETNESS) + SKY_HOR*WETNESS*(0.012+0.085*pow(1.0-clamp(dot(n,normalize(G.camPos.xyz-i.wpos)),0.0,1.0),4.0));
  }
  return finish(rad, i.wpos, i.pos.xy);
}`;
const WGSL_TERRAIN = WGSL_GLOBAL + WGSL_WET + GROUND_WGSL + `
@group(2) @binding(0) var plan: texture_2d<f32>;
@group(2) @binding(1) var cityCover: texture_2d<f32>;
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) h: f32, @location(3) @interpolate(flat) paintId: f32 };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec4<f32>) -> VSOut {
  var o: VSOut;
  let wp = vec3<f32>(p.x + T.misc.x, p.y, p.z + T.misc.y);
  o.pos = G.viewProj * vec4<f32>(wp - G.camPos.xyz, 1.0); o.wpos = wp; o.nrm = nrm.xyz; o.paintId = nrm.w; o.h = p.y;
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let n = normalize(i.nrm);
  let nz = vnoise(i.wpos.xz * 0.06) * 0.6 + vnoise(i.wpos.xz * 0.25) * 0.4;
  // built-up ground (lanes, yards, concrete) below the hills; woodland up the slopes
  var wood = clamp(smoothstep(62.0, 105.0, i.h + nz * 20.0) + smoothstep(0.93, 0.80, n.y), 0.0, 1.0);
  var built = vec3<f32>(0.16, 0.155, 0.14) * (0.85 + 0.3 * nz);
  // coarse basemap (T.misc.z = 1): distant lowland reads as a muted city/field patchwork, low hills get woods
  if (T.misc.z > 0.5) {
    let carpet = vnoise(i.wpos.xz * 0.011) * 0.6 + vnoise(i.wpos.xz * 0.037 + vec2<f32>(7.0, 3.0)) * 0.4;
    built = mix(vec3<f32>(0.07, 0.08, 0.065), vec3<f32>(0.14, 0.135, 0.12), carpet) * (0.82 + 0.36 * nz);
    wood = clamp(wood + smoothstep(0.45, 0.75, vnoise(i.wpos.xz * 0.02 + vec2<f32>(31.0, 17.0))) * smoothstep(18.0, 55.0, i.h + nz * 8.0) * 0.7, 0.0, 1.0);
  }
  // tree crowns: clumps a few metres across, dark gaps between them, sunlit tops a shade yellower
  let q = vec2<f32>(i.wpos.x * 0.8 - i.wpos.z * 0.6, i.wpos.x * 0.6 + i.wpos.z * 0.8);
  let cn = vnoise(q * 0.13) * 0.5 + vnoise(q * 0.37 + vec2<f32>(17.0, 3.0)) * 0.35 + vnoise(q * 0.9) * 0.15;
  let forest = mix(vec3<f32>(0.024, 0.044, 0.018), vec3<f32>(0.066, 0.100, 0.035), smoothstep(0.28, 0.78, cn)) * (0.8 + 0.4 * nz);
  let dist = length(i.wpos - G.camPos.xyz);
  let rg = roadPaint(textureSample(plan, boundarySampler, (i.wpos.xz - T.misc.xy) / 960.0).rg, i.paintId, dist);
  let value = rg.g / max(rg.r, 0.001);
  let pavement = srgb2lin(vec3<f32>(max(0.36,value)) * select(vec3<f32>(0.98,1.0,1.03),vec3<f32>(1.0,0.97,0.91),value>0.5));
  let grass = vec3<f32>(0.07,0.11,0.045) * (0.76+0.48*cn);
  let paint = mix(grass, pavement, smoothstep(0.025,0.33,value));
  var albedo = mix(mix(built, forest, wood), paint*(0.88+0.24*nz), rg.r);
  let site = textureSample(cityCover, boundarySampler, (i.wpos.xz - T.misc.xy) / 960.0);
  let street = smoothstep(0.25,0.34,value) * (1.0-smoothstep(0.39,0.49,value)) * rg.r;
  let walk = smoothstep(0.50,0.54,value) * (1.0-smoothstep(0.60,0.64,value)) * rg.r;
  albedo = albedo * roadGrit(i.wpos.xz, fwidth(i.wpos.xz), max(street, 0.6*(1.0-rg.r)*(1.0-wood)), walk);
  let response = 1.0 + 0.42*dot(normalize(G.camPos.xyz - i.wpos).xz, SUN_DIR.xz);
  let canopy = smoothstep(0.0,0.73,site.r) * (1.0 - smoothstep(0.08,0.31,value)*rg.r);
  let crowns = vec3<f32>(0.049,0.076,0.024) * GAIN * response * (0.54 + 0.92*cn);
  // Premultiplied roof colour keeps empty cells transparent across tile LODs.
  let roofs = smoothstep(450.0, 1250.0, dist) * (1.0-rg.r);
  let district = albedo * (1.0 - roofs*site.b) + vec3<f32>(0.49,0.51,0.48)*site.a*roofs;
  var light = mix(shade(district,n), crowns, canopy);
  if (STREET_ON > 0.001) {
    let distant = smoothstep(180.0, 830.0, dist);
    let glow = site.g*site.g;
    let spark = glow*glow*glow;
    let warm = vec3<f32>(1.0,0.54,0.19);
    let lamp = mix(warm, vec3<f32>(0.66,0.83,1.0), smoothstep(0.50,0.68,nz));
    // street and distant lamps come on pool by pool
    let on = litGround(i.wpos.xz);
    light = light + warm * on.x * (street + 0.8*walk + 0.22*(1.0-rg.r)*(1.0-wood)) * (0.052 + 0.22*nz*nz)
      + lamp * (0.08*site.g + distant*(0.55*glow + 3.2*spark)) * (0.24*on.x + 0.76*on.y);
  }
  if (WETNESS > 0.001) {
    let wetRoad = street * WETNESS;
    light = light * (1.0 - 0.12*WETNESS - 0.22*wetRoad);
    if (wetRoad > 0.02) { light = wetGround(light, i.wpos, wetRoad); }
  }
  return finish(light, i.wpos, i.pos.xy);
}`;
// Basemap terrain: world-space underlay with real far-field data. Vertex cover = (forest, urban, green) weights
// baked from OSM land cover, so the same lowland/woodland shading follows real town, field and forest patches.
const WGSL_BASEMAP = WGSL_GLOBAL + `
struct VO { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) cov: vec3<f32>, @location(3) h: f32 };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) cov: vec4<f32>) -> VO {
  var o: VO;
  o.pos = G.viewProj * vec4<f32>(p - G.camPos.xyz, 1.0); o.wpos = p; o.nrm = nrm; o.cov = cov.xyz; o.h = p.y;
  return o;
}
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let n = normalize(i.nrm);
  let nz = vnoise(i.wpos.xz * 0.06) * 0.6 + vnoise(i.wpos.xz * 0.25) * 0.4;
  let cov = clamp(i.cov, vec3<f32>(0.0), vec3<f32>(1.0));
  // procedural lowland patchwork (outside / under the OSM-covered area)
  let carpet = vnoise(i.wpos.xz * 0.011) * 0.6 + vnoise(i.wpos.xz * 0.037 + vec2<f32>(7.0, 3.0)) * 0.4;
  var built = mix(vec3<f32>(0.07, 0.08, 0.065), vec3<f32>(0.14, 0.135, 0.12), carpet) * (0.82 + 0.36 * nz);
  // mapped fields/parks and built-up blocks
  let blocks = vnoise(i.wpos.xz * 0.11 + vec2<f32>(3.0, 11.0)) * 0.55 + vnoise(i.wpos.xz * 0.37) * 0.45;
  let urban = mix(vec3<f32>(0.12, 0.115, 0.108), vec3<f32>(0.205, 0.19, 0.17), blocks) * (0.8 + 0.4 * nz);
  let green = mix(vec3<f32>(0.052, 0.072, 0.036), vec3<f32>(0.118, 0.118, 0.064), vnoise(i.wpos.xz * 0.019) * 0.55 + blocks * 0.45) * (0.82 + 0.36 * nz);
  built = mix(built, green, cov.z);
  built = mix(built, urban, cov.y);
  // woodland: high ground / steep slopes first, then low hills, then mapped forests override
  var wood = clamp(smoothstep(62.0, 105.0, i.h + nz * 20.0) + smoothstep(0.93, 0.80, n.y), 0.0, 1.0);
  wood = clamp(wood + smoothstep(0.45, 0.75, vnoise(i.wpos.xz * 0.02 + vec2<f32>(31.0, 17.0))) * smoothstep(18.0, 55.0, i.h + nz * 8.0) * 0.7, 0.0, 1.0);
  wood = clamp(max(wood * (1.0 - 0.5 * cov.y), cov.x * 1.2), 0.0, 1.0);
  let q = vec2<f32>(i.wpos.x * 0.8 - i.wpos.z * 0.6, i.wpos.x * 0.6 + i.wpos.z * 0.8);
  let cn = vnoise(q * 0.13) * 0.5 + vnoise(q * 0.37 + vec2<f32>(17.0, 3.0)) * 0.35 + vnoise(q * 0.9) * 0.15;
  let forest = mix(vec3<f32>(0.024, 0.044, 0.018), vec3<f32>(0.066, 0.100, 0.035), smoothstep(0.28, 0.78, cn)) * (0.8 + 0.4 * nz);
  return finish(shade(mix(built, forest, wood), n), i.wpos, i.pos.xy);
}`;
// Trees: one mesh per shape, near and far detail drawn by separate pipelines; each keeps only the instances on its
// side of TREE_NEAR. w = (shape * 16 + tint) * 256 + height in decimetres. Crowns use wrap lighting and darken
// towards their underside, with leaf clumps from noise.
// Use outward crown normals on both sides of leaf cards, as in bake_tree_impostors.
// A small diffuse component approximates the averaging of the baked canopy.
const leafLight = 'SUN_COL * (0.78 * wrap + 0.09) + ambient(n)';
// Stable per-tree thresholds. Use the same expression on both sides of
// the cross-fade. Positive bias keeps the old maximum draw radius.
const treeDistance = (pos, eye) =>
  `distance(${pos}.xyz, ${eye}.xyz) + 88.0 * fract(${pos}.x * 0.75487766 + ${pos}.z * 0.56984029)`;
const treeOpacity = near => {
  const t = `smoothstep(${fl(TREE_NEAR - TREE_FADE)}, ${fl(TREE_NEAR + TREE_FADE)}, d)`;
  return near ? `1.0 - ${t}` : `${t} * (1.0 - smoothstep(${fl(TREE_FAR * 0.85)}, ${fl(TREE_FAR)}, d))`;
};
const WGSL_TREE = near => WGSL_GLOBAL + `
@group(0) @binding(9) var tLeaf: texture_2d<f32>;
@group(0) @binding(10) var leafSamp: sampler;
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) col: vec3<f32>, @location(3) ly: f32, @location(4) @interpolate(flat) info: vec2<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(3) vc: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let code = u32(inst.w + 0.5);
  let s = f32(code & 255u) * 0.01;
  let a = hash21(inst.xz * 0.37) * 6.2831853;
  let c = cos(a); let sn = sin(a);
  let wp = inst.xyz + vec3<f32>(p.x * c + p.z * sn, p.y, -p.x * sn + p.z * c) * s;
  let d = ${treeDistance('inst','G.camPos')};
  let keep = ${near ? 'd <= ' + fl(TREE_NEAR + TREE_FADE) : 'd > ' + fl(TREE_NEAR - TREE_FADE)};
  o.pos = select(vec4<f32>(2.0, 2.0, 2.0, 1.0), G.viewProj * vec4<f32>(wp - G.camPos.xyz, 1.0), keep);
  o.wpos = wp; o.nrm = vec3<f32>(nrm.x * c + nrm.z * sn, nrm.y, -nrm.x * sn + nrm.z * c); o.col = vc; o.ly = p.y;
  o.info = vec2<f32>(f32((code >> 8u) & 15u) + hash21(inst.xz * 1.7) * 0.9, ${treeOpacity(near)});
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let leafTex = textureSample(tLeaf, leafSamp, i.col.yz);
  ${near ? 'ditherDiscard(i.pos.xy, i.info.y);' : 'if (fract(sin(dot(floor(i.pos.xy), vec2<f32>(12.9898, 78.233))) * 43758.5453) <= 1.0 - i.info.y) { discard; }'}
  let n = normalize(i.nrm);
  if (i.col.x < 0.0) {
    if (leafTex.a < 0.34) { discard; }
    ${arrW('TINT', TREE_TINTS)}
    let leaf = 0.84 + 0.32 * vnoise(i.wpos.xz * 1.3 + vec2<f32>(i.wpos.y * 0.9, 0.0));
    let ao = mix(0.5, 1.0, clamp((i.ly - 2.5) / 6.5, 0.0, 1.0));
    let alb = TINT[min(u32(i.info.x), ${TREE_TINTS.length - 1}u)] * (-i.col.x) * leafTex.rgb * 1.75 * leaf * ao * (0.80 + 0.16 * fract(i.info.x));
    let wrap = max((dot(n, SUN_DIR) + 0.4) / 1.4, 0.0);
    return finish(alb * (${leafLight}), i.wpos, i.pos.xy);
  }
  return finish(shade(i.col, faceCamRel(n, i.wpos - G.camPos.xyz)), i.wpos, i.pos.xy);
}`;
// 2D impostors for far trees: one camera-facing quad per instance, texture picked from the pre-baked amplitude-angle
// atlas (azimuth x elevation), baked with the fixed day light. The luminance is multiplied by the instance species tint.
const wgslTreeImpostor = c => WGSL_GLOBAL + `
@group(0) @binding(11) var tTreeAtlas: texture_2d<f32>;
@group(0) @binding(12) var treeSamp: sampler;
struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) wpos: vec3<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) @interpolate(flat) tile: vec2<f32>,
  @location(3) @interpolate(flat) info: vec4<f32>,
};
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let code = u32(inst.w + 0.5);
  let shape = (code >> 12u) & 15u;
  let tint = (code >> 8u) & 15u;
  let s = f32(code & 255u) * 0.01;
  let center = inst.xyz + vec3<f32>(0.0, ${c.centerY.toFixed(4)} * s, 0.0);
  let d = normalize(G.camPos.xyz - center);
  let az = atan2(d.x, d.z)
    + (fract(inst.x * 0.31831 + inst.z * 0.36788) - 0.5) * ${(2*Math.PI/c.az).toFixed(7)};
  let el = asin(clamp(d.y, -1.0, 1.0))
    + (fract(inst.x * 0.41421 - inst.z * 0.73205) - 0.5) * ${((c.elMax-c.elMin)/c.el).toFixed(7)};
  let col = min(u32(fract(az / 6.28318530718 + 0.5) * ${c.az.toFixed(1)}), ${c.az - 1}u);
  let row = min(u32(clamp((el - (${c.elMin.toFixed(6)})) / ${(c.elMax - c.elMin).toFixed(6)}, 0.0, 0.9999) * ${c.el.toFixed(1)}), ${c.el - 1}u);
  var right = cross(vec3<f32>(0.0, 1.0, 0.0), d);
  let rl = length(right);
  if (rl < 0.0001) { right = vec3<f32>(1.0, 0.0, 0.0); } else { right = right / rl; }
  let up = cross(d, right);
  var corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0));
  let q = corners[vi];
  let half = ${c.half.toFixed(4)} * s;
  let wp = center + right * (q.x * half) + up * (q.y * half);
  let dist = distance(inst.xz, G.camPos.xz);
  let lod = ${treeDistance('inst','G.camPos')};
  let t = smoothstep(${fl(TREE_NEAR - TREE_FADE)}, ${fl(TREE_NEAR + TREE_FADE)}, lod);
  let fade = 1.0 - smoothstep(${fl(TREE_FAR * 0.85)}, ${fl(TREE_FAR)}, dist);
  let keep = lod > ${fl(TREE_NEAR - TREE_FADE)} && shape < ${c.shapes}u;
  o.pos = select(vec4<f32>(2.0, 2.0, 2.0, 1.0), G.viewProj * vec4<f32>(wp - G.camPos.xyz, 1.0), keep);
  o.wpos = wp;
  o.uv = vec2<f32>((q.x + 1.0) * 0.5, (1.0 - q.y) * 0.5);
  o.tile = vec2<f32>(f32(shape) * ${c.az.toFixed(1)} + f32(col), f32(row));
  o.info = vec4<f32>(f32(tint), 0.80 + 0.16 * fract(f32(tint) + hash21(inst.xz * 1.7) * 0.9), t, fade);
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let u = clamp(i.uv.x, 0.03, 0.97);
  let v = clamp(i.uv.y, 0.03, 0.97);
  let auv = vec2<f32>((i.tile.x + u) / ${(c.shapes * c.az).toFixed(1)}, (i.tile.y + v) / ${c.el.toFixed(1)});
  let tex = textureSample(tTreeAtlas, treeSamp, auv);
  if (tex.a < 0.34) { discard; }
  let dth = fract(sin(dot(floor(i.pos.xy), vec2<f32>(12.9898, 78.233))) * 43758.5453);
  if (i.info.z < 0.999) { if (dth <= 1.0 - i.info.z) { discard; } }
  else if (dth > i.info.w) { discard; }
  ${arrW('TINT', TREE_TINTS)}
  let alb = tex.rgb * 5.0 * TINT[min(u32(i.info.x), ${TREE_TINTS.length - 1}u)] * i.info.y;
  // Cancel the dawn direction stored in the atlas before relighting.
  let viewXZ = normalize(G.camPos.xyz - i.wpos).xz;
  let relight = (1.0 + 0.42*dot(viewXZ, SUN_DIR.xz)) / (1.0 + 0.42*dot(viewXZ, vec3<f32>(0.856,0.242,0.457).xz));
  return finish(alb * GAIN * relight, i.wpos, i.pos.xy);
}`;
const WGSL_POINT = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) col: vec3<f32>, @location(3) @interpolate(flat) info: vec2<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(3) vc: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let code = u32(inst.w + 0.5);
  let a = f32(code & 255u) * (6.2831853 / 256.0);
  let c = cos(a); let sn = sin(a);
  let wp = inst.xyz + vec3<f32>(p.x * c + p.z * sn, p.y, -p.x * sn + p.z * c);
  var far = array<f32, ${POINT_FAR.length}>(${POINT_FAR.map(fl).join(', ')});
  let fd = far[min(code >> 8u, ${POINT_FAR.length - 1}u)];
  let d = distance(inst.xz, G.camPos.xz);
  o.pos = G.viewProj * vec4<f32>(wp - G.camPos.xyz, 1.0); o.wpos = wp; o.col = vc;
  o.nrm = vec3<f32>(nrm.x * c + nrm.z * sn, nrm.y, -nrm.x * sn + nrm.z * c);
  o.info = vec2<f32>(hash21(inst.xz * 0.71), 1.0 - smoothstep(fd * 0.85, fd, d));
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  ditherDiscard(i.pos.xy, i.info.y);
  let n = faceCamRel(normalize(i.nrm), i.wpos - G.camPos.xyz);
  var alb = i.col;
  if (i.col.x >= 3.0) {
    ${arrW('LAMP', LAMPS)}
    let slot = u32(i.col.x - 2.5);
    let on = select(select(2u, 1u, i.info.x < 0.58), 0u, i.info.x < 0.5);
    let lamp = LAMP[min(slot, 2u)];
    if (slot == on) { return finish(lamp, i.wpos, i.pos.xy); }
    return finish(shade(lamp * 0.01, n), i.wpos, i.pos.xy);
  }
  if (i.col.x > 1.0 && i.col.x < 2.0) {
    alb = vec3<f32>(i.col.x - 1.0, i.col.yz);
    return finish(shade(alb, n) + alb * ${LAMP_HEAD('i.info.x')}, i.wpos, i.pos.xy);
  }
  if (i.col.x >= 2.0) {
    ${arrW('SIGN', SIGN_COLS)}
    alb = SIGN[u32(i.info.x * 37.0) % ${SIGN_COLS.length}u];
  }
  let R = reflect(normalize(i.wpos - G.camPos.xyz), n);
  return finish(shade(alb, n) + SUN_COL * 0.04 * pow(max(dot(R, SUN_DIR), 0.0), 20.0), i.wpos, i.pos.xy);
}`;

// The night sky over the city: the few dozen stars bright enough to get through Seoul's glow, and the moon where the
// night light comes from (SUN_DIR after dark), drawn a little larger than life (0.9 degrees). One star at most per
// cell of a cube-map grid (48 a face), placed
// inside the cell, a pixel or two across whatever the screen (pw: the angle of a pixel), twinkling a little;
// faded into the haze towards the horizon and hidden by cloud. vis: 0 until the sun is 8 degrees under, 1 from 14.
const nightSky = W => {
  const v2 = W ? 'vec2<f32>' : 'vec2', v3 = W ? 'vec3<f32>' : 'vec3', f = W ? 'f32' : 'float', L = W ? 'let' : 'float', V = W ? 'let' : 'vec3', V2 = W ? 'let' : 'vec2';
  const VAR = W ? 'var' : 'vec3', VARF = W ? 'var' : 'float', VARV2 = W ? 'var' : 'vec2';
  return `${W ? '' : 'float select(float a, float b, bool c) { return c ? b : a; }\n'}${W ? 'fn nightSky(d: vec3<f32>, pw: f32, vis: f32, time: f32, cloud: f32) -> vec3<f32>' : 'vec3 nightSky(vec3 d, float pw, float vis, float time, float cloud)'} {
  ${VAR} c = ${v3}(0.0);
  if (vis <= 0.0 || d.y <= 0.0) { return c; }
  ${L} clear = (1.0 - cloud) * vis;
  // stars
  ${V} a = abs(d);
  ${VARV2} uv = ${v2}(d.y, d.z) / a.x; ${VARF} face = select(1.0, 0.0, d.x > 0.0);
  if (a.y >= a.x && a.y >= a.z) { uv = ${v2}(d.x, d.z) / a.y; face = select(3.0, 2.0, d.y > 0.0); }
  else if (a.z >= a.x) { uv = ${v2}(d.x, d.y) / a.z; face = select(5.0, 4.0, d.z > 0.0); }
  ${V2} g = (uv * 0.5 + 0.5) * 48.0; ${V2} cell = floor(g) + ${v2}(face * 97.0, face * 13.0);
  ${L} h0 = hash21(cell); ${L} h1 = hash21(cell + ${v2}(17.3, 5.1)); ${L} h2 = hash21(cell + ${v2}(3.7, 29.9));
  if (h0 < 0.022) {
    ${V2} sp = floor(g) + 0.2 + 0.6 * ${v2}(h1, h2);
    ${V2} q = sp / 48.0 * 2.0 - 1.0;
    ${VAR} sd = ${v3}(select(-1.0, 1.0, face < 0.5), q.x, q.y);
    if (face > 1.5 && face < 3.5) { sd = ${v3}(q.x, select(-1.0, 1.0, face < 2.5), q.y); }
    else if (face > 3.5) { sd = ${v3}(q.x, q.y, select(-1.0, 1.0, face < 4.5)); }
    ${L} r = length(normalize(sd) - d) / max(pw, 1e-5);
    ${L} b = (0.10 + 1.6 * pow(h0 / 0.022, 5.0)) * (0.82 + 0.18 * sin(time * (2.0 + 5.0 * h1) + h2 * 6.2832));
    ${V} tint = mix(${v3}(0.78, 0.86, 1.0), ${v3}(1.0, 0.86, 0.68), h1 * h2);
    c = c + tint * b * exp(-r * r * 1.1) * smoothstep(0.03, 0.25, d.y);
  }
  // the moon: a disc with its seas, a darker limb and a soft ring of light
  ${V} m = SUN_DIR;
  if (m.y > 0.0) {
    ${L} R = 0.0078; ${V} dm = d - m; ${L} ang = length(dm);
    ${V} e1 = normalize(cross(m, ${v3}(0.0, 1.0, 0.0))); ${V} e2 = cross(e1, m);
    ${V2} mu = ${v2}(dot(dm, e1), dot(dm, e2)) / R;
    ${L} disc = 1.0 - smoothstep(R - pw, R + pw, ang);
    ${L} seas = 0.80 + 0.20 * vnoise(mu * 1.7 + ${v2}(4.0, 9.0)) - 0.12 * smoothstep(0.35, 0.6, vnoise(mu * 1.1 + ${v2}(1.0, 2.0)));
    ${L} limb = 1.0 - 0.18 * dot(mu, mu);
    c = c + ${v3}(1.0, 0.96, 0.88) * (0.75 * disc * seas * limb) + ${v3}(0.55, 0.65, 0.9) * 0.004 * exp(-ang / 0.03);
  }
  return c * clear;
}
`;
};
const WGSL_BG = WGSL_GLOBAL + `
struct Bg { f: vec4<f32>, r: vec4<f32>, u: vec4<f32>, h: vec4<f32> };
@group(0) @binding(4) var<uniform> BG: Bg;
@group(0) @binding(5) var tHorizon: texture_2d<f32>;
@group(0) @binding(6) var hSamp: sampler;
struct VO { @builtin(position) pos: vec4<f32>, @location(0) ndc: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var o: VO;
  o.pos = vec4<f32>(p[i], 0.99999, 1.0); o.ndc = p[i];
  return o;
}
${nightSky(true)}
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let d = normalize(BG.f.xyz + BG.r.xyz * i.ndc.x + BG.u.xyz * i.ndc.y);
  let el = asin(clamp(d.y, -1.0, 1.0));
  let pw = length(fwidth(d));
  // pure sky: the horizon silhouette is real geometry (coarse basemap + tiles); fog colour below the horizon blends
  // the sky above the horizon is worked out for every pixel and chosen after, so derivatives stay defined at the edge
  let du = normalize(vec3<f32>(d.x, max(d.y, 1e-4), d.z));
  let cl = clouds(du, G.camPos.xyz, G.sun.w, 5);
  let up = mix(skyDome(du), cl.rgb, cl.a) + nightSky(du, pw, BG.h.w, G.sun.w, cl.a);
  let rad = select(airCol(d), up, d.y > 0.0);
  let c = toneMap(rad);
  let n = fract(sin(dot(floor(i.pos.xy), vec2<f32>(12.9898, 78.233))) * 43758.5453) - 0.5;
  return vec4<f32>(c + vec3<f32>(n / 255.0), ${SKY_DIST.toFixed(1)});
}`;

const WGSL_BASEWATER = WGSL_GLOBAL + farWater(waterWithLights(true)) + `
struct VW { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) rel: vec3<f32> };
@vertex fn vs(@location(0) p: vec3<f32>) -> VW {
  var o: VW;
  o.pos = G.viewProj * vec4<f32>(p - G.camPos.xyz, 1.0); o.wpos = p; o.rel = p - G.camPos.xyz;
  return o;
}
@fragment fn fs(i: VW) -> @location(0) vec4<f32> {
  let alb = srgb2lin(vec3<f32>(0.42, 0.50, 0.44));
  return finish(waterRad(alb, i.wpos, i.rel, dpdx(i.wpos.xz), dpdy(i.wpos.xz), G.sun.w), i.wpos, i.pos.xy);
}`;

async function makeWGPU(device, stage, atlas, area, treeAtlas, leafPixels) {
  const canvas = document.createElement('canvas');
  stage.appendChild(canvas);
  const fmt = navigator.gpu.getPreferredCanvasFormat();
  const ctx = canvas.getContext('webgpu');
  ctx.configure({ device, format: fmt, alphaMode: 'opaque' });
  const post = POST_ON ? makePostWGPU(device, fmt) : null, sfmt = post ? post.sceneFmt : fmt;
  function mkTexArray(arr, size, layers, levels) {
    const tex = device.createTexture({ size: [size, size, layers], format: 'rgba8unorm-srgb', mipLevelCount: levels, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (let lv = 0; lv < levels; lv++) {
      const w = size >> lv;
      for (let l = 0; l < layers; l++) device.queue.writeTexture({ texture: tex, mipLevel: lv, origin: [0, 0, l] }, arr[lv][l], { bytesPerRow: w * 4, rowsPerImage: w }, { width: w, height: w, depthOrArrayLayers: 1 });
    }
    return tex.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: levels, baseArrayLayer: 0, arrayLayerCount: layers });
  }
  const wallsView = mkTexArray(atlas.walls, atlas.wallSize, atlas.wallLayers, atlas.wallLevels);
  const roofsView = mkTexArray(atlas.roofs, atlas.roofSize, atlas.roofLayers, atlas.roofLevels);
  const atlasSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 4 });
  // horizon band panorama (not a sphere mesh): sampled by world ray direction in a full-screen pass
  let horizonCfg = null, horizonView, horizonSampler;
  if (atlas.horizon) {
    const hz = atlas.horizon;
    const hTex = device.createTexture({ size: [hz.w, hz.h, 1], format: 'rgba8unorm-srgb', mipLevelCount: hz.levels, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (let lv = 0; lv < hz.levels; lv++) {
      const w = Math.max(1, hz.w >> lv), h = Math.max(1, hz.h >> lv);
      device.queue.writeTexture({ texture: hTex, mipLevel: lv }, hz.mips[lv], { bytesPerRow: w * 4, rowsPerImage: h }, { width: w, height: h, depthOrArrayLayers: 1 });
    }
    horizonView = hTex.createView();
    horizonSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'clamp-to-edge', maxAnisotropy: 2 });
    horizonCfg = { elMin: hz.elMin, elMax: hz.elMax, k: 1 / (hz.elMax - hz.elMin) };
  } else {
    const dummy = device.createTexture({ size: [1, 1, 1], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: dummy }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, { width: 1, height: 1 });
    horizonView = dummy.createView();
    horizonSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }
  const boundary = device.createTexture({ size: [area.size, area.size], format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: boundary }, area.field, { bytesPerRow: area.size }, [area.size, area.size]);
  const leafLevels = mipChainRGBA(leafPixels ?? makeLeafPixels(), 256, 256);
  const leafTexture = device.createTexture({ size: [256, 256], format: 'rgba8unorm', mipLevelCount: leafLevels.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  for (let i = 0; i < leafLevels.length; i++) {
    const lv = leafLevels[i];
    device.queue.writeTexture({ texture: leafTexture, mipLevel: i }, lv.data, { bytesPerRow: lv.w * 4 }, { width: lv.w, height: lv.h });
  }
  const leafView = leafTexture.createView();
  const leafSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  let treeView, treeSamp, hasImpostors = !!treeAtlas;
  if (treeAtlas) {
    const levels = mipChainRGBA(treeAtlas.data, treeAtlas.width, treeAtlas.height);
    const tex = device.createTexture({ size: [treeAtlas.width, treeAtlas.height], format: 'rgba8unorm-srgb', mipLevelCount: levels.length, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (let i = 0; i < levels.length; i++) {
      const lv = levels[i];
      device.queue.writeTexture({ texture: tex, mipLevel: i }, lv.data, { bytesPerRow: lv.w * 4 }, { width: lv.w, height: lv.h });
    }
    treeView = tex.createView();
    treeSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  } else {
    const dummy = device.createTexture({ size: [1, 1], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: dummy }, new Uint8Array(4), { bytesPerRow: 4 }, [1, 1]);
    treeView = dummy.createView();
    treeSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }
  const globalBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 10, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 11, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 12, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 13, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 14, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 15, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 16, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 17, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ] });
  const tileBGL = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [globalBGL, tileBGL] });
  const bgTileBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgTileBg = device.createBindGroup({ layout: tileBGL, entries: [{ binding: 0, resource: { buffer: bgTileBuf } }] });
  const gubo = device.createBuffer({ size: 128 + LIGHT_VEC4S * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgbuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgdata = new Float32Array(16);
  // what the river and wet roads mirror (water.js): the last frame's camera and its picture (post.js), and the waves
  const prevBuf = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), prevData = new Float32Array(20);
  const noPrev = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING }).createView();
  const mips = waveMips(), waves = device.createTexture({ size: [mips[0].size, mips[0].size], mipLevelCount: mips.length, format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  mips.forEach((m, i) => device.queue.writeTexture({ texture: waves, mipLevel: i }, m.data, { bytesPerRow: m.size * 4 }, [m.size, m.size]));
  const signs = wordMips(), words = device.createTexture({ size: [signs[0].width, signs[0].height], mipLevelCount: signs.length, format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
  signs.forEach((c, i) => device.queue.copyExternalImageToTexture({ source: c }, { texture: words, mipLevel: i }, [c.width, c.height]));
  const globalGroup = prev => device.createBindGroup({ layout: globalBGL, entries: [
    { binding: 13, resource: { buffer: prevBuf } }, { binding: 14, resource: prev }, { binding: 15, resource: waves.createView() }, { binding: 17, resource: words.createView() },
    { binding: 16, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: LITE ? 2 : 8, addressModeU: 'repeat', addressModeV: 'repeat' }) },
    { binding: 0, resource: { buffer: gubo } }, { binding: 1, resource: wallsView }, { binding: 2, resource: roofsView }, { binding: 3, resource: atlasSamp },
    { binding: 7, resource: boundary.createView() },
    { binding: 8, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' }) },
    { binding: 4, resource: { buffer: bgbuf } }, { binding: 5, resource: horizonView }, { binding: 6, resource: horizonSampler },
    { binding: 9, resource: leafView }, { binding: 10, resource: leafSamp },
    { binding: 11, resource: treeView }, { binding: 12, resource: treeSamp },
  ] });
  let gbg = globalGroup(noPrev);
  const planLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} }
  ] });
  const emptyCover = device.createTexture({size:[1,1], format:'rg8unorm', usage:GPUTextureUsage.TEXTURE_BINDING}).createView();
  const terrainLayout = device.createPipelineLayout({ bindGroupLayouts: [globalBGL, tileBGL, planLayout] });
  const mk = (code, vbl) => device.createRenderPipeline({
    layout: code === WGSL_TERRAIN ? terrainLayout : layout, vertex: { module: device.createShaderModule({ code: dynWGSL(code) }), entryPoint: 'vs', buffers: vbl },
    fragment: { module: device.createShaderModule({ code: dynWGSL(code) }), entryPoint: 'fs', targets: [{ format: sfmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: 4 },
  });
  const pBuilding = mk(WGSL_BUILDING, [{ arrayStride: 16, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }, { shaderLocation: 1, offset: 8, format: 'unorm16x4' }] }]);
  const pColored = mk(WGSL_COLORED, [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }] }, { arrayStride: 4, attributes: [{ shaderLocation: 1, offset: 0, format: 'unorm8x4' }] }]);
  const pTerrain = mk(WGSL_TERRAIN, [{ arrayStride: GROUND_FLOATS * 4, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x4' }] }]);
  const vblInst = [{ arrayStride: PROPS.stride, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 3, offset: 24, format: 'float32x3' }] }, { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }] }];
  const pLandmark = mk(WGSL_LANDMARK, [{ arrayStride: 16, attributes: [{ shaderLocation: 0, offset: 0, format: 'snorm16x4' }, { shaderLocation: 1, offset: 8, format: 'snorm8x4' }, { shaderLocation: 2, offset: 12, format: 'unorm8x4' }] }]);
  const pTreeNear = mk(WGSL_TREE(true), vblInst), pTreeFar = mk(WGSL_TREE(false), vblInst), pPoint = mk(WGSL_POINT, vblInst);
  const pTreeImpostor = hasImpostors ? mk(wgslTreeImpostor(treeAtlas), [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }] }]) : null;
  const pBg = device.createRenderPipeline({
    layout,
    vertex: { module: device.createShaderModule({ code: dynWGSL(WGSL_BG) }), entryPoint: 'vs' },
    fragment: { module: device.createShaderModule({ code: dynWGSL(WGSL_BG) }), entryPoint: 'fs', targets: [{ format: sfmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
    multisample: { count: 4 },
  });
  // basemap is a colour-only underlay: no depth write/test, so detail tiles always paint over it regardless
  // of small height differences between the coarse mesh and the fine tile terrain
  const terrainPipeline = writeDepth => device.createRenderPipeline({
    layout,
    vertex: { module: device.createShaderModule({ code: dynWGSL(WGSL_BASEMAP) }), entryPoint: 'vs', buffers: [{ arrayStride: 28, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }, { shaderLocation: 2, offset: 24, format: 'unorm8x4' }] }] },
    fragment: { module: device.createShaderModule({ code: dynWGSL(WGSL_BASEMAP) }), entryPoint: 'fs', targets: [{ format: sfmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' /* from below it would hide the sky of a low eye */ },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: writeDepth, depthCompare: writeDepth ? 'less' : 'always' },
    multisample: { count: 4 },
  });
  const pBasemap = terrainPipeline(false);
  const pOuterTerrain = terrainPipeline(true);
  const pBasemapWater = device.createRenderPipeline({
    layout,
    vertex: { module: device.createShaderModule({ code: dynWGSL(WGSL_BASEWATER) }), entryPoint: 'vs', buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] },
    fragment: { module: device.createShaderModule({ code: dynWGSL(WGSL_BASEWATER) }), entryPoint: 'fs', targets: [{ format: sfmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
    multisample: { count: 4 },
  });
  const glitterModule = device.createShaderModule({ code: dynWGSL(glitterWGSL(WGSL_GLOBAL, WGSL_WATER, BRIDGE_PAL)) });
  const pGlitter = device.createRenderPipeline({
    layout, vertex: { module: glitterModule, entryPoint: 'vs', buffers: [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] }] },
    // laid over the picture as light (a screen: what is bright already gains less); alpha, the distance, stays
    fragment: { module: glitterModule, entryPoint: 'fs', targets: [{ format: sfmt, blend: { color: { srcFactor: 'one-minus-dst', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
    primitive: { topology: 'triangle-strip', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' }, multisample: { count: 4 },
  });
  // the paint on the streets (roads.js), laid over the ground; alpha, the distance, stays
  const lettersBGL = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} }] });
  let letters = null, lettersBG = null;
  const strokeModule = device.createShaderModule({ code: dynWGSL(strokeWGSL(WGSL_GLOBAL)) });
  const pStroke = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [globalBGL, tileBGL, lettersBGL] }),
    vertex: { module: strokeModule, entryPoint: 'vs', buffers: [{ arrayStride: 40, stepMode: 'instance', attributes: STROKE_LAYOUT.map((n, i) => ({ shaderLocation: i, offset: i * 16, format: 'float32x' + n })) }] },
    fragment: { module: strokeModule, entryPoint: 'fs', targets: [{ format: sfmt, blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
    primitive: { topology: 'triangle-strip', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' }, multisample: { count: 4 },
  });
  // the islands' light after dark (glow.js), added to the picture like the glitter
  const glowModule = device.createShaderModule({ code: dynWGSL(glowWGSL(WGSL_GLOBAL)) });
  const pGlow = device.createRenderPipeline({
    layout, vertex: { module: glowModule, entryPoint: 'vs', buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }] }, { arrayStride: 4, attributes: [{ shaderLocation: 1, offset: 0, format: 'unorm8x4' }] }] },
    fragment: { module: glowModule, entryPoint: 'fs', targets: [{ format: sfmt, blend: { color: { srcFactor: 'one-minus-dst', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' }, multisample: { count: 4 },
  });
  const wbuf = (data, usage) => {
    const len = data.byteLength, size = Math.max(4, (len + 3) & ~3);
    const b = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    if (len === size) device.queue.writeBuffer(b, 0, data);
    else { const pad = new Uint8Array(size); pad.set(new Uint8Array(data.buffer, data.byteOffset, len)); device.queue.writeBuffer(b, 0, pad); }
    return b;
  };
  const propVB = wbuf(PROPS.data, GPUBufferUsage.VERTEX);
  const glitter = glitterLights(SPANS), glitterVB = wbuf(glitter, GPUBufferUsage.VERTEX);
  const gdata = new Float32Array(32 + LIGHT_VEC4S * 4);
  let msaaTex, depthTex, msaaView, depthView;
  function resize(pixels = 1600000) {   // pixels: at most so many (pace.js)
    const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(pixels / Math.max(1, canvas.clientWidth * canvas.clientHeight)));
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h || !msaaTex) {
      canvas.width = w; canvas.height = h;
      if (msaaTex) msaaTex.destroy(); if (depthTex) depthTex.destroy();
      msaaTex = device.createTexture({ size: [w, h], sampleCount: 4, format: sfmt, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      depthTex = device.createTexture({ size: [w, h], sampleCount: 4, format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      msaaView = msaaTex.createView(); depthView = depthTex.createView();
    }
    if (post?.resize(w, h)) { gbg = globalGroup(post.picture); prevData[19] = 0; }
  }
  return {
    kind: 'webgpu', canvas, resize,
    distanceAt: async (u, v) => post ? post.distanceAt(u, v) : null,
    /** The last frame again with the rain moved on: only the finishing pass is drawn. */
    rainOn(st) { if (post) { const enc = device.createCommandEncoder(); post.finish(enc, st, ctx.getCurrentTexture().createView()); device.queue.submit([enc.finish()]); } },
    buildCover(bytes) {
      const tex = device.createTexture({size:[128,128], format:'rgba8unorm', usage:GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
      device.queue.writeTexture({texture:tex}, unpackCover(bytes), {bytesPerRow:512}, [128,128]);
      return tex.createView();
    },
    makeUbo(e, alpha = 1) {
      const buf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const data = new Float32Array([e.originX - MARGIN, e.originZ - MARGIN, e.qRange, alpha, e.originX, e.originZ, 0, 0]);
      device.queue.writeBuffer(buf, 0, data);
      const bg = device.createBindGroup({ layout: tileBGL, entries: [{ binding: 0, resource: { buffer: buf } }] });
      return { alpha, buf, bg, data, setAlpha(a, start = 0) { this.alpha = a; this.start = start; this.data[7] = start; this.data[3] = a; device.queue.writeBuffer(this.buf, 0, this.data); }, destroy() { this.buf.destroy(); } };
    },
    buildTerrain(e, bytes) {
      const { vdata, idx, size, plan, grid, top } = decodeTerrain(e, bytes);
      const tex = device.createTexture({size:[size,size], format:'rg8unorm', usage:GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
      device.queue.writeTexture({texture:tex}, plan, {bytesPerRow:size*2}, [size,size]);
      const surface = device.createBindGroup({layout:planLayout, entries:[{binding:0,resource:tex.createView()},{binding:1,resource:e.cover ?? emptyCover}]});
      const vb = wbuf(vdata, GPUBufferUsage.VERTEX), ib = wbuf(idx, GPUBufferUsage.INDEX);
      return { type: 'terrain', surface, grid, top, vb, ib, format: 'uint16', indexCount: idx.length, destroy() { tex.destroy(); vb.destroy(); ib.destroy(); } };
    },
    buildRoads({ ground, index, strokes, count }) {
      const vb = wbuf(ground, GPUBufferUsage.VERTEX), ib = wbuf(index, GPUBufferUsage.INDEX), strokeVB = wbuf(strokes, GPUBufferUsage.VERTEX);
      return { vb, ib, format: index.BYTES_PER_ELEMENT === 4 ? 'uint32' : 'uint16', indexCount: index.length, strokeVB, strokes: count, destroy() { vb.destroy(); ib.destroy(); strokeVB.destroy(); } };
    },
    setLetters(levels) {
      letters?.destroy();
      letters = device.createTexture({ size: [levels[0].width, levels[0].height], mipLevelCount: levels.length, format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      levels.forEach((c, i) => device.queue.copyExternalImageToTexture({ source: c }, { texture: letters, mipLevel: i }, [c.width, c.height]));
      lettersBG = device.createBindGroup({ layout: lettersBGL, entries: [{ binding: 0, resource: letters.createView() }] });
    },
    buildBasemap(bytes) {
      const vb = wbuf(bytes.vertices, GPUBufferUsage.VERTEX), ib = wbuf(bytes.indices, GPUBufferUsage.INDEX);
      const wvb = bytes.waterVertexCount ? wbuf(bytes.waterVertices, GPUBufferUsage.VERTEX) : null;
      const wib = bytes.waterIndexCount ? wbuf(bytes.waterIndices, GPUBufferUsage.INDEX) : null;
      return { type: 'basemap', vb, ib, indexCount: bytes.indexCount, waterVB: wvb, waterIB: wib, waterIndexCount: bytes.waterIndexCount || 0, destroy() { vb.destroy(); ib.destroy(); wvb?.destroy(); wib?.destroy(); } };
    },
    buildColored(e, bytes, part) {
      const n = part.count, m = part.indexCount;
      const posVB = wbuf(bytes.subarray(0, n * 8), GPUBufferUsage.VERTEX), colVB = wbuf(bytes.subarray(n * 8, n * 12), GPUBufferUsage.VERTEX), ib = wbuf(bytes.subarray(n * 12, n * 12 + m * 2), GPUBufferUsage.INDEX);
      return { type: 'colored', posVB, colVB, ib, indexCount: m, destroy() { posVB.destroy(); colVB.destroy(); ib.destroy(); } };
    },
    buildBuilding(bytes, part) {
      const n = part.count, m = part.indexCount;
      const vb = wbuf(bytes.subarray(0, n * 16), GPUBufferUsage.VERTEX), ib = wbuf(bytes.subarray(n * 16, n * 16 + m * 2), GPUBufferUsage.INDEX);
      return { type: 'building', vb, ib, indexCount: m, destroy() { vb.destroy(); ib.destroy(); } };
    },
    buildLandmarkSet(file) {
      let gone = false;
      const own = [];
      const levelBufs = (vdata, levels, i32) => {
        const vb = wbuf(vdata, GPUBufferUsage.VERTEX);
        return { vb, fmt: i32 ? 'uint32' : 'uint16', levels: levels.map(l => ({ until: l.until, ni: l.ni, ib: wbuf(l.idata, GPUBufferUsage.INDEX) })) };
      };
      const free = r => { r.vb.destroy(); for (const l of r.levels) l.ib.destroy(); };
      const chunks = file.chunks.map(ch => {
        const buf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(buf, 0, new Float32Array([ch.c[0], ch.c[1], ch.c[2], 1, ch.h[0], ch.h[1], ch.h[2], 0]));
        own.push(buf);
        const bg = device.createBindGroup({ layout: tileBGL, entries: [{ binding: 0, resource: { buffer: buf } }] });
        let far = null;
        if (ch.far) { const r = levelBufs(ch.far.vdata, [{ until: ch.far.until, ni: ch.far.ni, idata: ch.far.idata }], ch.far.i32); far = { vb: r.vb, fmt: r.fmt, ib: r.levels[0].ib, ni: ch.far.ni, until: ch.far.until, all: r }; }
        return { c: ch.c, r: ch.r, i32: ch.near.i32, bg, far, near: null };
      });
      return {
        type: 'lmset', chunks,
        setNear(i, data) {
          if (gone) return;
          const ch = chunks[i]; if (ch.near) free(ch.near);
          ch.near = levelBufs(data.vdata, data.levels, ch.i32);
        },
        dropNear(i) { const ch = chunks[i]; if (ch.near) { free(ch.near); ch.near = null; } },
        destroy() { gone = true; for (const b of own) b.destroy(); for (const ch of chunks) { if (ch.far) free(ch.far.all); if (ch.near) free(ch.near); } },
      };
    },
    buildTrees(td, bytes) { const { inst, kinds } = decodeInstances(td, bytes, true); const vb = wbuf(inst, GPUBufferUsage.VERTEX); return { type: 'tree', vb, count: kinds.length, ...treeGroups(kinds, inst, td.entry.centerX, td.entry.centerZ), destroy() { vb.destroy(); } }; },
    buildPoints(td, bytes) { const { inst, kinds } = decodeInstances(td, bytes, false); const vb = wbuf(inst, GPUBufferUsage.VERTEX); return { type: 'point', vb, count: kinds.length, groups: instanceGroups(kinds, inst, td.entry.centerX, td.entry.centerZ), destroy() { vb.destroy(); } }; },
    render(st) {
      const { eye, target, vp, now, tiles, landmarks, basemap, basemapUbo } = st;
      const light = st.light ?? DEFAULT_LIGHT, clear = clearOf(light);
      gdata.set(relativeVP(vp, eye), 0); gdata.set([eye[0], eye[1], eye[2], 1], 16); gdata.set([-0.52, 0.78, 0.34, now * 0.001], 20);
      gdata.set([0.043, 0.055, 0.075, 4800], 24); gdata.set(area.transform, 28); packLight(light, gdata.subarray(32));
      device.queue.writeBuffer(gubo, 0, gdata);
      device.queue.writeBuffer(prevBuf, 0, prevData);
      prevData.set(relVP, 0); prevData.set([eye[0], eye[1], eye[2], post ? 1 : 0], 16);
      {
        const fwd = v3.norm(v3.sub(target, eye));
        const rgt = v3.norm(v3.cross(fwd, [0, 1, 0]));
        const upv = v3.cross(rgt, fwd);
        const aspect = canvas.width / Math.max(1, canvas.height), th = Math.tan(25 * Math.PI / 180);
        bgdata.set(fwd, 0); bgdata.set(v3.scale(rgt, th * aspect), 4); bgdata.set(v3.scale(upv, th), 8);
        bgdata.set([horizonCfg ? horizonCfg.elMin : 0, horizonCfg ? horizonCfg.elMax : 1, horizonCfg ? horizonCfg.k : 1, nightSkyVis(light)], 12);
        device.queue.writeBuffer(bgbuf, 0, bgdata);
      }
      const swap = ctx.getCurrentTexture().createView();
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: msaaView, resolveTarget: post ? post.target : swap, clearValue: { r: clear[0], g: clear[1], b: clear[2], a: post ? SKY_DIST : 1 }, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      });
      pass.setBindGroup(0, gbg);
      if (horizonCfg) { pass.setBindGroup(1, bgTileBg); pass.setPipeline(pBg); pass.draw(3); }
      let tris = 0; PROP_STATS.tris = PROP_STATS.acc; PROP_STATS.acc = 0;
      if (basemap && basemapUbo) {
        pass.setPipeline(pBasemap); pass.setBindGroup(1, basemapUbo.bg);
        pass.setVertexBuffer(0, basemap.vb); pass.setIndexBuffer(basemap.ib, 'uint32');
        const underlay = basemap.underlayCount ?? basemap.indexCount;
        pass.drawIndexed(underlay);
        if (underlay < basemap.indexCount) {
          pass.setPipeline(pOuterTerrain);
          pass.drawIndexed(basemap.indexCount - underlay, 1, underlay);
        }
        tris += basemap.indexCount / 3;
        if (basemap.waterIndexCount) {
          pass.setPipeline(pBasemapWater); pass.setVertexBuffer(0, basemap.waterVB); pass.setIndexBuffer(basemap.waterIB, 'uint32');
          pass.drawIndexed(basemap.waterIndexCount); tris += basemap.waterIndexCount / 3;
        }
      }
      for (const td of tiles) {
        const bg = td.baseUbo.bg;
        if (td.terrain) { const mesh = td.roads ?? td.terrain; pass.setPipeline(pTerrain); pass.setBindGroup(2, td.terrain.surface); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, mesh.vb); pass.setIndexBuffer(mesh.ib, mesh.format); pass.drawIndexed(mesh.indexCount); tris += mesh.indexCount / 3; }
        if (td.ground) { pass.setPipeline(pColored); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, td.ground.posVB); pass.setVertexBuffer(1, td.ground.colVB); pass.setIndexBuffer(td.ground.ib, 'uint16'); pass.drawIndexed(td.ground.indexCount); tris += td.ground.indexCount / 3; }
        tris += propDraws(td, eye, (kind, near, range, g, buf) => {
          if (kind === 'tree' && !near && hasImpostors) {
            pass.setPipeline(pTreeImpostor); pass.setBindGroup(1, bg);
            pass.setVertexBuffer(0, buf.vb); pass.draw(6, g.count, 0, g.first);
            return;
          }
          pass.setPipeline(kind === 'point' ? pPoint : near ? pTreeNear : pTreeFar); pass.setBindGroup(1, bg);
          pass.setVertexBuffer(0, propVB); pass.setVertexBuffer(1, buf.vb); pass.draw(range[1], g.count, range[0], g.first);
        }, vp, hasImpostors);
        for (const recs of td.visuals.values()) for (const rec of recs) {
          if (rec.alpha <= 0) continue;
          pass.setPipeline(pBuilding); pass.setBindGroup(1, rec.ubo.bg); pass.setVertexBuffer(0, rec.res.vb); pass.setIndexBuffer(rec.res.ib, 'uint16');
          pass.drawIndexed(rec.res.indexCount); tris += rec.res.indexCount / 3;
        }
      }
      for (const lm of landmarks) {
        if (lm.res?.type === 'lmset') {
          pass.setPipeline(pLandmark);
          tris += landmarkDraws(lm.res, eye, vp, (ch, vb, lv) => {
            pass.setBindGroup(1, ch.bg); pass.setVertexBuffer(0, vb.vb); pass.setIndexBuffer(lv.ib, vb.fmt); pass.drawIndexed(lv.ni);
          });
          continue;
        }
        pass.setPipeline(pColored); pass.setBindGroup(1, lm.ubo.bg); pass.setVertexBuffer(0, lm.res.posVB); pass.setVertexBuffer(1, lm.res.colVB); pass.setIndexBuffer(lm.res.ib, 'uint16');
        pass.drawIndexed(lm.res.indexCount); tris += lm.res.indexCount / 3;
      }
      for (const td of tiles) if (td.roads?.strokes) {
        pass.setPipeline(pStroke); pass.setBindGroup(1, td.baseUbo.bg); pass.setBindGroup(2, lettersBG); pass.setVertexBuffer(0, td.roads.strokeVB); pass.draw(4, td.roads.strokes); tris += td.roads.strokes * 2;
      }
      if (light.street > 0.01) for (const td of tiles) if (td.glow) {
        pass.setPipeline(pGlow); pass.setBindGroup(1, td.baseUbo.bg); pass.setVertexBuffer(0, td.glow.posVB); pass.setVertexBuffer(1, td.glow.colVB); pass.setIndexBuffer(td.glow.ib, 'uint16');
        pass.drawIndexed(td.glow.indexCount); tris += td.glow.indexCount / 3;
      }
      if (light.street > 0.01) { pass.setPipeline(pGlitter); pass.setBindGroup(1, bgTileBg); pass.setVertexBuffer(0, glitterVB); pass.draw(4, glitter.length / 4); }
      pass.end();
      if (post) post.run(enc, st, swap); device.queue.submit([enc.finish()]);
      return tris;
    },
  };
}

// ======================================================================
// WebGL2 / GLSL ES 3.00 fallback backend
// ======================================================================
const GLS_PRE = `#version 300 es
precision highp float;
precision highp int;
uniform mat4 uVP; uniform vec4 uCam; uniform vec4 uSun; uniform vec4 uFog; uniform vec4 uFog2; uniform vec4 uOrigin; uniform vec4 uMisc; uniform float uAlpha;
` + GLSL_LIGHT;
const GL_B_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aFac;
uniform mat4 uVP; uniform vec4 uOrigin; uniform vec4 uCam;
out vec3 vW; out float vH; out vec4 vFac; out vec3 vRel; out vec3 vOcc;
void main() {
  vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vH = p.y; vFac = aFac; vRel = p - uCam.xyz;
  uint oc = uint(floor(aPos.w * 65535.0 + 0.5));
  vOcc = vec3(float(oc & 63u) / 63.0, float((oc >> 6u) & 31u) / 31.0, float(oc >> 11u) + 1.0);
  uint sb = (uint(floor(aFac.z * 65535.0 + 0.5)) >> 6u) & 7u;
  gl_Position = uVP * vec4(p + normalize(uCam.xyz - p) * (float(sb) * 0.012) - uCam.xyz, 1.0);
}`;
const GL_B_FS = GLS_PRE + GLSL_FACADE + `
uniform highp sampler2DArray uWalls; uniform highp sampler2DArray uRoofs;
in vec3 vW; in float vH; in vec4 vFac; in vec3 vRel; in vec3 vOcc; out vec4 oC;
void main() {
  vec3 n = faceCamRel(normalize(cross(dFdx(vRel), dFdy(vRel))), vRel);
  uint m = uint(floor(vFac.z * 65535.0 + 0.5));
  int matId = int(m & 63u);
  uint seedU = (m >> 6u) & 1023u;
  uint kw = uint(floor(vFac.w * 65535.0 + 0.5));
  uint kind = kw & 3u, fam = (kw >> 2u) & 7u, gf = (kw >> 5u) & 3u; float roofLine = float(kw >> 8u);
  vec2 wuv = vFac.xy * 655.35 - vec2(16.0, 8.0);
  vec2 fw = fwidth(wuv), gx = dFdx(wuv), gy = dFdy(wuv); vec3 relX = dFdx(vRel), relY = dFdy(vRel);
  vec2 tP = fam == 5u ? wuv / vec2(5.0, 3.0) : wuv / 3.0;
  vec3 cWall = textureGrad(uWalls, vec3(tP, float(clamp(matId, 0, 12))), dFdx(tP), dFdy(tP)).rgb;
  vec2 ruv = vFac.xy * 3276.75;
  vec2 roofP = matId >= 28 ? ruv / 4.0 : ruv / 8.0;
  vec3 cRoof = textureGrad(uRoofs, vec3(roofP, float(clamp(matId - 12, 0, 21))), dFdx(roofP), dFdy(roofP)).rgb;
  // along the wall: x + z, or x - z on the walls that run across that (a 45 degree one would see no change in it)
  float widthA = fwidth(vW.x + vW.z), widthB = fwidth(vW.x - vW.z); bool across = n.x * n.z > 0.05;
  float along = across ? vW.x - vW.z : vW.x + vW.z;
  float paneFade = smoothstep(0.30, 0.85, max((across ? widthB : widthA) / 4.0, fwidth(vW.y) / 3.3));
  float unresolved = smoothstep(1.5,5.0,length(fwidth(vRel)));
  uint phase = kind == 2u ? (kw >> 2u) & 63u : seedU & 63u;
  float mask = 0.68 * (float(phase)+0.5)/64.0 + 0.32 * fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
  if (mask < uAlpha || mask >= uOrigin.w) discard;
  OCC = wallOcc(vOcc, wuv.y, kind == 0u);
  vec3 V = normalize(-vRel);
  // the wall's own frame: which way along it the bays count up, and how many metres a bay and a storey are
  vec3 right = normalize(vec3(n.z, 0.0, -n.x) + vec3(1e-5, 0.0, 0.0));
  vec2 ds = vec2(dot(relX, right), dot(relY, right)), dy = vec2(relX.y, relY.y);
  float perBay = dot(ds, ds) / (dot(ds, vec2(gx.x, gy.x)) + 1e-12), perStorey = dot(dy, dy) / (dot(dy, vec2(gx.y, gy.y)) + 1e-12);
  READ = perBay > 0.0 ? 1.0 : -1.0;
  vec3 rad;
  if (kind == 2u) rad = shade(vFac.xyz, n) + WIN_GLOW * 0.5 * (1.0 - abs(n.y));
  else if (kind == 1u) rad = shade(cRoof, n);
  else rad = facade(wuv, fw, gx, gy, cWall, float(matId), float(seedU), float(fam), float(gf), roofLine, n, right * READ, clamp(vec2(abs(perBay), abs(perStorey)), vec2(0.5), vec2(12.0)), V);
  // World-anchored window clusters survive the switch from boxes to facades.
  // None on a wall without windows: the gable of a slab of flats, also when it is a box (make_lqm.py FAR_BLANK).
  float panes = kind == 0u ? windowAt(wuv, fw, float(fam), float(gf), float(seedU), n) : (kw & 1024u) != 0u ? 0.0 : 1.0;
  if (kind != 1u && panes > 0.001 && (kind == 2u || LAMPS > 0.001) && abs(n.y) < 0.6) {
    vec2 uv = vec2(along, vW.y) / vec2(4.0,3.3);
    float seed = hash21(floor(uv));
    vec2 delta = abs(fract(uv) - vec2(0.5));
    float pane = 1.0 - smoothstep(0.15,0.39,max(delta.x,delta.y*1.36));
    // Keep the same window grid on proxy walls by day. Average subpixel panes to avoid shimmer.
    if (kind == 2u) {
      float coverage = mix(pane, 0.22, paneFade);
      vec3 glass = rad * vec3(0.23, 0.31, 0.38) + (HEMI_SKY + ENV_SKY) * 0.065;
      rad = mix(rad, glass, coverage * mix(0.96 - 0.21 * seed, 0.85, paneFade));
    }
    if (LAMPS > 0.001) {
      float distant = smoothstep(180.0,710.0,length(vRel));
      float lit = smoothstep(0.64,0.72,seed);
      vec3 hue = mix(vec3(1.0,0.63,0.30),vec3(0.60,0.81,1.0),step(0.88,seed));
      // Subpixel windows merge into a neighbourhood glow instead of sparkling on pan.
      vec3 rooms = hue * (0.018 * LAMPS + lit * switchOn(LAMPS, (1.0 - seed) / 0.36) * (pane * 1.05 + 0.05));
      vec3 block = vec3(0.046,0.029,0.015) * (0.5 + vnoise(vW.xz / 26.0));
      vec2 cluster = uv * 0.29;
      float groupSeed = hash21(floor(cluster));
      vec2 off = fract(cluster) - vec2(0.5);
      float spot = exp(-dot(off,off)*29.0) * smoothstep(0.48,0.79,groupSeed);
      vec3 windows = block * LAMPS + spot * switchOn(LAMPS, (1.0 - groupSeed) / 0.52) * mix(vec3(1.3,0.74,0.29), vec3(0.67,0.9,1.1),step(0.86,groupSeed));
      rad = rad + panes * distant * mix(rooms, windows, unresolved);
    }
  }
  if (WETNESS > 0.001) {
    rad = rad*(1.0-0.11*WETNESS) + SKY_HOR*WETNESS*(0.012+0.085*pow(1.0-clamp(dot(n,V),0.0,1.0),4.0));
  }
  oC = finish(rad, vW, gl_FragCoord.xy);
}`;
const GL_C_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aCol;
uniform mat4 uVP; uniform vec4 uOrigin; uniform vec4 uCam;
out vec3 vW; out vec4 vCol; out vec3 vRel; out vec3 vNrm; out vec2 vAux;
void main() {
  vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z);
  uint nw = uint(aPos.w * 65535.0 + 0.5);
  vec3 nrm = vec3(0.0);
  bool bridge = aCol.a * 255.0 > 10.5;
  vAux = bridge ? vec2(float(nw & 255u) / 255.0, float(nw >> 8u)) : vec2(0.0);
  if (nw != 0u && !bridge) {
    float nx = float(nw & 255u) / 127.5 - 1.0, nz = float((nw >> 8u) & 255u) / 127.5 - 1.0;
    nrm = vec3(nx, sqrt(max(0.0001, 1.0 - nx * nx - nz * nz)), nz);
  }
  vW = p; vCol = aCol; vRel = p - uCam.xyz; vNrm = nrm; gl_Position = uVP * vec4(p - uCam.xyz, 1.0);
}`;
const GL_C_FS = GLS_PRE + waterWithLights(false) + `
in vec3 vW; in vec4 vCol; in vec3 vRel; in vec3 vNrm; in vec2 vAux; out vec4 oC;
${bridgeLight(false).replaceAll('G_TIME', 'uSun.w')}
void main() {
  vec3 n = faceCamRel(normalize(cross(dFdx(vRel), dFdy(vRel))), vRel);
  if (dot(vNrm, vNrm) > 0.25) n = faceCamRel(normalize(vNrm), vRel);
  vec2 fw2 = fwidth(vW.xz);
  vec3 alb = srgb2lin(vCol.rgb); float mat = floor(vCol.a * 255.0 + 0.5);
  float floorWidth = fwidth(vW.y), fwAux = fwidth(vAux.x);
  if (mat == 8.0) {
    float glass = smoothstep(0.1, 0.24, fract(vW.y / 3.1)) * (1.0 - smoothstep(0.65, 0.83, fract(vW.y / 3.1)));
    alb *= mix(vec3(1.0), vec3(0.51, 0.62, 0.72), mix(glass, 0.55, smoothstep(0.5, 2.8, floorWidth)));
  } else if (mat > 0.5 && mat < 1.5) { float g = vnoise(vW.xz * 0.35) * 0.6 + vnoise(vW.xz * 1.3) * 0.4; alb = mix(vec3(dot(alb, vec3(0.2126, 0.7152, 0.0722))), alb, 0.72) * 0.85 * (0.72 + 0.56 * g); }
  else if (mat > 1.5 && mat < 2.5) {
    oC = finish(waterRad(alb, vW, vRel, dFdx(vW.xz), dFdy(vW.xz), uSun.w), vW, gl_FragCoord.xy); return;
  } else if ((mat > 2.5 && mat < 4.5) || (mat > 9.5 && mat < 10.5)) { alb *= (0.86 + 0.24 * vnoise(vW.xz * 1.8)) * (0.94 + 0.12 * vnoise(vW.xz * 0.07)); }
  else if (mat > 5.5 && mat < 6.5) { alb *= (0.84 + 0.24 * vnoise(vW.xz * 0.9 + vec2(0.0, vW.y * 0.15))) * (0.9 + 0.1 * vnoise(vW.xz * 0.05)); }
  else if (mat > 10.5) {
    vec3 day;
    if (mat > 12.5) { vec3 R = reflect(normalize(vRel), n); day = shade(alb, n) + SUN_COL * 0.06 * pow(max(dot(R, SUN_DIR), 0.0), 24.0); }
    else { alb *= (0.84 + 0.24 * vnoise(vW.xz * 0.9 + vec2(0.0, vW.y * 0.15))) * (0.9 + 0.1 * vnoise(vW.xz * 0.05)); day = shade(alb, n); }
    if (mat > 13.5 && mat < 14.5) {
      // Banpo fountain: runs after dark only. Streams fall along the sheet (aux.x), breaking up into spray below.
      float flow = vnoise(vec2(dot(vW.xz, vec2(0.359, 0.933)) * 2.6, vAux.x * 7.0 - uSun.w * 1.6)) * 0.65
        + vnoise(vec2(dot(vW.xz, vec2(0.359, 0.933)) * 0.7 + 31.0, vAux.x * 3.0 - uSun.w * 0.9)) * 0.35;
      float streams = mix(smoothstep(0.34, 0.66, flow), 0.5, smoothstep(0.12, 0.5, max(fw2.x, fw2.y)));
      float cover = STREET_ON * streams * mix(0.85, 0.34, vAux.x) * (1.0 - smoothstep(0.86, 1.0, vAux.x));
      if (fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715)))) >= cover) discard;
      day = day * 0.08;
    }
    oC = finish(day + bridgeLight(alb, n, vW, vAux, fwAux, mat), vW, gl_FragCoord.xy); return;
  }
  else if (mat > 8.5 && mat < 9.5) {
    float on = lampOn(STREET_ON, hash21(floor(vW.xz / 24.0)));
    oC = finish(shade(alb, n) + vec3(1.0, 0.72, 0.42) * 6.5 * on, vW, gl_FragCoord.xy); return;
  }
  else if (mat > 6.5 && mat < 7.5) {
    vec3 R = reflect(normalize(vRel), n);
    oC = finish(shade(alb, n) + SUN_COL * 0.06 * pow(max(dot(R, SUN_DIR), 0.0), 24.0), vW, gl_FragCoord.xy); return;
  }
  bool road = (mat > 2.5 && mat < 3.5) || (mat > 9.5 && mat < 10.5);
  if (road) alb *= 1.0-0.30*WETNESS; else if (mat > 3.5 && mat < 4.5) alb *= 1.0-0.28*WETNESS;
  vec3 rad = shade(alb, n) + (road ? ${ROAD('vW')} : alb * ${STREET('vW')} * ((mat > 3.5 && mat < 4.5) ? 0.35 + 0.65 * pow(vnoise(vW.xz / 14.0), 2.0) : 0.0));
  if (WETNESS > 0.01 && mat > 2.5 && (mat < 4.5 || road)) rad = wetGround(rad, vW, WETNESS * (road ? 1.0 : 0.55));
  oC = finish(rad, vW, gl_FragCoord.xy);
}`;
const GL_T_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec4 aNrm;
uniform mat4 uVP; uniform vec4 uMisc; uniform vec4 uCam;
out vec3 vW; out vec3 vN; out float vH; flat out float paintId;
void main() { vec3 wp = vec3(aPos.x + uMisc.x, aPos.y, aPos.z + uMisc.y); vW = wp; vN = aNrm.xyz; paintId = aNrm.w; vH = aPos.y; gl_Position = uVP * vec4(wp - uCam.xyz, 1.0); }`;
const GL_T_FS = GLS_PRE + GLSL_WET + GROUND_GLSL + `
uniform highp sampler2D uPlan, uCover;
in vec3 vW; in vec3 vN; in float vH; flat in float paintId; out vec4 oC;
void main() {
  vec3 n = normalize(vN);
  float nz = vnoise(vW.xz * 0.06) * 0.6 + vnoise(vW.xz * 0.25) * 0.4;
  float wood = clamp(smoothstep(62.0, 105.0, vH + nz * 20.0) + smoothstep(0.93, 0.80, n.y), 0.0, 1.0);
  vec3 built = vec3(0.16, 0.155, 0.14) * (0.85 + 0.3 * nz);
  if (uMisc.z > 0.5) {   // coarse basemap: muted distant city/field patchwork, low hills get woods
    float carpet = vnoise(vW.xz * 0.011) * 0.6 + vnoise(vW.xz * 0.037 + vec2(7.0, 3.0)) * 0.4;
    built = mix(vec3(0.07, 0.08, 0.065), vec3(0.14, 0.135, 0.12), carpet) * (0.82 + 0.36 * nz);
    wood = clamp(wood + smoothstep(0.45, 0.75, vnoise(vW.xz * 0.02 + vec2(31.0, 17.0))) * smoothstep(18.0, 55.0, vH + nz * 8.0) * 0.7, 0.0, 1.0);
  }
  vec2 q = vec2(vW.x * 0.8 - vW.z * 0.6, vW.x * 0.6 + vW.z * 0.8);
  float cn = vnoise(q * 0.13) * 0.5 + vnoise(q * 0.37 + vec2(17.0, 3.0)) * 0.35 + vnoise(q * 0.9) * 0.15;
  vec3 forest = mix(vec3(0.024, 0.044, 0.018), vec3(0.066, 0.100, 0.035), smoothstep(0.28, 0.78, cn)) * (0.8 + 0.4 * nz);
  float dist = length(vW - uCam.xyz);
  vec2 rg = roadPaint(texture(uPlan, (vW.xz - uMisc.xy) / 960.0).rg, paintId, dist);
  float value = rg.g / max(rg.r, 0.001);
  vec3 pavement = srgb2lin(vec3(max(0.36,value)) * (value>0.5 ? vec3(1.0,0.97,0.91) : vec3(0.98,1.0,1.03)));
  vec3 grass = vec3(0.07,0.11,0.045) * (0.76+0.48*cn);
  vec3 paint = mix(grass, pavement, smoothstep(0.025,0.33,value));
  vec3 albedo = mix(mix(built, forest, wood), paint*(0.88+0.24*nz), rg.r);
  vec4 site = texture(uCover, (vW.xz - uMisc.xy) / 960.0);
  float street = smoothstep(0.25,0.34,value) * (1.0-smoothstep(0.39,0.49,value)) * rg.r;
  float walk = smoothstep(0.50,0.54,value) * (1.0-smoothstep(0.60,0.64,value)) * rg.r;
  albedo = albedo * roadGrit(vW.xz, fwidth(vW.xz), max(street, 0.6*(1.0-rg.r)*(1.0-wood)), walk);
  float response = 1.0 + 0.42*dot(normalize(uCam.xyz - vW).xz, SUN_DIR.xz);
  float canopy = smoothstep(0.0,0.73,site.r) * (1.0 - smoothstep(0.08,0.31,value)*rg.r);
  vec3 crowns = vec3(0.049,0.076,0.024) * GAIN * response * (0.54 + 0.92*cn);
  // Premultiplied roof colour keeps empty cells transparent across tile LODs.
  float roofs = smoothstep(450.0, 1250.0, dist) * (1.0-rg.r);
  vec3 district = albedo * (1.0 - roofs*site.b) + vec3(0.49,0.51,0.48)*site.a*roofs;
  vec3 light = mix(shade(district,n), crowns, canopy);
  if (STREET_ON > 0.001) {
    float distant = smoothstep(180.0, 830.0, dist);
    float glow = site.g*site.g;
    float spark = glow*glow*glow;
    vec3 warm = vec3(1.0,0.54,0.19);
    vec3 lamp = mix(warm, vec3(0.66,0.83,1.0), smoothstep(0.50,0.68,nz));
    // street and distant lamps come on pool by pool
    vec2 on = litGround(vW.xz);
    light = light + warm * on.x * (street + 0.8*walk + 0.22*(1.0-rg.r)*(1.0-wood)) * (0.052 + 0.22*nz*nz)
      + lamp * (0.08*site.g + distant*(0.55*glow + 3.2*spark)) * (0.24*on.x + 0.76*on.y);
  }
  if (WETNESS > 0.001) {
    float wetRoad = street * WETNESS;
    light = light * (1.0 - 0.12*WETNESS - 0.22*wetRoad);
    if (wetRoad > 0.02) { light = wetGround(light, vW, wetRoad); }
  }
  oC = finish(light, vW, gl_FragCoord.xy);
}`;
const GL_PROP_VS = (tree, near) => `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aInst; layout(location=3) in vec3 aCol;
uniform mat4 uVP; uniform vec4 uCam;
out vec3 vW; out vec3 vN; out vec3 vCol; out float vLy; flat out vec2 vInfo;
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main() {
  uint code = uint(aInst.w + 0.5);
  float d = ${tree ? treeDistance('aInst','uCam') : 'distance(aInst.xz, uCam.xz)'};
  ${tree ? `float s = float(code & 255u) * 0.01;
  float a = hash21(aInst.xz * 0.37) * 6.2831853;` : `float s = 1.0;
  float a = float(code & 255u) * (6.2831853 / 256.0);`}
  float c = cos(a), sn = sin(a);
  vec3 wp = aInst.xyz + vec3(aPos.x * c + aPos.z * sn, aPos.y, -aPos.x * sn + aPos.z * c) * s;
  vW = wp; vN = vec3(aNrm.x * c + aNrm.z * sn, aNrm.y, -aNrm.x * sn + aNrm.z * c); vCol = aCol; vLy = aPos.y;
  ${tree ? `vInfo = vec2(float((code >> 8u) & 15u) + hash21(aInst.xz * 1.7) * 0.9, ${treeOpacity(near)});
  bool keep = ${near ? 'd <= ' + fl(TREE_NEAR + TREE_FADE) : 'd > ' + fl(TREE_NEAR - TREE_FADE)};` : `float far[${POINT_FAR.length}] = float[${POINT_FAR.length}](${POINT_FAR.map(fl).join(', ')});
  float fd = far[min(code >> 8u, ${POINT_FAR.length - 1}u)];
  vInfo = vec2(hash21(aInst.xz * 0.71), 1.0 - smoothstep(fd * 0.85, fd, d));
  bool keep = true;`}
  gl_Position = keep ? uVP * vec4(wp - uCam.xyz, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}`;
const GL_PROP_FS = (tree, near = true) => GLS_PRE + `
uniform highp sampler2D uLeafTexture;
in vec3 vW; in vec3 vN; in vec3 vCol; in float vLy; flat in vec2 vInfo; out vec4 oC;
void main() {
  vec4 leafTex = texture(uLeafTexture, vCol.yz);
  if (fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453) ${near ? '> vInfo.y' : '<= 1.0 - vInfo.y'}) discard;
  vec3 n = ${tree ? 'normalize(vN)' : 'faceCamRel(normalize(vN), vW - uCam.xyz)'};
  ${tree ? `if (vCol.x < 0.0) {
    if (leafTex.a < 0.34) discard;
    ${arrG('TINT', TREE_TINTS)}
    float leaf = 0.84 + 0.32 * vnoise(vW.xz * 1.3 + vec2(vW.y * 0.9, 0.0));
    float ao = mix(0.5, 1.0, clamp((vLy - 2.5) / 6.5, 0.0, 1.0));
    vec3 alb = TINT[min(uint(vInfo.x), ${TREE_TINTS.length - 1}u)] * (-vCol.x) * leafTex.rgb * 1.75 * leaf * ao * (0.80 + 0.16 * fract(vInfo.x));
    float wrap = max((dot(n, SUN_DIR) + 0.4) / 1.4, 0.0);
    oC = finish(alb * (${leafLight}), vW, gl_FragCoord.xy); return;
  }
  oC = finish(shade(vCol, faceCamRel(n, vW - uCam.xyz)), vW, gl_FragCoord.xy);` : `vec3 alb = vCol;
  if (vCol.x >= 3.0) {
    ${arrG('LAMP', LAMPS)}
    uint slot = uint(vCol.x - 2.5);
    uint on = vInfo.x < 0.5 ? 0u : (vInfo.x < 0.58 ? 1u : 2u);
    vec3 lamp = LAMP[min(slot, 2u)];
    oC = slot == on ? finish(lamp, vW, gl_FragCoord.xy) : finish(shade(lamp * 0.01, n), vW, gl_FragCoord.xy); return;
  }
  if (vCol.x > 1.0 && vCol.x < 2.0) {
    alb = vec3(vCol.x - 1.0, vCol.yz);
    oC = finish(shade(alb, n) + alb * ${LAMP_HEAD('vInfo.x')}, vW, gl_FragCoord.xy); return;
  }
  if (vCol.x >= 2.0) {
    ${arrG('SIGN', SIGN_COLS)}
    alb = SIGN[uint(vInfo.x * 37.0) % ${SIGN_COLS.length}u];
  }
  vec3 R = reflect(normalize(vW - uCam.xyz), n);
  oC = finish(shade(alb, n) + SUN_COL * 0.04 * pow(max(dot(R, SUN_DIR), 0.0), 20.0), vW, gl_FragCoord.xy);`}
}`;
const GL_BG_VS = `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vNdc = p; gl_Position = vec4(p, 0.99999, 1.0);
}`;
const GL_BG_FS = GLS_PRE + `
uniform highp sampler2D uHorizon;
uniform vec4 uBgF; uniform vec4 uBgR; uniform vec4 uBgU; uniform vec4 uBgH;
in vec2 vNdc; out vec4 oC;
${nightSky(false)}
void main() {
  vec3 d = normalize(uBgF.xyz + uBgR.xyz * vNdc.x + uBgU.xyz * vNdc.y);
  float el = asin(clamp(d.y, -1.0, 1.0));
  float pw = length(fwidth(d));
  // the sky above the horizon is worked out for every pixel and chosen after, so derivatives stay defined at the edge
  vec3 du = normalize(vec3(d.x, max(d.y, 1e-4), d.z));
  vec4 cl = clouds(du, uCam.xyz, uSun.w, 5);
  vec3 up = mix(skyDome(du), cl.rgb, cl.a) + nightSky(du, pw, uBgH.w, uSun.w, cl.a);
  vec3 rad = d.y > 0.0 ? up : airCol(d);
  vec3 c = toneMap(rad);
  float n = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  oC = vec4(c + n / 255.0, ${SKY_DIST.toFixed(1)});
}`;
const GL_LM_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aNrm; layout(location=2) in vec4 aCol;
uniform mat4 uVP; uniform vec4 uOrigin; uniform vec4 uMisc; uniform vec4 uCam;
out vec3 vW; out vec3 vN; out vec4 vCol; out vec3 vRel;
void main() {
  vec3 rel = (uOrigin.xyz - uCam.xyz) + aPos.xyz * uMisc.xyz, p = uCam.xyz + rel;
  vW = p; vN = aNrm.xyz; vCol = aCol; vRel = rel;
  gl_Position = uVP * vec4(rel, 1.0);
}`;
const GL_LM_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in vec4 vCol; in vec3 vRel; out vec4 oC;
float pulsePrim(float t, float lo, float hi) { return floor(t) * (hi - lo) + clamp(fract(t) - lo, 0.0, hi - lo); }
float boxPulse(float u, float lo, float hi, float w) {
  float ww = max(w, 1e-5);
  return (pulsePrim(u + ww * 0.5, lo, hi) - pulsePrim(u - ww * 0.5, lo, hi)) / ww;
}
void main() {
  vec3 n = normalize(vN);
  if (dot(n, vRel) > 0.0) n = -n;
  uint fl = uint(vCol.a * 255.0 + 0.5);
  vec3 alb = srgb2lin(vCol.rgb);
  vec3 wp = vW;
  vec3 V = -normalize(vRel);
  vec3 R = reflect(-V, n);
  float F = pow(1.0 - max(dot(n, V), 0.0), 5.0);
  float glint = max(dot(R, SUN_DIR), 0.0);
  vec2 paneUV = vec2(abs(n.x) > abs(n.z) ? wp.z : wp.x, wp.y) / vec2(3.2, 3.8) + vec2(0.013);
  vec2 paneFW = max(fwidth(paneUV), vec2(1e-4));
  vec3 rad;
  if ((fl & 12u) != 0u) {
    rad = shade(alb, n) * 0.30 + skyRad(R) * (0.08 + 0.80 * F) + SUN_COL * 0.30 * pow(glint, 220.0);
    vec3 q = floor(wp / vec3(3.2, 3.8, 3.2) + vec3(0.013));
    float h = hash21(q.xz * 0.37 + vec2(q.y * 1.71 + 5.1, q.y * 0.53 + 1.3));
    float fv = fract(paneUV.y);
    float pane = boxPulse(paneUV.x, 0.07, 0.93, paneFW.x) * boxPulse(paneUV.y, 0.18, 0.86, paneFW.y);
    float far = smoothstep(0.12, 0.45, max(paneFW.x, paneFW.y));
    float blind = step(0.62, fract(h * 13.0));
    float slats = mix(0.72 + 0.28 * boxPulse(fv * 18.0, 0.5, 1.0, paneFW.y * 18.0), 0.86, far);
    vec3 tone = fract(h * 41.0) < 0.5 ? vec3(0.82, 0.90, 1.0) : vec3(1.0, 0.72, 0.42);
    vec3 room = tone * mix(vec3((0.35 + 0.65 * smoothstep(0.18, 0.86, fv)) * pane), vec3(0.47), far) * mix(1.0, 0.45 * slats, blind);
    float on = switchOn(LAMPS, (1.0 - h) / 0.25) * (0.35 + 0.65 * fract(h * 23.0));
    rad *= mix(1.0, 0.55, (1.0 - pane) * (1.0 - far));
    rad += ((fl & 8u) != 0u ? vec3(1.0, 0.70, 0.36) * ${LIT_K} * 1.8 * lampOn(STREET_ON, h) : room * on * ${LIT_K}) * (1.0 - F);
  } else if ((fl & 1u) != 0u) {
    rad = shade(alb, n) * 0.6 + alb * (skyRad(R) * (0.35 + 0.5 * F) + SUN_COL * 0.8 * pow(glint, 64.0));
  } else if ((fl & 2u) != 0u) {
    rad = shade(alb, n) * (1.0 - 0.3 * F) + skyRad(R) * (0.04 + 0.5 * F) + SUN_COL * 0.15 * pow(glint, 64.0);
  } else {
    float worn = vnoise(vec2(wp.x + wp.z, wp.y * 0.3) * 0.7) * 0.6 + vnoise(wp.xz * 0.15 + vec2(wp.y * 0.05)) * 0.4;
    rad = shade(alb * (0.90 + 0.20 * worn), n);
  }
  if ((fl & 12u) == 0u) rad += alb * ${FLOOD('uOrigin')} * exp(-max(wp.y - (uOrigin.y - uMisc.y), 0.0) / 14.0) * (1.0 - 0.7 * abs(n.y));
  if (WETNESS > 0.001) {
    rad = rad*(1.0-0.11*WETNESS) + SKY_HOR*WETNESS*(0.012+0.085*pow(1.0-clamp(dot(n,normalize(uCam.xyz-vW)),0.0,1.0),4.0));
  }
  oC = finish(rad, vW, gl_FragCoord.xy);
}`;
const GL_HASH = 'float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }\n';
const GL_BW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform mat4 uVP; uniform vec4 uCam;
out vec3 vW; out vec3 vRel;
void main() { vW = aPos; vRel = aPos - uCam.xyz; gl_Position = uVP * vec4(aPos - uCam.xyz, 1.0); }`;
const GL_BW_FS = GLS_PRE + farWater(waterWithLights(false)) + `
in vec3 vW; in vec3 vRel; out vec4 oC;
void main() {
  vec3 alb = srgb2lin(vec3(0.42, 0.50, 0.44));
  oC = finish(waterRad(alb, vW, vRel, dFdx(vW.xz), dFdy(vW.xz), uSun.w), vW, gl_FragCoord.xy);
}`;
const GL_BT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aCov;
uniform mat4 uVP; uniform vec4 uCam;
out vec3 vW; out vec3 vN; out vec3 vCov; out float vH;
void main() { vW = aPos; vN = aNrm; vCov = aCov.xyz; vH = aPos.y; gl_Position = uVP * vec4(aPos - uCam.xyz, 1.0); }`;
const GL_BT_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in vec3 vCov; in float vH; out vec4 oC;
void main() {
  vec3 n = normalize(vN);
  float nz = vnoise(vW.xz * 0.06) * 0.6 + vnoise(vW.xz * 0.25) * 0.4;
  vec3 cov = clamp(vCov, vec3(0.0), vec3(1.0));
  float carpet = vnoise(vW.xz * 0.011) * 0.6 + vnoise(vW.xz * 0.037 + vec2(7.0, 3.0)) * 0.4;
  vec3 built = mix(vec3(0.07, 0.08, 0.065), vec3(0.14, 0.135, 0.12), carpet) * (0.82 + 0.36 * nz);
  float blocks = vnoise(vW.xz * 0.11 + vec2(3.0, 11.0)) * 0.55 + vnoise(vW.xz * 0.37) * 0.45;
  vec3 urban = mix(vec3(0.12, 0.115, 0.108), vec3(0.205, 0.19, 0.17), blocks) * (0.8 + 0.4 * nz);
  vec3 green = mix(vec3(0.052, 0.072, 0.036), vec3(0.118, 0.118, 0.064), vnoise(vW.xz * 0.019) * 0.55 + blocks * 0.45) * (0.82 + 0.36 * nz);
  built = mix(built, green, cov.z);
  built = mix(built, urban, cov.y);
  float wood = clamp(smoothstep(62.0, 105.0, vH + nz * 20.0) + smoothstep(0.93, 0.80, n.y), 0.0, 1.0);
  wood = clamp(wood + smoothstep(0.45, 0.75, vnoise(vW.xz * 0.02 + vec2(31.0, 17.0))) * smoothstep(18.0, 55.0, vH + nz * 8.0) * 0.7, 0.0, 1.0);
  wood = clamp(max(wood * (1.0 - 0.5 * cov.y), cov.x * 1.2), 0.0, 1.0);
  vec2 q = vec2(vW.x * 0.8 - vW.z * 0.6, vW.x * 0.6 + vW.z * 0.8);
  float cn = vnoise(q * 0.13) * 0.5 + vnoise(q * 0.37 + vec2(17.0, 3.0)) * 0.35 + vnoise(q * 0.9) * 0.15;
  vec3 forest = mix(vec3(0.024, 0.044, 0.018), vec3(0.066, 0.100, 0.035), smoothstep(0.28, 0.78, cn)) * (0.8 + 0.4 * nz);
  oC = finish(shade(mix(built, forest, wood), n), vW, gl_FragCoord.xy);
}`;

const glTreeImpostorVS = c => `#version 300 es
precision highp float;
layout(location=2) in vec4 aInst;
uniform mat4 uVP; uniform vec4 uCam;
out vec3 vW; out vec2 vUv; flat out vec2 vTile; flat out vec4 vInfo;
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main() {
  uint code = uint(aInst.w + 0.5);
  uint shape = (code >> 12u) & 15u;
  uint tint = (code >> 8u) & 15u;
  float s = float(code & 255u) * 0.01;
  vec3 center = aInst.xyz + vec3(0.0, ${c.centerY.toFixed(4)} * s, 0.0);
  vec3 d = normalize(uCam.xyz - center);
  float az = atan(d.x, d.z)
    + (fract(aInst.x * 0.31831 + aInst.z * 0.36788) - 0.5) * ${(2*Math.PI/c.az).toFixed(7)};
  float el = asin(clamp(d.y, -1.0, 1.0))
    + (fract(aInst.x * 0.41421 - aInst.z * 0.73205) - 0.5) * ${((c.elMax-c.elMin)/c.el).toFixed(7)};
  uint col = min(uint(fract(az / 6.28318530718 + 0.5) * ${c.az.toFixed(1)}), ${c.az - 1}u);
  uint row = min(uint(clamp((el - (${c.elMin.toFixed(6)})) / ${(c.elMax - c.elMin).toFixed(6)}, 0.0, 0.9999) * ${c.el.toFixed(1)}), ${c.el - 1}u);
  vec3 right = cross(vec3(0.0, 1.0, 0.0), d);
  if (dot(right, right) < 1e-8) right = vec3(1.0, 0.0, 0.0); else right = normalize(right);
  vec3 up = cross(d, right);
  vec2 corners[6] = vec2[6](vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0));
  vec2 q = corners[gl_VertexID];
  float hh = ${c.half.toFixed(4)} * s;
  vec3 wp = center + right * (q.x * hh) + up * (q.y * hh);
  float dist = distance(aInst.xz, uCam.xz);
  float lod = ${treeDistance('aInst','uCam')};
  float t = smoothstep(${fl(TREE_NEAR - TREE_FADE)}, ${fl(TREE_NEAR + TREE_FADE)}, lod);
  float fade = 1.0 - smoothstep(${fl(TREE_FAR * 0.85)}, ${fl(TREE_FAR)}, dist);
  bool keep = lod > ${fl(TREE_NEAR - TREE_FADE)} && shape < ${c.shapes}u;
  gl_Position = keep ? uVP * vec4(wp - uCam.xyz, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
  vW = wp; vUv = vec2((q.x + 1.0) * 0.5, (1.0 - q.y) * 0.5);
  vTile = vec2(float(shape) * ${c.az.toFixed(1)} + float(col), float(row));
  vInfo = vec4(float(tint), 0.80 + 0.16 * fract(float(tint) + hash21(aInst.xz * 1.7) * 0.9), t, fade);
}`;
const glTreeImpostorFS = c => GLS_PRE + `
uniform highp sampler2D uTreeAtlas;
in vec3 vW; in vec2 vUv; flat in vec2 vTile; flat in vec4 vInfo; out vec4 oC;
void main() {
  vec2 uv = clamp(vUv, 0.03, 0.97);
  vec4 tex = texture(uTreeAtlas, vec2((vTile.x + uv.x) / ${(c.shapes * c.az).toFixed(1)}, (vTile.y + uv.y) / ${c.el.toFixed(1)}));
  if (tex.a < 0.34) discard;
  float dth = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
  if (vInfo.z < 0.999) { if (dth <= 1.0 - vInfo.z) discard; }
  else if (dth > vInfo.w) discard;
  ${arrG('TINT', TREE_TINTS)}
  vec3 alb = tex.rgb * 5.0 * TINT[min(uint(vInfo.x), ${TREE_TINTS.length - 1}u)] * vInfo.y;
  // Cancel the dawn direction stored in the atlas before relighting.
  vec2 viewXZ = normalize(uCam.xyz - vW).xz;
  float relight = (1.0 + 0.42*dot(viewXZ, SUN_DIR.xz)) / (1.0 + 0.42*dot(viewXZ, vec3(0.856,0.242,0.457).xz));
  oC = finish(alb * GAIN * relight, vW, gl_FragCoord.xy);
}`;

function makeWGL(stage, atlas, area, treeAtlas, leafPixels) {
  const canvas = document.createElement('canvas');
  stage.appendChild(canvas);
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
  if (!gl) throw new Error('WebGL2를 사용할 수 없습니다');
  function prog(vs, fs) {
    const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('shader: ' + gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
    return { p, u };
  }
  const PB = prog(GL_B_VS, GL_B_FS), PC = prog(GL_C_VS, GL_C_FS), PT = prog(GL_T_VS, GL_T_FS), PTRN = prog(GL_PROP_VS(true, true), GL_PROP_FS(true)), PTRF = prog(GL_PROP_VS(true, false), GL_PROP_FS(true, false)), PP = prog(GL_PROP_VS(false), GL_PROP_FS(false)), PBG = prog(GL_BG_VS, GL_BG_FS), PBW = prog(GL_BW_VS, GL_BW_FS), PBT = prog(GL_BT_VS, GL_BT_FS), PLM = prog(GL_LM_VS, GL_LM_FS);
  const PTI = treeAtlas ? prog(glTreeImpostorVS(treeAtlas), glTreeImpostorFS(treeAtlas)) : null;
  function texArray(arr, size, layers, levels) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.SRGB8_ALPHA8, size, size, layers);
    for (let lv = 0; lv < levels; lv++) {
      const w = size >> lv;
      for (let l = 0; l < layers; l++) gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, lv, 0, 0, l, w, w, 1, gl.RGBA, gl.UNSIGNED_BYTE, arr[lv][l]);
    }
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  }
  const wallsTex = texArray(atlas.walls, atlas.wallSize, atlas.wallLayers, atlas.wallLevels);
  const roofsTex = texArray(atlas.roofs, atlas.roofSize, atlas.roofLayers, atlas.roofLevels);
  const leafLevels = mipChainRGBA(leafPixels ?? makeLeafPixels(), 256, 256);
  const leafTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, leafTexture);
  gl.texStorage2D(gl.TEXTURE_2D, leafLevels.length, gl.RGBA8, 256, 256);
  for (let i = 0; i < leafLevels.length; i++) { const lv = leafLevels[i]; gl.texSubImage2D(gl.TEXTURE_2D, i, 0, 0, lv.w, lv.h, gl.RGBA, gl.UNSIGNED_BYTE, lv.data); }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  for (const P of [PTRN, PTRF]) { gl.useProgram(P.p); gl.uniform1i(P.u.uLeafTexture, 4); }
  const treeTexture = gl.createTexture();
  gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, treeTexture);
  if (treeAtlas) {
    const tl = mipChainRGBA(treeAtlas.data, treeAtlas.width, treeAtlas.height);
    gl.texStorage2D(gl.TEXTURE_2D, tl.length, gl.SRGB8_ALPHA8, treeAtlas.width, treeAtlas.height);
    for (let i = 0; i < tl.length; i++) { const lv = tl[i]; gl.texSubImage2D(gl.TEXTURE_2D, i, 0, 0, lv.w, lv.h, gl.RGBA, gl.UNSIGNED_BYTE, lv.data); }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.useProgram(PTI.p); gl.uniform1i(PTI.u.uTreeAtlas, 5);
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  }
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, wallsTex);
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D_ARRAY, roofsTex);
  gl.useProgram(PB.p); gl.uniform1i(PB.u.uWalls, 1); gl.uniform1i(PB.u.uRoofs, 2);
  let horizonCfg = null;
  if (atlas.horizon) {
    const hz = atlas.horizon;
    const hTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, hTex);
    gl.texStorage2D(gl.TEXTURE_2D, hz.levels, gl.SRGB8_ALPHA8, hz.w, hz.h);
    for (let lv = 0; lv < hz.levels; lv++) {
      const w = Math.max(1, hz.w >> lv), h = Math.max(1, hz.h >> lv);
      gl.texSubImage2D(gl.TEXTURE_2D, lv, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, hz.mips[lv]);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.useProgram(PBG.p); gl.uniform1i(PBG.u.uHorizon, 0);
    horizonCfg = { elMin: hz.elMin, elMax: hz.elMax, k: 1 / (hz.elMax - hz.elMin) };
  }
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, area.size, area.size, 0, gl.RED, gl.UNSIGNED_BYTE, area.field);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const PGL = prog(GLITTER_GL_VS(GL_HASH + glitterStripGL(BRIDGE_PAL)), glitterGLFS(GLS_PRE, GLSL_WATER, BRIDGE_PAL)), glitter = glitterLights(SPANS);
  const PST = prog(STROKE_GL_VS, strokeGLFS(GLS_PRE)), letters = gl.createTexture();
  const PGW = prog(GLOW_GL_VS, glowGLFS(GLS_PRE));
  const glitterVao = gl.createVertexArray(); gl.bindVertexArray(glitterVao); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, glitter, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(0, 1); gl.bindVertexArray(null);
  for (const program of [PB, PC, PT, PTRN, PTRF, PP, PBW, PBT, PLM, PGL, PGW, PST, ...(PTI ? [PTI] : [])]) {
    gl.useProgram(program.p);
    gl.uniform1i(program.u.uBoundary, 3);
    gl.uniform4fv(program.u.uFog2, area.transform);
  }
  const post = POST_ON ? makePostGL(gl, prog) : null;
  const bgVao = gl.createVertexArray();
  const propBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, propBuf); gl.bufferData(gl.ARRAY_BUFFER, PROPS.data, gl.STATIC_DRAW);
  const buf = (target, data) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); return b; };
  function groundMesh(vertices, index) {
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    const vb = buf(gl.ARRAY_BUFFER, vertices), ib = buf(gl.ELEMENT_ARRAY_BUFFER, index), stride = GROUND_FLOATS * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 12);
    gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    return { vao, vb, ib };
  }
  function resize(pixels = 1600000) {   // pixels: at most so many (pace.js)
    const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(pixels / Math.max(1, canvas.clientWidth * canvas.clientHeight)));
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    if (post?.resize(w, h)) prevData[19] = 0;
  }
  function instVao(geomBuf, instData) {
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, geomBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, PROPS.stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, PROPS.stride, 12);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 3, gl.FLOAT, false, PROPS.stride, 24);
    const ib = buf(gl.ARRAY_BUFFER, instData);
    gl.bindBuffer(gl.ARRAY_BUFFER, ib);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
    return { vao, ib };
  }
  const lightData = new Float32Array(LIGHT_VEC4S * 4);
  const prevData = new Float32Array(20);   // the last frame's camera, for the river and wet roads to mirror it (water.js)
  {
    const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE12); gl.bindTexture(gl.TEXTURE_2D, t);
    waveMips().forEach((m, i) => gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA8, m.size, m.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, m.data));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    const an = gl.getExtension('EXT_texture_filter_anisotropic'); if (an) gl.texParameterf(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    gl.activeTexture(gl.TEXTURE13); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());   // the words on signs (facade.js)
    wordMips().forEach((c, i) => gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, c));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, w, gl.CLAMP_TO_EDGE);
    gl.activeTexture(gl.TEXTURE0);
  }
  function setGlobals(P, vp, eye, now) {
    gl.useProgram(P.p);
    if (P.u.uVP) gl.uniformMatrix4fv(P.u.uVP, false, relativeVP(vp, eye));
    if (P.u.uCam) gl.uniform4f(P.u.uCam, eye[0], eye[1], eye[2], 1);
    if (P.u.uSun) gl.uniform4f(P.u.uSun, -0.52, 0.78, 0.34, now * 0.001);
    if (P.u.uFog) gl.uniform4f(P.u.uFog, 0.043, 0.055, 0.075, 4800);
    if (P.u['uL[0]']) gl.uniform4fv(P.u['uL[0]'], lightData);
    if (P.u.uPrev) { gl.uniform1i(P.u.uPrev, 11); gl.uniformMatrix4fv(P.u.uPrevVP, false, prevData.subarray(0, 16)); gl.uniform4fv(P.u.uPrevEye, prevData.subarray(16, 20)); }
    if (P.u.uWaves) gl.uniform1i(P.u.uWaves, 12);
    if (P.u.uWords) gl.uniform1i(P.u.uWords, 13);

  }
  function makeCover(data,size) {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }
  const emptyCover = makeCover(new Uint8Array(4),1);
  return {
    kind: 'webgl2', canvas, resize,
    rainOn(st) { if (post) post.finish(st); },
    distanceAt: async (u, v) => post ? post.distanceAt(u, v) : null,
    buildCover(bytes) { return makeCover(unpackCover(bytes),128); },
    makeUbo(e, alpha = 1) { return { alpha, e, setAlpha(a, start = 0) { this.alpha = a; this.start = start; }, destroy() {} }; },
    buildLandmarkSet(file) {
      let gone = false;
      // one vertex array per level: the vertex buffer is shared, the index buffer is the level's own
      const levelBufs = (vdata, levels, i32) => {
        const vb = buf(gl.ARRAY_BUFFER, vdata);
        const out = { vb, type: i32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, levels: levels.map(l => {
          const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, vb);
          gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.SHORT, true, 16, 0);
          gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.BYTE, true, 16, 8);
          gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 16, 12);
          const ib = buf(gl.ELEMENT_ARRAY_BUFFER, l.idata);
          gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
          return { vao, ib, ni: l.ni, until: l.until };
        }) };
        return out;
      };
      const free = r => { gl.deleteBuffer(r.vb); for (const l of r.levels) { gl.deleteBuffer(l.ib); gl.deleteVertexArray(l.vao); } };
      const chunks = file.chunks.map(ch => {
        let far = null;
        if (ch.far) { const r = levelBufs(ch.far.vdata, [{ until: ch.far.until, ni: ch.far.ni, idata: ch.far.idata }], ch.far.i32); far = { ...r.levels[0], type: r.type, all: r }; }
        return { c: ch.c, h: ch.h, r: ch.r, i32: ch.near.i32, far, near: null };
      });
      return {
        type: 'lmset', chunks,
        setNear(i, data) { if (gone) return; const ch = chunks[i]; if (ch.near) free(ch.near); ch.near = levelBufs(data.vdata, data.levels, ch.i32); },
        dropNear(i) { const ch = chunks[i]; if (ch.near) { free(ch.near); ch.near = null; } },
        destroy() { gone = true; for (const ch of chunks) { if (ch.far) free(ch.far.all); if (ch.near) free(ch.near); } },
      };
    },
    buildTerrain(e, bytes) {
      const { vdata, idx, size, plan, grid, top } = decodeTerrain(e, bytes);
      const surface = gl.createTexture();
      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, surface);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, size, size, 0, gl.RG, gl.UNSIGNED_BYTE, plan);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const { vao, vb, ib } = groundMesh(vdata, idx);
      return { type: 'terrain', surface, grid, top, vao, vb, ib, format: gl.UNSIGNED_SHORT, indexCount: idx.length, destroy() { gl.deleteTexture(surface); gl.deleteBuffer(vb); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
    },
    buildRoads({ ground, index, strokes, count }) {
      const { vao, vb, ib } = groundMesh(ground, index), strokeVao = gl.createVertexArray(); gl.bindVertexArray(strokeVao);
      const strokeVB = buf(gl.ARRAY_BUFFER, strokes);
      STROKE_LAYOUT.forEach((n, i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 40, i * 16); gl.vertexAttribDivisor(i, 1); });
      gl.bindVertexArray(null);
      return { vao, format: index.BYTES_PER_ELEMENT === 4 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, indexCount: index.length, strokeVao, strokes: count,
        destroy() { for (const b of [vb, ib, strokeVB]) gl.deleteBuffer(b); gl.deleteVertexArray(vao); gl.deleteVertexArray(strokeVao); } };
    },
    setLetters(levels) {
      gl.activeTexture(gl.TEXTURE14); gl.bindTexture(gl.TEXTURE_2D, letters);
      levels.forEach((c, i) => gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, c));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels.length - 1);
      gl.activeTexture(gl.TEXTURE0);
    },
    buildBasemap(bytes) {
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const vb = buf(gl.ARRAY_BUFFER, bytes.vertices), ib = buf(gl.ELEMENT_ARRAY_BUFFER, bytes.indices);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 28, 12);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 28, 24);
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      let waterVao = null, waterVB = null, waterIB = null;
      if (bytes.waterVertexCount) {
        waterVao = gl.createVertexArray(); gl.bindVertexArray(waterVao);
        waterVB = buf(gl.ARRAY_BUFFER, bytes.waterVertices); waterIB = buf(gl.ELEMENT_ARRAY_BUFFER, bytes.waterIndices);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
        gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      }
      return { type: 'basemap', vao, vb, ib, indexCount: bytes.indexCount, waterVao, waterVB, waterIB, waterIndexCount: bytes.waterIndexCount || 0,
        destroy() { gl.deleteBuffer(vb); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); if (waterVao) { gl.deleteBuffer(waterVB); gl.deleteBuffer(waterIB); gl.deleteVertexArray(waterVao); } } };
    },
    buildColored(e, bytes, part) {
      const n = part.count, m = part.indexCount;
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const posVB = buf(gl.ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset, n * 8));
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.UNSIGNED_SHORT, true, 8, 0);
      const colVB = buf(gl.ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset + n * 8, n * 4));
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 4, 0);
      const ib = buf(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset + n * 12, m * 2));
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      return { type: 'colored', vao, posVB, colVB, ib, indexCount: m, destroy() { gl.deleteBuffer(posVB); gl.deleteBuffer(colVB); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
    },
    buildBuilding(bytes, part) {
      const n = part.count, m = part.indexCount;
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const vb = buf(gl.ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset, n * 16));
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.UNSIGNED_SHORT, true, 16, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.UNSIGNED_SHORT, true, 16, 8);
      const ib = buf(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array(bytes.buffer, bytes.byteOffset + n * 16, m * 2));
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      return { type: 'building', vao, vb, ib, indexCount: m, count: n, destroy() { gl.deleteBuffer(vb); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
    },
    buildTrees(td, bytes) { const { inst, kinds } = decodeInstances(td, bytes, true); const { vao, ib } = instVao(propBuf, inst); return { type: 'tree', vao, ib, count: kinds.length, ...treeGroups(kinds, inst, td.entry.centerX, td.entry.centerZ), destroy() { gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } }; },
    buildPoints(td, bytes) { const { inst, kinds } = decodeInstances(td, bytes, false); const { vao, ib } = instVao(propBuf, inst); return { type: 'point', vao, ib, count: kinds.length, groups: instanceGroups(kinds, inst, td.entry.centerX, td.entry.centerZ), destroy() { gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } }; },
    render(st) {
      const { vp, eye, target, now, tiles, landmarks } = st;
      const light = st.light ?? DEFAULT_LIGHT, clear = clearOf(light);
      packLight(light, lightData);
      if (post) post.begin();
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(clear[0], clear[1], clear[2], post ? SKY_DIST : 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
      if (horizonCfg) {
        const fwd = v3.norm(v3.sub(target, eye));
        const rgt = v3.norm(v3.cross(fwd, [0, 1, 0]));
        const upv = v3.cross(rgt, fwd);
        const aspect = canvas.width / Math.max(1, canvas.height), th = Math.tan(25 * Math.PI / 180);
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
        setGlobals(PBG, vp, eye, now);
        gl.uniform4f(PBG.u.uBgF, fwd[0], fwd[1], fwd[2], 0);
        gl.uniform4f(PBG.u.uBgR, rgt[0] * th * aspect, rgt[1] * th * aspect, rgt[2] * th * aspect, 0);
        gl.uniform4f(PBG.u.uBgU, upv[0] * th, upv[1] * th, upv[2] * th, 0);
        gl.uniform4f(PBG.u.uBgH, horizonCfg.elMin, horizonCfg.elMax, horizonCfg.k, nightSkyVis(light));
        gl.bindVertexArray(bgVao); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.bindVertexArray(null);
        gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
      }
      let tris = 0; PROP_STATS.tris = PROP_STATS.acc; PROP_STATS.acc = 0;
      if (st.basemap) {
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
        gl.enable(gl.CULL_FACE);   // from below it would hide the sky of a low eye
        setGlobals(PBT, vp, eye, now);
        const underlay = st.basemap.underlayCount ?? st.basemap.indexCount;
        gl.bindVertexArray(st.basemap.vao);
        gl.drawElements(gl.TRIANGLES, underlay, gl.UNSIGNED_INT, 0);
        if (underlay < st.basemap.indexCount) {
          gl.enable(gl.DEPTH_TEST); gl.depthMask(true);
          gl.drawElements(gl.TRIANGLES, st.basemap.indexCount - underlay, gl.UNSIGNED_INT, underlay * 4);
          gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
        }
        gl.disable(gl.CULL_FACE);
        tris += st.basemap.indexCount / 3;
        if (st.basemap.waterIndexCount) {
          setGlobals(PBW, vp, eye, now);
          gl.bindVertexArray(st.basemap.waterVao); gl.drawElements(gl.TRIANGLES, st.basemap.waterIndexCount, gl.UNSIGNED_INT, 0);
          tris += st.basemap.waterIndexCount / 3;
        }
        gl.bindVertexArray(null);
        gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
      }
      for (const td of tiles) {
        const e = td.entry, ox = e.originX - MARGIN, oz = e.originZ - MARGIN, qr = e.qRange;
        if (td.terrain) {
          setGlobals(PT, vp, eye, now); gl.uniform4f(PT.u.uMisc, e.originX, e.originZ, td.coarse ? 1 : 0, 0);
          gl.activeTexture(gl.TEXTURE6);
          gl.bindTexture(gl.TEXTURE_2D, td.terrain.surface);
          gl.uniform1i(PT.u.uPlan, 6);
          gl.activeTexture(gl.TEXTURE7);
          gl.bindTexture(gl.TEXTURE_2D, e.cover ?? emptyCover);
          gl.uniform1i(PT.u.uCover, 7);
          const mesh = td.roads ?? td.terrain;
          gl.bindVertexArray(mesh.vao); gl.drawElements(gl.TRIANGLES, mesh.indexCount, mesh.format, 0); tris += mesh.indexCount / 3;
        }
        if (td.ground) {
          setGlobals(PC, vp, eye, now); gl.uniform4f(PC.u.uOrigin, ox, oz, qr, 1);
          gl.bindVertexArray(td.ground.vao); gl.drawElements(gl.TRIANGLES, td.ground.indexCount, gl.UNSIGNED_SHORT, 0); tris += td.ground.indexCount / 3;
        }
        tris += propDraws(td, eye, (kind, near, range, g, buf) => {
          gl.bindVertexArray(buf.vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, buf.ib);
          if (kind === 'tree' && !near && PTI) {
            setGlobals(PTI, vp, eye, now);
            gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, g.first * 16);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, g.count);
            return;
          }
          setGlobals(kind === 'point' ? PP : near ? PTRN : PTRF, vp, eye, now);
          // no base instance in WebGL2: point the instance attribute at this kind's run instead
          gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, g.first * 16);
          gl.drawArraysInstanced(gl.TRIANGLES, range[0], range[1], g.count);
        }, vp, !!PTI);
        for (const recs of td.visuals.values()) for (const rec of recs) {
          if (rec.alpha <= 0) continue;
          setGlobals(PB, vp, eye, now); gl.uniform4f(PB.u.uOrigin, ox, oz, qr, rec.alpha);
          gl.uniform1f(PB.u.uAlpha, rec.ubo.start ?? 0);
          gl.bindVertexArray(rec.res.vao); gl.drawElements(gl.TRIANGLES, rec.res.indexCount, gl.UNSIGNED_SHORT, 0); tris += rec.res.indexCount / 3;
        }
      }
      for (const lm of landmarks) {
        if (lm.res?.type === 'lmset') {
          setGlobals(PLM, vp, eye, now);
          tris += landmarkDraws(lm.res, eye, vp, (ch, vb, lv) => {
            gl.uniform4f(PLM.u.uOrigin, ch.c[0], ch.c[1], ch.c[2], 1); gl.uniform4f(PLM.u.uMisc, ch.h[0], ch.h[1], ch.h[2], 0);
            gl.bindVertexArray(lv.vao); gl.drawElements(gl.TRIANGLES, lv.ni, vb.type, 0);
          });
          continue;
        }
        const e = lm.e, r = lm.res;
        setGlobals(PC, vp, eye, now); gl.uniform4f(PC.u.uOrigin, e.originX - MARGIN, e.originZ - MARGIN, e.qRange, 1);
        gl.bindVertexArray(r.vao); gl.drawElements(gl.TRIANGLES, r.indexCount, gl.UNSIGNED_SHORT, 0); tris += r.indexCount / 3;
      }
      const painted = tiles.filter(td => td.roads?.strokes);
      if (painted.length) {
        setGlobals(PST, vp, eye, now); gl.uniform1i(PST.u.uLetters, 14); gl.depthMask(false);
        gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
        for (const td of painted) {
          gl.uniform4f(PST.u.uMisc, td.entry.originX, td.entry.originZ, 0, 0);
          gl.bindVertexArray(td.roads.strokeVao); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, td.roads.strokes); tris += td.roads.strokes * 2;
        }
        gl.disable(gl.BLEND); gl.depthMask(true); gl.bindVertexArray(null);
      }
      if (light.street > 0.01) {
        setGlobals(PGL, vp, eye, now); gl.bindVertexArray(glitterVao); gl.depthMask(false);
        gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.ONE_MINUS_DST_COLOR, gl.ONE, gl.ZERO, gl.ONE);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glitter.length / 4);
        for (const td of tiles) if (td.glow) {
          setGlobals(PGW, vp, eye, now); gl.uniform4f(PGW.u.uOrigin, td.entry.originX - MARGIN, td.entry.originZ - MARGIN, td.entry.qRange, 1);
          gl.bindVertexArray(td.glow.vao); gl.drawElements(gl.TRIANGLES, td.glow.indexCount, gl.UNSIGNED_SHORT, 0); tris += td.glow.indexCount / 3;
        }
        gl.disable(gl.BLEND); gl.depthMask(true); gl.bindVertexArray(null);
      }
      gl.bindVertexArray(null);
      if (post) { post.run(st); prevData.set(relativeVP(vp, eye), 0); prevData.set([eye[0], eye[1], eye[2], 1], 16); }
      return tris;
    },
  };
}

let R = null; // active backend
export async function pickBackend(stage, atlas, area, treeAtlas = null, leafPixels = null) {
  if (navigator.gpu) {
    try {
      // Chrome ignores powerPreference on Windows (crbug.com/369219127) and logs a warning; ask once, no option there.
      const isWindows = /Windows/i.test(navigator.userAgent || '');
      const ad = await (isWindows ? navigator.gpu.requestAdapter() : navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }));
      if (ad) { const dev = await ad.requestDevice(); return await makeWGPU(dev, stage, atlas, area, treeAtlas, leafPixels); }
    } catch (e) { console.warn('WebGPU 초기화 실패, WebGL2로 전환:', e); }
  }
  return makeWGL(stage, atlas, area, treeAtlas, leafPixels);
}


