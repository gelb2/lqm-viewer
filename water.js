// The river and wet ground.
//
// From waves to a BRDF (Bruneton, Neyret, Holzschuch, "Real-time Realistic Ocean Lighting using Seamless Transitions
// from Geometry to BRDF", 2010): a texture holds the slopes of a patch of wind waves and, in a third channel, their
// square, so every mip level knows the mean slope of its footprint and how much the slopes in it vary. What a pixel can
// resolve bends the surface; what it cannot goes into the roughness of the sun's glitter (a Gaussian of slopes, its
// variance after Cox and Munk by wind), into the mean Fresnel reflectance and into the width of the reflections. So the
// river has no pattern from afar and loses no light. Many wavelengths, as GPU Gems 1 ch. 1 advises: the fine ones make it.
//
// Reflections: the mean ray and one to either side of it are marched through the last frame, half size, and coloured
// from its blurred levels, the wider the rougher (post.js makes them; Cities: Skylines II feeds its water likewise).
// Nothing is random, so nothing shimmers. Wet roads use the same march: lamps, signs and windows stand in them, drawn
// out towards the viewer (Tatarchuk, "Artist-Directable Real-Time Rain Rendering in City Environments", 2006).
import { toWGSL } from './glsl.js';
import { LITE } from './pace.js';

const STEPS = LITE ? 9 : 14;   // of a reflected ray
export const WAVE_SIZE = 256;
const RANGE = 3.5, SQUARE = 8;   // slopes stored over +-RANGE, their square over 0..SQUARE (the patch's mean square is 1)
/** One tile of wind waves, RGBA8: slope across, slope along, slope squared. Waves run mostly with +x. */
export function wavePixels() {
  const N = WAVE_SIZE, sx = new Float32Array(N * N), sy = new Float32Array(N * N);
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const cos = Float32Array.from({ length: N }, (_, i) => Math.cos(2 * Math.PI * i / N));
  for (let w = 0; w < 72; w++) {
    const k = 3 * Math.pow(9, (w + rnd()) / 72), a = (rnd() + rnd() + rnd() - 1.5) * 1.5;   // cycles a tile; bearing about the wind
    const kx = Math.round(k * Math.cos(a)), ky = Math.round(k * Math.sin(a)), l = Math.hypot(kx, ky); if (!l) continue;
    const ph = Math.floor(rnd() * N), s = Math.pow(l / 6, -0.25);
    for (let y = 0, i = 0; y < N; y++) for (let x = 0; x < N; x++, i++) {
      const c = cos[(kx * x + ky * y + ph) & (N - 1)] * s; sx[i] += c * kx / l; sy[i] += c * ky / l;
    }
  }
  let m = 0; for (let i = 0; i < N * N; i++) m += sx[i] * sx[i] + sy[i] * sy[i];
  const g = 1 / Math.sqrt(m / (N * N)), out = new Uint8Array(N * N * 4), b = x => Math.max(0, Math.min(255, Math.round(x * 255)));
  for (let i = 0; i < N * N; i++) {
    const u = sx[i] * g, v = sy[i] * g;
    out[i * 4] = b(u / RANGE / 2 + 0.5); out[i * 4 + 1] = b(v / RANGE / 2 + 0.5); out[i * 4 + 2] = b((u * u + v * v) / SQUARE); out[i * 4 + 3] = 255;
  }
  return out;
}
/** Its mip levels, each the average of the one before (the square averages too: that is the point). */
export function waveMips() {
  const out = [{ size: WAVE_SIZE, data: wavePixels() }];
  while (out.at(-1).size > 1) {
    const { size, data } = out.at(-1), h = size >> 1, d = new Uint8Array(h * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < h; x++) for (let c = 0; c < 4; c++) {
      const at = (i, j) => data[((y * 2 + j) * size + x * 2 + i) * 4 + c];
      d[(y * h + x) * 4 + c] = (at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1) + 2) >> 2;
    }
    out.push({ size: h, data: d });
  }
  return out;
}

