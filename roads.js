// The streets from close by (roads.py, pack part kind 7): the ground cut sharply along its carriageways and pavements,
// in place of the terrain grid with its painted plan, and over it the strokes of lane lines, arrows, crossings, words
// and kerbs. Fetched and kept only around the eye.
import { toWGSL } from './glsl.js';
import { LITE } from './pace.js';
import { GROUND_FLOATS, TILE } from './pack.js';

const REACH = LITE ? 420 : 640, FETCH = REACH + 100, DROP = REACH * 1.7;      // metres from the eye to the tile: shown, asked for, let go
const SCALE = 64, CELL = 12 * SCALE, GRID = TILE / 12, GLYPH = 16, FLAGS = 0xc000;
const STROKE_FLOATS = 10;                        // x y z width of either end, slope across, paint

/** Bytes written as planes(), highest byte last, back into numbers. */
function planes(bytes) {
  let at = 16;
  return (Type, n) => {
    const size = Type.BYTES_PER_ELEMENT, out = new Uint8Array(n * size);
    for (let b = 0; b < size; b++) for (let i = 0; i < n; i++) out[i * size + b] = bytes[at++];
    return new Type(out.buffer);
  };
}
const sum = a => { for (let i = 1; i < a.length; i++) a[i] += a[i - 1]; return a; };

/** A road part and the terrain grid (pack.js decodeTerrain) it lies in, as vertex data. letterAt: a letter's place in the atlas. */
export function decodeRoads(bytes, grid, letterAt) {
  const head = new DataView(bytes.buffer, bytes.byteOffset, 16), [n, k, m, w] = [0, 4, 8, 12].map(o => head.getUint32(o, true));
  if (bytes.length !== 16 + n * 5 + k * 4 + m * 14 + w) throw new Error('Invalid road part');
  const take = planes(bytes);
  const x = sum(take(Uint16Array, n)), z = sum(take(Uint16Array, n)), paint = take(Uint8Array, n), steps = sum(take(Int32Array, k));
  // a quantity of the grid at a place, on the triangle that holds it
  const F = GROUND_FLOATS;
  let o = 0, b = 0, c = 0, u = 0, v = 0;
  const seek = (px, pz) => {
    const i = Math.min(GRID - 1, Math.floor(px / CELL)), j = Math.min(GRID - 1, Math.floor(pz / CELL)), a = (j * (GRID + 1) + i) * F;
    u = px / CELL - i; v = pz / CELL - j; b = a + F; c = a + (GRID + 1) * F; o = a;
    if (u + v > 1) { o = c + F; [u, v] = [1 - v, 1 - u]; }
  };
  const get = q => grid[o + q] + (grid[b + q] - grid[o + q]) * u + (grid[c + q] - grid[o + q]) * v;
  const ground = new Float32Array(n * F);
  for (let i = 0; i < n; i++) {
    const p = i * F; seek(x[i], z[i]);
    ground[p] = x[i] / SCALE; ground[p + 1] = get(1); ground[p + 2] = z[i] / SCALE;
    for (let q = 3; q < 6; q++) ground[p + q] = get(q);
    ground[p + 6] = paint[i] + 2;
  }
  const ends = [0, 1, 2, 3].map(() => take(Uint16Array, m)), wide = [0, 1].map(() => take(Uint8Array, m)), lift = [0, 1].map(() => take(Uint8Array, m)), code = take(Uint16Array, m);
  const letters = [...new TextDecoder().decode(bytes.subarray(bytes.length - w))].map(letterAt);
  const strokes = new Float32Array(m * STROKE_FLOATS), height = (px, pz) => { seek(px, pz); return get(1); };
  for (let i = 0; i < m; i++) {
    const p = i * STROKE_FLOATS;
    for (const e of [0, 1]) {
      const px = ends[e * 2][i], pz = ends[e * 2 + 1][i], q = p + e * 4;
      strokes[q] = px / SCALE; strokes[q + 1] = height(px, pz) + lift[e][i] / 20; strokes[q + 2] = pz / SCALE; strokes[q + 3] = wide[e][i] / 100;
    }
    // how the ground falls across it, from a metre to either side
    const dx = ends[2][i] - ends[0][i], dz = ends[3][i] - ends[1][i], l = Math.hypot(dx, dz) || 1, mx = (ends[0][i] + ends[2][i]) / 2, mz = (ends[1][i] + ends[3][i]) / 2;
    const side = s => height(Math.max(0, Math.min(TILE * SCALE, mx - dz / l * s)), Math.max(0, Math.min(TILE * SCALE, mz + dx / l * s)));
    strokes[p + 8] = (side(SCALE) - side(-SCALE)) / 2;
    const kind = code[i] & ~FLAGS;
    strokes[p + 9] = (kind < GLYPH ? kind : GLYPH + letters[kind - GLYPH]) + (code[i] & FLAGS);
  }
  return { ground, index: n > 65535 ? new Uint32Array(steps) : new Uint16Array(steps), strokes, count: m };
}

