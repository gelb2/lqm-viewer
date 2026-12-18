// Pure immutable world state: reducers, per-frame advance, scheduling.
// No DOM, no GPU, no network — everything here is deterministic and testable.
import { v3, perspective, lookAt, matMul, offsetToSpherical, sphericalToOffset } from './math.js';
import { constrainTarget } from './coverage.js';
import { TILE } from './pack.js';

export const FOV = 50 * Math.PI / 180;
export const B = [720, 330, 160];
export const INIT = { x: -11279.2, y: 255, z: 839.3 };   // 남산서울타워
export const HOME_T = [INIT.x, INIT.y + 5, INIT.z];
export const HOME_O = [200, 235, 400];
const ORB_UP = [0, 1, 0];
const MIN_DIST = 12, MAX_DIST = 22000, MAX_TILES = 150, MAX_DIST_CULL = 14000, MAX_JOBS = 6;
const DETAIL_RADIUS = 2650;
const SCHED_PERIOD = 140, FADE_MS = 230;
// page-like residency: load a wider frustum than the view, and keep tiles after they leave it
const PREFETCH_MARGIN = 1.28, GRACE_MS = 2500, MAX_RESIDENT = 190;

export function makeInitialState({ dir, leaves }) {
  return {
    epoch: 0,
    dir, leaves,
    camera: { target: constrainTarget(HOME_T, leaves), offset: [...HOME_O], near: 10, far: 40000, mode2D: false, saved3D: { theta: -0.43, phi: 1.06 }, fly: null },
    layers: { terrain: true, ground: true, trees: true, points: true, near: true, far: true },
    viewport: { w: 1280, h: 720 },
    tiles: {},       // key -> TileState
    jobs: {},        // jobId -> { id, type: 'base'|'scale', key, scale?, prefetch }
    nextId: 1,
    landmarks: [],   // [{ key, e, resId, uboId }]
    selection: { tile: null, coord: '–' },
  };
}

// ---------------- derived helpers ----------------
export function camPos(camera) { return v3.add(camera.target, camera.offset); }
export function camDist(camera) { return v3.len(camera.offset); }
function distTo(eye, e) { return v3.len(v3.sub(eye, [e.centerX, 25, e.centerZ])); }
function tilePx(entry, eye, viewport) {
  const f = viewport.h / (2 * Math.tan(FOV / 2));
  return entry.tileMeters * f / Math.max(distTo(eye, entry), 1);
}
function viewProj(camera, viewport) {
  const eye = camPos(camera);
  return matMul(perspective(FOV, viewport.w / Math.max(1, viewport.h), camera.near, camera.far), lookAt(eye, camera.target, ORB_UP));
}
export function inFrustum(e, vp, eye, margin = 1) {
  if (eye[0] > e.originX - 120 && eye[0] < e.originX + e.tileMeters + 120 && eye[2] > e.originZ - 120 && eye[2] < e.originZ + e.tileMeters + 120) return true;
  // A frustum can cross the middle of a tile without containing a corner.
  // Reject only if all corners are outside the same clip plane. Include
  // buildings extending beyond their owner tile into the packing margin.
  const pad = Math.max(0, (e.qRange - e.tileMeters) / 2 || 0);
  const y0 = -150, y1 = 450;
  let outside = 63;
  for (let i = 0; i < 8; i++) {
    const x = e.originX + ((i & 1) ? e.tileMeters + pad : -pad), z = e.originZ + ((i & 2) ? e.tileMeters + pad : -pad), y = (i & 4) ? y1 : y0;
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12], cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
    const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14], cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    const w = cw * margin;
    outside &= (cx < -w ? 1 : 0) | (cx > w ? 2 : 0) |
               (cy < -w ? 4 : 0) | (cy > w ? 8 : 0) |
               (cz < 0 ? 16 : 0) | (cz > cw ? 32 : 0);
    if (!outside) return true;
  }
  return false;
}
// At city scale the resident meshes already contain S3 and the ground layers.
export function overviewOnly(entry, eye, viewport, layers) {
  if (!entry.detailParts) return false;
  const distance = distTo(eye, entry);
  return distance > DETAIL_RADIUS && (distance >= 5400 || tilePx(entry, eye, viewport) < B[2]);
}