const MIRROR = `
// scene radiance of a displayed colour: the tone curve undone (a fit to toneMap for greys)
vec3 untone(vec3 s0) {
  vec3 s = s0 + max(s0 - 0.85, vec3(0.0)) * 0.587;
  vec3 t = min(pow(max(s, vec3(0.0)), vec3(2.2)), vec3(1.0));
  return 0.34 * pow(t, vec3(0.4)) / (1.11 - t) / EXPOSURE * smoothstep(vec3(0.0), vec3(0.12), s);
}
vec2 onScreen(vec4 c) { return c.xy / c.w * vec2(0.5, SCREEN_Y) + 0.5; }
// What a ray from w along R meets in the last frame. a: how sure that is; -1 if it runs out into open sky.
vec4 march(vec3 w, vec3 R, float sigma) {
  vec3 o = w - PREV_EYE.xyz;
  vec4 c0 = PREV_VP * vec4(o, 1.0);
  vec4 cd = PREV_VP * vec4(R, 0.0);
  if (c0.w < 0.5) { return vec4(0.0); }
  float far = 3500.0;
  if (cd.w < 0.0) { far = min(far, -0.85 * c0.w / cd.w); }
  float w1 = c0.w + far * cd.w;
  vec2 a = onScreen(c0);
  vec2 b = onScreen(c0 + far * cd);
  vec2 ab = b - a;
  vec2 lim = (step(vec2(0.0), ab) - a) / (abs(ab) + 1e-6) * sign(ab + 1e-9);
  float most = clamp(min(lim.x, lim.y), 0.0, 1.0);
  float t0 = 0.0;
  float want0 = length(o);
  for (int k = 0; k < ${STEPS}; k++) {
    float e = (float(k) + 1.0) / ${STEPS}.0;
    float s = most * e * (0.3 + 0.7 * e);
    float t = far * s * c0.w / (w1 - s * (w1 - c0.w));
    float want = length(o + R * t);
    float gap = want - lastDepth(a + ab * s);
    if (gap > 0.15 + want * 0.004 && gap < want - want0 + 10.0 + want * 0.04) {
      float lo = t0;
      float hi = t;
      for (int j = 0; j < 4; j++) {
        float m = 0.5 * (lo + hi);
        float wm = length(o + R * m);
        if (wm - lastDepth(onScreen(c0 + m * cd)) > 0.15 + wm * 0.004) { hi = m; } else { lo = m; }
      }
      vec2 uv = onScreen(c0 + hi * cd);
      // the rougher the surface and the farther the thing behind it, the wider the part of it that is seen
      float blur = sigma * hi / (length(o) + hi);
      vec2 rim = smoothstep(vec2(0.0), vec2(0.14), uv) * (1.0 - smoothstep(vec2(0.86), vec2(1.0), uv));
      vec3 c = untone(lastColour(uv, clamp(log2(1.0 + blur * 260.0), 0.0, 4.0)).rgb);
      // lights are far brighter than a picture can hold: after dark give them back what it lost
      c = c * (1.0 + 3.0 * STREET_ON * smoothstep(0.15, 0.9, max(c.x, max(c.y, c.z)) * EXPOSURE));
      return vec4(c, rim.x * rim.y);
    }
    t0 = t;
    want0 = want;
  }
  // out of the picture: whatever rises this steeply is sky all the same
  return vec4(0.0, 0.0, 0.0, -max(step(0.999, most) * step(30000.0, lastDepth(b)) * step(0.0, cd.w), smoothstep(0.08, 0.28, R.y)));
}
// mean reflectance of water whose slopes deviate by sigma towards the eye (Bruneton et al., eq. 26)
float waterFresnel(float c, float sigma) {
  return 0.02 + 0.98 * pow(1.0 - c, 5.0 * exp(-2.69 * sigma)) / (1.0 + 22.7 * pow(sigma, 1.5));
}
`;
const WET = `
// Rain on a road: a film that mirrors a little, puddles in the hollows that mirror well. wet: 0..1
vec3 wetGround(vec3 rad, vec3 w, float wet) {
  vec3 V = normalize(EYE - w);
  float hollow = vnoise(w.xz * 0.13) * 0.45 + vnoise(w.xz * 0.47 + vec2(17.0, 5.0)) * 0.35 + vnoise(w.xz * 1.6) * 0.20;
  float puddle = smoothstep(0.50, 0.78, hollow) * smoothstep(0.25, 0.8, wet);
  float sigma = mix(0.13, 0.05, puddle);
  float F = waterFresnel(max(V.y, 0.0), sigma) * wet * mix(0.95, 1.5, puddle);
  // the mean ray and one lifted by the roughness: their mean draws lights out towards the eye
  vec3 sky = mix(SKY_HOR, SKY_ZEN, pow(clamp(V.y, 0.0, 1.0), 0.6));
  vec3 env = sky * 0.75;
  if (PREV_EYE.w > 0.5 && F > 0.012) {
    vec4 a = march(w, normalize(vec3(-V.x, max(V.y, 0.01), -V.z)), sigma);
    vec4 b = march(w, normalize(vec3(-V.x, max(V.y, 0.01) + sigma * 1.6, -V.z)), sigma * 1.5);
    env = mix(env, sky, 0.5 * (max(-a.w, 0.0) + max(-b.w, 0.0)));
    env = mix(env, a.rgb, 0.5 * max(a.w, 0.0));
    env = mix(env, b.rgb, max(b.w, 0.0) / (1.0 + max(a.w, 0.0)));
  }
  return rad * (1.0 - F) + env * F;
}
`;
const WATER = `
const vec2 WIND = vec2(0.8, 0.6);
// one sheet of waves turned by (c, s), a tile of it len metres across, drifting; xy: slope, z: the slopes' variance
vec3 sheet(vec2 p, vec2 dx, vec2 dy, vec2 cs, float len, float drift, float vary) {
  mat2 M = mat2(cs.x, -cs.y, cs.y, cs.x);
  vec3 t = wavesAt((M * p - vec2(drift, 0.0)) / len, M * dx / len, M * dy / len);
  vec2 m = (t.xy - 0.5) * ${(RANGE * 2).toFixed(1)};
  float spread = max(t.z * ${SQUARE.toFixed(1)} - dot(m, m), 0.0);
  return vec3((m * M) * sqrt(vary), spread * vary);
}
// the rings raindrops leave: one drop at a time in each cell, its ring growing and dying
vec2 rings(vec2 p, float tm, float rain) {
  vec2 sl = vec2(0.0);
  for (int k = 0; k < 2; k++) {
    vec2 q = p * (1.6 + 0.7 * float(k)) + vec2(13.7, 5.1) * float(k);
    vec2 c = floor(q);
    float h = hash21(c + 0.5);
    float beat = tm * 1.1 + h * 7.0;
    float t = fract(beat);
    float g = hash21(c + floor(beat) * 1.7);
    vec2 d = fract(q) - vec2(0.3 + 0.4 * g, 0.3 + 0.4 * fract(g * 7.3));
    float r = length(d) + 1e-4;
    float e = (r - t * 0.32) * 16.0;
    sl += d / r * (sin(e * 2.2) * exp(-e * e) * (1.0 - t) * 0.5 * step(fract(g * 3.7), 0.25 + 0.75 * rain));
  }
  return sl;
}
// The variance of the slopes of the waves at p. Wind: cat's paws drifting down the river between calmer water
float waveEnergy(vec2 p, float tm) {
  vec2 q = vec2(dot(p, WIND), dot(p, vec2(-WIND.y, WIND.x)));
  float gust = vnoise(vec2(q.x * 0.0026 - tm * 0.006, q.y * 0.008)) * 0.6 + vnoise(vec2(q.x * 0.010 - tm * 0.02, q.y * 0.027)) * 0.4;
  return 0.003 + 0.00512 * mix(0.7, 4.4, smoothstep(0.28, 0.74, gust));
}
// xy: the slope a pixel sees, z: the variance of the slopes it does not
vec3 riverWaves(vec2 p, vec2 dx, vec2 dy, float total, float tm) {
  return sheet(p, dx, dy, vec2(0.921, 0.390), 43.0, tm * 1.7, total * 0.17)
    + sheet(p, dx, dy, vec2(0.540, 0.842), 27.0, tm * 1.3, total * 0.23)
    + sheet(p, dx, dy, vec2(0.980, 0.199), 8.3, tm * 0.75, total * 0.30)
    + sheet(p, dx, dy, vec2(0.170, 0.985), 4.7, tm * 0.55, total * 0.30);
}
vec3 waterRad(vec3 alb, vec3 w, vec3 rel, vec2 dx, vec2 dy, float tm) {
  vec2 p = w.xz;
  vec2 q = vec2(dot(p, WIND), dot(p, vec2(-WIND.y, WIND.x)));
  float total = waveEnergy(p, tm);
  vec3 wv = riverWaves(p, dx, dy, total, tm);
  vec2 slope = wv.xy;
  float vary = wv.z + 0.0012;
  if (RAINFALL > 0.001) {
    float near = 1.0 - smoothstep(0.03, 0.12, max(length(dx), length(dy)));
    if (near > 0.0) { slope += rings(p, tm, RAINFALL) * near; }
    vary += RAINFALL * 0.012 * (1.0 - 0.7 * near);
  }
  vec3 V = normalize(-rel);
  // of the waves too small to see, those that lean towards the eye show most of themselves
  vec2 lean = V.xz / max(V.y, 0.08) * (vary * 0.5);
  slope -= lean * min(1.0, sqrt(vary) / max(length(lean), 1e-5));
  float sigma = sqrt(vary * 0.5);
  vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));
  float cv = max(dot(n, V), 0.02);
  float F = waterFresnel(cv, sigma);
  vec3 R = reflect(-V, n);
  R = normalize(vec3(R.x, max(abs(R.y), 0.01), R.z));
  float az = atan(R.z, R.x);
  float bank = 0.016 + 0.028 * vnoise(vec2(az * 9.0, 2.0)) + 0.016 * vnoise(vec2(az * 37.0, 5.0));
  vec3 air = mix(SKY_HOR, SKY_ZEN, pow(R.y, 0.7)) + SUN_COL * 0.05 * pow(max(dot(R, SUN_DIR), 0.0), 12.0);
  vec3 far = mix(SKY_GRD, SKY_HOR, 0.35) * 0.5;
  vec3 env = mix(far, air, smoothstep(bank * 0.5, bank + 0.02 + sigma, R.y));
  float met = 0.0;
  if (PREV_EYE.w > 0.5 && F > 0.024) {
    // the waves one can see shake the picture, the rest smear it up and down
    vec3 nm = normalize(vec3(-slope.x * 0.4, 1.0, -slope.y * 0.4));
    vec3 Rm = reflect(-V, nm);
    Rm.y = max(abs(Rm.y), 0.01);
    float s2 = sqrt(vary * 0.5 + total * 0.3);
    vec4 a = march(w, normalize(Rm), s2);
    vec4 b = march(w, normalize(vec3(Rm.x, Rm.y + s2 * 1.5, Rm.z)), s2 * 1.4);
    ${LITE ? 'vec4 c = a;' : 'vec4 c = march(w, normalize(vec3(Rm.x, max(Rm.y - s2 * 1.1, 0.01), Rm.z)), s2 * 1.2);'}
    vec3 ka = vec3(0.4, 0.3, 0.3) * max(vec3(a.w, b.w, c.w), vec3(0.0));
    float open = dot(vec3(0.4, 0.3, 0.3), max(-vec3(a.w, b.w, c.w), vec3(0.0)));
    met = ka.x + ka.y + ka.z;
    env = mix(env, air, open) * (1.0 - met) + a.rgb * ka.x + b.rgb * ka.y + c.rgb * ka.z;
  }
  float silt = vnoise(vec2(q.x * 0.005, q.y * 0.021)) - 0.5;
  vec3 body = alb * (1.0 + silt * vec3(0.22, 0.14, 0.02)) * ((HEMI_SKY + ENV_SKY) * 0.6 + SUN_COL * 0.10);
  // the sun's glitter: the share of the surface that happens to lean just so
  vec3 H = normalize(V + SUN_DIR);
  vec2 need = -H.xz / max(H.y, 0.05) - slope;
  float sv = vary + 0.0045;
  float share = exp(-dot(need, need) / sv) / (3.14159 * sv);
  float Fs = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  vec3 spec = SUN_COL * (3.14159 * Fs * share * 0.6 / (4.0 * max(V.y, 0.12) * pow(max(H.y, 0.2), 4.0))) * (1.0 - met);
  float wind = 1.0 + 12.0 * sigma;
  return body * (1.0 - F) + env * F + spec;
}
`;
const G = `
uniform mat4 uPrevVP; uniform vec4 uPrevEye; uniform highp sampler2D uPrev; uniform highp sampler2D uWaves;
#define PREV_VP uPrevVP
#define PREV_EYE uPrevEye
#define EYE uCam.xyz
const float SCREEN_Y = 0.5;
vec4 lastColour(vec2 uv, float lod) { return textureLod(uPrev, uv, lod); }
float lastDepth(vec2 uv) { vec2 s = vec2(textureSize(uPrev, 0)); return texelFetch(uPrev, ivec2(clamp(uv * s, vec2(0.0), s - 1.0)), 0).a; }
`, W = `
struct Prev { vp: mat4x4<f32>, eye: vec4<f32> };
@group(0) @binding(13) var<uniform> PREV: Prev;
@group(0) @binding(14) var prevTex: texture_2d<f32>;
@group(0) @binding(15) var wavesTex: texture_2d<f32>;
@group(0) @binding(16) var wavesSmp: sampler;
const SCREEN_Y: f32 = -0.5;
fn lastColour(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(prevTex, boundarySampler, uv, lod); }
fn lastDepth(uv: vec2<f32>) -> f32 { let s = vec2<f32>(textureDimensions(prevTex, 0)); return textureLoad(prevTex, vec2<i32>(clamp(uv * s, vec2<f32>(0.0), s - 1.0)), 0).a; }
`;
const wg = s => toWGSL(s).replace(/\bPREV_VP\b/g, 'PREV.vp').replace(/\bPREV_EYE\b/g, 'PREV.eye').replace(/\bEYE\b/g, 'G.camPos.xyz');
export const GLSL_WET = G + MIRROR + WET, WGSL_WET = W + wg(MIRROR + WET);
export const GLSL_WATER = GLSL_WET + 'vec3 wavesAt(vec2 uv, vec2 dx, vec2 dy) { return textureGrad(uWaves, uv, dx, dy).rgb; }\n' + WATER;
export const WGSL_WATER = WGSL_WET + 'fn wavesAt(uv: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>) -> vec3<f32> { return textureSampleGrad(wavesTex, wavesSmp, uv, dx, dy).rgb; }\n' + wg(WATER);

