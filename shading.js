// Shading shared by both GPU backends: one daylight model, one facade model, written once in WGSL and once in GLSL.
// The light changes with the clock (lightAt): the shaders read it from 20 vec4 uploaded every frame (LIGHT_SLOTS).
//
// Light follows the original LocationQuest "day" profile (lighting-profile.json):
// sun #fff0da at 9 / pi, sky hemisphere #9dc0f5 over #a3977f at 1.1 / pi, mirrored sky at 0.5,
// exposure 1.05, ACES filmic plus the original's custom curve (atmosphere.js), and the air colour #a3bfdf as haze.
// Everything is computed in linear light; textures are sRGB (decoded by the GPU) and the result is encoded once.
//
// Facades: walls carry (bays, storeys) coordinates and a kind word (window family, ground floor, parapet) baked by
// make_lqm.py. The shader draws the windows per bay: the same column type runs up the wall, each pane gets its own
// curtains or blinds, glass mirrors the sky, ground floors become shop fronts, piloti or doors, and walls against a
// neighbour stay blank. Once a bay is smaller than a few pixels everything fades to the family's mean colour, the
// same colour the far box LOD is baked with.

const lin = h => { const v = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255); return v.map(c => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)); };
const mul = (a, k) => a.map(x => x * k);
const norm = a => { const l = Math.hypot(...a); return a.map(x => x / l); };