function makeTile(e, now) {
  return { entry: e, baseLoaded: false, parts: e.detailParts ?? null, terrainId: null, groundId: null, treesId: null, pointsId: null, baseUboId: null, visuals: {}, scaleJobs: {}, baseJob: null, activeScale: null, targetScale: null, failed: null, lastUsed: now };
}
function desiredScale(tile, px, layers) {
  let sc;
  if (tile.activeScale === null) sc = px >= B[0] ? 0 : px >= B[1] ? 1 : px >= B[2] ? 2 : 3;
  else { sc = tile.activeScale; while (sc > 0 && px >= B[sc - 1] * 1.15) sc--; while (sc < 3 && px < B[sc] * 0.85) sc++; }
  if (tile.entry.detailParts) sc = Math.min(sc, 2);
  if (!layers.near) sc = Math.max(sc, 1);
  if (!layers.far) sc = Math.min(sc, 0);
  return sc;
}
function withClip(cam) {
  const d = v3.len(cam.offset), nearT = Math.max(2, Math.min(120, d * 0.015));
  if (Math.abs(cam.near - nearT) <= cam.near * 0.05 && cam.far >= d * 2) return cam;
  return { ...cam, near: nearT, far: Math.max(8000, d * 7) };
}
function flyCam(cam, target, offset, dur, now, mode2D = cam.mode2D) {
  return { ...cam, target, offset, mode2D, fly: { sT: [...cam.target], sO: [...cam.offset], tT: [...target], tO: [...offset], t0: now, dur } };
}
// Ray through a normalised screen point (NDC, y up).
function screenRay(state, nx, ny) {
  const cam = state.camera, eye = camPos(cam), fwd = v3.norm(v3.sub(cam.target, eye));
  const right = v3.norm(v3.cross(fwd, ORB_UP)), upv = v3.cross(right, fwd);
  const w = Math.max(1, state.viewport.w), h = Math.max(1, state.viewport.h), th = Math.tan(FOV / 2), asp = w / h;
  const dir = v3.norm(v3.add(fwd, v3.add(v3.scale(right, nx * th * asp), v3.scale(upv, ny * th))));
  return { eye, dir, fwd };
}
/** The point `distance` from the eye on that ray; without a distance, as deep in the picture as the camera's target. */
export function screenPoint(state, nx, ny, distance = null) {
  const { eye, dir, fwd } = screenRay(state, nx, ny);
  return v3.add(eye, v3.scale(dir, distance ?? camDist(state.camera) / v3.dot(dir, fwd)));
}
/** Its hit on the horizontal plane at `planeY`. */
export function screenGround(state, nx, ny, planeY = state.camera.target[1]) {
  const { eye, dir } = screenRay(state, nx, ny);
  if (Math.abs(dir[1]) < 1e-6) return null;
  const t = (planeY - eye[1]) / dir[1];
  return t > 0 ? v3.add(eye, v3.scale(dir, t)) : null;
}
// Screen-space pan for a ground-plane target. Vertical drags have to divide by sin(pitch): at low camera angles
// horizontal ground motion is compressed on screen, so the same pixel drag must move farther to track the finger.
function panOffset(cam, dx, dy, viewport) {
  const eye = camPos(cam), fwd = v3.norm(v3.sub(cam.target, eye));
  const flat = v3.norm([fwd[0], 0, fwd[2]]), right = v3.norm(v3.cross(flat, ORB_UP));
  const r = camDist(cam), wpp = 2 * r * Math.tan(FOV / 2) / Math.max(1, viewport.h);
  const sinPitch = Math.max(0.05, cam.offset[1] / Math.max(1e-6, r));
  return v3.add(v3.scale(right, -dx * wpp), v3.scale(flat, dy * wpp / sinPitch));
}

