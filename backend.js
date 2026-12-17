// Rendering backends: WebGPU/WGSL (primary) and WebGL2/GLSL ES 3.00 (automatic fallback).
import { v3 } from './math.js';
import { BLK, MARGIN, decodeTerrain, decodeInstances, staticCone, staticOcta } from './pack.js';
import { WGSL_HASH, WGSL_LIGHT, WGSL_FACADE, WGSL_WATER, GLSL_LIGHT, GLSL_FACADE, GLSL_WATER, CLEAR } from './shading.js';
const CONE_V = staticCone(), OCTA_V = staticOcta();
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
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) h: f32, @location(2) fac: vec4<f32>, @location(3) rel: vec3<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) fac: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  // overlapping footprints in the source data leave walls a few millimetres apart; pulling each building
  // towards the camera by its own step (seed & 7, 1.2 cm each) makes one of them win every pixel
  let sb = (u32(fac.z * 65535.0 + 0.5) >> 6u) & 7u;
  let pz = p + normalize(G.camPos.xyz - p) * (f32(sb) * 0.012);
  o.pos = G.viewProj * vec4<f32>(pz, 1.0); o.wpos = p; o.h = q.y * 1024.0; o.fac = fac; o.rel = p - G.camPos.xyz;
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
  let fw = fwidth(wuv);
  let tP = select(wuv / 3.0, wuv / vec2<f32>(5.0, 3.0), fam == 5u);
  let cWall = textureSampleGrad(tWalls, atlasSamp, tP, clamp(matId, 0, 12), dpdx(tP), dpdy(tP)).rgb;
  let ruv = i.fac.xy * 3276.75;                              // metres (+640)
  let roofP = select(ruv / 8.0, ruv / 4.0, matId >= 28);
  let cRoof = textureSampleGrad(tRoofs, atlasSamp, roofP, clamp(matId - 12, 0, 21), dpdx(roofP), dpdy(roofP)).rgb;
  ditherDiscard(i.pos.xy, T.origin.w);
  let V = normalize(-i.rel);
  var rad: vec3<f32>;
  if (kind == 2u) { rad = shade(i.fac.xyz, n); }
  else if (kind == 1u) { rad = shade(cRoof, n); }
  else { rad = facade(wuv, fw, cWall, matId, seedU, fam, gf, roofLine, n, V); }
  return finish(rad, i.wpos, i.pos.xy);
}`;
const WGSL_COLORED = WGSL_GLOBAL + WGSL_WATER + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec4<f32>, @location(2) rel: vec3<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) col: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  o.pos = G.viewProj * vec4<f32>(p, 1.0); o.wpos = p; o.col = col; o.rel = p - G.camPos.xyz;
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let n = faceCamRel(normalize(cross(dpdx(i.rel), dpdy(i.rel))), i.rel);
  let fw2 = fwidth(i.wpos.xz);
  ditherDiscard(i.pos.xy, T.origin.w);
  var alb = srgb2lin(i.col.rgb);
  let mat = floor(i.col.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) {
    let g = vnoise(i.wpos.xz * 0.35) * 0.6 + vnoise(i.wpos.xz * 1.3) * 0.4;
    alb = mix(vec3<f32>(dot(alb, vec3<f32>(0.2126, 0.7152, 0.0722))), alb, 0.72) * 0.85 * (0.72 + 0.56 * g);
  } else if (mat > 1.5 && mat < 2.5) {
    return finish(waterRad(alb, i.wpos.xz, i.rel, max(fw2.x, fw2.y), G.sun.w), i.wpos, i.pos.xy);
  } else if (mat > 2.5 && mat < 4.5) {
    alb = alb * (0.86 + 0.24 * vnoise(i.wpos.xz * 1.8)) * (0.94 + 0.12 * vnoise(i.wpos.xz * 0.07));
  } else if (mat > 5.5 && mat < 6.5) {
    // concrete: weathering in vertical runs, slightly darker low down
    alb = alb * (0.84 + 0.24 * vnoise(i.wpos.xz * 0.9 + vec2<f32>(0.0, i.wpos.y * 0.15))) * (0.9 + 0.1 * vnoise(i.wpos.xz * 0.05));
  } else if (mat > 6.5 && mat < 7.5) {
    let R = reflect(normalize(i.rel), n);
    return finish(shade(alb, n) + SUN_COL * 0.06 * pow(max(dot(R, SUN_DIR), 0.0), 24.0), i.wpos, i.pos.xy);
  }
  return finish(shade(alb, n), i.wpos, i.pos.xy);
}`;
const WGSL_TERRAIN = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) h: f32 };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>) -> VSOut {
  var o: VSOut;
  let wp = vec3<f32>(p.x + T.misc.x, p.y, p.z + T.misc.y);
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp; o.nrm = nrm; o.h = p.y;
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let n = normalize(i.nrm);
  let nz = vnoise(i.wpos.xz * 0.06) * 0.6 + vnoise(i.wpos.xz * 0.25) * 0.4;
  // built-up ground (lanes, yards, concrete) below the hills; woodland up the slopes
  let wood = clamp(smoothstep(62.0, 105.0, i.h + nz * 20.0) + smoothstep(0.93, 0.80, n.y), 0.0, 1.0);
  let built = vec3<f32>(0.16, 0.155, 0.14) * (0.85 + 0.3 * nz);
  // tree crowns: clumps a few metres across, dark gaps between them, sunlit tops a shade yellower
  let q = vec2<f32>(i.wpos.x * 0.8 - i.wpos.z * 0.6, i.wpos.x * 0.6 + i.wpos.z * 0.8);
  let cn = vnoise(q * 0.13) * 0.5 + vnoise(q * 0.37 + vec2<f32>(17.0, 3.0)) * 0.35 + vnoise(q * 0.9) * 0.15;
  let forest = mix(vec3<f32>(0.024, 0.044, 0.018), vec3<f32>(0.066, 0.100, 0.035), smoothstep(0.28, 0.78, cn)) * (0.8 + 0.4 * nz);
  return finish(shade(mix(built, forest, wood), n), i.wpos, i.pos.xy);
}`;
const WGSL_TREE = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) col: vec3<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let sp = floor(inst.w / 100.0 + 0.5);
  let sc = inst.w - sp * 100.0;
  let s = 0.55 + sc * 0.17;
  let wp = inst.xyz + p * s;
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp; o.nrm = nrm;
  let k = u32(sp) % 6u;
  var greens = array<vec3<f32>, 6>(vec3<f32>(0.035, 0.075, 0.022), vec3<f32>(0.045, 0.090, 0.028), vec3<f32>(0.030, 0.062, 0.020), vec3<f32>(0.060, 0.100, 0.030), vec3<f32>(0.040, 0.082, 0.032), vec3<f32>(0.055, 0.085, 0.026));
  o.col = greens[k];
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  return finish(shade(i.col, normalize(i.nrm)), i.wpos, i.pos.xy);
}`;
const WGSL_POINT = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec3<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let wp = inst.xyz + p * 1.25;
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp;
  let k = u32(inst.w + 0.5);
  var cols = array<vec3<f32>, 3>(vec3<f32>(1.0, 0.65, 0.13), vec3<f32>(0.08, 0.33, 1.0), vec3<f32>(1.0, 0.10, 0.10));
  o.col = cols[min(k, 2u)];
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  return finish(i.col * 0.9, i.wpos, i.pos.xy);
}`;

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
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let d = normalize(BG.f.xyz + BG.r.xyz * i.ndc.x + BG.u.xyz * i.ndc.y);
  let az = atan2(d.x, d.z);
  let el = asin(clamp(d.y, -1.0, 1.0));
  let v = (el - BG.h.x) * BG.h.z;
  let uv = vec2<f32>(az / 6.2831853 + 0.5, clamp(v, 0.0, 1.0));
  let hc = textureSampleGrad(tHorizon, hSamp, uv, dpdx(uv), dpdy(uv)).rgb;
  var rad = hc;
  if (v < 0.0) {
    rad = HAZE * 0.45 + SKY_GRD * 0.44;
  } else if (v > 1.0) {
    rad = mix(SKY_HOR, SKY_ZEN, pow(clamp(el / 0.34, 0.0, 1.0), 0.7));
  }
  rad = rad + SUN_COL * 0.071 * pow(max(dot(d, SUN_DIR), 0.0), 19.0);
  let c = toneMap(rad);
  let n = fract(sin(dot(floor(i.pos.xy), vec2<f32>(12.9898, 78.233))) * 43758.5453) - 0.5;
  return vec4<f32>(c + vec3<f32>(n / 255.0), 1.0);
}`;

