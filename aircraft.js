// Aircraft in the sky over Seoul: a string of airliners coming down the Han River towards Gimpo with their landing
// lights on, jets crossing high above, helicopters circling low over the river and the city. Where each one is
// follows from the time alone (seconds, the page clock), so every frame, and every render of a film, agrees.
//
// The renderer draws two things from aircraftFrame(): bodies, a small low-poly mesh per aircraft lit like the rest
// of the city; and lights, camera-facing glows that never shrink below a few pixels, so a plane 20 km off is still
// a point of light at night: red and green at the wingtips, a white tail light, the red beacon and white strobes
// flashing, and the landing lights of an approach, bright only when the plane points at the eye.
//
// World frame as everywhere: x east, z south, y up, metres. Mesh frame: +z forward, +y up, +x the left wing.

// Namsan tower (state.js INIT), the centre the routes are laid out around
const TX = -11281, TZ = 845;

// ---------------------------------------------------------------- meshes
const STRIDE = 9;   // position, normal, colour
function box(out, x0, x1, y0, y1, z0, z1, col) {
  const F = [
    [[x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], [-1, 0, 0]],
    [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]],
    [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]],
    [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]],
  ];
  for (const [a, b, c, d, n] of F) for (const p of [a, b, c, a, c, d]) out.push(...p, ...n, ...col);
}
function buildMeshes() {
  const v = [], ranges = {};
  const mark = (name, f) => { const s = v.length / STRIDE; f(); ranges[name] = [s, v.length / STRIDE - s]; };
  const WHITE = [0.74, 0.75, 0.77], GREY = [0.50, 0.52, 0.55], NAVY = [0.06, 0.14, 0.40], DARK = [0.05, 0.05, 0.06];
  mark('jet', () => {
    box(v, -2, 2, -2, 2, -19, 17, WHITE);            // fuselage
    box(v, -1.4, 1.4, -1.5, 1.3, 17, 19.5, WHITE);    // nose
    box(v, -17, 17, -0.9, -0.4, -5, 2, GREY);         // wings
    box(v, -6.5, 6.5, 1.2, 1.5, -19, -15, GREY);      // tailplane
    box(v, -0.3, 0.3, 2, 9.5, -19.5, -13, NAVY);      // fin
    for (const s of [-1, 1]) box(v, s * 5.5 - 1.2, s * 5.5 + 1.2, -3.2, -0.9, -1, 4, GREY);   // engines
  });
  mark('heli', () => {
    const BODY = [0.10, 0.14, 0.30], RED = [0.55, 0.06, 0.05];
    box(v, -1.3, 1.3, -1.2, 1.3, -2, 3.4, BODY);
    box(v, -1.0, 1.0, -0.9, 1.0, 3.4, 4.6, BODY);
    box(v, -1.32, 1.32, -0.3, 0.1, -2, 3.4, RED);
    box(v, -0.3, 0.3, 0, 0.6, -9, -2, BODY);          // tail boom
    box(v, -0.1, 0.1, 0, 2.3, -9.6, -8.4, BODY);      // tail fin
    box(v, -0.15, 0.15, 1.3, 1.7, -0.2, 0.2, DARK);   // mast
    box(v, -6, 6, 1.7, 1.8, -0.25, 0.25, DARK);       // rotor blades
    box(v, -0.25, 0.25, 1.7, 1.8, -6, 6, DARK);
    for (const s of [-1, 1]) box(v, s * 1.1 - 0.08, s * 1.1 + 0.08, -1.9, -1.75, -1.8, 3.2, DARK);   // skids
  });
  return { data: new Float32Array(v), ranges, stride: STRIDE * 4 };
}
export const AIR_MESH = buildMeshes();

// ---------------------------------------------------------------- where they are
const hash = n => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
const lerp = (a, b, t) => a + (b - a) * t;

// Arrivals to Gimpo: down the Han from the east, descending, one every ~70 s (now and then a gap).
const ARR = { from: [TX + 15000, 1400, TZ + 3800], to: [TX - 22000, 300, TZ - 2000], speed: 76, every: 70 };
// Jets crossing high over the city in every direction.
const HIGH = { every: 38, speed: 225, len: 80000 };
// Helicopters on slow loops: centre (from the tower), radii, turn of the long axis, height, speed.
const HELIS = [
  { c: [1500, 3200], r: [3000, 1000], rot: -0.61, y: 310, speed: 48 },
  { c: [-1400, -2900], r: [1800, 1300], rot: 0.3, y: 450, speed: 42 },
  { c: [6200, 1600], r: [2600, 1500], rot: 0.9, y: 380, speed: 52 },
];