// Four lights of the day after the original's region profiles (lighting-profile.json), joined by the sun's height:
// night, the dawn (morning) or dusk (evening) light round sunrise and sunset, the day. Dawn: a low warm sun (#ffd19c),
// a sky from #4f80bd to a pale warm horizon #dcd6cb, fog #b3c6d8, cool air #8fa8cf and a mist lying over the low ground
// (densest under MIST_Y0, thinning by e every MIST_H metres up) that the hills and towers rise out of. Dusk and night
// light the city: windows, shops, landmarks, street lamps, and low cloud lit from below. `el`/`az` place a profile's
// own sun (the moon for night); the clock (lightAt) puts the sun where it is over Seoul.
const PROFILES = {
  dawn: {
    el: 14, az: [0.88, 0.47],                // from the east-south-east (+x east, +z south)
    // misty air spreads the sky's light: more of it than the day's, and a softer sun, so sides away from the sun stay
    // readable (there are no cast shadows to carry the contrast)
    sun: ['#ffd19c', 9.0], hemiSky: ['#8fb0e8', 1.45], hemiGround: ['#a08a6c', 1.25], env: 0.6, fill: 0.06,
    haze: '#b3c6d8', air: '#8fa8cf', hazeDensity: 0.00008, exposure: 1.12,
    mist: 0.0007, mistY0: 35, mistH: 50, glow: 0.22,
    skyZen: '#4f80bd', skyHor: '#dcd6cb', halo: '#ffd19c', cloudDark: '#8f93a8', cloud: [0.56, 0.84],
  },
  day: {
    el: 40, az: [-0.35, 0.94],               // from the south-south-west
    sun: ['#fff0da', 9], hemiSky: ['#9dc0f5', 1.1], hemiGround: ['#a3977f', 1.1], env: 0.5, fill: 0,
    haze: '#a3bfdf', air: '#a3bfdf', hazeDensity: 0.00006, exposure: 1.05,
    mist: 0.0, mistY0: 18, mistH: 42, glow: 0.10,
    skyZen: '#3d78c0', skyHor: '#c4d6e6', halo: '#fff0d8', cloudDark: '#8a98ab', cloud: [0.50, 0.78],
  },
  dusk: {
    el: 7, az: [-0.94, -0.30],               // setting in the west-north-west
    sun: ['#ff9c57', 7.5], hemiSky: ['#7f9ee0', 1.35], hemiGround: ['#8a7058', 1.2], env: 0.45, fill: 0.04,
    haze: '#b39fb0', air: '#7f7fb0', hazeDensity: 0.00008, exposure: 1.1,
    mist: 0.0003, mistY0: 25, mistH: 45, glow: 0.30,
    skyZen: '#2d55a0', skyHor: '#f2b07e', halo: '#ff9c57', cloudDark: '#6f6a88', cloud: [0.56, 0.84],
    cityGlow: '#000000', glare: 1.0,
    mirror: ['#2d55a0', '#c89a88', '#9a8080', '#3a3438'],   // what water and glass mirror: zenith, horizon, low, ground
  },
  night: {
    el: 34, az: [-0.30, 0.95],               // the moon, high in the south
    sun: ['#a9c2ff', 0.9], hemiSky: ['#6384cc', 0.45], hemiGround: ['#4a5270', 0.30], env: 0.08, fill: 0,
    haze: '#2b4069', air: '#22335a', hazeDensity: 0.00009, exposure: 1.25,
    mist: 0.0003, mistY0: 20, mistH: 40, glow: 0.04,
    skyZen: '#0a1634', skyHor: '#2c4270', halo: '#a9c2ff', cloudDark: '#141c2e', cloud: [0.58, 0.86],
    cityGlow: '#5a3a2a', glare: 0.25,
    mirror: ['#0a1634', '#2c4270', '#1e2a40', '#0c1018'],
  },
};
const dirOf = (el, az) => { const e = el * Math.PI / 180, a = norm(az); return norm([Math.cos(e) * a[0], Math.sin(e), Math.cos(e) * a[1]]); };
// a profile as linear light, the sun its own
function toLight(P) {
  return {
    sunDir: dirOf(P.el, P.az),
    sun: mul(lin(P.sun[0]), P.sun[1] / Math.PI),
    hemiSky: mul(lin(P.hemiSky[0]), P.hemiSky[1] / Math.PI), hemiGround: mul(lin(P.hemiGround[0]), P.hemiGround[1] / Math.PI),
    envSky: mul([0.22, 0.36, 0.58], P.env), envGround: mul([0.30, 0.30, 0.26], P.env),
    fill: mul(lin(P.sun[0]), P.sun[1] / Math.PI * P.fill),   // sunlight the mist scatters from every side
    ...Object.fromEntries(['zenith', 'horizon', 'low', 'ground'].map((k, i) => [k, lin((P.mirror ?? ['#2f70b8', '#b9d3e4', '#d9dccf', '#6a6a5e'])[i])])),
    haze: lin(P.haze), air: lin(P.air), hazeDensity: P.hazeDensity, exposure: P.exposure,
    mist: P.mist, mistY0: P.mistY0, mistH: P.mistH, glow: P.glow,
    // sky dome: zenith, the pale band at the horizon, the warm light scattered round the sun, cloud shadow side
    skyZen: lin(P.skyZen), skyHor: lin(P.skyHor), halo: lin(P.halo), cloudDark: lin(P.cloudDark), cloud: P.cloud,
    cityGlow: lin(P.cityGlow ?? '#000000'), glare: P.glare ?? 1,
    lamps: 0, shops: 0, street: 0, flood: 0,
  };
}
const LIGHTS = Object.fromEntries(Object.entries(PROFILES).map(([k, p]) => [k, toLight(p)]));
// The light the far-tree impostors are baked under (tools/bake_tree_impostors.mjs): the dawn profile as it stands.
export const LIGHT = LIGHTS.dawn;
const lerp = (a, b, t) => typeof a === 'number' ? a + (b - a) * t : a.map((x, i) => x + (b[i] - x) * t);
const mixLight = (a, b, t) => Object.fromEntries(Object.keys(a).map(k => [k, lerp(a[k], b[k], t)]));
const clamp01 = x => Math.min(1, Math.max(0, x));
const smooth = (e0, e1, x) => { const t = clamp01((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); };
// how bright a lit surface is (sun on a side face, sky, mist): the impostors are scaled by its ratio to the bake's
export const level = L => L.sun.map((x, i) => x * (0.5 * Math.max(L.sunDir[1], 0) + 0.25) + (L.hemiSky[i] + L.hemiGround[i] + L.envSky[i] + L.envGround[i]) / 2 + L.fill[i]);
const BAKED = level(LIGHT);

// The sun over Seoul (37.57 N, 126.98 E) on an autumn day, about 20 October (declination -11.4 degrees; clocks keep
// 135 E and the equation of time is +15 minutes, so the sun is highest at 12:16, 41 degrees up). It rises at 6:52 in
// the east-south-east and sets at 17:41. At 8:08, as the city goes to work, it stands 14 degrees up at azimuth 117,
// where the morning light was drawn: south faces take the low sun and the mist lies in the valleys.
// Returns the direction towards it.
const LAT = 37.57 * Math.PI / 180, DECL = -11.4 * Math.PI / 180;
export const NOON = 12 + 16 / 60;
export function sunAt(hour) {
  const H = (hour - NOON) * 15 * Math.PI / 180;
  const east = -Math.cos(DECL) * Math.sin(H);
  const north = Math.sin(DECL) * Math.cos(LAT) - Math.cos(DECL) * Math.cos(H) * Math.sin(LAT);
  const up = Math.sin(DECL) * Math.sin(LAT) + Math.cos(DECL) * Math.cos(H) * Math.cos(LAT);
  return [east, up, -north];
}
// The light at a clock time (hours, 0-24). By the sun's height e: the day above 30 degrees, the dawn or dusk light
// from 14 down to -4 (civil twilight), night below -12, blended between. Before sunrise the mist is thinner: it
// thickens as the low sun starts to light it. The sun's own light fades out as it sets
// (gone 1.5 degrees under the horizon); from 9 degrees under, the light comes from the moon instead. After dark the
// windows light one by one, fewer after midnight and more again as the city wakes; shops shut at about 23, the
// landmarks' floodlights at midnight, the street lamps burn from sunset to sunrise.
export function lightAt(hour) {
  hour = ((hour % 24) + 24) % 24;
  const sd = sunAt(hour), e = Math.asin(sd[1]) * 180 / Math.PI;
  const T = hour > NOON ? LIGHTS.dusk : LIGHTS.dawn;
  let L = e >= 30 ? LIGHTS.day : e >= 14 ? mixLight(T, LIGHTS.day, (e - 14) / 16) : e >= -4 ? T
    : e >= -12 ? mixLight(LIGHTS.night, T, (e + 12) / 8) : LIGHTS.night;
  L = { ...L };
  if (hour < NOON) L.mist *= 0.45 + 0.55 * smooth(-4, 8, e);
  let k, halo;
  if (e > -9) { L.sunDir = sd; k = smooth(-1.5, 3, e); halo = smooth(-10, -2, e); }
  else { L.sunDir = LIGHTS.night.sunDir; k = halo = 1 - smooth(-13, -9, e); }
  L.sun = mul(L.sun, k); L.fill = mul(L.fill, k); L.halo = mul(L.halo, halo); L.glare *= halo * (L.sunDir[1] > -0.03 ? 1 : 0);
  // the switch signals: a few lights first, then a rush, as the sky darkens (in reverse at dawn)
  const cascade = (a, b) => { const s = Math.min(1, Math.max(0, (a - e) / (a - b))); return s * s; };
  const dark = cascade(5, -6);
  // share of rooms with someone up: all evening, a quarter in the small hours, back up from five
  const awake = hour >= 17 ? (hour < 23 ? 1 : 1 - 0.75 * smooth(23, 27, hour)) : hour < 3 ? 1 - 0.75 * smooth(-1, 3, hour) : hour < 5 ? 0.25 : 0.25 + 0.6 * smooth(5, 7, hour);
  L.lamps = dark * awake;
  L.shops = dark * (hour >= 12 ? 1 - smooth(22.5, 23.5, hour) : smooth(8.5, 9.5, hour));
  L.street = cascade(4, -2);
  L.rising = hour > NOON ? 1 : 0;
  L.flood = dark * (hour >= 12 ? 1 - smooth(23.5, 24, hour) : 0);
  L.gain = level(L).map((x, i) => x / BAKED[i]);
  L.hour = hour; L.elevation = e;
  return L;
}
// the clock time a ?time= name stood for, so old links open as they looked
export const START = { dawn: 8.1, day: 13.0, dusk: 17.6, night: 22.5 };

// Light as the shaders read it: 20 vec4 (see LIGHT_SLOTS), uploaded every frame.
export const LIGHT_SLOTS = [
  ['SUN_DIR', 'sunDir', 'LAMPS', 'lamps'], ['SUN_COL', 'sun', 'SHOPS', 'shops'], ['HEMI_SKY', 'hemiSky', 'HAZE_DENSITY', 'hazeDensity'],
  ['HEMI_GND', 'hemiGround', 'EXPOSURE', 'exposure'], ['ENV_SKY', 'envSky', 'MIST', 'mist'], ['ENV_GND', 'envGround', 'MIST_Y0', 'mistY0'],
  ['FILL', 'fill', 'MIST_H', 'mistH'], ['SKY_ZEN', 'zenith', 'CLOUD_LO', L => L.cloud[0]], ['SKY_HOR', 'horizon', 'CLOUD_HI', L => L.cloud[1]],
  ['SKY_LOW', 'low', 'GLOW', 'glow'], ['SKY_GRD', 'ground', 'STREET_ON', 'street'], ['HAZE', 'haze', 'FLOOD_ON', 'flood'],
  ['SKY_Z', 'skyZen', 'RISING', 'rising'], ['SKY_H', 'skyHor'], ['HALO', 'halo'], ['CLOUD_DK', 'cloudDark'], ['AIR', 'air', 'RAINFALL', L => L.rain ?? 0], ['CITY_GLOW', 'cityGlow'],
  ['GAIN', 'gain', 'WETNESS', L => L.wet ?? 0], ['WIN_GLOW', L => WIN_GLOW_FULL.map(x => x * L.lamps)],
];
export const LIGHT_VEC4S = LIGHT_SLOTS.length;
export function packLight(L, out = new Float32Array(LIGHT_VEC4S * 4)) {
  const get = (L, f) => typeof f === 'function' ? f(L) : L[f];
  LIGHT_SLOTS.forEach(([, v, , w], i) => {
    const a = get(L, v); out[i * 4] = a[0]; out[i * 4 + 1] = a[1]; out[i * 4 + 2] = a[2]; out[i * 4 + 3] = w ? get(L, w) : 0;
  });
  return out;
}
// shader names -> where they live: `G.L[i].xyz` (WGSL, applied to the composed module) or `uL[i].xyz` (GLSL defines)
const SLOT_REF = Object.fromEntries(LIGHT_SLOTS.flatMap(([v, , w], i) => [[v, [i, 'xyz']], ...(w ? [[w, [i, 'w']]] : [])]));
const SLOT_RE = new RegExp(`\\b(${Object.keys(SLOT_REF).join('|')})\\b`, 'g');
export const dynWGSL = code => code.replace(SLOT_RE, n => `G.L[${SLOT_REF[n][0]}].${SLOT_REF[n][1]}`);
const GLSL_SLOTS = `uniform vec4 uL[${LIGHT_VEC4S}];\n` + Object.entries(SLOT_REF).map(([n, [i, c]]) => `#define ${n} uL[${i}].${c}`).join('\n') + '\n';

// palette frame colours (textures.py DISTRICT_PALETTE order, then hanok)
const FRAMES = ['#e6e3da', '#4b504e', '#dcd9cf', '#33393b', '#3c4244', '#2a3034', '#7d6a50', '#4c5c63', '#59646a', '#59605f', '#4d575b', '#555b58', '#4a3324'].map(lin);
export const FAM_COVER = [0.22, 0.45, 0.44, 0.78, 0.06, 0.0, 0.0, 0.0];   // make_lqm.py FAM_COVER
export const GLASS_ALB = [0.055, 0.065, 0.075];                         // make_lqm.py GLASS_ALB
const SIGNS = [[0.62, 0.06, 0.05], [0.06, 0.16, 0.50], [0.80, 0.55, 0.05], [0.05, 0.32, 0.14], [0.82, 0.82, 0.80], [0.30, 0.07, 0.38], [0.75, 0.25, 0.03], [0.02, 0.02, 0.025]];

// ---- JS port of the tone curve, for the clear colour (sky haze behind everything) ----
function aces(c, exposure) {
  const e = exposure / 0.6; c = c.map(x => x * e);
  const mi = [[0.59719, 0.35458, 0.04823], [0.07600, 0.90834, 0.01566], [0.02840, 0.13383, 0.83777]];
  const mo = [[1.60475, -0.53108, -0.07367], [-0.10208, 1.10813, -0.00605], [-0.00327, -0.07276, 1.07602]];
  const mv = (m, v) => m.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
  let v = mv(mi, c);
  v = v.map(x => (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.4329510) + 0.238081));
  return mv(mo, v).map(x => Math.min(1, Math.max(0, x)));
}
export function toneMap(c, exposure = LIGHT.exposure) {
  let t = aces(c, exposure);
  t = t.map(x => x + (x * x * (3 - 2 * x) - x) * 0.48).map(x => Math.max(x - 0.005, 0) / 0.995);
  const l = 0.2126 * t[0] + 0.7152 * t[1] + 0.0722 * t[2];
  const s = Math.min(1, Math.max(0, (l - 0.02) / 0.48)), k = s * s * (3 - 2 * s);
  const lo = [0.90, 0.98, 1.12], hi = [1.03, 1.005, 0.96];
  t = t.map((x, i) => Math.min(1, Math.max(0, x * (lo[i] + (hi[i] - lo[i]) * k))));
  return t.map(x => { let s2 = Math.pow(Math.max(x, 1e-6), 1 / 2.2); s2 -= Math.max(0, s2 - 0.85) * 0.37; return s2; });   // display value
}
export const CLEAR = toneMap(LIGHT.haze);
export const clearOf = L => toneMap(L.haze, L.exposure);   // the colour behind everything under a light