async function makeWGPU(device, stage, atlas) {
  const canvas = document.createElement('canvas');
  stage.appendChild(canvas);
  const fmt = navigator.gpu.getPreferredCanvasFormat();
  const ctx = canvas.getContext('webgpu');
  ctx.configure({ device, format: fmt, alphaMode: 'opaque' });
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
  const globalBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
    { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
  ] });
  const tileBGL = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [globalBGL, tileBGL] });
  const bgTileBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgTileBg = device.createBindGroup({ layout: tileBGL, entries: [{ binding: 0, resource: { buffer: bgTileBuf } }] });
  const gubo = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgbuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const bgdata = new Float32Array(16);
  const gbg = device.createBindGroup({ layout: globalBGL, entries: [
    { binding: 0, resource: { buffer: gubo } }, { binding: 1, resource: wallsView }, { binding: 2, resource: roofsView }, { binding: 3, resource: atlasSamp },
    { binding: 4, resource: { buffer: bgbuf } }, { binding: 5, resource: horizonView }, { binding: 6, resource: horizonSampler },
  ] });
  const mk = (code, vbl) => device.createRenderPipeline({
    layout, vertex: { module: device.createShaderModule({ code }), entryPoint: 'vs', buffers: vbl },
    fragment: { module: device.createShaderModule({ code }), entryPoint: 'fs', targets: [{ format: fmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: 4 },
  });
  const pBuilding = mk(WGSL_BUILDING, [{ arrayStride: 16, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }, { shaderLocation: 1, offset: 8, format: 'unorm16x4' }] }]);
  const pColored = mk(WGSL_COLORED, [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }] }, { arrayStride: 4, attributes: [{ shaderLocation: 1, offset: 0, format: 'unorm8x4' }] }]);
  const pTerrain = mk(WGSL_TERRAIN, [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }] }]);
  const vblInst = [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }] }, { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }] }];
  const pTree = mk(WGSL_TREE, vblInst), pPoint = mk(WGSL_POINT, vblInst);
  const pBg = device.createRenderPipeline({
    layout,
    vertex: { module: device.createShaderModule({ code: WGSL_BG }), entryPoint: 'vs' },
    fragment: { module: device.createShaderModule({ code: WGSL_BG }), entryPoint: 'fs', targets: [{ format: fmt }] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
    multisample: { count: 4 },
  });
  const wbuf = (data, usage) => {
    const len = data.byteLength, size = Math.max(4, (len + 3) & ~3);
    const b = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    if (len === size) device.queue.writeBuffer(b, 0, data);
    else { const pad = new Uint8Array(size); pad.set(new Uint8Array(data.buffer, data.byteOffset, len)); device.queue.writeBuffer(b, 0, pad); }
    return b;
  };
  const coneVB = wbuf(CONE_V, GPUBufferUsage.VERTEX), octaVB = wbuf(OCTA_V, GPUBufferUsage.VERTEX);
  const gdata = new Float32Array(32);
  let msaaTex, depthTex, msaaView, depthView;
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h || !msaaTex) {
      canvas.width = w; canvas.height = h;
      if (msaaTex) msaaTex.destroy(); if (depthTex) depthTex.destroy();
      msaaTex = device.createTexture({ size: [w, h], sampleCount: 4, format: fmt, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      depthTex = device.createTexture({ size: [w, h], sampleCount: 4, format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      msaaView = msaaTex.createView(); depthView = depthTex.createView();
    }
  }
  return {
    kind: 'webgpu', canvas, resize,
    makeUbo(e, alpha = 1) {
      const buf = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const data = new Float32Array([e.originX - MARGIN, e.originZ - MARGIN, e.qRange, alpha, e.originX, e.originZ, 0, 0]);
      device.queue.writeBuffer(buf, 0, data);
      const bg = device.createBindGroup({ layout: tileBGL, entries: [{ binding: 0, resource: { buffer: buf } }] });
      return { alpha, buf, bg, data, setAlpha(a) { this.alpha = a; this.data[3] = a; device.queue.writeBuffer(this.buf, 0, this.data); }, destroy() { this.buf.destroy(); } };
    },
    buildTerrain(e, bytes) {
      const { vdata, idx } = decodeTerrain(e, bytes);
      const vb = wbuf(vdata, GPUBufferUsage.VERTEX), ib = wbuf(idx, GPUBufferUsage.INDEX);
      return { type: 'terrain', vb, ib, indexCount: idx.length, destroy() { vb.destroy(); ib.destroy(); } };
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
    buildTrees(td, bytes) { const vb = wbuf(decodeInstances(td, bytes, true), GPUBufferUsage.VERTEX); return { type: 'tree', vb, count: bytes.byteLength >> 3, destroy() { vb.destroy(); } }; },
    buildPoints(td, bytes) { const vb = wbuf(decodeInstances(td, bytes, false), GPUBufferUsage.VERTEX); return { type: 'point', vb, count: bytes.byteLength >> 3, destroy() { vb.destroy(); } }; },
    render(st) {
      const { eye, target, vp, now, tiles, landmarks } = st;
      gdata.set(vp, 0); gdata.set([eye[0], eye[1], eye[2], 1], 16); gdata.set([-0.52, 0.78, 0.34, now * 0.001], 20);
      gdata.set([0.043, 0.055, 0.075, 4800], 24); gdata.set([14000, 0, 0, 0], 28);
      device.queue.writeBuffer(gubo, 0, gdata);
      {
        const fwd = v3.norm(v3.sub(target, eye));
        const rgt = v3.norm(v3.cross(fwd, [0, 1, 0]));
        const upv = v3.cross(rgt, fwd);
        const aspect = canvas.width / Math.max(1, canvas.height), th = Math.tan(25 * Math.PI / 180);
        bgdata.set(fwd, 0); bgdata.set(v3.scale(rgt, th * aspect), 4); bgdata.set(v3.scale(upv, th), 8);
        bgdata.set([horizonCfg ? horizonCfg.elMin : 0, horizonCfg ? horizonCfg.elMax : 1, horizonCfg ? horizonCfg.k : 1, 0], 12);
        device.queue.writeBuffer(bgbuf, 0, bgdata);
      }
      const swap = ctx.getCurrentTexture().createView();
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: msaaView, resolveTarget: swap, clearValue: { r: CLEAR[0], g: CLEAR[1], b: CLEAR[2], a: 1 }, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      });
      pass.setBindGroup(0, gbg);
      if (horizonCfg) { pass.setBindGroup(1, bgTileBg); pass.setPipeline(pBg); pass.draw(3); }
      let tris = 0;
      for (const td of tiles) {
        const bg = td.baseUbo.bg;
        if (td.terrain) { pass.setPipeline(pTerrain); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, td.terrain.vb); pass.setIndexBuffer(td.terrain.ib, 'uint16'); pass.drawIndexed(td.terrain.indexCount); tris += td.terrain.indexCount / 3; }
        if (td.ground) { pass.setPipeline(pColored); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, td.ground.posVB); pass.setVertexBuffer(1, td.ground.colVB); pass.setIndexBuffer(td.ground.ib, 'uint16'); pass.drawIndexed(td.ground.indexCount); tris += td.ground.indexCount / 3; }
        if (td.trees && td.trees.count) { pass.setPipeline(pTree); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, coneVB); pass.setVertexBuffer(1, td.trees.vb); pass.draw(CONE_V.length / 6, td.trees.count); tris += (CONE_V.length / 18) * td.trees.count; }
        if (td.points && td.points.count) { pass.setPipeline(pPoint); pass.setBindGroup(1, bg); pass.setVertexBuffer(0, octaVB); pass.setVertexBuffer(1, td.points.vb); pass.draw(OCTA_V.length / 6, td.points.count); tris += (OCTA_V.length / 18) * td.points.count; }
        for (const recs of td.visuals.values()) for (const rec of recs) {
          if (rec.alpha <= 0.004) continue;
          pass.setPipeline(pBuilding); pass.setBindGroup(1, rec.ubo.bg); pass.setVertexBuffer(0, rec.res.vb); pass.setIndexBuffer(rec.res.ib, 'uint16');
          pass.drawIndexed(rec.res.indexCount); tris += rec.res.indexCount / 3;
        }
      }
      for (const lm of landmarks) {
        pass.setPipeline(pColored); pass.setBindGroup(1, lm.ubo.bg); pass.setVertexBuffer(0, lm.res.posVB); pass.setVertexBuffer(1, lm.res.colVB); pass.setIndexBuffer(lm.res.ib, 'uint16');
        pass.drawIndexed(lm.res.indexCount); tris += lm.res.indexCount / 3;
      }
      pass.end(); device.queue.submit([enc.finish()]);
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
out vec3 vW; out float vH; out vec4 vFac; out vec3 vRel;
void main() {
  vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vH = p.y; vFac = aFac; vRel = p - uCam.xyz;
  uint sb = (uint(floor(aFac.z * 65535.0 + 0.5)) >> 6u) & 7u;
  gl_Position = uVP * vec4(p + normalize(uCam.xyz - p) * (float(sb) * 0.012), 1.0);
}`;
const GL_B_FS = GLS_PRE + GLSL_FACADE + `
uniform highp sampler2DArray uWalls; uniform highp sampler2DArray uRoofs;
in vec3 vW; in float vH; in vec4 vFac; in vec3 vRel; out vec4 oC;
void main() {
  vec3 n = faceCamRel(normalize(cross(dFdx(vRel), dFdy(vRel))), vRel);
  uint m = uint(floor(vFac.z * 65535.0 + 0.5));
  int matId = int(m & 63u);
  uint seedU = (m >> 6u) & 1023u;
  uint kw = uint(floor(vFac.w * 65535.0 + 0.5));
  uint kind = kw & 3u, fam = (kw >> 2u) & 7u, gf = (kw >> 5u) & 3u; float roofLine = float(kw >> 8u);
  vec2 wuv = vFac.xy * 655.35 - vec2(16.0, 8.0);
  vec2 fw = fwidth(wuv);
  vec2 tP = fam == 5u ? wuv / vec2(5.0, 3.0) : wuv / 3.0;
  vec3 cWall = textureGrad(uWalls, vec3(tP, float(clamp(matId, 0, 12))), dFdx(tP), dFdy(tP)).rgb;
  vec2 ruv = vFac.xy * 3276.75;
  vec2 roofP = matId >= 28 ? ruv / 4.0 : ruv / 8.0;
  vec3 cRoof = textureGrad(uRoofs, vec3(roofP, float(clamp(matId - 12, 0, 21))), dFdx(roofP), dFdy(roofP)).rgb;
  float dth = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
  if (dth > uOrigin.w) discard;
  vec3 V = normalize(-vRel);
  vec3 rad;
  if (kind == 2u) rad = shade(vFac.xyz, n);
  else if (kind == 1u) rad = shade(cRoof, n);
  else rad = facade(wuv, fw, cWall, matId, seedU, fam, gf, roofLine, n, V);
  oC = finish(rad, vW, gl_FragCoord.xy);
}`;
const GL_C_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aCol;
uniform mat4 uVP; uniform vec4 uOrigin; uniform vec4 uCam;
out vec3 vW; out vec4 vCol; out vec3 vRel;
void main() { vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vCol = aCol; vRel = p - uCam.xyz; gl_Position = uVP * vec4(p, 1.0); }`;
const GL_C_FS = GLS_PRE + GLSL_WATER + `
in vec3 vW; in vec4 vCol; in vec3 vRel; out vec4 oC;
void main() {
  vec3 n = faceCamRel(normalize(cross(dFdx(vRel), dFdy(vRel))), vRel);
  vec2 fw2 = fwidth(vW.xz);
  vec3 alb = srgb2lin(vCol.rgb); float mat = floor(vCol.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) { float g = vnoise(vW.xz * 0.35) * 0.6 + vnoise(vW.xz * 1.3) * 0.4; alb = mix(vec3(dot(alb, vec3(0.2126, 0.7152, 0.0722))), alb, 0.72) * 0.85 * (0.72 + 0.56 * g); }
  else if (mat > 1.5 && mat < 2.5) {
    oC = finish(waterRad(alb, vW.xz, vRel, max(fw2.x, fw2.y), uSun.w), vW, gl_FragCoord.xy); return;
  } else if (mat > 2.5 && mat < 4.5) { alb *= (0.86 + 0.24 * vnoise(vW.xz * 1.8)) * (0.94 + 0.12 * vnoise(vW.xz * 0.07)); }
  else if (mat > 5.5 && mat < 6.5) { alb *= (0.84 + 0.24 * vnoise(vW.xz * 0.9 + vec2(0.0, vW.y * 0.15))) * (0.9 + 0.1 * vnoise(vW.xz * 0.05)); }
  else if (mat > 6.5 && mat < 7.5) {
    vec3 R = reflect(normalize(vRel), n);
    oC = finish(shade(alb, n) + SUN_COL * 0.06 * pow(max(dot(R, SUN_DIR), 0.0), 24.0), vW, gl_FragCoord.xy); return;
  }
  oC = finish(shade(alb, n), vW, gl_FragCoord.xy);
}`;
const GL_T_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm;
uniform mat4 uVP; uniform vec4 uMisc;
out vec3 vW; out vec3 vN; out float vH;
void main() { vec3 wp = vec3(aPos.x + uMisc.x, aPos.y, aPos.z + uMisc.y); vW = wp; vN = aNrm; vH = aPos.y; gl_Position = uVP * vec4(wp, 1.0); }`;
const GL_T_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in float vH; out vec4 oC;
void main() {
  vec3 n = normalize(vN);
  float nz = vnoise(vW.xz * 0.06) * 0.6 + vnoise(vW.xz * 0.25) * 0.4;
  float wood = clamp(smoothstep(62.0, 105.0, vH + nz * 20.0) + smoothstep(0.93, 0.80, n.y), 0.0, 1.0);
  vec3 built = vec3(0.16, 0.155, 0.14) * (0.85 + 0.3 * nz);
  vec2 q = vec2(vW.x * 0.8 - vW.z * 0.6, vW.x * 0.6 + vW.z * 0.8);
  float cn = vnoise(q * 0.13) * 0.5 + vnoise(q * 0.37 + vec2(17.0, 3.0)) * 0.35 + vnoise(q * 0.9) * 0.15;
  vec3 forest = mix(vec3(0.024, 0.044, 0.018), vec3(0.066, 0.100, 0.035), smoothstep(0.28, 0.78, cn)) * (0.8 + 0.4 * nz);
  oC = finish(shade(mix(built, forest, wood), n), vW, gl_FragCoord.xy);
}`;
const GL_TREE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aInst;
uniform mat4 uVP;
out vec3 vW; out vec3 vN; out vec3 vCol;
void main() {
  float sp = floor(aInst.w / 100.0 + 0.5); float sc = aInst.w - sp * 100.0; float s = 0.55 + sc * 0.17;
  vec3 wp = aInst.xyz + aPos * s; vW = wp; vN = aNrm;
  int k = int(mod(sp, 6.0));
  vec3 greens[6] = vec3[6](vec3(0.035, 0.075, 0.022), vec3(0.045, 0.090, 0.028), vec3(0.030, 0.062, 0.020), vec3(0.060, 0.100, 0.030), vec3(0.040, 0.082, 0.032), vec3(0.055, 0.085, 0.026));
  vCol = greens[k];
  gl_Position = uVP * vec4(wp, 1.0);
}`;
const GL_TREE_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in vec3 vCol; out vec4 oC;
void main() { oC = finish(shade(vCol, normalize(vN)), vW, gl_FragCoord.xy); }`;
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
void main() {
  vec3 d = normalize(uBgF.xyz + uBgR.xyz * vNdc.x + uBgU.xyz * vNdc.y);
  float az = atan(d.x, d.z);
  float el = asin(clamp(d.y, -1.0, 1.0));
  float v = (el - uBgH.x) * uBgH.z;
  vec3 hc = texture(uHorizon, vec2(az / 6.2831853 + 0.5, clamp(v, 0.0, 1.0))).rgb;
  vec3 rad = v < 0.0 ? (HAZE * 0.45 + SKY_GRD * 0.44) : (v > 1.0 ? mix(SKY_HOR, SKY_ZEN, pow(clamp(el / 0.34, 0.0, 1.0), 0.7)) : hc);
  rad += SUN_COL * 0.071 * pow(max(dot(d, SUN_DIR), 0.0), 19.0);
  vec3 c = toneMap(rad);
  float n = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  oC = vec4(c + n / 255.0, 1.0);
}`;
const GL_POINT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aInst;
uniform mat4 uVP;
out vec3 vW; out vec3 vCol;
void main() {
  vec3 wp = aInst.xyz + aPos * 1.25; vW = wp;
  int k = int(aInst.w + 0.5);
  vec3 cols[3] = vec3[3](vec3(1.0, 0.65, 0.13), vec3(0.08, 0.33, 1.0), vec3(1.0, 0.10, 0.10));
  vCol = cols[min(k, 2)];
  gl_Position = uVP * vec4(wp, 1.0);
}`;
const GL_POINT_FS = GLS_PRE + `
in vec3 vW; in vec3 vCol; out vec4 oC;
void main() { oC = finish(vCol * 0.9, vW, gl_FragCoord.xy); }`;

function makeWGL(stage, atlas) {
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
  const PB = prog(GL_B_VS, GL_B_FS), PC = prog(GL_C_VS, GL_C_FS), PT = prog(GL_T_VS, GL_T_FS), PTR = prog(GL_TREE_VS, GL_TREE_FS), PP = prog(GL_POINT_VS, GL_POINT_FS), PBG = prog(GL_BG_VS, GL_BG_FS);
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
  const bgVao = gl.createVertexArray();
  const coneBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, coneBuf); gl.bufferData(gl.ARRAY_BUFFER, CONE_V, gl.STATIC_DRAW);
  const octaBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, octaBuf); gl.bufferData(gl.ARRAY_BUFFER, OCTA_V, gl.STATIC_DRAW);
  const buf = (target, data) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); return b; };
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  function instVao(geomBuf, instData) {
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, geomBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    const ib = buf(gl.ARRAY_BUFFER, instData);
    gl.bindBuffer(gl.ARRAY_BUFFER, ib);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
    return { vao, ib };
  }
  function setGlobals(P, vp, eye, now) {
    gl.useProgram(P.p);
    if (P.u.uVP) gl.uniformMatrix4fv(P.u.uVP, false, vp);
    if (P.u.uCam) gl.uniform4f(P.u.uCam, eye[0], eye[1], eye[2], 1);
    if (P.u.uSun) gl.uniform4f(P.u.uSun, -0.52, 0.78, 0.34, now * 0.001);
    if (P.u.uFog) gl.uniform4f(P.u.uFog, 0.043, 0.055, 0.075, 4800);
    if (P.u.uFog2) gl.uniform4f(P.u.uFog2, 14000, 0, 0, 0);
  }
  return {
    kind: 'webgl2', canvas, resize,
    makeUbo(e, alpha = 1) { return { alpha, e, setAlpha(a) { this.alpha = a; }, destroy() {} }; },
    buildTerrain(e, bytes) {
      const { vdata, idx } = decodeTerrain(e, bytes);
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      const vb = buf(gl.ARRAY_BUFFER, vdata), ib = buf(gl.ELEMENT_ARRAY_BUFFER, idx);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      gl.bindVertexArray(null); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      return { type: 'terrain', vao, vb, ib, indexCount: idx.length, destroy() { gl.deleteBuffer(vb); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } };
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
    buildTrees(td, bytes) { const inst = decodeInstances(td, bytes, true); const { vao, ib } = instVao(coneBuf, inst); return { type: 'tree', vao, ib, count: bytes.byteLength >> 3, destroy() { gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } }; },
    buildPoints(td, bytes) { const inst = decodeInstances(td, bytes, false); const { vao, ib } = instVao(octaBuf, inst); return { type: 'point', vao, ib, count: bytes.byteLength >> 3, destroy() { gl.deleteBuffer(ib); gl.deleteVertexArray(vao); } }; },
    render(st) {
      const { vp, eye, target, now, tiles, landmarks } = st;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(CLEAR[0], CLEAR[1], CLEAR[2], 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
      if (horizonCfg) {
        const fwd = v3.norm(v3.sub(target, eye));
        const rgt = v3.norm(v3.cross(fwd, [0, 1, 0]));
        const upv = v3.cross(rgt, fwd);
        const aspect = canvas.width / Math.max(1, canvas.height), th = Math.tan(25 * Math.PI / 180);
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
        gl.useProgram(PBG.p);
        gl.uniform4f(PBG.u.uBgF, fwd[0], fwd[1], fwd[2], 0);
        gl.uniform4f(PBG.u.uBgR, rgt[0] * th * aspect, rgt[1] * th * aspect, rgt[2] * th * aspect, 0);
        gl.uniform4f(PBG.u.uBgU, upv[0] * th, upv[1] * th, upv[2] * th, 0);
        gl.uniform4f(PBG.u.uBgH, horizonCfg.elMin, horizonCfg.elMax, horizonCfg.k, 0);
        gl.bindVertexArray(bgVao); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.bindVertexArray(null);
        gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
      }
      let tris = 0;
      for (const td of tiles) {
        const e = td.entry, ox = e.originX - MARGIN, oz = e.originZ - MARGIN, qr = e.qRange;
        if (td.terrain) {
          setGlobals(PT, vp, eye, now); gl.uniform4f(PT.u.uMisc, e.originX, e.originZ, 0, 0);
          gl.bindVertexArray(td.terrain.vao); gl.drawElements(gl.TRIANGLES, td.terrain.indexCount, gl.UNSIGNED_SHORT, 0); tris += td.terrain.indexCount / 3;
        }
        if (td.ground) {
          setGlobals(PC, vp, eye, now); gl.uniform4f(PC.u.uOrigin, ox, oz, qr, 1);
          gl.bindVertexArray(td.ground.vao); gl.drawElements(gl.TRIANGLES, td.ground.indexCount, gl.UNSIGNED_SHORT, 0); tris += td.ground.indexCount / 3;
        }
        if (td.trees && td.trees.count) {
          setGlobals(PTR, vp, eye, now); gl.bindVertexArray(td.trees.vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, CONE_V.length / 6, td.trees.count); tris += (CONE_V.length / 18) * td.trees.count;
        }
        if (td.points && td.points.count) {
          setGlobals(PP, vp, eye, now); gl.bindVertexArray(td.points.vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, OCTA_V.length / 6, td.points.count); tris += (OCTA_V.length / 18) * td.points.count;
        }
        for (const recs of td.visuals.values()) for (const rec of recs) {
          if (rec.alpha <= 0.004) continue;
          setGlobals(PB, vp, eye, now); gl.uniform4f(PB.u.uOrigin, ox, oz, qr, rec.alpha);
          gl.bindVertexArray(rec.res.vao); gl.drawElements(gl.TRIANGLES, rec.res.indexCount, gl.UNSIGNED_SHORT, 0); tris += rec.res.indexCount / 3;
        }
      }
      for (const lm of landmarks) {
        const e = lm.e, r = lm.res;
        setGlobals(PC, vp, eye, now); gl.uniform4f(PC.u.uOrigin, e.originX - MARGIN, e.originZ - MARGIN, e.qRange, 1);
        gl.bindVertexArray(r.vao); gl.drawElements(gl.TRIANGLES, r.indexCount, gl.UNSIGNED_SHORT, 0); tris += r.indexCount / 3;
      }
      gl.bindVertexArray(null);
      return tris;
    },
  };
}

let R = null; // active backend
export async function pickBackend(stage, atlas) {
  if (navigator.gpu) {
    try {
      const ad = (await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })) || (await navigator.gpu.requestAdapter());
      if (ad) { const dev = await ad.requestDevice(); return await makeWGPU(dev, stage, atlas); }
    } catch (e) { console.warn('WebGPU 초기화 실패, WebGL2로 전환:', e); }
  }
  return makeWGL(stage, atlas);
}