/** Every aircraft at time t (seconds): { kind: 'jet'|'heli', id, p, fwd (unit, may descend), scale, landing }. */
export function aircraftAt(t) {
  const out = [];
  {
    const d = ARR.to.map((x, i) => x - ARR.from[i]), len = Math.hypot(...d), dur = len / ARR.speed;
    const u = d.map(x => x / len), side = [-u[2], 0, u[0]];
    for (let k = Math.floor((t - dur) / ARR.every) + 1; k <= Math.floor(t / ARR.every); k++) {
      if (hash(k * 1.3) < 0.15) continue;
      const s = (t - k * ARR.every) / dur, off = (hash(k * 2.7) - 0.5) * 500, dy = (hash(k * 3.1) - 0.5) * 160;
      const p = ARR.from.map((x, i) => x + d[i] * s + side[i] * off);
      p[1] += dy;
      out.push({ kind: 'jet', id: 1000 + k, p, fwd: u, scale: hash(k * 5.3) < 0.25 ? 1.45 : 1, landing: true });
    }
  }
  {
    const dur = HIGH.len / HIGH.speed;
    for (let k = Math.floor((t - dur) / HIGH.every) + 1; k <= Math.floor(t / HIGH.every); k++) {
      const a = hash(k * 7.7) * 2 * Math.PI, u = [Math.sin(a), 0, Math.cos(a)];
      const c = [TX + (hash(k * 9.1) - 0.5) * 18000, 3200 + hash(k * 4.4) * 3500, TZ + (hash(k * 6.6) - 0.5) * 18000];
      const s = (t - k * HIGH.every) / dur - 0.5;
      out.push({ kind: 'jet', id: 5000 + k, p: c.map((x, i) => x + u[i] * s * HIGH.len), fwd: u, scale: hash(k * 8.8) < 0.5 ? 1.6 : 1.1, landing: false });
    }
  }
  HELIS.forEach((h, i) => {
    const per = Math.PI * (h.r[0] + h.r[1]) / h.speed, w = 2 * Math.PI * (t / per + i * 0.37);
    const cr = Math.cos(h.rot), sr = Math.sin(h.rot);
    const lx = h.r[0] * Math.cos(w), lz = h.r[1] * Math.sin(w), tx = -h.r[0] * Math.sin(w), tz = h.r[1] * Math.cos(w);
    const p = [TX + h.c[0] + lx * cr - lz * sr, h.y + 25 * Math.sin(w * 3), TZ + h.c[1] + lx * sr + lz * cr];
    const fx = tx * cr - tz * sr, fz = tx * sr + tz * cr, fl = Math.hypot(fx, fz);
    out.push({ kind: 'heli', id: 9000 + i, p, fwd: [fx / fl, 0, fz / fl], scale: 1, landing: true });
  });
  return out;
}

// ---------------------------------------------------------------- what the renderer gets
const MAX_BODIES = 64, MAX_LIGHTS = 1024;
const bodies = new Float32Array(MAX_BODIES * 8), lights = new Float32Array(MAX_LIGHTS * 8);

/** Bodies (x, y, z, yaw, kind 0 jet / 1 heli, scale, 0, 0; jets first) and lights (x, y, z, radius m, r, g, b,
 * least radius px) for the frame at time t seen from `eye`; `light` is the clock's light (night = street lamps on).
 * `onScreen` counts the aircraft inside the view volume `vp`, so the viewer knows whether to keep redrawing. */