// ---------------------------------------------------------------- WGSL
const w3 = a => `vec3<f32>(${a.map(x => x.toFixed(5)).join(', ')})`;
// Baked occlusion (make_lqm.py AO): AO_K of the hidden sky is really lost, though never more than leaves AO_FLOOR of
// it (light comes back off the walls across the street, more than once in a narrow one); deep in a street canyon the
// sun seldom reaches either, so SUN_K of it also dims the sun (a stand-in for the shadows there are none of).
export const AO_K = 0.75, AO_FLOOR = 0.45, SUN_K = 0.3;
export const WGSL_LIGHT = `
fn srgb2lin(c: vec3<f32>) -> vec3<f32> {
  return select(pow((c + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}
// how much of the sky the surface being shaded does not see (baked for building walls and roofs; 0 elsewhere)
var<private> OCC: f32 = 0.0;
fn ambient(n: vec3<f32>) -> vec3<f32> {
  let k = n.y * 0.5 + 0.5;
  return (mix(HEMI_GND, HEMI_SKY, k) + mix(ENV_GND, ENV_SKY, k) + FILL) * max(1.0 - ${AO_K.toFixed(3)} * OCC, ${AO_FLOOR.toFixed(3)});
}
// a building vertex's baked occlusion: at the base, at the top, and the height in storeys where it opens up
fn wallOcc(occ: vec3<f32>, storeys: f32, wall: bool) -> f32 {
  return select(occ.x, mix(occ.x, occ.y, smoothstep(0.0, occ.z, storeys)), wall);
}
fn shade(alb: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
  return alb * (SUN_COL * max(dot(n, SUN_DIR), 0.0) * (1.0 - ${SUN_K.toFixed(3)} * OCC) + ambient(n));
}
// what a mirror sees: sky gradient above the horizon, a band of roofs across the street, the ground below
fn skyRad(d: vec3<f32>) -> vec3<f32> {
  if (d.y >= 0.0) {
    var c = skyFull(d, G.camPos.xyz, G.sun.w, 3);
    let roofs = 0.05 + 0.22 * fract(sin(floor(atan2(d.z, d.x) * 6.0) * 12.9898) * 43758.5453);
    return select(c, mix(c, SKY_GRD, 0.8) * 0.62, d.y < roofs);
  }
  return mix(SKY_LOW, SKY_GRD, min(1.0, -d.y * 9.0)) * 0.62;
}
// the air: the colour distant things fade to, brighter and warmer towards the sun; the sky meets it at the horizon
fn airCol(d: vec3<f32>) -> vec3<f32> {
  let mu = dot(normalize(vec3<f32>(d.x, 0.0, d.z) + vec3<f32>(0.0, 1e-4, 0.0)), normalize(vec3<f32>(SUN_DIR.x, 0.0, SUN_DIR.z)));
  return mix(AIR, HAZE, 0.62 + 0.38 * mu) * (1.0 + 0.10 * mu) + HALO * GLOW * pow(max(mu, 0.0), 6.0);
}
// how much air and mist lie between the eye and w: the haze everywhere, and the mist over the low ground, integrated
// along the ray through its exponential layer
fn airDepth(w: vec3<f32>) -> f32 {
  let v = w - G.camPos.xyz; let d = length(v);
  let ec = exp(min(-(G.camPos.y - MIST_Y0) / MIST_H, 20.0)); let ew = exp(min(-(w.y - MIST_Y0) / MIST_H, 20.0));
  let k = v.y / MIST_H;
  let layer = select((ec - ew) / k, ec, abs(k) < 1e-3);
  return d * HAZE_DENSITY / (1.0 + max(0.0, G.camPos.y - 900.0) / 3400.0) + MIST * d * layer;
}
fn skyDome(d: vec3<f32>) -> vec3<f32> {
  let y = max(d.y, 0.0); let mu = dot(d, SUN_DIR);
  var c = mix(SKY_Z, SKY_H * mix(AIR / HAZE, vec3<f32>(1.0), 0.5 + 0.5 * mu), exp(-y * 5.0)) * (1.0 + 0.08 * mu);
  c = c + HALO * (0.10 * pow(max(mu, 0.0), 6.0) + 0.45 * pow(max(mu, 0.0), 90.0));
  c = mix(c, airCol(d), exp(-y * 28.0));
  return c;
}
fn fbm(p0: vec2<f32>, oct: i32) -> f32 {
  var p = p0; var a = 0.5; var v = 0.0;
  for (var i = 0; i < oct; i = i + 1) { v = v + a * vnoise(p); p = vec2<f32>(p.x * 1.6 - p.y * 1.2, p.x * 1.2 + p.y * 1.6) + vec2<f32>(3.1, 7.7); a = a * 0.5; }
  return v;
}
// fair-weather cumulus on a layer 2.2 km up, drifting slowly; returns (colour, cover)
fn clouds(d: vec3<f32>, cam: vec3<f32>, time: f32, oct: i32) -> vec4<f32> {
  if (d.y < 0.01) { return vec4<f32>(0.0); }
  let t = (2200.0 - cam.y) / d.y;
  if (t <= 0.0) { return vec4<f32>(0.0); }
  let p = (cam.xz + d.xz * t) / 2600.0 + vec2<f32>(time * 0.0016, time * 0.0007);
  let n = fbm(p, oct);
  let cov = smoothstep(CLOUD_LO, CLOUD_HI, n);
  if (cov <= 0.0) { return vec4<f32>(0.0); }
  let lit = clamp((n - fbm(p + SUN_DIR.xz * 0.06, oct)) * 7.0 + 0.55, 0.0, 1.0);
  let mu = max(dot(d, SUN_DIR), 0.0);
  var c = mix(CLOUD_DK, SUN_COL * 0.30 + HEMI_SKY * 0.9, lit) + CITY_GLOW * (1.0 - 0.6 * lit);
  c = c + HALO * pow(mu, 12.0) * 0.8 * (1.0 - cov);       // silver edges towards the sun
  let far = exp(-t / 26000.0) * smoothstep(0.01, 0.10, d.y);
  return vec4<f32>(c, cov * far * 0.92);
}
fn skyFull(d: vec3<f32>, cam: vec3<f32>, time: f32, oct: i32) -> vec3<f32> {
  if (d.y <= 0.0) { return airCol(d); }
  let cl = clouds(d, cam, time, oct);
  return mix(skyDome(d), cl.rgb, cl.a);
}
fn rrt(v: vec3<f32>) -> vec3<f32> {
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
fn toneMap(c0: vec3<f32>) -> vec3<f32> {
  let mi = mat3x3<f32>(vec3<f32>(0.59719, 0.07600, 0.02840), vec3<f32>(0.35458, 0.90834, 0.13383), vec3<f32>(0.04823, 0.01566, 0.83777));
  let mo = mat3x3<f32>(vec3<f32>(1.60475, -0.10208, -0.00327), vec3<f32>(-0.53108, 1.10813, -0.07276), vec3<f32>(-0.07367, -0.00605, 1.07602));
  var t = clamp(mo * rrt(mi * (c0 * (EXPOSURE / 0.6))), vec3<f32>(0.0), vec3<f32>(1.0));
  t = mix(t, t * t * (3.0 - 2.0 * t), 0.48);
  t = max(t - vec3<f32>(0.005), vec3<f32>(0.0)) / 0.995;
  let l = dot(t, vec3<f32>(0.2126, 0.7152, 0.0722));
  t = clamp(t * mix(vec3<f32>(0.90, 0.98, 1.12), vec3<f32>(1.03, 1.005, 0.96), smoothstep(0.02, 0.50, l)), vec3<f32>(0.0), vec3<f32>(1.0));
  var s = pow(max(t, vec3<f32>(1e-6)), vec3<f32>(1.0 / 2.2));
  s = s - max(vec3<f32>(0.0), s - vec3<f32>(0.85)) * 0.37;
  return s;   // display-encoded (gamma 2.2), as the original's curve ends
}
@group(0) @binding(7) var boundary: texture_2d<f32>;
@group(0) @binding(8) var boundarySampler: sampler;
fn finish(rad: vec3<f32>, w: vec3<f32>, pix: vec2<f32>) -> vec4<f32> {
  let d = length(w - G.camPos.xyz);
  let f = 1.0 - exp(-airDepth(w));
  let edge = textureSampleLevel(boundary, boundarySampler, (w.xz - G.fog2.xy) * G.fog2.z, 0.0).r;
  let c = toneMap(mix(rad, airCol(w - G.camPos.xyz), mix(f, 1.0, smoothstep(0.0, 1.0, edge))));
  // a little ordered noise so 8-bit output does not band in the haze
  let n = fract(sin(dot(floor(pix), vec2<f32>(12.9898, 78.233))) * 43758.5453) - 0.5;
  return vec4<f32>(c + n / 255.0, min(d, 60000.0));   // alpha: distance, for the screen-space pass (post.js)
}
fn faceCamRel(n0: vec3<f32>, rel: vec3<f32>) -> vec3<f32> {
  return select(-n0, n0, dot(n0, rel) <= 0.0);
}`;

