// Screen-space finishing, shared by both GPU backends.
//
// The scene is drawn into a half-float target: colour already tone-mapped and display-encoded by finish() in the
// world shaders, and in alpha the distance of the surface from the eye (the sky writes SKY_DIST). Three passes follow:
//   0. the picture at half size with its blurred levels (PIC_LEVELS) and, unblurred, the distances: the halo of lights
//      in the rain comes from it, and the next frame's river and wet roads mirror it (water.js);
//   1. ambient occlusion at half resolution: the surface is rebuilt from the distances, twelve points in the
//      hemisphere over it are looked up, and those behind something nearer count as covered; it shades the corners
//      where walls meet the ground and each other, which the daylight model alone leaves flat;
//   2. the composite onto the canvas: the occlusion blurred with a depth-aware 3x3 filter, a light unsharp mask,
//      the glare of the sun where it is in sight, a gentle grade and a vignette.
// The pass reads the camera from a small uniform block of its own (view-projection, eye, view basis), so it does not
// depend on the world shaders' bindings.

import { toneMap, lightAt, START } from './shading.js';
import { WGSL_RAIN, GLSL_RAIN } from './rain.js';

export const SKY_DIST = 60000.0;
const PIC_LEVELS = 5;
// display colour of the glare under a light (the moon's a quarter of the sun's, none once it has set)
const haloOf = L => toneMap(L.halo.map(x => x * 1.6), L.exposure).map(x => x * L.glare);
const FALLBACK = lightAt(START.dawn);
const KERNEL = (() => {
  // twelve directions in the upper hemisphere, denser near the surface, lengths 0.2..1
  const out = []; let s = 7;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 12; i++) {
    const a = rnd() * Math.PI * 2, z = 0.15 + rnd() * 0.85, r = Math.sqrt(1 - z * z), l = 0.2 + 0.8 * ((i + 1) / 12) ** 2;
    out.push([Math.cos(a) * r * l, Math.sin(a) * r * l, z * l]);
  }
  return out;
})();
const f3 = a => a.map(x => x.toFixed(5)).join(', ');

