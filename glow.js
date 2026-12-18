import { toWGSL } from './glsl.js';
// The park islands' light after dark (island_glow.py): pools on the ground under lamps, washes up walls, lit windows.
// Thin faces laid over what they light and added to the picture. A coloured mesh by format, whose spare word holds how
// far from the light a vertex is (low byte, 0 the middle to 1 the rim) and its strength (high byte), and whose alpha
// tells when it comes on.
const LIGHT = `
vec3 glowRad(vec4 col, vec2 aux) {
  float far = 1.0 - clamp(aux.x * aux.x, 0.0, 1.0);
  return srgb2lin(col.rgb) * (2.0 * aux.y * far * far * lampOn(STREET_ON, col.a));
}
`;
// drawn a little towards the eye, so that it never sinks into the face it lies on
const NEARER = `(1.0 - min(0.6 / max(length(rel), 0.1), 0.5))`;
// the step it makes on the dark, as the picture is tone-mapped already
const add = (v3, V, pix) => `${v3} under = ${V}(0.004); ${v3} lit = max(finish(under + c, w, ${pix}).rgb - finish(under, w, ${pix}).rgb, ${V}(0.0));`;

export const glowWGSL = pre => pre + toWGSL(LIGHT) + `
struct VSOut { @builtin(position) pos: vec4<f32>, @location(0) wpos: vec3<f32>, @location(1) col: vec4<f32>, @location(2) aux: vec2<f32> };
@vertex fn vs(@location(0) q: vec4<f32>, @location(1) col: vec4<f32>) -> VSOut {
  var o: VSOut;
  let p = vec3<f32>(T.origin.x + q.x * T.origin.z, q.y * 1024.0, T.origin.y + q.z * T.origin.z);
  let nw = u32(q.w * 65535.0 + 0.5); let rel = p - G.camPos.xyz;
  o.pos = G.viewProj * vec4<f32>(rel * ${NEARER}, 1.0); o.wpos = p; o.col = col; o.aux = vec2<f32>(f32(nw & 255u), f32(nw >> 8u)) / 255.0;
  return o;
}
@fragment fn fs(i: VSOut) -> @location(0) vec4<f32> {
  let w = i.wpos; let c = glowRad(i.col, i.aux);
  ${add('let', 'vec3<f32>', 'i.pos.xy')}
  return vec4<f32>(lit, 0.0);
}`;
export const GLOW_GL_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos; layout(location=1) in vec4 aCol;
uniform mat4 uVP; uniform vec4 uOrigin; uniform vec4 uCam;
out vec3 vW; out vec4 vCol; out vec2 vAux;
void main() {
  vec3 p = vec3(uOrigin.x + aPos.x * uOrigin.z, aPos.y * 1024.0, uOrigin.y + aPos.z * uOrigin.z), rel = p - uCam.xyz;
  uint nw = uint(aPos.w * 65535.0 + 0.5);
  vW = p; vCol = aCol; vAux = vec2(float(nw & 255u), float(nw >> 8u)) / 255.0; gl_Position = uVP * vec4(rel * ${NEARER}, 1.0);
}`;
export const glowGLFS = pre => pre + LIGHT + `
in vec3 vW; in vec4 vCol; in vec2 vAux; out vec4 oC;
void main() {
  vec3 w = vW, c = glowRad(vCol, vAux);
  ${add('vec3', 'vec3', 'gl_FragCoord.xy')}
  oC = vec4(lit, 0.0);
}`;