// after dark: the mean light of a wall of windows seen from afar with every room up (28 % lit, half warm and half
// white, some behind curtains), a third of it so the far city reads as points of light, not a wash; times LAMPS
const WIN_GLOW_FULL = [0.95, 0.80, 0.62].map(x => x * 0.28 * 0.85 * 0.8 * 0.6 * 0.3);
const FRAMES_W = `array<vec3<f32>, 13>(${FRAMES.map(w3).join(', ')})`;
const SIGNS_W = `array<vec3<f32>, 8>(${SIGNS.map(w3).join(', ')})`;
const COVER_W = `array<f32, 8>(${FAM_COVER.map(x => x.toFixed(3)).join(', ')})`;

export const WGSL_FACADE = `
const LIT_ROOM = 0.6;
fn rectMask(p: vec2<f32>, lo: vec2<f32>, hi: vec2<f32>, fw: vec2<f32>) -> f32 {
  let a = smoothstep(lo - fw, lo + fw, p);
  let b = vec2<f32>(1.0) - smoothstep(hi - fw, hi + fw, p);
  return a.x * a.y * b.x * b.y;
}
fn lineMask(x: f32, c: f32, w: f32, fw: f32) -> f32 { return 1.0 - smoothstep(w - fw, w + fw, abs(x - c)); }
struct Win { r: vec4<f32>, typ: i32 };
// typ 0 none, 1 window, 2 balcony, 3 ribbon, 4 curtain wall, 5 shop front, 6 piloti, 7 door, 8 stair window
fn winLayout(fam: u32, gf: u32, bay: f32, fl: f32, sd: f32) -> Win {
  let ct = hash21(vec2<f32>(bay * 1.37 + sd * 0.71, sd * 3.1 + 7.0));   // one type per column, all the way up
  if (fl < 0.0 || fam >= 5u) { return Win(vec4<f32>(0.0), 0); }
  if (fl < 1.0) {
    if (gf == 1u) { return Win(vec4<f32>(0.04, -0.2, 0.96, 0.70), 5); }
    if (gf == 2u) { return Win(vec4<f32>(0.07, -0.2, 0.93, 0.86), 6); }
    if (gf == 3u && ct > 0.70) { return Win(vec4<f32>(0.37, -0.2, 0.63, 0.74), 7); }
  }
  if (fam == 0u) {
    if (ct < 0.10) { return Win(vec4<f32>(0.0), 0); }
    if (ct < 0.24) { return Win(vec4<f32>(0.37, 0.58, 0.63, 0.82), 1); }
    if (ct < 0.56) { return Win(vec4<f32>(0.26, 0.32, 0.74, 0.80), 1); }
    if (ct < 0.88) { return Win(vec4<f32>(0.13, 0.30, 0.87, 0.80), 1); }
    return Win(vec4<f32>(0.41, 0.16, 0.59, 0.94), 8);
  }
  if (fam == 1u) {
    if (ct < 0.16) { return Win(vec4<f32>(0.36, 0.56, 0.64, 0.80), 1); }
    return Win(vec4<f32>(0.06, 0.08, 0.94, 0.84), 2);
  }
  if (fam == 2u) {
    if (ct < 0.10) { return Win(vec4<f32>(0.0), 0); }
    return Win(vec4<f32>(0.03, 0.30, 0.97, 0.82), 3);
  }
  if (fam == 3u) { return Win(vec4<f32>(-0.1, 0.22, 1.1, 1.1), 4); }
  if (ct < 0.45) { return Win(vec4<f32>(0.08, 0.68, 0.92, 0.86), 1); }
  return Win(vec4<f32>(0.0), 0);
}
// radiance of a wall fragment; uvw = (bays, storeys)
fn facade(uvw: vec2<f32>, fwIn: vec2<f32>, wallTex: vec3<f32>, matId: i32, seedU: u32, fam: u32, gf: u32, roofLine: f32,
          n: vec3<f32>, V: vec3<f32>) -> vec3<f32> {
  var frames = ${FRAMES_W};
  var signs = ${SIGNS_W};
  var cover = ${COVER_W};
  let sd = f32(seedU);
  let tint = 0.9 + 0.2 * f32((seedU * 37u) % 101u) / 100.0;
  var wallAlb = wallTex * tint;
  let fw = max(fwIn, vec2<f32>(1e-4));
  let vs = uvw.y;
  if (roofLine > 0.0 && vs >= roofLine) {
    // parapet above the roof line, with a pale concrete coping along its top
    let cop = smoothstep(0.17 - fw.y, 0.17 + fw.y, vs - roofLine);
    return shade(mix(wallAlb * 0.94, vec3<f32>(0.50, 0.49, 0.46), cop * 0.8), n);
  }
  let ao = mix(0.62, 1.0, smoothstep(-0.25, 0.45, vs));
  let fl = floor(vs); let fv = vs - fl;
  let bay = floor(uvw.x); let fu = uvw.x - bay;
  let p = vec2<f32>(fu, fv);
  // floor slabs: a lighter band at the foot of every storey
  if (fam < 5u && fl >= 1.0) {
    let slab = 1.0 - smoothstep(0.035 - fw.y, 0.035 + fw.y, fv);
    wallAlb = wallAlb * (1.0 + select(0.10, 0.22, fam == 1u) * slab);
  }
  let farAlb = mix(wallAlb, ${w3(GLASS_ALB)}, cover[fam]);
  let farRad = shade(farAlb, n) * ao + WIN_GLOW * cover[fam];
  let fade = smoothstep(0.20, 0.45, max(fw.x, fw.y));
  if (fade >= 0.999) { return farRad; }

  let w = winLayout(fam, gf, bay, fl, sd);
  var rad = shade(wallAlb, n);
  if (w.typ != 0) {
    let r = w.r;
    let frT = select(vec2<f32>(0.022, 0.03), vec2<f32>(0.012, 0.02), w.typ == 5 || w.typ == 4);
    let outer = rectMask(p, r.xy, r.zw, fw);
    let inner = rectMask(p, r.xy + frT, r.zw - frT, fw);
    var mull = 0.0;
    if (w.typ == 1 && r.z - r.x > 0.5) { mull = lineMask(fu, 0.5, 0.012, fw.x); }
    if (w.typ == 2) { mull = max(lineMask(fu, 0.36, 0.010, fw.x), lineMask(fu, 0.64, 0.010, fw.x)); }
    if (w.typ == 3) { mull = lineMask(fu, 0.5, 0.010, fw.x); }
    if (w.typ == 4) { mull = max(max(lineMask(fu, 0.5, 0.010, fw.x), min(lineMask(fu, 0.0, 0.014, fw.x) + lineMask(fu, 1.0, 0.014, fw.x), 1.0)), lineMask(fv, 0.62, 0.010, fw.y)); }
    if (w.typ == 5) { mull = lineMask(fu, 0.5, 0.008, fw.x); }
    let glassM = inner * (1.0 - mull);
    let frameM = clamp(outer - glassM, 0.0, 1.0);
    let frameAlb = select(frames[matId], vec3<f32>(0.10, 0.10, 0.11), w.typ == 5);
    // sill under ordinary windows
    if (w.typ == 1 || w.typ == 8) {
      let sill = rectMask(p, vec2<f32>(r.x - 0.03, r.y - 0.04), vec2<f32>(r.z + 0.03, r.y), fw);
      rad = mix(rad, shade(vec3<f32>(0.58, 0.56, 0.52), n), sill);
    }
    // shop sign band above the shop front
    if (w.typ == 5) {
      let band = rectMask(p, vec2<f32>(0.02, 0.74), vec2<f32>(0.98, 0.95), fw);
      let sk = u32(hash21(vec2<f32>(bay + sd * 0.13, 3.3)) * 8.0) % 8u;
      let letters = step(0.5, hash21(floor(vec2<f32>(fu * 26.0, fv * 30.0)) + vec2<f32>(bay, sd))) * rectMask(p, vec2<f32>(0.16, 0.80), vec2<f32>(0.70, 0.89), fw);
      let signAlb = mix(signs[sk], vec3<f32>(0.85, 0.84, 0.80), letters * 0.85);
      rad = mix(rad, shade(signAlb, n) + signAlb * (0.10 + 0.9 * switchOn(SHOPS, hash21(vec2<f32>(bay + sd * 0.29, 7.7)))), band);
    }
    // glass: a room behind it, curtains or blinds per pane, the sky and the street mirrored on top
    let ph = hash21(vec2<f32>(bay + sd * 0.37, fl * 1.7 + sd * 0.11));
    let k = fract(ph * 5.7);
    var coverC = 0.0;
    if (k > 0.35) { coverC = 0.9; }
    if (k > 0.62) { coverC = select(0.0, 0.9, fv > r.y + (r.w - r.y) * (0.25 + 0.6 * fract(ph * 17.0))); }
    if (k > 0.82) { coverC = 0.45; }
    let cloth = mix(vec3<f32>(0.62, 0.55, 0.44), vec3<f32>(0.78, 0.77, 0.72), fract(ph * 13.0));
    var interior = mix(vec3<f32>(0.034, 0.036, 0.040) * (0.7 + 0.6 * fract(ph * 29.0)), cloth * 0.20, coverC);
    if (w.typ == 5) { interior = vec3<f32>(0.20, 0.17, 0.13) * (0.6 + 0.8 * fract(ph * 7.0)); }
    if (w.typ == 8) { interior = vec3<f32>(0.10, 0.10, 0.095); }
    let ng = normalize(n + (vec3<f32>(fract(ph * 31.0), 0.5, fract(ph * 47.0)) - 0.5) * 0.04);
    let R = reflect(-V, ng);
    let F = 0.06 + 0.94 * pow(1.0 - max(dot(ng, V), 0.0), 5.0);
    var glassRad = interior * (1.0 - F) + skyRad(R) * mix(F, 1.0, select(0.16, 0.26, w.typ == 4)) + SUN_COL * 0.25 * pow(max(dot(R, SUN_DIR), 0.0), 300.0);
    // the head of the opening shades the top of the pane
    glassRad = glassRad * (1.0 - 0.35 * (1.0 - smoothstep(0.0, 0.18, (r.w - fv) / max(r.w - r.y, 0.01))));
    if (w.typ == 2) {
      // balcony: a frosted panel and handrail across the lower third
      let rail = rectMask(p, vec2<f32>(r.x, r.y), vec2<f32>(r.z, r.y + 0.30), fw);
      glassRad = mix(glassRad, shade(vec3<f32>(0.42, 0.44, 0.45), n) * 0.85, rail * 0.8);
      glassRad = mix(glassRad, shade(vec3<f32>(0.62, 0.62, 0.60), n), lineMask(fv, r.y + 0.30, 0.012, fw.y));
    }
    if (w.typ == 5 && hash21(vec2<f32>(bay * 3.1 + sd, 9.7)) < 0.18) {
      // a closed shutter
      glassRad = shade(vec3<f32>(0.34, 0.35, 0.36) * (0.86 + 0.14 * step(0.5, fract(fv * 28.0))), n);
    }
    if (w.typ == 6) {
      // piloti: the dark parking bay under the building, its ceiling catching a little light
      glassRad = ambient(n) * mix(vec3<f32>(0.05), vec3<f32>(0.16), smoothstep(0.72, 0.86, fv));
    }
    if (w.typ == 7) { glassRad = shade(vec3<f32>(0.10, 0.075, 0.055), n); }
    rad = mix(rad, shade(frameAlb, n), frameM);
    if (w.typ <= 5 || w.typ == 8) {
      // after dark the rooms light one by one (up to 28 % with everyone up), as many by white LEDs as by warm lamps,
      // dimmer behind curtains; most shops are open until late
      let on = select(switchOn(LAMPS, (1.0 - fract(ph * 7.3)) / 0.28), switchOn(SHOPS, (1.0 - fract(ph * 7.3)) / 0.8), w.typ == 5) * (0.25 + 0.55 * fract(ph * 23.0));
      let tone = select(vec3<f32>(1.0, 0.72, 0.42), vec3<f32>(0.82, 0.90, 1.0), fract(ph * 41.0) < 0.5);
      let room = mix(tone, tone * mix(cloth, vec3<f32>(1.0), 0.4), coverC) * (1.0 - 0.6 * coverC) * (0.75 + 0.25 * smoothstep(r.y, r.w, fv));
      glassRad = glassRad + room * on * select(LIT_ROOM, LIT_ROOM * 1.3, w.typ == 5) * (1.0 - F);
    }
    rad = mix(rad, glassRad, glassM);
  }
  return mix(rad * ao, farRad, fade);
}`;