// ---------------------------------------------------------------- WGSL
const WGSL_COMMON = `
struct P { vp: mat4x4<f32>, cam: vec4<f32>, f: vec4<f32>, r: vec4<f32>, u: vec4<f32>, sun: vec4<f32>, px: vec4<f32>, glare: vec4<f32>, wx: vec4<f32> };
@group(0) @binding(0) var<uniform> U: P;
@group(0) @binding(1) var scene: texture_2d<f32>;
@group(0) @binding(2) var aoTex: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var pic: texture_2d<f32>;
struct VO { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var o: VO; o.pos = vec4<f32>(p[i], 0.0, 1.0); o.uv = vec2<f32>(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
  return o;
}
fn dist(uv: vec2<f32>) -> f32 { return textureSampleLevel(scene, smp, uv, 0.0).a; }
fn ray(uv: vec2<f32>) -> vec3<f32> { return normalize(U.f.xyz + U.r.xyz * (uv.x * 2.0 - 1.0) + U.u.xyz * (1.0 - uv.y * 2.0)); }
fn posAt(uv: vec2<f32>) -> vec3<f32> { return U.cam.xyz + ray(uv) * dist(uv); }
`;
const WGSL_PIC = WGSL_COMMON + `
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  return vec4<f32>(min(textureSampleLevel(scene, smp, i.uv, 0.0).rgb, vec3<f32>(1.0)), textureLoad(scene, vec2<i32>(i.uv * vec2<f32>(textureDimensions(scene))), 0).a);
}`;
// one level from the one above it, a tent over 4x4 of its pixels
const WGSL_BLUR = WGSL_COMMON + `
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let e = 1.0 / vec2<f32>(textureDimensions(scene)); var c = vec3<f32>(0.0);
  for (var y = -1; y <= 1; y = y + 2) { for (var x = -1; x <= 1; x = x + 2) { c = c + textureSampleLevel(scene, smp, i.uv + vec2<f32>(f32(x), f32(y)) * e, 0.0).rgb; } }
  return vec4<f32>(c * 0.25, 0.0);
}`;
const WGSL_AO = WGSL_COMMON + `
const K = array<vec3<f32>, 12>(${KERNEL.map(k => `vec3<f32>(${f3(k)})`).join(', ')});
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let d0 = dist(i.uv);
  if (d0 > ${(SKY_DIST * 0.5).toFixed(1)} || d0 > 1200.0) { return vec4<f32>(1.0); }
  let e = U.px.xy * 2.0;
  let p = U.cam.xyz + ray(i.uv) * d0;
  let px1 = posAt(i.uv + vec2<f32>(e.x, 0.0)) - p; let px2 = p - posAt(i.uv - vec2<f32>(e.x, 0.0));
  let py1 = posAt(i.uv + vec2<f32>(0.0, e.y)) - p; let py2 = p - posAt(i.uv - vec2<f32>(0.0, e.y));
  let dx = select(px2, px1, dot(px1, px1) < dot(px2, px2)); let dy = select(py2, py1, dot(py1, py1) < dot(py2, py2));
  var n = normalize(cross(dy, dx));
  if (dot(n, U.cam.xyz - p) < 0.0) { n = -n; }
  // a different turn of the kernel for each pixel of a 4x4 block, smoothed out by the composite's blur
  let q = vec2<u32>(i.pos.xy) % vec2<u32>(4u);
  let a = (f32(q.x * 4u + q.y) * 2.39996 + f32((q.x + q.y) & 1u) * 1.1);
  let t0 = normalize(select(cross(n, vec3<f32>(0.0, 1.0, 0.0)), cross(n, vec3<f32>(1.0, 0.0, 0.0)), abs(n.y) > 0.9));
  let b0 = cross(n, t0);
  let t = t0 * cos(a) + b0 * sin(a); let b = cross(n, t);
  let rad = 1.8 + d0 * 0.004;
  var occ = 0.0;
  for (var k = 0; k < 12; k = k + 1) {
    let s = p + n * (0.05 + d0 * 0.0008) + (t * K[k].x + b * K[k].y + n * K[k].z) * rad;
    let c = U.vp * vec4<f32>(s, 1.0);
    if (c.w <= 0.0) { continue; }
    let suv = vec2<f32>(c.x / c.w * 0.5 + 0.5, 0.5 - c.y / c.w * 0.5);
    if (any(suv < vec2<f32>(0.0)) || any(suv > vec2<f32>(1.0))) { continue; }
    let ds = dist(suv); let want = length(s - U.cam.xyz);
    let gap = want - ds;
    if (gap > 0.04 + want * 0.0015) { occ = occ + 1.0 - smoothstep(rad * 0.4, rad, gap); }
  }
  let ao = 1.0 - occ / 12.0;
  return vec4<f32>(mix(ao, 1.0, smoothstep(350.0, 1200.0, d0)), 0.0, 0.0, 1.0);
}`;
const WGSL_COMPOSITE = WGSL_COMMON + WGSL_RAIN + `
fn lum(c: vec3<f32>) -> f32 { return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)); }
@fragment fn fs(i: VO) -> @location(0) vec4<f32> {
  let uv = i.uv; let px = U.px.xy;
  let s0 = textureSampleLevel(scene, smp, uv, 0.0);
  var c = min(s0.rgb, vec3<f32>(1.0));
  // unsharp mask: brings back the edge the MSAA resolve and the texture filtering soften
  let nb = textureSampleLevel(scene, smp, uv + vec2<f32>(px.x, 0.0), 0.0).rgb + textureSampleLevel(scene, smp, uv - vec2<f32>(px.x, 0.0), 0.0).rgb
         + textureSampleLevel(scene, smp, uv + vec2<f32>(0.0, px.y), 0.0).rgb + textureSampleLevel(scene, smp, uv - vec2<f32>(0.0, px.y), 0.0).rgb;
  c = clamp(c + (c - min(nb, vec3<f32>(4.0)) * 0.25) * 0.35, vec3<f32>(0.0), vec3<f32>(1.0));
  // occlusion: depth-aware blur of the half-resolution pass
  // Reuse the occlusion depth taps for soft light spill around bright night windows.
  var spill = vec3<f32>(0.0);
  var ao = 0.0; var wsum = 0.0;
  for (var y = -1; y <= 1; y = y + 1) { for (var x = -1; x <= 1; x = x + 1) {
    let o = vec2<f32>(f32(x), f32(y)) * px * 2.0;
    let tap = textureSampleLevel(scene, smp, uv + o, 0.0);
    spill = spill + max(tap.rgb - vec3<f32>(0.36),vec3<f32>(0.0));
    let w = exp(-abs(tap.a - s0.a) / (0.5 + s0.a * 0.02));
    ao = ao + textureSampleLevel(aoTex, smp, uv + o, 0.0).r * w; wsum = wsum + w;
  } }
  ao = ao / max(wsum, 1e-4);
  c = c * mix(1.0, ao, 0.8);
  c = c + U.glare.w * (1.0-c) * (0.070*spill + 0.075*nb);
  if (U.wx.x > 0.001) { c = rainOver(c, uv, ray(uv), s0.a, U.cam.y, U.wx.y, U.wx.x); }
  // the sun: a glare round it where the sky is in sight
  if (U.sun.z > 0.0) {
    var vis = 0.0;
    for (var k = 0; k < 8; k = k + 1) {
      let a = f32(k) * 0.785398;
      vis = vis + step(${(SKY_DIST * 0.5).toFixed(1)}, dist(U.sun.xy + vec2<f32>(cos(a), sin(a)) * vec2<f32>(px.x * 14.0, px.y * 14.0)));
    }
    vis = vis / 8.0;
    let r = length((uv - U.sun.xy) * vec2<f32>(U.px.z / U.px.w, 1.0));
    // after dark the light is the moon's: its wide veil a quarter as large
    let g = vis * (exp(-r * 9.0) * 0.30 * (1.0 - 0.75 * U.sun.w) + exp(-r * 60.0) * 0.55 + exp(-r * 400.0) * 0.6);
    c = c + U.glare.rgb * g * (1.0 - c * 0.6);
  }
  // grade: a touch more colour in the mid-tones, slightly deeper darks, warm highlights and cool shadows
  let l = lum(c);
  c = mix(vec3<f32>(l), c, 1.07);
  c = c + (c * c * (3.0 - 2.0 * c) - c) * 0.12;
  c = c * mix(vec3<f32>(0.985, 0.995, 1.02), vec3<f32>(1.015, 1.0, 0.975), smoothstep(0.2, 0.8, l));
  // vignette
  let v = (uv - 0.5) * vec2<f32>(U.px.z / U.px.w, 1.0);
  c = c * (1.0 - 0.22 * pow(clamp(dot(v, v) * 1.1, 0.0, 1.0), 1.6));
  return vec4<f32>(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}`;