export function aircraftFrame(t, eye, light, vp) {
  const all = aircraftAt(t).filter(a => Math.hypot(a.p[0] - eye[0], a.p[2] - eye[2]) < 45000);
  all.sort((a, b) => (a.kind === 'jet' ? 0 : 1) - (b.kind === 'jet' ? 0 : 1));
  // after dark the lights carry the aircraft; by day only the strobes still catch the eye, the airframe does the rest
  const night = Math.min(1, Math.max(0, light?.street ?? 0)), vis = 0.01 + 0.99 * night, flash = 0.08 + 0.92 * night;
  let nb = 0, nl = 0, jets = 0, onScreen = 0;
  const put = (p, r, col, px, k = 1, day = vis) => {
    if (nl >= MAX_LIGHTS || k * day <= 0.002) return;
    lights.set([p[0], p[1], p[2], r, col[0] * k * day, col[1] * k * day, col[2] * k * day, px], nl++ * 8);
  };
  for (const a of all) {
    if (nb >= MAX_BODIES) break;
    if (a.kind === 'jet') jets++;
    const f = a.fwd, fl = Math.hypot(f[0], f[2]) || 1, fx = f[0] / fl, fz = f[2] / fl, s = a.scale;
    bodies.set([a.p[0], a.p[1], a.p[2], Math.atan2(fx, fz), a.kind === 'jet' ? 0 : 1, s, 0, 0], nb++ * 8);
    if (vp) {
      const [x, y, z] = a.p;   // vp: the world view-projection
      const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15], cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12], cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
      if (cw > 0 && Math.abs(cx) < cw * 1.1 && Math.abs(cy) < cw * 1.1) onScreen++;
    }
    // local (x left, y up, z forward) to world
    const at = (lx, ly, lz) => [a.p[0] + (fz * lx + fx * lz) * s, a.p[1] + ly * s, a.p[2] + (-fx * lx + fz * lz) * s];
    const ph = hash(a.id * 0.91) * 10, beacon = ((t + ph) % 1.1) / 1.1 < 0.1 ? 1 : 0;
    const sp = ((t + ph * 1.7) % 1.3) / 1.3, strobe = sp < 0.035 || (sp > 0.11 && sp < 0.145) ? 1 : 0;
    const RED = [1, 0.03, 0.02], GREEN = [0.05, 1, 0.35], WHITE = [1, 1, 1], WARM = [1, 0.93, 0.8];
    if (a.kind === 'jet') {
      put(at(17, -0.6, -1), 1.5, RED, 1.6, 14);
      put(at(-17, -0.6, -1), 1.5, GREEN, 1.6, 14);
      put(at(0, 1.5, -20), 1.2, WHITE, 1.3, 5);
      put(at(0, 2.4, -2), 2.0, RED, 2.2, 30 * beacon);
      put(at(0, -2.4, -2), 2.0, RED, 2.2, 30 * beacon);
      put(at(17.2, -0.6, -1.5), 2.4, WHITE, 2.6, 60 * strobe, flash);
      put(at(-17.2, -0.6, -1.5), 2.4, WHITE, 2.6, 60 * strobe, flash);
      if (a.landing) {
        // landing lights in the wing roots, aimed a little down the approach: a blaze head-on, a glint from the side
        const L = Math.hypot(eye[0] - a.p[0], eye[1] - a.p[1], eye[2] - a.p[2]) || 1;
        const tc = [(eye[0] - a.p[0]) / L, (eye[1] - a.p[1]) / L, (eye[2] - a.p[2]) / L];
        const dl = Math.hypot(fx, -0.12, fz), aim = Math.max(0, (fx * tc[0] - 0.12 * tc[1] + fz * tc[2]) / dl);
        const k = 3 + 160 * Math.pow(aim, 10);
        put(at(3.5, -1.2, 4), 4, WARM, 2.0, k);
        put(at(-3.5, -1.2, 4), 4, WARM, 2.0, k);
      }
    } else {
      put(at(1.35, 0.2, 1.5), 0.6, RED, 1.3, 6);
      put(at(-1.35, 0.2, 1.5), 0.6, GREEN, 1.3, 6);
      put(at(0, 0.6, -9.2), 0.6, WHITE, 1.2, 4);
      put(at(0, 2.0, 0), 1.2, RED, 2.0, 26 * beacon);
      put(at(0, -1.5, -1), 1.2, RED, 2.0, 26 * (((t + ph) % 1.1) / 1.1 > 0.5 && ((t + ph) % 1.1) / 1.1 < 0.6 ? 1 : 0));
      put(at(0, -1.3, 4.2), 2.2, WARM, 2.0, 5);
    }
  }
  return { bodies: bodies.subarray(0, nb * 8), jets, heli: nb - jets, lights: lights.subarray(0, nl * 8), lightCount: nl, onScreen };
}
