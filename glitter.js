// City lights on the river at night. A lamp across rippled water is not mirrored as a lamp: every wavelet that happens
// to lean just so throws its light at the eye for an instant, and together they make a column of sparks from under the
// lamp towards whoever looks. The screen-space mirror (water.js) cannot show it: a lamp is a pixel there, and blurs away.
//
// So each light by the river (riverlights.js, and the lit bridges) draws the strip of water its sparks can come from, over
// the water and into nothing but the colour. In it:
//  - the mean light is that of the sun's glitter in water.js: the share of the slopes (a Gaussian, Cox and Munk) that
//    mirrors the lamp to the eye, times Fresnel, over the square of the distance;
//  - the sparks are counted, not averaged (after Jakob et al., "Discrete Stochastic Microfacet Models", 2014): the water
//    is cut into cells a few pixels wide, each has a wavelet that takes a new slope about twice a second, and it
//    flashes if that slope is one of the share. Where few slopes will do, sparks are rare, not dim, so the column frays
//    at its edges. Their mean is the light above, at any distance.
import { toWGSL } from './glsl.js';
import { LITE } from './pace.js';
import { RIVER_LEVEL, RIVER_LIGHTS } from './riverlights.js';

/** Instances (x, height over the river, z, kind) of all lights. spans: the bridges' [x, z, x1, z1, palette, height]. */
export function glitterLights(spans) {
  const raw = Uint8Array.from(atob(RIVER_LIGHTS), c => c.charCodeAt(0)), dv = new DataView(raw.buffer), out = [];
  for (let i = 0; i < raw.length; i += 6) out.push(dv.getInt16(i, true), raw[i + 4], dv.getInt16(i + 2, true), raw[i + 5]);
  for (const [x, z, X, Z, id, h] of spans) {
    const n = Math.round(Math.hypot(X - x, Z - z) / 34);
    for (let i = 0; i <= n; i++) out.push(x + (X - x) * i / n, h, z + (Z - z) * i / n, id);
  }
  return new Float32Array(out);
}