// ---- the letters: an atlas filled as words come into view ----
const SIDE = 2048, LETTER = 64, ROW = SIDE / LETTER;
function letterAtlas(upload) {
  const places = new Map(), canvas = document.createElement('canvas'); canvas.width = canvas.height = SIDE;
  const pen = canvas.getContext('2d'); pen.fillRect(0, 0, SIDE, SIDE);
  pen.fillStyle = '#fff'; pen.textAlign = 'center'; pen.textBaseline = 'middle';
  pen.font = `800 ${LETTER * 0.84}px "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", "Noto Sans CJK KR", sans-serif`;
  let stale = true;
  return {
    at(letter) {
      if (!places.has(letter)) {
        const i = places.size % (ROW * ROW); places.set(letter, i); stale = true;
        pen.fillText(letter, (i % ROW + 0.5) * LETTER, (Math.floor(i / ROW) + 0.54) * LETTER, LETTER * 0.92);
      }
      return places.get(letter);
    },
    flush() {
      if (!stale) return;
      stale = false;
      const levels = [canvas];
      for (let s = SIDE / 2; s >= ROW * 4; s /= 2) {
        const c = document.createElement('canvas'); c.width = c.height = s;
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(levels.at(-1), 0, 0, s, s); levels.push(c);
      }
      upload(levels);
    },
  };
}

/** Keeps the road parts around the eye. at(): what to draw of a tile from here; sweep(): call once a frame. */
export function roadStreamer(reader, renderer, onChange) {
  const held = new Map(), letters = letterAtlas(levels => renderer.setLetters(levels));
  const away = (e, eye, height) => Math.hypot(Math.max(0, Math.abs(eye[0] - e.centerX) - TILE / 2), Math.max(0, Math.abs(eye[2] - e.centerZ) - TILE / 2), Math.max(0, eye[1] - height));
  async function load(entry, part, terrain, slot) {
    const bytes = await reader.fetchPartBytes(entry, part);
    if (held.get(entry.key) !== slot) return;
    slot.mesh = renderer.buildRoads(decodeRoads(bytes, terrain.grid(), letters.at));
    letters.flush(); onChange();
  }
  return {
    at(entry, parts, terrain, eye) {
      const part = parts?.find(p => p.kind === 7);
      if (!part || !terrain) return null;
      const d = away(entry, eye, terrain.top);
      let slot = held.get(entry.key);
      if (!slot && d < FETCH) {
        held.set(entry.key, slot = { entry, top: terrain.top, mesh: null });
        load(entry, part, terrain, slot).catch(err => console.warn('roads', entry.key, err));
      }
      return d < REACH ? slot?.mesh ?? null : null;
    },
    sweep(eye) {
      for (const [key, slot] of held) if (away(slot.entry, eye, slot.top) > DROP) { slot.mesh?.destroy(); held.delete(key); }
    },
  };
}

// ---- shaders ----
const NEAR = `smoothstep(${(REACH * 0.6).toFixed(1)}, ${REACH.toFixed(1)}, dist)`;
/** For the terrain's shader: the sharp paint in place of the plan's, and the grain of asphalt and paving stones. */
const GROUND = `
float roadGrain(vec2 p) {
  vec2 c = floor(p);
  return hash21(c - 512.0 * floor(c / 512.0)) - 0.5;
}
vec2 roadPaint(vec2 rg, float id, float dist) {
  if (id < 1.5) { return rg; }
  vec2 exact = vec2(1.0, (id - 2.0) / 255.0);
  if (id > 256.5) { exact = vec2(0.0); }
  return mix(rg, exact, 1.0 - ${NEAR});
}
// the stones' joints, at the width a pixel has
float joints(vec2 p, vec2 size, float pixel) {
  vec2 d = abs(fract(p / size) - 0.5) * size;
  vec2 j = smoothstep(size * 0.5 - 0.006 - pixel, size * 0.5 - 0.006, d);
  return max(j.x, j.y) * 0.012 / (0.012 + pixel);
}
float roadGrit(vec2 p, vec2 metres, float street, float walk) {
  float pixel = max(metres.x, metres.y);
  float grit = 0.0;
  if (pixel < 0.16 && street > 0.0) {
    vec2 q = vec2(p.x * 0.8 - p.y * 0.6, p.x * 0.6 + p.y * 0.8);
    grit = street * (roadGrain(q * 9.0) * 0.15 * (1.0 - smoothstep(0.055, 0.16, pixel)) + roadGrain(p * 27.0) * 0.26 * (1.0 - smoothstep(0.018, 0.055, pixel)));
  }
  if (pixel < 0.12 && walk > 0.0) {
    vec2 q = vec2(p.x * 0.96 - p.y * 0.28, p.x * 0.28 + p.y * 0.96);
    q.x = q.x + 0.15 * floor(q.y / 0.3);
    grit = grit + walk * (1.0 - smoothstep(0.04, 0.12, pixel)) * (0.10 * roadGrain(q / 0.3) - 0.30 * joints(q, vec2(0.3), pixel));
  }
  return 1.0 + grit;
}
`;
export const GROUND_GLSL = GROUND, GROUND_WGSL = toWGSL(GROUND);