export const WGSL_HASH = `
fn hash21(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453); }
fn vnoise(p: vec2<f32>) -> f32 {
  let i = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2<f32>(1.0, 0.0)), u.x), mix(hash21(i + vec2<f32>(0.0, 1.0)), hash21(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// One light on a city-wide switch s (0..1): it comes on once s passes its own threshold, set by u, its random number
// (spread so the share lit follows s; u over 1 never lights). While the city is lighting up (RISING) it catches with a
// flicker or two; it goes off cleanly. lampOn is a sodium street lamp: no flicker, it warms up over a few minutes.
fn switchOn(s: f32, u: f32) -> f32 {
  if (u > 1.0) { return 0.0; }
  let x = (s - 0.01 - 0.95 * u) / 0.04;
  if (x <= 0.0) { return 0.0; }
  if (x >= 0.75 || RISING < 0.5) { return 1.0; }
  return step(0.3, fract(x * 2.7 + u * 11.0));
}
fn lampOn(s: f32, u: f32) -> f32 { let x = clamp((s - 0.01 - 0.9 * u) / 0.08, 0.0, 1.0); return x * x; }`;

// ---------------------------------------------------------------- GLSL (mechanical counterpart of the WGSL above)
const g3 = a => `vec3(${a.map(x => x.toFixed(5)).join(', ')})`;
export const GLSL_LIGHT = GLSL_SLOTS + `
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y); }
vec3 srgb2lin(vec3 c) { return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, vec3(lessThanEqual(c, vec3(0.04045)))); }
float OCC = 0.0;
vec3 ambient(vec3 n) { float k = n.y * 0.5 + 0.5; return (mix(HEMI_GND, HEMI_SKY, k) + mix(ENV_GND, ENV_SKY, k) + FILL) * max(1.0 - ${AO_K.toFixed(3)} * OCC, ${AO_FLOOR.toFixed(3)}); }
float wallOcc(vec3 occ, float storeys, bool wall) { return wall ? mix(occ.x, occ.y, smoothstep(0.0, occ.z, storeys)) : occ.x; }
vec3 shade(vec3 alb, vec3 n) { return alb * (SUN_COL * max(dot(n, SUN_DIR), 0.0) * (1.0 - ${SUN_K.toFixed(3)} * OCC) + ambient(n)); }
// the air: the colour distant things fade to, brighter and warmer towards the sun; the sky meets it at the horizon
vec3 airCol(vec3 d) {
  float mu = dot(normalize(vec3(d.x, 0.0, d.z) + vec3(0.0, 1e-4, 0.0)), normalize(vec3(SUN_DIR.x, 0.0, SUN_DIR.z)));
  return mix(AIR, HAZE, 0.62 + 0.38 * mu) * (1.0 + 0.10 * mu) + HALO * GLOW * pow(max(mu, 0.0), 6.0);
}
float switchOn(float s, float u) {
  if (u > 1.0) return 0.0;
  float x = (s - 0.01 - 0.95 * u) / 0.04;
  if (x <= 0.0) return 0.0;
  if (x >= 0.75 || RISING < 0.5) return 1.0;
  return step(0.3, fract(x * 2.7 + u * 11.0));
}
float lampOn(float s, float u) { float x = clamp((s - 0.01 - 0.9 * u) / 0.08, 0.0, 1.0); return x * x; }
float airDepth(vec3 w) {
  vec3 v = w - uCam.xyz; float d = length(v);
  float ec = exp(min(-(uCam.y - MIST_Y0) / MIST_H, 20.0)), ew = exp(min(-(w.y - MIST_Y0) / MIST_H, 20.0));
  float k = v.y / MIST_H;
  float layer = abs(k) < 1e-3 ? ec : (ec - ew) / k;
  return d * HAZE_DENSITY / (1.0 + max(0.0, uCam.y - 900.0) / 3400.0) + MIST * d * layer;
}
vec3 skyDome(vec3 d) {
  float y = max(d.y, 0.0); float mu = dot(d, SUN_DIR);
  vec3 c = mix(SKY_Z, SKY_H * mix(AIR / HAZE, vec3(1.0), 0.5 + 0.5 * mu), exp(-y * 5.0)) * (1.0 + 0.08 * mu);
  c = c + HALO * (0.10 * pow(max(mu, 0.0), 6.0) + 0.45 * pow(max(mu, 0.0), 90.0));
  c = mix(c, airCol(d), exp(-y * 28.0));
  return c;
}
float fbm(vec2 p0, int oct) {
  vec2 p = p0; float a = 0.5; float v = 0.0;
  for (int i = 0; i < oct; i++) { v = v + a * vnoise(p); p = vec2(p.x * 1.6 - p.y * 1.2, p.x * 1.2 + p.y * 1.6) + vec2(3.1, 7.7); a = a * 0.5; }
  return v;
}
// fair-weather cumulus on a layer 2.2 km up, drifting slowly; returns (colour, cover)
vec4 clouds(vec3 d, vec3 cam, float time, int oct) {
  if (d.y < 0.01) { return vec4(0.0); }
  float t = (2200.0 - cam.y) / d.y;
  if (t <= 0.0) { return vec4(0.0); }
  vec2 p = (cam.xz + d.xz * t) / 2600.0 + vec2(time * 0.0016, time * 0.0007);
  float n = fbm(p, oct);
  float cov = smoothstep(CLOUD_LO, CLOUD_HI, n);
  if (cov <= 0.0) { return vec4(0.0); }
  float lit = clamp((n - fbm(p + SUN_DIR.xz * 0.06, oct)) * 7.0 + 0.55, 0.0, 1.0);
  float mu = max(dot(d, SUN_DIR), 0.0);
  vec3 c = mix(CLOUD_DK, SUN_COL * 0.30 + HEMI_SKY * 0.9, lit) + CITY_GLOW * (1.0 - 0.6 * lit);
  c = c + HALO * pow(mu, 12.0) * 0.8 * (1.0 - cov);       // silver edges towards the sun
  float far = exp(-t / 26000.0) * smoothstep(0.01, 0.10, d.y);
  return vec4(c, cov * far * 0.92);
}
vec3 skyFull(vec3 d, vec3 cam, float time, int oct) {
  if (d.y <= 0.0) { return airCol(d); }
  vec4 cl = clouds(d, cam, time, oct);
  return mix(skyDome(d), cl.rgb, cl.a);
}
vec3 skyRad(vec3 d) {
  if (d.y >= 0.0) {
    vec3 c = skyFull(d, uCam.xyz, uSun.w, 3);
    float roofs = 0.05 + 0.22 * fract(sin(floor(atan(d.z, d.x) * 6.0) * 12.9898) * 43758.5453);
    return d.y < roofs ? mix(c, SKY_GRD, 0.8) * 0.62 : c;
  }
  return mix(SKY_LOW, SKY_GRD, min(1.0, -d.y * 9.0)) * 0.62;
}
vec3 rrt(vec3 v) { vec3 a = v * (v + 0.0245786) - 0.000090537; vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081; return a / b; }
vec3 toneMap(vec3 c0) {
  mat3 mi = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  mat3 mo = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  vec3 t = clamp(mo * rrt(mi * (c0 * (EXPOSURE / 0.6))), 0.0, 1.0);
  t = mix(t, t * t * (3.0 - 2.0 * t), 0.48);
  t = max(t - 0.005, 0.0) / 0.995;
  float l = dot(t, vec3(0.2126, 0.7152, 0.0722));
  t = clamp(t * mix(vec3(0.90, 0.98, 1.12), vec3(1.03, 1.005, 0.96), smoothstep(0.02, 0.50, l)), 0.0, 1.0);
  vec3 s = pow(max(t, vec3(1e-6)), vec3(1.0 / 2.2));
  return s - max(vec3(0.0), s - 0.85) * 0.37;
}
uniform highp sampler2D uBoundary;
vec4 finish(vec3 rad, vec3 w, vec2 pix) {
  float d = length(w - uCam.xyz);
  float f = 1.0 - exp(-airDepth(w));
  float edge = textureLod(uBoundary, (w.xz - uFog2.xy) * uFog2.z, 0.0).r;
  vec3 c = toneMap(mix(rad, airCol(w - uCam.xyz), mix(f, 1.0, smoothstep(0.0, 1.0, edge))));
  float n = fract(sin(dot(floor(pix), vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  return vec4(c + n / 255.0, min(d, 60000.0));
}
vec3 faceCamRel(vec3 n0, vec3 rel) { return dot(n0, rel) <= 0.0 ? n0 : -n0; }
`;