// shared per-frame uniform block: view-projection, eye, view basis (scaled by the field of view), sun on screen, pixel
function uniforms(st, w, h, out) {
  const { vp, eye, target } = st;
  const f = norm3([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
  const r = norm3(cross3(f, [0, 1, 0])), u = cross3(r, f);
  const th = Math.tan(25 * Math.PI / 180), asp = w / Math.max(1, h);
  out.set(vp, 0);
  out.set([eye[0], eye[1], eye[2], 1], 16);
  out.set([f[0], f[1], f[2], 0], 20);
  out.set([r[0] * th * asp, r[1] * th * asp, r[2] * th * asp, 0], 24);
  out.set([u[0] * th, u[1] * th, u[2] * th, 0], 28);
  const L = st.light ?? FALLBACK, s = L.sunDir, S = [eye[0] + s[0] * 1e4, eye[1] + s[1] * 1e4, eye[2] + s[2] * 1e4];
  const cx = vp[0] * S[0] + vp[4] * S[1] + vp[8] * S[2] + vp[12], cy = vp[1] * S[0] + vp[5] * S[1] + vp[9] * S[2] + vp[13], cw = vp[3] * S[0] + vp[7] * S[1] + vp[11] * S[2] + vp[15];
  const sx = cx / cw * 0.5 + 0.5, sy = 0.5 - cy / cw * 0.5;
  const on = L.glare > 0.001 && cw > 0 && sx > -0.3 && sx < 1.3 && sy > -0.3 && sy < 1.3 ? 1 : 0;
  out.set([sx, sy, on, (L.elevation ?? 90) <= -9 ? 1 : 0], 32);   // w: the light is the moon's (shading.js lightAt)
  out.set([1 / w, 1 / h, w, h], 36);
  out.set([...haloOf(L), L.street], 40);
  out.set([L.rain ?? 0, (st.now * .001) % 1800, 0, 0], 44);
  return out;
}
const norm3 = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export const POST_ON = !/[?&]post=0\b/.test(globalThis.location?.search || '');

const texel = (u, v, w, h) => [Math.max(0, Math.min(w - 1, Math.floor(u * w))), Math.max(0, Math.min(h - 1, Math.floor(v * h)))];
const half = x => { const e = (x >> 10) & 31, m = x & 1023; return e === 31 ? Infinity : e ? 2 ** (e - 15) * (1 + m / 1024) : m * 2 ** -24; };

export function makePostWGPU(device, fmt) {
  const sceneFmt = 'rgba16float';
  const bgl = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
  const pipe = (code, format) => {
    const m = device.createShaderModule({ code });
    return device.createRenderPipeline({ layout, vertex: { module: m, entryPoint: 'vs' }, fragment: { module: m, entryPoint: 'fs', targets: [{ format }] }, primitive: { topology: 'triangle-list' } });
  };
  const pAO = pipe(WGSL_AO, 'rgba8unorm'), pComp = pipe(WGSL_COMPOSITE, fmt), pPic = pipe(WGSL_PIC, sceneFmt), pBlur = pipe(WGSL_BLUR, sceneFmt);
  const ubuf = device.createBuffer({ size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const udata = new Float32Array(48);
  const smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
  let sceneTex, aoTex, picTex, bgAO, bgComp, levels = [], W = 0, H = 0;
  const dark = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING }).createView();
  const group = (scene, ao, pic) => device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: { buffer: ubuf } }, { binding: 1, resource: scene }, { binding: 2, resource: ao }, { binding: 3, resource: smp }, { binding: 4, resource: pic }] });
  const draw = (enc, view, pipe, bg) => {
    const p = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', clearValue: { r: 1, g: 1, b: 1, a: 1 }, storeOp: 'store' }] });
    p.setPipeline(pipe); p.setBindGroup(0, bg); p.draw(3); p.end();
  };
  return {
    sceneFmt,
    resize(w, h) {
      if (w === W && h === H && sceneTex) return false;
      W = w; H = h; for (const t of [sceneTex, aoTex, picTex]) t?.destroy();
      const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, half = [Math.max(16, w >> 1), Math.max(16, h >> 1)];
      sceneTex = device.createTexture({ size: [w, h], format: sceneFmt, usage });
      aoTex = device.createTexture({ size: half, format: 'rgba8unorm', usage });
      picTex = device.createTexture({ size: half, format: sceneFmt, mipLevelCount: PIC_LEVELS, usage: usage | GPUTextureUsage.COPY_SRC });
      const scene = sceneTex.createView(), level = i => picTex.createView({ baseMipLevel: i, mipLevelCount: 1 });
      bgAO = group(scene, dark, dark); bgComp = group(scene, aoTex.createView(), picTex.createView());
      levels = Array.from({ length: PIC_LEVELS }, (_, i) => ({ view: level(i), bg: group(i ? level(i - 1) : scene, dark, dark) }));
      return true;
    },
    get target() { return sceneTex.createView(); },
    get picture() { return picTex.createView(); },
    /** How far from the eye is what the last frame drew at (u, v), from the top left? A promise; the sky is SKY_DIST. */
    async distanceAt(u, v) {
      if (!picTex) return null;
      const buf = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: picTex, origin: texel(u, v, picTex.width, picTex.height) }, { buffer: buf, bytesPerRow: 256 }, [1, 1]);
      device.queue.submit([enc.finish()]);
      try { await buf.mapAsync(GPUMapMode.READ); return half(new Uint16Array(buf.getMappedRange())[3]); } catch { return null; } finally { buf.destroy(); }
    },
    run(enc, st, swap) {
      levels.forEach((l, i) => draw(enc, l.view, i ? pBlur : pPic, l.bg));
      draw(enc, aoTex.createView(), pAO, bgAO);
      this.finish(enc, st, swap);
    },
    /** the last pass alone */
    finish(enc, st, swap) { device.queue.writeBuffer(ubuf, 0, uniforms(st, W, H, udata)); draw(enc, swap, pComp, bgComp); },
  };
}