// ---------------- tile transitions ----------------
// All visible scales share one clock. Retarget from the last rendered
// weights, including partially faded levels on a rapid zoom reversal.
// A null scale hands the whole tile back to its resident overview.
function activateVisual(tile, scale, now) {
  if (tile.activeScale === scale) return tile;
  const visuals = { ...tile.visuals };
  for (const [key, vis] of Object.entries(visuals)) {
    const selected = Number(key) === scale;
    if (!selected && !vis.alpha && !vis.fade) continue; // prefetched
    visuals[key] = { ...vis, fade: {
      from: vis.alpha, to: selected ? 1 : 0, start: now, dur: tile.entry.detailParts ? 720 : FADE_MS, remove: !selected,
    } };
  }
  return { ...tile, visuals, activeScale: scale };
}

function planSchedule(state, now) {
  const { camera, viewport, layers } = state;
  const eye = camPos(camera), vp = viewProj(camera, viewport);
  // wanted set = visible frustum + margin ring (so tiles load/fade before they enter the screen)
  const vis = [];
  for (const e of state.leaves) {
    if (overviewOnly(e, eye, viewport, layers)) continue;
    const d = distTo(eye, e); if (d > MAX_DIST_CULL) continue;
    const core = inFrustum(e, vp, eye, 1);
    if (!core && !inFrustum(e, vp, eye, PREFETCH_MARGIN)) continue;
    vis.push({ e, d, core });
  }
  vis.sort((a, b) => (Number(b.core) - Number(a.core)) || (a.d - b.d));
  const capped = vis.slice(0, MAX_TILES);
  const used = new Set(capped.map(v => v.e.key));

  let tiles = state.tiles, tilesChanged = false;
  const touch = () => { if (!tilesChanged) { tiles = { ...tiles }; tilesChanged = true; } };
  // ensure wanted tiles exist and mark them used now
  for (const { e } of capped) {
    const t = tiles[e.key];
    if (!t) { touch(); tiles[e.key] = makeTile(e, now); }
    else if (t.lastUsed !== now) { touch(); tiles[e.key] = { ...t, lastUsed: now }; }
  }
  // delayed unload (grace), then bounded by MAX_RESIDENT with LRU eviction
  const unused = [];
  for (const k of Object.keys(tiles)) {
    if (used.has(k)) continue;
    if (tiles[k].activeScale !== null && overviewOnly(tiles[k].entry, eye, viewport, layers)) {
      touch();
      tiles[k] = activateVisual(tiles[k], null, now);
    }
    const t = tiles[k];
    if (now - (t.lastUsed ?? -1e9) >= GRACE_MS) { touch(); delete tiles[k]; }
    else unused.push(t);
  }
  let resident = Object.keys(tiles).length;
  if (resident > MAX_RESIDENT && unused.length) {
    unused.sort((a, b) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0));
    for (const t of unused) {
      if (resident <= MAX_RESIDENT) break;
      touch(); if (tiles[t.entry.key]) { delete tiles[t.entry.key]; resident--; }
    }
  }

  // cancel jobs whose tile was evicted (late completions are ignored by jobId validation and swept)
  const jobs = { ...state.jobs };
  const busyBase = new Set(), busyScale = new Set();
  for (const id in jobs) {
    const j = jobs[id];
    if (!tiles[j.key]) { delete jobs[id]; continue; }
    if (j.type === 'base') busyBase.add(j.key); else busyScale.add(j.key + ':' + j.scale);
  }

  const pendingBase = new Map();
  const wanted = [], seen = new Set();
  const wantReq = (type, key, scale, prio) => {
    if (type === "scale" && tiles[key]?.failedScales?.[scale]) return;
    const k = type + ':' + key + ':' + (scale ?? '');
    if (seen.has(k)) return; seen.add(k);
    wanted.push({ type, key, scale, prio });
  };
  for (const { e, d, core } of capped) {
    const t = tiles[e.key]; if (!t) continue;
    // margin-only tiles load after everything visible (still ahead of speculative prefetches)
    const mp = core ? 0 : 1.5e6;
    const close = !e.detailParts || d <= DETAIL_RADIUS;
    if (close && !t.baseJob && !t.failed && !busyBase.has(e.key)) {
      // Use the closest point on the tile so props at a shared edge appear together.
      const dx = Math.max(0, Math.abs(eye[0] - e.centerX) - e.tileMeters / 2);
      const dz = Math.max(0, Math.abs(eye[2] - e.centerZ) - e.tileMeters / 2);
      const distance = Math.hypot(dx, dz, Math.max(0, eye[1] - 450));
      const missing = e.detailParts?.filter(part => {
        if (part.kind === 0) return layers.terrain && !t.terrainId;
        if (part.kind === 5) return layers.ground && !t.groundId;
        if (part.kind === 2) return layers.trees && !t.treesId && distance < 1900;
        if (part.kind === 3) return layers.points && !t.pointsId && distance < 700;
        return false;
      });
      if (!t.baseLoaded || missing?.length) {
        pendingBase.set(e.key, missing);
        wantReq('base', e.key, undefined, d + mp);
      }
    }
    if (close && !t.baseLoaded) continue;
    if (e.detailParts && !layers.far && (!layers.near || tilePx(e, eye, viewport) < B[0])) continue;
    const px = tilePx(e, eye, viewport);
    const want = desiredScale(t, px, layers);
    if (t.targetScale !== want) {
      touch(); tiles[e.key] = { ...tiles[e.key], targetScale: want };
    }
    const tt = tiles[e.key], curVis = tt.visuals[want];
    if (tt.activeScale !== want) {
      if (curVis) {
        touch(); tiles[e.key] = activateVisual(tt, want, now);
      } else if (!tt.scaleJobs[want] && !busyScale.has(e.key + ':' + want)) {
        wantReq('scale', e.key, want, (tt.activeScale === null || Math.abs(want - tt.activeScale) >= 2 ? 0 : 1e6) + d + mp);
      }
      // prefetch neighbours while waiting / approaching thresholds
      if (want < (e.detailParts ? 2 : 3) && px < B[want] * 1.35 && !tt.visuals[want + 1] && !tt.scaleJobs[want + 1] && !busyScale.has(e.key + ':' + (want + 1))) wantReq('scale', e.key, want + 1, 3e6 + d);
      if (want > 0 && px > B[want - 1] * 0.88 && !tt.visuals[want - 1] && !tt.scaleJobs[want - 1] && !busyScale.has(e.key + ':' + (want - 1))) wantReq('scale', e.key, want - 1, 3.5e6 + d);
      if (!e.detailParts && layers.far && want !== 3 && !tt.visuals[3] && !tt.scaleJobs[3] && tt.activeScale !== 3 && !busyScale.has(e.key + ':3')) wantReq('scale', e.key, 3, 4e6 + d);
    }
  }

  wanted.sort((a, b) => a.prio - b.prio);
  const commands = [];
  let nextId = state.nextId, started = 0;
  const slots = Math.max(0, MAX_JOBS - Object.keys(jobs).length);
  for (const w of wanted) {
    if (started >= slots) break;
    const jid = 'j' + nextId++;
    const job = { id: jid, type: w.type, key: w.key, scale: w.scale, prefetch: w.prio >= 3e6 };
    jobs[jid] = job;
    const nt = tiles[w.key]; if (!nt) continue;
    if (!tilesChanged) { tiles = { ...tiles }; tilesChanged = true; }
    if (w.type === 'base') tiles[w.key] = { ...nt, baseJob: jid };
    else tiles[w.key] = { ...nt, scaleJobs: { ...nt.scaleJobs, [w.scale]: jid } };
    const parts = w.type === 'scale' ? nt.parts.filter(p => p.kind === 1 && ((w.scale === 0 && p.pal === 0) || (w.scale > 0 && p.pal === 1 && p.scale === w.scale))) : pendingBase.get(w.key);
    commands.push({ type: 'runJob', job, layers: { ...layers }, parts });
    started++;
  }
  return { state: { ...state, tiles, jobs, nextId }, commands };
}