export const GLSL_FACADE = `
const float LIT_ROOM = 0.6;
const vec3 FRAMES[13] = vec3[13](${FRAMES.map(g3).join(', ')});
const vec3 SIGNS[8] = vec3[8](${SIGNS.map(g3).join(', ')});
const float COVER[8] = float[8](${FAM_COVER.map(x => x.toFixed(3)).join(', ')});
float rectMask(vec2 p, vec2 lo, vec2 hi, vec2 fw) { vec2 a = smoothstep(lo - fw, lo + fw, p); vec2 b = 1.0 - smoothstep(hi - fw, hi + fw, p); return a.x * a.y * b.x * b.y; }
float lineMask(float x, float c, float w, float fw) { return 1.0 - smoothstep(w - fw, w + fw, abs(x - c)); }
void winLayout(uint fam, uint gf, float bay, float fl, float sd, out vec4 r, out int typ) {
  float ct = hash21(vec2(bay * 1.37 + sd * 0.71, sd * 3.1 + 7.0));
  r = vec4(0.0); typ = 0;
  if (fl < 0.0 || fam >= 5u) return;
  if (fl < 1.0) {
    if (gf == 1u) { r = vec4(0.04, -0.2, 0.96, 0.70); typ = 5; return; }
    if (gf == 2u) { r = vec4(0.07, -0.2, 0.93, 0.86); typ = 6; return; }
    if (gf == 3u && ct > 0.70) { r = vec4(0.37, -0.2, 0.63, 0.74); typ = 7; return; }
  }
  if (fam == 0u) {
    if (ct < 0.10) return;
    if (ct < 0.24) { r = vec4(0.37, 0.58, 0.63, 0.82); typ = 1; return; }
    if (ct < 0.56) { r = vec4(0.26, 0.32, 0.74, 0.80); typ = 1; return; }
    if (ct < 0.88) { r = vec4(0.13, 0.30, 0.87, 0.80); typ = 1; return; }
    r = vec4(0.41, 0.16, 0.59, 0.94); typ = 8; return;
  }
  if (fam == 1u) {
    if (ct < 0.16) { r = vec4(0.36, 0.56, 0.64, 0.80); typ = 1; return; }
    r = vec4(0.06, 0.08, 0.94, 0.84); typ = 2; return;
  }
  if (fam == 2u) { if (ct < 0.10) return; r = vec4(0.03, 0.30, 0.97, 0.82); typ = 3; return; }
  if (fam == 3u) { r = vec4(-0.1, 0.22, 1.1, 1.1); typ = 4; return; }
  if (ct < 0.45) { r = vec4(0.08, 0.68, 0.92, 0.86); typ = 1; }
}
vec3 facade(vec2 uvw, vec2 fwIn, vec3 wallTex, int matId, uint seedU, uint fam, uint gf, float roofLine, vec3 n, vec3 V) {
  float sd = float(seedU);
  float tint = 0.9 + 0.2 * float((seedU * 37u) % 101u) / 100.0;
  vec3 wallAlb = wallTex * tint;
  vec2 fw = max(fwIn, vec2(1e-4));
  float vs = uvw.y;
  if (roofLine > 0.0 && vs >= roofLine) {
    float cop = smoothstep(0.17 - fw.y, 0.17 + fw.y, vs - roofLine);
    return shade(mix(wallAlb * 0.94, vec3(0.50, 0.49, 0.46), cop * 0.8), n);
  }
  float ao = mix(0.62, 1.0, smoothstep(-0.25, 0.45, vs));
  float fl = floor(vs), fv = vs - fl;
  float bay = floor(uvw.x), fu = uvw.x - bay;
  vec2 p = vec2(fu, fv);
  if (fam < 5u && fl >= 1.0) {
    float slab = 1.0 - smoothstep(0.035 - fw.y, 0.035 + fw.y, fv);
    wallAlb *= 1.0 + (fam == 1u ? 0.22 : 0.10) * slab;
  }
  vec3 farAlb = mix(wallAlb, ${g3(GLASS_ALB)}, COVER[fam]);
  vec3 farRad = shade(farAlb, n) * ao + WIN_GLOW * COVER[fam];
  float fade = smoothstep(0.20, 0.45, max(fw.x, fw.y));
  if (fade >= 0.999) return farRad;
  vec4 r; int typ;
  winLayout(fam, gf, bay, fl, sd, r, typ);
  vec3 rad = shade(wallAlb, n);
  if (typ != 0) {
    vec2 frT = (typ == 5 || typ == 4) ? vec2(0.012, 0.02) : vec2(0.022, 0.03);
    float outer = rectMask(p, r.xy, r.zw, fw);
    float inner = rectMask(p, r.xy + frT, r.zw - frT, fw);
    float mull = 0.0;
    if (typ == 1 && r.z - r.x > 0.5) mull = lineMask(fu, 0.5, 0.012, fw.x);
    if (typ == 2) mull = max(lineMask(fu, 0.36, 0.010, fw.x), lineMask(fu, 0.64, 0.010, fw.x));
    if (typ == 3) mull = lineMask(fu, 0.5, 0.010, fw.x);
    if (typ == 4) mull = max(max(lineMask(fu, 0.5, 0.010, fw.x), min(lineMask(fu, 0.0, 0.014, fw.x) + lineMask(fu, 1.0, 0.014, fw.x), 1.0)), lineMask(fv, 0.62, 0.010, fw.y));
    if (typ == 5) mull = lineMask(fu, 0.5, 0.008, fw.x);
    float glassM = inner * (1.0 - mull);
    float frameM = clamp(outer - glassM, 0.0, 1.0);
    vec3 frameAlb = typ == 5 ? vec3(0.10, 0.10, 0.11) : FRAMES[matId];
    if (typ == 1 || typ == 8) {
      float sill = rectMask(p, vec2(r.x - 0.03, r.y - 0.04), vec2(r.z + 0.03, r.y), fw);
      rad = mix(rad, shade(vec3(0.58, 0.56, 0.52), n), sill);
    }
    if (typ == 5) {
      float band = rectMask(p, vec2(0.02, 0.74), vec2(0.98, 0.95), fw);
      uint sk = uint(hash21(vec2(bay + sd * 0.13, 3.3)) * 8.0) % 8u;
      float letters = step(0.5, hash21(floor(vec2(fu * 26.0, fv * 30.0)) + vec2(bay, sd))) * rectMask(p, vec2(0.16, 0.80), vec2(0.70, 0.89), fw);
      vec3 signAlb = mix(SIGNS[sk], vec3(0.85, 0.84, 0.80), letters * 0.85);
      rad = mix(rad, shade(signAlb, n) + signAlb * (0.10 + 0.9 * switchOn(SHOPS, hash21(vec2(bay + sd * 0.29, 7.7)))), band);
    }
    float ph = hash21(vec2(bay + sd * 0.37, fl * 1.7 + sd * 0.11));
    float k = fract(ph * 5.7);
    float coverC = 0.0;
    if (k > 0.35) coverC = 0.9;
    if (k > 0.62) coverC = fv > r.y + (r.w - r.y) * (0.25 + 0.6 * fract(ph * 17.0)) ? 0.9 : 0.0;
    if (k > 0.82) coverC = 0.45;
    vec3 cloth = mix(vec3(0.62, 0.55, 0.44), vec3(0.78, 0.77, 0.72), fract(ph * 13.0));
    vec3 interior = mix(vec3(0.034, 0.036, 0.040) * (0.7 + 0.6 * fract(ph * 29.0)), cloth * 0.20, coverC);
    if (typ == 5) interior = vec3(0.20, 0.17, 0.13) * (0.6 + 0.8 * fract(ph * 7.0));
    if (typ == 8) interior = vec3(0.10, 0.10, 0.095);
    vec3 ng = normalize(n + (vec3(fract(ph * 31.0), 0.5, fract(ph * 47.0)) - 0.5) * 0.04);
    vec3 R = reflect(-V, ng);
    float F = 0.06 + 0.94 * pow(1.0 - max(dot(ng, V), 0.0), 5.0);
    vec3 glassRad = interior * (1.0 - F) + skyRad(R) * mix(F, 1.0, typ == 4 ? 0.26 : 0.16) + SUN_COL * 0.25 * pow(max(dot(R, SUN_DIR), 0.0), 300.0);
    glassRad *= 1.0 - 0.35 * (1.0 - smoothstep(0.0, 0.18, (r.w - fv) / max(r.w - r.y, 0.01)));
    if (typ == 2) {
      float rail = rectMask(p, vec2(r.x, r.y), vec2(r.z, r.y + 0.30), fw);
      glassRad = mix(glassRad, shade(vec3(0.42, 0.44, 0.45), n) * 0.85, rail * 0.8);
      glassRad = mix(glassRad, shade(vec3(0.62, 0.62, 0.60), n), lineMask(fv, r.y + 0.30, 0.012, fw.y));
    }
    if (typ == 5 && hash21(vec2(bay * 3.1 + sd, 9.7)) < 0.18) glassRad = shade(vec3(0.34, 0.35, 0.36) * (0.86 + 0.14 * step(0.5, fract(fv * 28.0))), n);
    if (typ == 6) glassRad = ambient(n) * mix(vec3(0.05), vec3(0.16), smoothstep(0.72, 0.86, fv));
    if (typ == 7) glassRad = shade(vec3(0.10, 0.075, 0.055), n);
    rad = mix(rad, shade(frameAlb, n), frameM);
    if (typ <= 5 || typ == 8) {
      float on = (typ == 5 ? switchOn(SHOPS, (1.0 - fract(ph * 7.3)) / 0.8) : switchOn(LAMPS, (1.0 - fract(ph * 7.3)) / 0.28)) * (0.25 + 0.55 * fract(ph * 23.0));
      vec3 tone = fract(ph * 41.0) < 0.5 ? vec3(0.82, 0.90, 1.0) : vec3(1.0, 0.72, 0.42);
      vec3 room = mix(tone, tone * mix(cloth, vec3(1.0), 0.4), coverC) * (1.0 - 0.6 * coverC) * (0.75 + 0.25 * smoothstep(r.y, r.w, fv));
      glassRad += room * on * (typ == 5 ? LIT_ROOM * 1.3 : LIT_ROOM) * (1.0 - F);
    }
    rad = mix(rad, glassRad, glassM);
  }
  return mix(rad * ao, farRad, fade);
}
`;

