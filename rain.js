// The air in the rain, in the finishing pass (post.js; after Tatarchuk, "Artist-Directable Real-Time Rain Rendering in
// City Environments", 2006). Three sheets of drops stand round the eye at their own distances, upright in the world, so
// they lean and converge as the view tilts and the near ones rush past the far; whatever is nearer than a sheet hides
// it. A drop has no colour: it shows the light behind it, blurred. The wet air scatters too: lights get a halo and the
// distance goes soft, the more the farther, and curtains of heavier rain drift across it.
import { toWGSL } from './glsl.js';

const SRC = `
float rhash(vec2 p) { vec3 q = fract(vec3(p.x, p.y, p.x) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float rnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rhash(i), rhash(i + vec2(1.0, 0.0)), f.x), mix(rhash(i + vec2(0.0, 1.0)), rhash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// drops of one sheet at distance r: cols columns of them round the eye
float dropSheet(float turn, float h, float r, float cols, float wide, float eyeY, float tm, float rain) {
  float x = (turn + h * 0.006) * cols;
  float col = floor(x);
  float a = rhash(vec2(col, r));
  float y = (h * r + eyeY) / 1.9 + tm * (4.4 + 0.7 * a) + a * 57.0;
  float b = rhash(vec2(col + 0.5, floor(y) + r));
  float fy = fract(y);
  float off = abs(fract(x) - 0.25 - 0.5 * b);
  return step(b, 0.16 + 0.34 * rain) * (1.0 - smoothstep(wide * 0.3, wide, off)) * smoothstep(0.0, 0.10, fy) * (1.0 - smoothstep(0.16, 0.34, fy));
}
// c0: the displayed colour; d: the view ray; dist: how far it goes; rain: 0..1
vec3 rainOver(vec3 c0, vec2 uv, vec3 d, float dist, float eyeY, float tm, float rain) {
  vec3 c = c0;
  float turn = atan(d.z, d.x) / 6.2831853;
  float h = d.y / max(length(d.xz), 0.05);
  // scattering in the wet air
  float air = rain * (1.0 - exp(-dist / 1100.0));
  vec3 soft = blurred(uv, 2.6).rgb;
  vec3 wide = blurred(uv, 4.0).rgb;
  c = mix(c, soft, 0.42 * air);
  c += max(wide - 0.22, vec3(0.0)) * (1.0 - c) * 0.42 * air;
  // curtains
  float veil = rnoise(vec2(turn * 46.0 + tm * 0.10, h * 2.2 + tm * 0.22)) * 0.6 + rnoise(vec2(turn * 130.0 - tm * 0.16, h * 5.0 + tm * 0.5)) * 0.4;
  c = mix(c, wide * 1.04 + 0.015, smoothstep(0.45, 0.85, veil) * 0.20 * air);
  // drops
  float seen = (1.0 - smoothstep(2.2, 4.5, abs(h))) * smoothstep(0.0, 0.2, rain);
  float drop = dropSheet(turn, h, 7.0, 620.0, 0.12, eyeY, tm, rain) * 0.75 * step(7.0, dist)
    + dropSheet(turn + 0.013, h, 16.0, 1150.0, 0.20, eyeY, tm, rain) * 0.60 * step(16.0, dist)
    + dropSheet(turn + 0.029, h, 34.0, 2000.0, 0.34, eyeY, tm, rain) * 0.45 * step(34.0, dist);
  vec3 light = wide * 0.75 + soft * 0.45 + 0.05;
  return mix(c, light, min(drop, 1.0) * 0.42 * seen);
}
`;
export const GLSL_RAIN = 'vec4 blurred(vec2 uv, float lod) { return textureLod(uPic, uv, lod); }\n' + SRC;
export const WGSL_RAIN = 'fn blurred(uv: vec2<f32>, lod: f32) -> vec4<f32> { return textureSampleLevel(pic, smp, uv, lod); }\n' + toWGSL(SRC);