// ---------------------------------------------------------------- GLSL (mechanical counterpart)
const GL_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); vUv = vec2(p.x * 0.5 + 0.5, p.y * 0.5 + 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;
// GL textures run bottom-up: uv.y here is 1 - the WGSL uv.y; ray() and the projection below account for it
const GL_COMMON = `#version 300 es
precision highp float;
uniform mat4 uVP; uniform vec4 uCamP, uF, uR, uU, uSunP, uPx, uGlare, uWx;
uniform highp sampler2D uScene; uniform highp sampler2D uAO; uniform highp sampler2D uPic;
in vec2 vUv; out vec4 oC;
float dist(vec2 uv) { return texture(uScene, uv).a; }
vec3 ray(vec2 uv) { return normalize(uF.xyz + uR.xyz * (uv.x * 2.0 - 1.0) + uU.xyz * (uv.y * 2.0 - 1.0)); }
vec3 posAt(vec2 uv) { return uCamP.xyz + ray(uv) * dist(uv); }
`;
const GL_AO = GL_COMMON + `
const vec3 K[12] = vec3[12](${KERNEL.map(k => `vec3(${f3(k)})`).join(', ')});
void main() {
  vec2 uv = vUv; float d0 = dist(uv);
  if (d0 > ${(SKY_DIST * 0.5).toFixed(1)} || d0 > 1200.0) { oC = vec4(1.0); return; }
  vec2 e = uPx.xy * 2.0;
  vec3 p = uCamP.xyz + ray(uv) * d0;
  vec3 px1 = posAt(uv + vec2(e.x, 0.0)) - p, px2 = p - posAt(uv - vec2(e.x, 0.0));
  vec3 py1 = posAt(uv + vec2(0.0, e.y)) - p, py2 = p - posAt(uv - vec2(0.0, e.y));
  vec3 dx = dot(px1, px1) < dot(px2, px2) ? px1 : px2, dy = dot(py1, py1) < dot(py2, py2) ? py1 : py2;
  vec3 n = normalize(cross(dy, dx));
  if (dot(n, uCamP.xyz - p) < 0.0) n = -n;
  uvec2 q = uvec2(gl_FragCoord.xy) % 4u;
  float a = float(q.x * 4u + q.y) * 2.39996 + float((q.x + q.y) & 1u) * 1.1;
  vec3 t0 = normalize(abs(n.y) > 0.9 ? cross(n, vec3(1.0, 0.0, 0.0)) : cross(n, vec3(0.0, 1.0, 0.0)));
  vec3 b0 = cross(n, t0);
  vec3 t = t0 * cos(a) + b0 * sin(a), b = cross(n, t);
  float rad = 1.8 + d0 * 0.004, occ = 0.0;
  for (int k = 0; k < 12; k++) {
    vec3 s = p + n * (0.05 + d0 * 0.0008) + (t * K[k].x + b * K[k].y + n * K[k].z) * rad;
    vec4 c = uVP * vec4(s, 1.0);
    if (c.w <= 0.0) continue;
    vec2 suv = c.xy / c.w * 0.5 + 0.5;
    if (any(lessThan(suv, vec2(0.0))) || any(greaterThan(suv, vec2(1.0)))) continue;
    float ds = dist(suv), want = length(s - uCamP.xyz), gap = want - ds;
    if (gap > 0.04 + want * 0.0015) occ += 1.0 - smoothstep(rad * 0.4, rad, gap);
  }
  oC = vec4(mix(1.0 - occ / 12.0, 1.0, smoothstep(350.0, 1200.0, d0)), 0.0, 0.0, 1.0);
}`;
const GL_PIC = GL_COMMON + `
void main() { oC = vec4(min(texture(uScene, vUv).rgb, vec3(1.0)), texelFetch(uScene, ivec2(vUv * vec2(textureSize(uScene, 0))), 0).a); }`;
const GL_COMPOSITE = GL_COMMON + GLSL_RAIN + `
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec2 uv = vUv, px = uPx.xy;
  vec4 s0 = texture(uScene, uv);
  vec3 c = min(s0.rgb, vec3(1.0));
  vec3 nb = texture(uScene, uv + vec2(px.x, 0.0)).rgb + texture(uScene, uv - vec2(px.x, 0.0)).rgb + texture(uScene, uv + vec2(0.0, px.y)).rgb + texture(uScene, uv - vec2(0.0, px.y)).rgb;
  c = clamp(c + (c - min(nb, vec3(4.0)) * 0.25) * 0.35, 0.0, 1.0);
  vec3 spill = vec3(0.0);
  float ao = 0.0, wsum = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 o = vec2(float(x), float(y)) * px * 2.0;
    vec4 tap = texture(uScene, uv + o);
    spill += max(tap.rgb - vec3(0.36),vec3(0.0));
    float w = exp(-abs(tap.a - s0.a) / (0.5 + s0.a * 0.02));
    ao += texture(uAO, uv + o).r * w; wsum += w;
  }
  ao /= max(wsum, 1e-4);
  c *= mix(1.0, ao, 0.8);
  c += uGlare.w * (1.0-c) * (0.070*spill + 0.075*nb);
  if (uWx.x > 0.001) c = rainOver(c, uv, ray(uv), s0.a, uCamP.y, uWx.y, uWx.x);
  vec2 sun = vec2(uSunP.x, 1.0 - uSunP.y);
  if (uSunP.z > 0.0) {
    float vis = 0.0;
    for (int k = 0; k < 8; k++) { float a = float(k) * 0.785398; vis += step(${(SKY_DIST * 0.5).toFixed(1)}, dist(sun + vec2(cos(a), sin(a)) * px * 14.0)); }
    vis /= 8.0;
    float r = length((uv - sun) * vec2(uPx.z / uPx.w, 1.0));
    // after dark the light is the moon's: its wide veil a quarter as large
    float g = vis * (exp(-r * 9.0) * 0.30 * (1.0 - 0.75 * uSunP.w) + exp(-r * 60.0) * 0.55 + exp(-r * 400.0) * 0.6);
    c += uGlare.rgb * g * (1.0 - c * 0.6);
  }
  float l = lum(c);
  c = mix(vec3(l), c, 1.07);
  c += (c * c * (3.0 - 2.0 * c) - c) * 0.12;
  c *= mix(vec3(0.985, 0.995, 1.02), vec3(1.015, 1.0, 0.975), smoothstep(0.2, 0.8, l));
  vec2 v = (uv - 0.5) * vec2(uPx.z / uPx.w, 1.0);
  c *= 1.0 - 0.22 * pow(clamp(dot(v, v) * 1.1, 0.0, 1.0), 1.6);
  oC = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

// returns null when the context cannot render to half floats; the backend then draws straight to the canvas
export function makePostGL(gl, prog) {
  if (!gl.getExtension('EXT_color_buffer_float')) return null;
  const PAO = prog(GL_VS, GL_AO), PCOMP = prog(GL_VS, GL_COMPOSITE), PPIC = prog(GL_VS, GL_PIC);
  const vao = gl.createVertexArray();
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
  let W = 0, H = 0, msFbo, msColor, msDepth, rsFbo, rsTex, aoFbo, aoTex, picFbo, picTex;
  const udata = new Float32Array(48);
  const tex = (w, h, ifmt, levels = 1) => {
    // on a unit of its own: the backend keeps its own textures bound on units 0-5
    gl.activeTexture(gl.TEXTURE10); const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, levels, ifmt, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const setU = (P) => {
    gl.useProgram(P.p);
    gl.uniformMatrix4fv(P.u.uVP, false, udata.subarray(0, 16));
    const v4 = (n, o) => { if (P.u[n]) gl.uniform4fv(P.u[n], udata.subarray(o, o + 4)); };
    v4('uCamP', 16); v4('uF', 20); v4('uR', 24); v4('uU', 28); v4('uSunP', 32); v4('uPx', 36); v4('uGlare', 40); v4('uWx', 44);
    if (P.u.uScene) gl.uniform1i(P.u.uScene, 8); if (P.u.uAO) gl.uniform1i(P.u.uAO, 9); if (P.u.uPic) gl.uniform1i(P.u.uPic, 11);
  };
  return {
    resize(w, h) {
      if (w === W && h === H && msFbo) return false;
      W = w; H = h;
      const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
      for (const x of [msColor, msDepth]) if (x) gl.deleteRenderbuffer(x);
      for (const x of [rsTex, aoTex, picTex]) if (x) gl.deleteTexture(x);
      for (const x of [msFbo, rsFbo, aoFbo, picFbo]) if (x) gl.deleteFramebuffer(x);
      msColor = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, msColor); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA16F, w, h);
      msDepth = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, msDepth); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, w, h);
      msFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, msFbo);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, msColor);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, msDepth);
      rsTex = tex(w, h, gl.RGBA16F); rsFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, rsFbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rsTex, 0);
      aoTex = tex(Math.max(1, w >> 1), Math.max(1, h >> 1), gl.RGBA8); aoFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, aoFbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, aoTex, 0);
      picTex = tex(Math.max(16, w >> 1), Math.max(16, h >> 1), gl.RGBA16F, PIC_LEVELS); picFbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, picFbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, picTex, 0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE11); gl.bindTexture(gl.TEXTURE_2D, picTex); gl.activeTexture(unit);   // stays there: the world shaders read it too
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return true;
    },
    // draw the scene into the multisampled half-float target
    begin() { gl.bindFramebuffer(gl.FRAMEBUFFER, msFbo); },
    run(st) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, msFbo); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, rsFbo);
      gl.blitFramebuffer(0, 0, W, H, 0, 0, W, H, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      this.finish(st, true);
    },
    async distanceAt(u, v) {
      if (!picFbo) return null;
      const px = new Float32Array(4), [x, y] = texel(u, 1 - v, Math.max(16, W >> 1), Math.max(16, H >> 1));
      gl.bindFramebuffer(gl.FRAMEBUFFER, picFbo); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, px); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return px[3];
    },
    /** the last pass alone; after a new scene the two before it as well */
    finish(st, fresh = false) {
      uniforms(st, W, H, udata);
      const unit = gl.getParameter(gl.ACTIVE_TEXTURE);
      gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, rsTex);
      gl.activeTexture(gl.TEXTURE9); gl.bindTexture(gl.TEXTURE_2D, null);
      if (fresh) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, picFbo); gl.viewport(0, 0, Math.max(16, W >> 1), Math.max(16, H >> 1));
        setU(PPIC); gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.activeTexture(gl.TEXTURE11); gl.generateMipmap(gl.TEXTURE_2D); gl.activeTexture(gl.TEXTURE9);
        gl.bindFramebuffer(gl.FRAMEBUFFER, aoFbo); gl.viewport(0, 0, Math.max(1, W >> 1), Math.max(1, H >> 1));
        setU(PAO); gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
      gl.bindTexture(gl.TEXTURE_2D, aoTex);
      setU(PCOMP); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null); gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE8); gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(unit);
      gl.depthMask(true); gl.enable(gl.DEPTH_TEST);
    },
  };
}