// ---------------- reducer ----------------
export function reduce(state, ev) {
  switch (ev.type) {
    case 'schedule': {
      if (ev.now - (state._lastSched ?? -1e9) < SCHED_PERIOD && !ev.force) return { state, commands: [] };
      const r = planSchedule({ ...state, _lastSched: ev.now }, ev.now);
      return r;
    }
    case 'viewport': {
      if (state.viewport.w === ev.w && state.viewport.h === ev.h) return { state, commands: [] };
      return { state: { ...state, viewport: { w: ev.w, h: ev.h } }, commands: [] };
    }
    case 'camera.fly': {
      const cam = flyCam(state.camera, constrainTarget(ev.target ?? state.camera.target, state.leaves), ev.offset ?? state.camera.offset, ev.dur ?? 520, ev.now, ev.mode2D ?? state.camera.mode2D);
      return { state: { ...state, camera: withClip(cam) }, commands: [] };
    }
    case 'camera.stop': {
      if (!state.camera.fly) return { state, commands: [] };
      return { state: { ...state, camera: { ...state.camera, fly: null } }, commands: [] };
    }
    case 'camera.home': {
      const cam = flyCam({ ...state.camera, mode2D: false }, constrainTarget(HOME_T, state.leaves), HOME_O, 520, ev.now, false);
      return { state: { ...state, camera: withClip(cam) }, commands: [] };
    }
    case 'camera.seat': {
      // The target moves along the line of sight to the depth of P, a point on a surface: the view stays as it is,
      // but what is scaled and turned from now on is the distance to that surface.
      const cam0 = state.camera, eye = camPos(cam0), back = v3.norm(cam0.offset);
      const r = Math.max(MIN_DIST, Math.min(MAX_DIST, -v3.dot(v3.sub(ev.P, eye), back)));
      const offset = v3.scale(back, r), target = v3.sub(eye, offset);
      if (cam0.fly || constrainTarget(target, state.leaves) !== target) return { state, commands: [] };
      return { state: { ...state, camera: withClip({ ...cam0, target, offset }) }, commands: [] };
    }
    case 'camera.zoomBy': {
      const goal = state.camera.fly?.tO ?? state.camera.offset;   // pressed again on the way: on from where it was going
      const r = Math.max(MIN_DIST, Math.min(MAX_DIST, v3.len(goal) * ev.f));
      const cam = flyCam(state.camera, state.camera.fly?.tT ?? state.camera.target, v3.scale(v3.norm(goal), r), 220, ev.now);
      return { state: { ...state, camera: withClip(cam) }, commands: [] };
    }
    case 'camera.north': {
      const o = state.camera.offset, rxz = Math.hypot(o[0], o[2]);
      const off = rxz < 1e-3 ? [0, o[1], 0.001] : [0, o[1], rxz];
      return { state: { ...state, camera: withClip(flyCam(state.camera, state.camera.target, off, 420, ev.now)) }, commands: [] };
    }
    case 'camera.toggle2d': {
      const cam0 = state.camera, r = camDist(cam0), sph = offsetToSpherical(cam0.offset);
      let cam;
      if (!cam0.mode2D) {
        const rr = Math.min(r, 6500), saved3D = { theta: sph.theta, phi: sph.phi };
        cam = flyCam({ ...cam0, saved3D }, cam0.target, [0, rr, rr * 0.0008], 520, ev.now, true);
      } else {
        const sd = cam0.saved3D;
        cam = flyCam(cam0, cam0.target, sphericalToOffset(r, sd.theta, sd.phi), 520, ev.now, false);
      }
      return { state: { ...state, camera: withClip(cam) }, commands: [] };
    }
    case 'camera.tiltToggle': {
      // One-tap 3D / top-down toggle for touch users (the button follows the actual tilt after manual gestures).
      const cam0 = state.camera, r = camDist(cam0), sph = offsetToSpherical(cam0.offset);
      let cam;
      if (sph.phi > 0.35) {
        const rr = Math.min(r, 6500), saved3D = { theta: sph.theta, phi: sph.phi };
        cam = flyCam({ ...cam0, saved3D }, cam0.target, [0, rr, rr * 0.0008], 520, ev.now, true);
      } else {
        const sd = cam0.saved3D && cam0.saved3D.phi > 0.35 ? cam0.saved3D : { theta: sph.theta, phi: 1.06 };
        cam = flyCam(cam0, cam0.target, sphericalToOffset(r, sd.theta, sd.phi), 520, ev.now, false);
      }
      return { state: { ...state, camera: withClip(cam) }, commands: [] };
    }
    case 'camera.zoomAt': {
      // cursor anchored zoom: P is ground point under cursor (or null)
      const cam0 = state.camera, r0 = camDist(cam0), r1 = Math.max(MIN_DIST, Math.min(MAX_DIST, r0 * ev.f)), realF = r1 / r0;
      let target = cam0.target, offset = v3.scale(cam0.offset, realF);
      if (ev.P && realF !== 1) { target = v3.add(ev.P, v3.scale(v3.sub(cam0.target, ev.P), realF)); }
      return { state: { ...state, camera: withClip({ ...cam0, target: constrainTarget(target, state.leaves), offset, fly: null }) }, commands: [] };
    }
    case 'camera.dblzoom': {
      const cam0 = state.camera, r = Math.max(MIN_DIST, camDist(cam0) * 0.55), t = [...ev.P];
      return { state: { ...state, camera: withClip(flyCam(cam0, constrainTarget(t, state.leaves), v3.scale(v3.norm(cam0.offset), r), 480, ev.now)) }, commands: [] };
    }
    case 'camera.grab': {
      // Ground-anchored pan: anchor was under the pointer when grabbed, hit is the ray's current ground point.
      // Translating target+eye by anchor-hit puts the grabbed world point back under the pointer at any pitch/zoom.
      const cam0 = state.camera, a = ev.anchor, b = ev.hit;
      if (!a || !b) return { state, commands: [] };
      const dx = a[0] - b[0], dz = a[2] - b[2];
      if (!dx && !dz) return { state, commands: [] };
      const target = constrainTarget([cam0.target[0] + dx, cam0.target[1], cam0.target[2] + dz], state.leaves);
      return { state: { ...state, camera: withClip({ ...cam0, target, offset: cam0.offset, fly: null }) }, commands: [] };
    }
    case 'camera.gesture': {
      // Touch gestures composed atomically: anchored pinch zoom, twist rotation around the pinch point,
      // two-finger tilt, then screen-space pan. Missing fields leave that component unchanged.
      const cam0 = state.camera, r0 = camDist(cam0), P = ev.P ?? null;
      const f = Math.max(0.02, Math.min(50, ev.f ?? 1));
      const r = Math.max(MIN_DIST, Math.min(MAX_DIST, r0 * f)), realF = r / r0;
      const dTheta = ev.dTheta || 0, dPhi = ev.dPhi || 0, dx = ev.dx || 0, dy = ev.dy || 0;
      if (realF === 1 && !dTheta && !dPhi && !dx && !dy) return { state, commands: [] };
      let target = cam0.target, offset = v3.scale(cam0.offset, realF);
      if (P && realF !== 1) target = v3.add(P, v3.scale(v3.sub(target, P), realF));
      if (dTheta) {
        const c = Math.cos(dTheta), s = Math.sin(dTheta);
        const rotY = v => [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
        offset = rotY(offset);
        if (P) target = v3.add(P, rotY(v3.sub(target, P)));
      }
      if (dPhi) {
        const sph = offsetToSpherical(offset);
        offset = sphericalToOffset(sph.r, sph.theta, Math.max(0.02, Math.min(1.5, sph.phi + dPhi)));
      }
      if (dx || dy) target = v3.add(target, panOffset({ target, offset }, dx, dy, state.viewport));
      return { state: { ...state, camera: withClip({ ...cam0, target: constrainTarget(target, state.leaves), offset, fly: null }) }, commands: [] };
    }
    case 'layer.set': {
      if (state.layers[ev.name] === ev.value) return { state, commands: [] };
      // rebuild tiles so backend resources follow the layer set (in-flight jobs become stale and are swept)
      return { state: { ...state, layers: { ...state.layers, [ev.name]: ev.value }, tiles: {}, jobs: {}, nextId: state.nextId }, commands: [] };
    }
    case 'hover': {
      if (state.selection.tile === ev.tile && state.selection.coord === ev.coord) return { state, commands: [] };
      return { state: { ...state, selection: { tile: ev.tile, coord: ev.coord } }, commands: [] };
    }
    case 'reset': {
      return { state: { ...state, epoch: state.epoch + 1, tiles: {}, jobs: {}, landmarks: [], selection: state.selection }, commands: [{ type: 'loadLandmarks' }] };
    }
    case 'landmarksReady': {
      return { state: { ...state, landmarks: ev.items }, commands: [] };
    }
    case 'baseReady': {
      const job = state.jobs[ev.jobId];
      if (!job || job.type !== 'base' || job.key !== ev.key) return { state, commands: [] };
      const jobs = { ...state.jobs }; delete jobs[ev.jobId];
      const t = state.tiles[ev.key];
      if (!t) return { state: { ...state, jobs }, commands: [] };
      const nt = { ...t, baseLoaded: true, parts: ev.parts, terrainId: ev.res.terrainId ?? t.terrainId, groundId: ev.res.groundId ?? t.groundId, treesId: ev.res.treesId ?? t.treesId, pointsId: ev.res.pointsId ?? t.pointsId, baseUboId: ev.res.baseUboId ?? t.baseUboId, baseJob: null, failed: null };
      return { state: { ...state, tiles: { ...state.tiles, [ev.key]: nt }, jobs }, commands: [] };
    }
    case 'scaleReady': {
      const job = state.jobs[ev.jobId];
      if (!job || job.type !== 'scale' || job.key !== ev.key || job.scale !== ev.scale) return { state, commands: [] };
      const jobs = { ...state.jobs }; delete jobs[ev.jobId];
      const t = state.tiles[ev.key];
      if (!t) return { state: { ...state, jobs }, commands: [] };
      const scaleJobs = { ...t.scaleJobs }; delete scaleJobs[ev.scale];
      let nt = { ...t, scaleJobs, visuals: { ...t.visuals, [ev.scale]: { recs: ev.recs, alpha: 0, fade: null } } };
      const px = tilePx(t.entry, camPos(state.camera), state.viewport);
      const want = desiredScale(nt, px, state.layers);
      if (nt.activeScale !== want && want === ev.scale && !overviewOnly(t.entry, camPos(state.camera), state.viewport, state.layers)) nt = activateVisual(nt, ev.scale, ev.now);
      return { state: { ...state, tiles: { ...state.tiles, [ev.key]: nt }, jobs }, commands: [] };
    }
    case 'jobFail': {
      const job = state.jobs[ev.jobId];
      if (!job) return { state, commands: [] };
      const jobs = { ...state.jobs }; delete jobs[ev.jobId];
      const t = state.tiles[job.key];
      if (!t) return { state: { ...state, jobs }, commands: [] };
      let nt;
      if (job.type === 'base') nt = { ...t, baseJob: null, failed: String(ev.error) };
      else { const sj = { ...t.scaleJobs }; delete sj[job.scale]; nt = { ...t, scaleJobs: sj, failedScales: { ...t.failedScales, [job.scale]: true } }; }
      return { state: { ...state, tiles: { ...state.tiles, [job.key]: nt }, jobs }, commands: [] };
    }
    default:
      return { state, commands: [] };
  }
}

// ---------------- per-frame pure step ----------------
// input: { keys: Set<string>, drag: { dx, dy, button } | null }
export function advance(state, now, dt, input) {
  let cam = state.camera, camChanged = false;
  if (cam.fly) {
    const f = cam.fly, t = Math.min(1, (now - f.t0) / f.dur), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    cam = { ...cam, target: v3.lerp(f.sT, f.tT, e), offset: v3.lerp(f.sO, f.tO, e), fly: t >= 1 ? null : f };
    camChanged = true;
  } else if (input) {
    const keys = input.keys, drag = input.drag;
    if (keys && keys.size) {
      const eye = camPos(cam), fwd = v3.norm(v3.sub(cam.target, eye)), flat = v3.norm([fwd[0], 0, fwd[2]]), right = v3.norm(v3.cross(flat, ORB_UP));
      const sp = camDist(cam) * 0.85 * dt, d = [0, 0, 0], add = (v, s) => { d[0] += v[0] * s; d[1] += v[1] * s; d[2] += v[2] * s; };
      if (keys.has('KeyW') || keys.has('ArrowUp')) add(flat, sp);
      if (keys.has('KeyS') || keys.has('ArrowDown')) add(flat, -sp);
      if (keys.has('KeyD') || keys.has('ArrowRight')) add(right, sp);
      if (keys.has('KeyA') || keys.has('ArrowLeft')) add(right, -sp);
      if (d[0] || d[1] || d[2]) { cam = { ...cam, target: v3.add(cam.target, d) }; camChanged = true; }
      let rot = 0, tilt = 0;
      if (keys.has('KeyQ')) rot += 1.4 * dt; if (keys.has('KeyE')) rot -= 1.4 * dt;
      if (keys.has('KeyR')) tilt -= 0.9 * dt; if (keys.has('KeyF')) tilt += 0.9 * dt;
      if (rot || tilt) {
        const sph = offsetToSpherical(cam.offset);
        cam = { ...cam, offset: sphericalToOffset(sph.r, sph.theta + rot, Math.max(0.02, Math.min(1.5, sph.phi + tilt))) };
        camChanged = true;
      }
    }
    if (drag && (drag.dx || drag.dy)) {
      if (drag.button === 0) {
        cam = { ...cam, target: v3.add(cam.target, panOffset(cam, drag.dx, drag.dy, state.viewport)) };
      } else {
        const sph = offsetToSpherical(cam.offset);
        cam = { ...cam, offset: sphericalToOffset(sph.r, sph.theta - drag.dx * 0.005, Math.max(0.02, Math.min(1.5, sph.phi - drag.dy * 0.005))) };
      }
      camChanged = true;
    }
  }
  if (camChanged) cam = withClip({ ...cam, target: constrainTarget(cam.target, state.leaves) });

  // fades
  let tiles = state.tiles, changed = false;
  for (const key in tiles) {
    const td = tiles[key]; let nt = null, visuals = null;
    for (const s in td.visuals) {
      const vis = td.visuals[s]; if (!vis.fade) continue;
      const f = vis.fade, t = Math.max(0, Math.min(1, (now - f.start) / f.dur));
      const a = f.from + (f.to - f.from) * (t*t*(3 - 2*t));
      if (t >= 1) {
        if (f.remove && td.activeScale !== Number(s)) {
          if (!nt) nt = { ...td };
          if (!visuals) visuals = { ...td.visuals };
          delete visuals[s];
        } else {
          if (!nt) nt = { ...td };
          if (!visuals) visuals = { ...td.visuals };
          visuals[s] = { ...vis, alpha: f.to, fade: null };
        }
      } else {
        if (!nt) nt = { ...td };
        if (!visuals) visuals = { ...td.visuals };
        visuals[s] = { ...vis, alpha: a };
      }
    }
    if (nt) {
      if (visuals) nt.visuals = visuals;
      if (tiles === state.tiles) tiles = { ...tiles };
      tiles[key] = nt; changed = true;
    }
  }
  if (!camChanged && !changed) return state;
  return { ...state, ...(camChanged ? { camera: cam } : {}), ...(changed ? { tiles } : {}) };
}

// ---------------- HUD selectors ----------------
export function scaleCounts(state) {
  const by = [0, 0, 0, 0];
  for (const td of Object.values(state.tiles)) if (td.activeScale !== null) by[td.activeScale]++;
  return by;
}