// A stroke is a quad widened by a pixel all round; each pixel then takes the share of it that the paint covers, so that
// a 15 cm line stays steady however thin it gets. An end where the line goes on is cut square, without that margin.
const STROKE = `
float paintOf(float code) { return code - 16384.0 * floor(code / 16384.0); }
float startsOpen(float code) { float f = floor(code / 16384.0); return 1.0 - step(0.5, f - 2.0 * floor(f / 2.0)); }
float endsOpen(float code) { return 1.0 - step(32767.5, code); }
// place along it, half its width (with the margins)
vec2 strokeSpan(vec2 c, vec4 a, vec4 b, float code, vec3 origin) {
  vec3 m = origin + mix(a.xyz, b.xyz, c.x);
  float d = max(length(m), 0.5);
  float l = max(distance(a.xz, b.xz), 0.01);
  vec2 dir = (b.xz - a.xz) / l;
  float s = dot(dir, m.xz) / d;
  float t = dot(vec2(-dir.y, dir.x), m.xz) / d;
  float px = 0.0018 * d;
  float along = min(px / sqrt(max(1.0 - s * s, 0.0004)), 4.0);
  float across = min(px / sqrt(max(1.0 - t * t, 0.0004)), 4.0);
  return vec2(mix(-along * startsOpen(code), l + along * endsOpen(code), c.x), c.y * (0.5 * max(a.w, b.w) + across));
}
vec3 strokeAt(vec2 at, vec4 a, vec4 b, float fall, vec3 origin) {
  float l = max(distance(a.xz, b.xz), 0.01);
  vec3 dir = (b.xyz - a.xyz) / l;
  return origin + a.xyz + dir * at.x + vec3(-dir.z, fall, dir.x) * at.y;
}
float covered(float x, float lo, float hi, float f) { return clamp((min(hi, x + 0.5 * f) - max(lo, x - 0.5 * f)) / f, 0.0, 1.0); }
vec2 letterUV(vec2 at, vec3 size, float code) {
  float i = max(paintOf(code) - 16.0, 0.0);
  vec2 cell = vec2(i - ${ROW.toFixed(1)} * floor(i / ${ROW.toFixed(1)}), floor(i / ${ROW.toFixed(1)}));
  vec2 uv = vec2(at.y / max(size.y, 0.01) + 0.5, 1.0 - at.x / max(size.x, 0.01));
  return (cell + clamp(uv, vec2(0.02), vec2(0.98))) / ${ROW.toFixed(1)};
}
vec4 strokeColour(vec3 w, float dist, vec2 at, vec2 f, vec3 size, float code, float letter) {
  float paint = paintOf(code);
  vec3 alb = vec3(0.66, 0.66, 0.62);
  if (paint > 0.5 && paint < 1.5) { alb = vec3(0.72, 0.39, 0.035); }
  if (paint > 1.5 && paint < 2.5) { alb = vec3(0.035, 0.13, 0.46); }
  if (paint > 2.5 && paint < 3.5) { alb = vec3(0.36, 0.35, 0.32); }
  float cover = letter;
  if (paint < 15.5) {
    float wide = 0.5 * mix(size.y, size.z, clamp(at.x / size.x, 0.0, 1.0));
    cover = covered(at.x, -100.0 * (1.0 - startsOpen(code)), size.x + 100.0 * (1.0 - endsOpen(code)), f.x) * covered(at.y, -wide, wide, f.y);
  }
  float nz = vnoise(w.xz * 0.06) * 0.6 + vnoise(w.xz * 0.25) * 0.4;
  float worn = 0.80 + 0.20 * vnoise(w.xz * 1.3) + 0.5 * roadGrain(w.xz * 21.0) * (1.0 - smoothstep(0.02, 0.07, min(f.x, f.y)));
  if (paint > 2.5 && paint < 3.5) { worn = 1.0; }
  vec3 rad = shade(alb, vec3(0.0, 1.0, 0.0)) * (1.0 - 0.25 * WETNESS);
  if (STREET_ON > 0.001) { rad = rad + alb * vec3(1.0, 0.60, 0.26) * litGround(w.xz).x * (0.34 + 1.5 * nz * nz); }
  return vec4(rad, cover * clamp(worn, 0.0, 1.0) * (1.0 - 0.35 * WETNESS) * (1.0 - ${NEAR}));
}
`;
// drawn a little towards the eye, so that it never sinks into the ground it lies on
const NEARER = `(1.0 - min(0.3 / max(length(rel), 0.1), 0.2))`;
export const STROKE_LAYOUT = [4, 4, 2];          // floats per attribute
export const strokeWGSL = pre => pre + toWGSL(GROUND + STROKE) + `
@group(2) @binding(0) var letters: texture_2d<f32>;
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) rel: vec3<f32>, @location(1) at: vec2<f32>, @location(2) @interpolate(flat) size: vec3<f32>, @location(3) @interpolate(flat) code: f32 };
@vertex fn vs(@builtin(vertex_index) k: u32, @location(0) a: vec4<f32>, @location(1) b: vec4<f32>, @location(2) more: vec2<f32>) -> VSOut {
  var o: VSOut; let origin = vec3<f32>(T.misc.x, 0.0, T.misc.y) - G.camPos.xyz;
  o.at = strokeSpan(vec2<f32>(f32(k & 1u), select(-1.0, 1.0, k > 1u)), a, b, more.y, origin);
  let rel = strokeAt(o.at, a, b, more.x, origin);
  o.rel = rel; o.size = vec3<f32>(distance(a.xz, b.xz), a.w, b.w); o.code = more.y; o.pos = G.viewProj * vec4<f32>(rel * ${NEARER}, 1.0);
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let letter = textureSample(letters, boundarySampler, letterUV(i.at, i.size, i.code)).r;
  let f = vec2<f32>(length(vec2<f32>(dpdx(i.at.x), dpdy(i.at.x))), length(vec2<f32>(dpdx(i.at.y), dpdy(i.at.y)))) + 1e-5;
  let w = i.rel + G.camPos.xyz; let c = strokeColour(w, length(i.rel), i.at, f, i.size, i.code, letter);
  if (c.a < 0.004) { discard; }
  return vec4<f32>(finish(c.rgb, w, i.pos.xy).rgb, c.a);
}`;
export const STROKE_GL_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aA; layout(location=1) in vec4 aB; layout(location=2) in vec2 aMore;
uniform mat4 uVP; uniform vec4 uMisc; uniform vec4 uCam;
out vec3 vRel; out vec2 vAt; flat out vec3 vSize; flat out float vCode;
${STROKE.slice(0, STROKE.indexOf('float covered('))}
void main() {
  vec3 origin = vec3(uMisc.x, 0.0, uMisc.y) - uCam.xyz;
  vAt = strokeSpan(vec2(float(gl_VertexID & 1), gl_VertexID > 1 ? 1.0 : -1.0), aA, aB, aMore.y, origin);
  vec3 rel = strokeAt(vAt, aA, aB, aMore.x, origin);
  vRel = rel; vSize = vec3(distance(aA.xz, aB.xz), aA.w, aB.w); vCode = aMore.y; gl_Position = uVP * vec4(rel * ${NEARER}, 1.0);
}`;
export const strokeGLFS = pre => pre + GROUND + STROKE + `
uniform sampler2D uLetters;
in vec3 vRel; in vec2 vAt; flat in vec3 vSize; flat in float vCode; out vec4 oC;
void main() {
  float letter = texture(uLetters, letterUV(vAt, vSize, vCode)).r;
  vec2 f = vec2(length(vec2(dFdx(vAt.x), dFdy(vAt.x))), length(vec2(dFdx(vAt.y), dFdy(vAt.y)))) + 1e-5;
  vec3 w = vRel + uCam.xyz;
  vec4 c = strokeColour(w, length(vRel), vAt, f, vSize, vCode, letter);
  if (c.a < 0.004) discard;
  oC = vec4(finish(c.rgb, w, gl_FragCoord.xy).rgb, c.a);
}`;