/** Where the river is, on a 120 m grid, from the basemap's water triangles. The returned test tells whether any of it
 * lies close enough before the eye for its waves to be seen. */
export function riverIndex(vertexBytes, indexBytes) {
  const CELL = 120, REACH = 900, V = new Float32Array(vertexBytes.slice().buffer), I = new Uint32Array(indexBytes.slice().buffer);
  const cells = new Set(), key = (i, j) => (i + 4096) * 8192 + j + 4096;
  for (let k = 0; k < I.length; k += 3) {
    const [a, b, c] = [I[k], I[k + 1], I[k + 2]].map(v => [V[v * 3] / CELL, V[v * 3 + 2] / CELL]);
    const side = (p, q, x, y) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
    for (let i = Math.floor(Math.min(a[0], b[0], c[0])); i <= Math.max(a[0], b[0], c[0]); i++)
      for (let j = Math.floor(Math.min(a[1], b[1], c[1])); j <= Math.max(a[1], b[1], c[1]); j++) {
        const s = [side(a, b, i + 0.5, j + 0.5), side(b, c, i + 0.5, j + 0.5), side(c, a, i + 0.5, j + 0.5)];
        if (s.every(x => x >= 0) || s.every(x => x <= 0)) cells.add(key(i, j));
      }
  }
  return (eye, target) => {
    if (eye[1] > 450) return false;
    const f = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]], fl = Math.hypot(...f) || 1, n = Math.ceil(REACH / CELL);
    const ci = Math.floor(eye[0] / CELL), cj = Math.floor(eye[2] / CELL);
    for (let i = ci - n; i <= ci + n; i++) for (let j = cj - n; j <= cj + n; j++) {
      if (!cells.has(key(i, j))) continue;
      const d = [(i + 0.5) * CELL - eye[0], -eye[1], (j + 0.5) * CELL - eye[2]], l = Math.hypot(...d);
      if (l < REACH && (l < CELL * 1.5 || (d[0] * f[0] + d[1] * f[1] + d[2] * f[2]) / (l * fl) > 0.6)) return true;
    }
    return false;
  };
}