// ---------------------------------------------------------------- water
// A river seen from above is mostly a mirror: dark green-grey body colour straight down, sky towards the horizon,
// the far bank as a dark uneven band just above it. Seven wave trains in a spread of directions, their crests bent
// by a slow domain warp, so no pattern repeats; each train fades out once it is smaller than a pixel and its slope
// spread goes into the roughness of the sun glint instead. A large, slowly drifting wind field makes calm slicks
// and gusty patches, which is what keeps a wide river from reading as one flat sheet.
const WAVES = [[16.0, 0.022, 0.15], [9.1, 0.024, -0.55], [5.3, 0.024, 0.9], [3.1, 0.022, -1.2], [1.7, 0.020, 0.4], [0.95, 0.018, -0.8], [0.52, 0.015, 1.6]];
const WIND = [0.8, 0.6];
const wv = (a, t) => `vec3${t}(${a.map(v => v.toFixed(4)).join(', ')})`;
export const WGSL_WATER = `
const WIND = vec2<f32>(${WIND.join(', ')});
fn waterWaves(p0: vec2<f32>, tm: f32, fwl: f32) -> vec3<f32> {
  let p = p0 + vec2<f32>(vnoise(p0 * 0.043), vnoise(p0 * 0.043 + vec2<f32>(31.0, 7.0))) * 6.0;
  var W = array<vec3<f32>, 7>(${WAVES.map(w => wv(w, '<f32>')).join(', ')});
  var sl = vec2<f32>(0.0); var lost = 0.0;
  for (var k = 0; k < 7; k++) {
    let w = W[k];
    let d = vec2<f32>(WIND.x * cos(w.z) - WIND.y * sin(w.z), WIND.x * sin(w.z) + WIND.y * cos(w.z));
    let kk = 6.2831853 / w.x;
    let ph = dot(d, p) * kk - tm * sqrt(9.81 * kk) + f32(k) * 1.7;
    let keep = 1.0 - smoothstep(w.x * 0.08, w.x * 0.35, fwl);
    sl = sl + d * (w.y * cos(ph) * keep);
    lost = lost + w.y * w.y * 0.5 * (1.0 - keep * keep);
  }
  return vec3<f32>(sl, lost);
}
fn waterRad(alb: vec3<f32>, p: vec2<f32>, rel: vec3<f32>, fwl: f32, tm: f32) -> vec3<f32> {
  let wv = waterWaves(p, tm, fwl);
  let q = vec2<f32>(dot(p, WIND), dot(p, vec2<f32>(-WIND.y, WIND.x)));
  let gust = vnoise(vec2<f32>(q.x * 0.0022 + tm * 0.004, q.y * 0.009)) * 0.65 + vnoise(p * 0.011) * 0.35;
  let wind = mix(0.3, 1.4, smoothstep(0.25, 0.75, gust));
  let slope = wv.xy * wind;
  let rough = sqrt(wv.z) * wind + 0.06 * RAINFALL;   // rain pocks the surface: the mirror and the glint blur
  let n = normalize(vec3<f32>(-slope.x, 1.0, -slope.y));
  let V = normalize(-rel);
  var R = reflect(-V, n); R.y = abs(R.y);
  let cv = max(dot(n, V), 0.0);
  let F = 0.02 + 0.98 * pow(1.0 - cv, 5.0);
  let az = atan2(R.z, R.x);
  let bank = 0.016 + 0.028 * vnoise(vec2<f32>(az * 9.0, 2.0)) + 0.016 * vnoise(vec2<f32>(az * 37.0, 5.0));
  var env = mix(SKY_HOR, SKY_ZEN, pow(R.y, 0.7)) + SUN_COL * 0.05 * pow(max(dot(R, SUN_DIR), 0.0), 12.0);
  env = mix(mix(SKY_GRD, SKY_HOR, 0.35) * 0.5, env, smoothstep(bank * 0.5, bank + 0.01 + rough * 0.5, R.y));
  let body = alb * ((HEMI_SKY + ENV_SKY) * 0.6 + SUN_COL * 0.10);
  let H = normalize(V + SUN_DIR);
  let a2 = 0.02 + rough * rough * 2.5;
  let nh = max(dot(n, H), 0.0);
  let dd = nh * nh * (a2 - 1.0) + 1.0;
  let Fs = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  let spec = SUN_COL * (a2 / (3.14159 * dd * dd)) * Fs * 0.10 / max(cv, 0.25);
  return body * (1.0 - F) + env * F + spec;
}`;
export const GLSL_WATER = `
const vec2 WIND = vec2(${WIND.join(', ')});
const vec3 WAVES[7] = vec3[7](${WAVES.map(w => wv(w, '')).join(', ')});
vec3 waterWaves(vec2 p0, float tm, float fwl) {
  vec2 p = p0 + vec2(vnoise(p0 * 0.043), vnoise(p0 * 0.043 + vec2(31.0, 7.0))) * 6.0;
  vec2 sl = vec2(0.0); float lost = 0.0;
  for (int k = 0; k < 7; k++) {
    vec3 w = WAVES[k];
    vec2 d = vec2(WIND.x * cos(w.z) - WIND.y * sin(w.z), WIND.x * sin(w.z) + WIND.y * cos(w.z));
    float kk = 6.2831853 / w.x;
    float ph = dot(d, p) * kk - tm * sqrt(9.81 * kk) + float(k) * 1.7;
    float keep = 1.0 - smoothstep(w.x * 0.08, w.x * 0.35, fwl);
    sl += d * (w.y * cos(ph) * keep);
    lost += w.y * w.y * 0.5 * (1.0 - keep * keep);
  }
  return vec3(sl, lost);
}
vec3 waterRad(vec3 alb, vec2 p, vec3 rel, float fwl, float tm) {
  vec3 wv = waterWaves(p, tm, fwl);
  vec2 q = vec2(dot(p, WIND), dot(p, vec2(-WIND.y, WIND.x)));
  float gust = vnoise(vec2(q.x * 0.0022 + tm * 0.004, q.y * 0.009)) * 0.65 + vnoise(p * 0.011) * 0.35;
  float wind = mix(0.3, 1.4, smoothstep(0.25, 0.75, gust));
  vec2 slope = wv.xy * wind;
  float rough = sqrt(wv.z) * wind + 0.06 * RAINFALL;
  vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));
  vec3 V = normalize(-rel);
  vec3 R = reflect(-V, n); R.y = abs(R.y);
  float cv = max(dot(n, V), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - cv, 5.0);
  float az = atan(R.z, R.x);
  float bank = 0.016 + 0.028 * vnoise(vec2(az * 9.0, 2.0)) + 0.016 * vnoise(vec2(az * 37.0, 5.0));
  vec3 env = mix(SKY_HOR, SKY_ZEN, pow(R.y, 0.7)) + SUN_COL * 0.05 * pow(max(dot(R, SUN_DIR), 0.0), 12.0);
  env = mix(mix(SKY_GRD, SKY_HOR, 0.35) * 0.5, env, smoothstep(bank * 0.5, bank + 0.01 + rough * 0.5, R.y));
  vec3 body = alb * ((HEMI_SKY + ENV_SKY) * 0.6 + SUN_COL * 0.10);
  vec3 H = normalize(V + SUN_DIR);
  float a2 = 0.02 + rough * rough * 2.5;
  float nh = max(dot(n, H), 0.0);
  float dd = nh * nh * (a2 - 1.0) + 1.0;
  float Fs = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  vec3 spec = SUN_COL * (a2 / (3.14159 * dd * dd)) * Fs * 0.10 / max(cv, 0.25);
  return body * (1.0 - F) + env * F + spec;
}`;