const SRC = palette => `
const float LEVEL = ${RIVER_LEVEL.toFixed(3)};
// how much of a light is drawn: with distance fewer lights stand for all, each the stronger; 0: not this one
float stripGain(vec4 light, vec3 eye) {
  float d = length(eye - vec3(light.x, LEVEL, light.z));
  float share = min(1.0, ${LITE ? '450.0' : '800.0'} / d);
  if (light.w < 9.5) { share = min(1.0, 2600.0 / d); }
  float h = hash21(light.xz * 0.37);
  return (1.0 - smoothstep(share * 0.85, share, h * 0.999)) / share * (1.0 - smoothstep(5200.0, 6500.0, d));
}
// a corner (0..1, -1..1) of the water a light's sparks come from, from its foot towards the eye
vec3 stripAt(vec2 c, vec4 light, vec3 eye) {
  vec2 a = eye.xz - light.xz;
  float d = max(length(a), 1.0);
  vec2 dir = a / d;
  float up = max(eye.y - LEVEL, 1.0);
  float h = light.y;
  float reach = 1100.0 + 9.0 * h;
  float tip = min(min(max(d - 1.45 * up, d * h / (up + h) + 2.5 * h), d + 1.0), reach);
  float s = mix(0.0, tip, c.x);
  float rl = length(vec2(s, h));
  float rv = length(vec2(d - s, up));
  float wide = 0.27 * (up * rl + h * rv) / (rl + rv) + 1.0;
  vec2 p = light.xz + dir * s + vec2(-dir.y, dir.x) * (wide * c.y);
  vec3 w = vec3(p.x, LEVEL, p.y);
  vec3 to = eye - w;
  return w + to * min(0.5, (0.04 + 0.0015 * length(to)) / length(to));
}
vec3 glowOf(vec2 p, float kind, float seed, float tm) {
  ${palette.map((c, i) => `if (kind < ${i}.5) { return ${i === 8 ? '(vec3(0.5) + 0.5 * cos(6.2832 * (vec3(dot(p, vec2(0.6, 0.8)) * 0.0025 - tm * 0.02) + vec3(0.0, 0.33, 0.67))))' : `vec3(${c.map(x => x.toFixed(2)).join(', ')})`} * 1.1; }`).join('\n  ')}
  if (kind < 10.5) { return vec3(1.0, 0.56, 0.20) * 1.5; }
  if (kind < 11.5) { return vec3(0.86, 0.93, 1.0) * 1.3; }
  if (kind < 12.5) { return vec3(1.0, 0.74, 0.44) * (0.5 + seed); }
  return vec3(0.80, 0.90, 1.0) * (0.4 + 0.8 * seed);
}
// w: the place on the water; dx, dy: its steps from pixel to pixel
vec3 glitterRad(vec3 w, vec3 eye, vec2 dx, vec2 dy, vec4 light, float gain, float tm) {
  float seed = hash21(light.xz * 0.73 + vec2(light.w));
  float on = lampOn(STREET_ON, seed);
  if (light.w > 11.5) { on = switchOn(LAMPS, seed * 0.9); }
  if (on <= 0.0) { return vec3(0.0); }
  vec2 p = w.xz;
  vec3 V = normalize(eye - w);
  vec3 to = vec3(light.x, LEVEL + light.y, light.z) - w;
  float r2 = dot(to, to);
  vec3 H = normalize(V + to / sqrt(r2));
  vec2 tilt = -H.xz / max(H.y, 0.05);
  float F = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  float end = 1.0 - smoothstep(0.30, 1.0, sqrt(r2) / (1100.0 + 9.0 * light.y));
  float power = 850.0 * F / (12.566 * max(V.y, 0.04) * pow(max(H.y, 0.2), 4.0)) / (r2 + 2500.0) * gain * on * end;
  // nothing to be seen here even in the strongest wind: most of the strip, so before any wave is looked up
  // (towards that limit the sparks grow rarer, so that it does not show)
  float left = smoothstep(0.00003, 0.00030, power * exp(-dot(tilt, tilt) / 0.029));
  if (left <= 0.0) { return vec3(0.0); }
  float total = waveEnergy(p, tm);
  if (dot(tilt, tilt) > 6.5 * (total + 0.003)) { return vec3(0.0); }
  float pixel = max(length(dx), length(dy));
  vec3 wv = vec3(0.0, 0.0, total);
  if (pixel < 4.0) { wv = riverWaves(p, dx, dy, total, tm); }
  vec2 need = tilt - wv.xy;
  float sv = wv.z + 0.003 + RAINFALL * 0.012;
  float odds = exp(-dot(need, need) / sv) * left;
  if (odds < 0.004) { return vec3(0.0); }
  float peak = power / sv;
  // cells along the strip and across it, each a power of two of metres and some 3 to 6 pixels wide
  vec2 dir = normalize(eye.xz - light.xz);
  vec2 side = vec2(-dir.y, dir.x);
  vec2 q = vec2(dot(p - light.xz, dir), dot(p - light.xz, side));
  vec2 px = vec2(length(vec2(dot(dx, dir), dot(dy, dir))), length(vec2(dot(dx, side), dot(dy, side)))) + 1e-4;
  vec2 cell = max(exp2(ceil(log2(px * 2.8))), vec2(0.25));
  vec2 c = floor(q / cell);
  float h = hash21(c + vec2(seed * 91.0, 3.0));
  float beat = tm * (1.5 + 1.6 * h) + h * 37.0;
  float g = hash21(c * 1.31 + vec2(floor(beat) * 1.7, seed * 57.0));
  float g2 = fract(g * 91.7);
  float g3 = fract(h * 71.3 + g2 * 5.0);
  float f = fract(beat);
  float pulse = 16.0 * f * f * (1.0 - f) * (1.0 - f);
  vec2 size = max(vec2(0.85) * px, vec2(0.05, 0.07));
  vec2 off = (q / cell - c - vec2(0.25) - 0.5 * vec2(g2, g3)) * cell / size;
  float spark = step(g, 0.36 * odds) * pulse * exp(-dot(off, off));
  float mean = 0.36 * 0.533 * 3.14159 * size.x * size.y / (cell.x * cell.y);
  float rad = peak * (0.22 * odds + 0.78 * spark / max(mean, 0.004) * (0.4 + 1.2 * g3));
  return glowOf(light.xz, light.w, seed, tm) * rad;
}
`;
// What a light adds to the picture, which is already tone-mapped: the step in brightness it makes on water of a usual
// darkness (against black, the many faint ones would add up to a haze), in the light's own colour (the curve, taken
// channel by channel over blue water, would turn a sodium lamp green)
const add = (W, pix) => {
  const v3 = W ? 'let' : 'vec3', f = W ? 'let' : 'float', V = W ? 'vec3<f32>' : 'vec3';
  return `${f} top = max(c.x, max(c.y, c.z)); ${v3} under = ${V}(dot(mix(SKY_HOR, SKY_ZEN, 0.5), ${V}(0.17, 0.33, 0.0)) + 0.004);
  ${v3} stepped = finish(under + top, w, ${pix}).rgb - finish(under, w, ${pix}).rgb;
  ${v3} lit = pow(c / top, ${V}(0.62)) * max(dot(stepped, ${V}(0.3333)), 0.0);`;
};
/** The strips' shaders. pre, water: the world's and the river's shader code; palette: the bridges' colours. */
export const glitterWGSL = (pre, water, palette) => pre + water + toWGSL(SRC(palette)) + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) rel: vec3<f32>, @location(1) @interpolate(flat) light: vec4<f32>, @location(2) @interpolate(flat) gain: f32 };
@vertex fn vs(@builtin(vertex_index) k: u32, @location(0) light: vec4<f32>) -> VSOut {
  var o: VSOut; let eye = G.camPos.xyz;
  let c = vec2<f32>(f32(k & 1u), select(-1.0, 1.0, k > 1u));
  o.light = light; o.gain = stripGain(light, eye);
  o.rel = stripAt(c, light, eye) - eye;
  o.pos = select(vec4<f32>(2.0, 2.0, 2.0, 1.0), G.viewProj * vec4<f32>(o.rel, 1.0), o.gain > 0.0);
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  // back from the lifted strip onto the water under it
  let eye = G.camPos.xyz; let w = eye + i.rel * ((LEVEL - eye.y) / min(i.rel.y, -0.01));
  let c = glitterRad(w, eye, dpdx(w.xz), dpdy(w.xz), i.light, i.gain, G.sun.w);
  if (max(c.x, max(c.y, c.z)) < 0.0008) { discard; }
  ${add(true, 'i.pos.xy')}
  return vec4<f32>(lit, 0.0);
}`;
export const GLITTER_GL_VS = (light) => `#version 300 es
precision highp float;
layout(location=0) in vec4 aLight; uniform mat4 uVP; uniform vec4 uCam;
out vec3 vRel; flat out vec4 vLight; flat out float vGain;
${light}
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), gl_VertexID > 1 ? 1.0 : -1.0);
  vLight = aLight; vGain = stripGain(aLight, uCam.xyz); vRel = stripAt(c, aLight, uCam.xyz) - uCam.xyz;
  gl_Position = vGain > 0.0 ? uVP * vec4(vRel, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}`;
export const glitterStripGL = palette => { const s = SRC(palette); return s.slice(0, s.indexOf('vec3 glowOf(')); };
export const glitterGLFS = (pre, water, palette) => pre + water + SRC(palette) + `
in vec3 vRel; flat in vec4 vLight; flat in float vGain; out vec4 oC;
void main() {
  vec3 eye = uCam.xyz, w = eye + vRel * ((LEVEL - eye.y) / min(vRel.y, -0.01));
  vec3 c = glitterRad(w, eye, dFdx(w.xz), dFdy(w.xz), vLight, vGain, uSun.w);
  if (max(c.x, max(c.y, c.z)) < 0.0008) discard;
  ${add(false, 'gl_FragCoord.xy')}
  oC = vec4(lit, 0.0);
}`;
