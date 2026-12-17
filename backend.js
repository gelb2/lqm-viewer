// Rendering backends: WebGPU/WGSL (primary) and WebGL2/GLSL ES 3.00 (automatic fallback).
import { v3 } from './math.js';
import { BLK, MARGIN, decodeTerrain, decodeInstances, staticCone, staticOcta } from './pack.js';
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
fn lit(n: vec3<f32>) -> f32 { return 0.58 + 0.24 * max(n.y, 0.0) + 0.52 * max(dot(n, normalize(G.sun.xyz)), 0.0); }
fn hash21(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453); }
fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2<f32>(1.0, 0.0)), u.x), mix(hash21(i + vec2<f32>(0.0, 1.0)), hash21(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
fn applyFog(c: vec3<f32>, w: vec3<f32>) -> vec3<f32> {
  let d = length(w - G.camPos.xyz);
  let f = clamp((d - G.fog.w) / max(G.fog2.x - G.fog.w, 1.0), 0.0, 1.0);
  return mix(c, G.fog.rgb, f);
}
fn ditherDiscard(p: vec2<f32>, alpha: f32) {
  let dth = fract(sin(dot(floor(p), vec2<f32>(12.9898, 78.233))) * 43758.5453);
  if (dth > alpha) { discard; }
}`;
const WGSL_BUILDING = WGSL_GLOBAL + `
@group(0) @binding(1) var tWalls: texture_2d_array<f32>;
@group(0) @binding(2) var tRoofs: texture_2d_array<f32>;
@group(0) @binding(3) var atlasSamp: sampler;
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) h: f32, @location(2) fac: vec4<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) fac: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  o.pos = G.viewProj * vec4<f32>(p, 1.0); o.wpos = p; o.h = q.y * 1024.0; o.fac = fac;
  return o;
}
@fragment fn fs(i: VSOut, @builtin(front_facing) ff: bool) -> @location(0) vec4<f32> {
  var n = normalize(cross(dpdx(i.wpos), dpdy(i.wpos)));
  if (!ff) { n = -n; }
  ditherDiscard(i.pos.xy, T.origin.w);
  let m = u32(i.fac.z * 65535.0 + 0.5);
  let matId = i32(m & 63u);
  let seed = f32((m >> 6u) & 1023u);
  let kind = i32(i.fac.w * 65535.0 + 0.5);
  let uv = i.fac.xy * 3276.75;
  // sample both arrays in uniform control flow (explicit gradients); select by kind below
  let wallP = vec2<f32>(uv.x / 12.0, (uv.y - 8.0) / 9.6);
  let cWall = textureSampleGrad(tWalls, atlasSamp, wallP, clamp(matId, 0, 12), dpdx(wallP), dpdy(wallP)).rgb;
  let isTile = matId >= 28;
  let roofP = select(uv / 8.0, uv / 4.0, isTile);
  let roofL = clamp(matId - 12, 0, 21);
  let cRoof = textureSampleGrad(tRoofs, atlasSamp, roofP, roofL, dpdx(roofP), dpdy(roofP)).rgb;
  var base = vec3<f32>(0.60, 0.60, 0.58);
  if (kind == 2) {
    base = i.fac.xyz;
  } else if (kind == 1) {
    base = cRoof;
  } else {
    let vM = uv.y - 8.0;
    base = cWall;
    let streak = smoothstep(0.55, 0.86, vnoise(vec2<f32>(uv.x * 1.6 + seed * 0.17, vM * 0.09 + seed * 0.31)));
    base = base * (1.0 - 0.08 * streak);
    let splash = 1.0 - smoothstep(0.25, 1.6, vM);
    base = mix(base, base * vec3<f32>(0.74, 0.72, 0.69), splash * 0.35);
  }
  return vec4<f32>(applyFog(base * lit(n), i.wpos), 1.0);
}`;
const WGSL_COLORED = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec4<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) col: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  o.pos = G.viewProj * vec4<f32>(p, 1.0); o.wpos = p; o.col = col;
  return o;
}
@fragment fn fs(i: VSOut, @builtin(front_facing) ff: bool) -> @location(0) vec4<f32> {
  var n = normalize(cross(dpdx(i.wpos), dpdy(i.wpos)));
  if (!ff) { n = -n; }
  ditherDiscard(i.pos.xy, T.origin.w);
  var base = i.col.rgb;
  let mat = floor(i.col.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) {
    let g = vnoise(i.wpos.xz * 0.35) * 0.6 + vnoise(i.wpos.xz * 1.3) * 0.4;
    base = base * (0.72 + 0.56 * g);
  } else if (mat > 1.5 && mat < 2.5) {
    let tm = G.sun.w;
    let w = sin(i.wpos.x * 0.055 + tm * 1.25) * sin(i.wpos.z * 0.048 - tm * 0.95);
    let w2 = vnoise(i.wpos.xz * 0.12 + vec2<f32>(tm * 0.35, -tm * 0.22));
    base = mix(base, vec3<f32>(0.30, 0.55, 0.80), 0.22 + 0.16 * w);
    base = base + vec3<f32>(0.35, 0.42, 0.50) * pow(max(0.0, w2 * 0.55 + w * 0.45), 5.0) * 0.55;
    return vec4<f32>(applyFog(base * (0.86 + 0.38 * max(n.y, 0.0)), i.wpos), 1.0);
  } else if (mat > 2.5 && mat < 4.5) {
    base = base * (0.86 + 0.28 * vnoise(i.wpos.xz * 1.8));
  }
  return vec4<f32>(applyFog(base * lit(n), i.wpos), 1.0);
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
  let t = clamp((i.h - 5.0) / 90.0, 0.0, 1.0);
  var base = mix(vec3<f32>(0.11, 0.13, 0.115), vec3<f32>(0.17, 0.20, 0.15), t);
  base = base * (0.82 + 0.36 * (vnoise(i.wpos.xz * 0.06) * 0.6 + vnoise(i.wpos.xz * 0.25) * 0.4));
  return vec4<f32>(applyFog(base * lit(n), i.wpos), 1.0);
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
  var greens = array<vec3<f32>, 6>(vec3<f32>(0.23, 0.54, 0.32), vec3<f32>(0.28, 0.60, 0.37), vec3<f32>(0.20, 0.48, 0.29), vec3<f32>(0.32, 0.62, 0.39), vec3<f32>(0.25, 0.57, 0.35), vec3<f32>(0.29, 0.59, 0.38));
  o.col = greens[k];
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  return vec4<f32>(applyFog(i.col * (0.78 + 0.38 * lit(normalize(i.nrm))), i.wpos), 1.0);
}`;
const WGSL_POINT = WGSL_GLOBAL + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec3<f32> };
@vertex fn vs(@location(0) p: vec3<f32>, @location(1) nrm: vec3<f32>, @location(2) inst: vec4<f32>) -> VSOut {
  var o: VSOut;
  let wp = inst.xyz + p * 1.25;
  o.pos = G.viewProj * vec4<f32>(wp, 1.0); o.wpos = wp;
  let k = u32(inst.w + 0.5);
  var cols = array<vec3<f32>, 3>(vec3<f32>(1.0, 0.82, 0.40), vec3<f32>(0.31, 0.63, 1.0), vec3<f32>(1.0, 0.35, 0.35));
  o.col = cols[min(k, 2u)];
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  return vec4<f32>(applyFog(i.col, i.wpos), 1.0);
}`;

async function makeWGPU(device, stage, atlas) {
  const canvas = document.createElement('canvas');
  stage.appendChild(canvas);
  const fmt = navigator.gpu.getPreferredCanvasFormat();
  const ctx = canvas.getContext('webgpu');
  ctx.configure({ device, format: fmt, alphaMode: 'opaque' });
  function mkTexArray(arr, size, layers, levels) {
    const tex = device.createTexture({ size: [size, size, layers], format: 'rgba8unorm', mipLevelCount: levels, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (let lv = 0; lv < levels; lv++) {
      const w = size >> lv;
      for (let l = 0; l < layers; l++) device.queue.writeTexture({ texture: tex, mipLevel: lv, origin: [0, 0, l] }, arr[lv][l], { bytesPerRow: w * 4, rowsPerImage: w }, { width: w, height: w, depthOrArrayLayers: 1 });
    }
    return tex.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: levels, baseArrayLayer: 0, arrayLayerCount: layers });
  }
  const wallsView = mkTexArray(atlas.walls, atlas.wallSize, atlas.wallLayers, atlas.wallLevels);
  const roofsView = mkTexArray(atlas.roofs, atlas.roofSize, atlas.roofLayers, atlas.roofLevels);
  const atlasSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 4 });
  const globalBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
  ] });
  const tileBGL = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [globalBGL, tileBGL] });
  const gubo = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const gbg = device.createBindGroup({ layout: globalBGL, entries: [
    { binding: 0, resource: { buffer: gubo } }, { binding: 1, resource: wallsView }, { binding: 2, resource: roofsView }, { binding: 3, resource: atlasSamp },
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
      const swap = ctx.getCurrentTexture().createView();
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: msaaView, resolveTarget: swap, clearValue: { r: 0.043, g: 0.055, b: 0.075, a: 1 }, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      });
      pass.setBindGroup(0, gbg);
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
uniform mat4 uVP; uniform vec4 uCam; uniform vec4 uSun; uniform vec4 uFog; uniform vec4 uFog2; uniform vec4 uOrigin; uniform vec4 uMisc; uniform float uAlpha;
float lit(vec3 n) { return 0.58 + 0.24 * max(n.y, 0.0) + 0.52 * max(dot(n, normalize(uSun.xyz)), 0.0); }
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y); }
vec3 applyFog(vec3 c, vec3 w) { float d = length(w - uCam.xyz); return mix(c, uFog.rgb, clamp((d - uFog.w) / max(uFog2.x - uFog.w, 1.0), 0.0, 1.0)); }
`;
const GL_B_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aFac;
uniform mat4 uVP; uniform vec4 uOrigin;
out vec3 vW; out float vH; out vec4 vFac;
void main() { vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vH = p.y; vFac = aFac; gl_Position = uVP * vec4(p, 1.0); }`;
const GL_B_FS = GLS_PRE + `
uniform highp sampler2DArray uWalls; uniform highp sampler2DArray uRoofs;
in vec3 vW; in float vH; in vec4 vFac; out vec4 oC;
void main() {
  vec3 n = normalize(cross(dFdx(vW), dFdy(vW))); if (!gl_FrontFacing) n = -n;
  float dth = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
  if (dth > uOrigin.w) discard;
  int m = int(floor(vFac.z * 65535.0 + 0.5));
  int matId = m & 63;
  float seed = float((m >> 6) & 1023);
  int kind = int(floor(vFac.w * 65535.0 + 0.5));
  vec2 uv = vFac.xy * 3276.75;
  vec3 base = vec3(0.60, 0.60, 0.58);
  if (kind == 2) {
    base = vFac.xyz;
  } else if (kind == 1) {
    if (matId >= 28) { base = texture(uRoofs, vec3(uv / 4.0, float(matId - 12))).rgb; }
    else { base = texture(uRoofs, vec3(uv / 8.0, float(matId - 12))).rgb; }
  } else {
    float vM = uv.y - 8.0;
    base = texture(uWalls, vec3(uv.x / 12.0, vM / 9.6, float(matId))).rgb;
    float streak = smoothstep(0.55, 0.86, vnoise(vec2(uv.x * 1.6 + seed * 0.17, vM * 0.09 + seed * 0.31)));
    base *= 1.0 - 0.08 * streak;
    float splash = 1.0 - smoothstep(0.25, 1.6, vM);
    base = mix(base, base * vec3(0.74, 0.72, 0.69), splash * 0.35);
  }
  oC = vec4(applyFog(base * lit(n), vW), 1.0);
}`;
const GL_C_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aCol;
uniform mat4 uVP; uniform vec4 uOrigin;
out vec3 vW; out vec4 vCol;
void main() { vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z); vW = p; vCol = aCol; gl_Position = uVP * vec4(p, 1.0); }`;
const GL_C_FS = GLS_PRE + `
in vec3 vW; in vec4 vCol; out vec4 oC;
void main() {
  vec3 n = normalize(cross(dFdx(vW), dFdy(vW))); if (!gl_FrontFacing) n = -n;
  vec3 base = vCol.rgb; float mat = floor(vCol.a * 255.0 + 0.5);
  if (mat > 0.5 && mat < 1.5) { float g = vnoise(vW.xz * 0.35) * 0.6 + vnoise(vW.xz * 1.3) * 0.4; base *= 0.72 + 0.56 * g; }
  else if (mat > 1.5 && mat < 2.5) {
    float tm = uSun.w;
    float w = sin(vW.x * 0.055 + tm * 1.25) * sin(vW.z * 0.048 - tm * 0.95);
    float w2 = vnoise(vW.xz * 0.12 + vec2(tm * 0.35, -tm * 0.22));
    base = mix(base, vec3(0.30, 0.55, 0.80), 0.22 + 0.16 * w);
    base += vec3(0.35, 0.42, 0.50) * pow(max(0.0, w2 * 0.55 + w * 0.45), 5.0) * 0.55;
    oC = vec4(applyFog(base * (0.86 + 0.38 * max(n.y, 0.0)), vW), 1.0); return;
  } else if (mat > 2.5 && mat < 4.5) { base *= 0.86 + 0.28 * vnoise(vW.xz * 1.8); }
  oC = vec4(applyFog(base * lit(n), vW), 1.0);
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
  vec3 n = normalize(vN); float t = clamp((vH - 5.0) / 90.0, 0.0, 1.0);
  vec3 base = mix(vec3(0.11, 0.13, 0.115), vec3(0.17, 0.20, 0.15), t);
  base *= 0.82 + 0.36 * (vnoise(vW.xz * 0.06) * 0.6 + vnoise(vW.xz * 0.25) * 0.4);
  oC = vec4(applyFog(base * lit(n), vW), 1.0);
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
  vec3 greens[6] = vec3[6](vec3(0.23,0.54,0.32), vec3(0.28,0.60,0.37), vec3(0.20,0.48,0.29), vec3(0.32,0.62,0.39), vec3(0.25,0.57,0.35), vec3(0.29,0.59,0.38));
  vCol = greens[k];
  gl_Position = uVP * vec4(wp, 1.0);
}`;
const GL_TREE_FS = GLS_PRE + `
in vec3 vW; in vec3 vN; in vec3 vCol; out vec4 oC;
void main() { oC = vec4(applyFog(vCol * (0.78 + 0.38 * lit(normalize(vN))), vW), 1.0); }`;
const GL_POINT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNrm; layout(location=2) in vec4 aInst;
uniform mat4 uVP;
out vec3 vW; out vec3 vCol;
void main() {
  vec3 wp = aInst.xyz + aPos * 1.25; vW = wp;
  int k = int(aInst.w + 0.5);
  vec3 cols[3] = vec3[3](vec3(1.0,0.82,0.40), vec3(0.31,0.63,1.0), vec3(1.0,0.35,0.35));
  vCol = cols[min(k, 2)];
  gl_Position = uVP * vec4(wp, 1.0);
}`;
const GL_POINT_FS = GLS_PRE + `
in vec3 vW; in vec3 vCol; out vec4 oC;
void main() { oC = vec4(applyFog(vCol, vW), 1.0); }`;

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
  const PB = prog(GL_B_VS, GL_B_FS), PC = prog(GL_C_VS, GL_C_FS), PT = prog(GL_T_VS, GL_T_FS), PTR = prog(GL_TREE_VS, GL_TREE_FS), PP = prog(GL_POINT_VS, GL_POINT_FS);
  function texArray(arr, size, layers, levels) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, gl.RGBA8, size, size, layers);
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
      const { vp, eye, now, tiles, landmarks } = st;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0.043, 0.055, 0.075, 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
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


