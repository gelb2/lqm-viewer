import { roadStreamer } from './roads.js';
import { loadIslands } from './islands.js';
// LQM viewer shell: immutable world state + command executor + GPU backends.
import { perspective, lookAt, matMul } from './math.js';
import { loadOverview, loadPackInfo, loadAtlas, makeBlockReader, parseParts, fetchRaw } from './pack.js';
import { inFrustum, overviewOnly, FOV, INIT, makeInitialState, reduce, advance, camPos, camDist, screenGround, screenPoint } from './state.js';
import { coverage } from './coverage.js';
import { buildSkyline, skylineVisible } from './skyline.js';
import { pickBackend } from './backend.js';
import { openLandmarks, landmarkStreamer } from './landmarks.js';
import { loadLeafAtlas, loadTreeAtlas } from './treeatlas.js';
import { MAP_URLS } from './mapfiles.js';
import { mountWeather } from './weather.js';
import { riverIndex } from './water.js';
import { makePace, LITE } from './pace.js';
import { mountClock } from './timeofday.js';

const $ = id => document.getElementById(id);
const stage = $('stage');

// ---------------- imperative shell: resources + command executor ----------------
const resources = new Map();
let nextResId = 1;
function register(obj) { const id = 'r' + (nextResId++); resources.set(id, obj); return id; }
function collectIds(s) {
  const ids = new Set();
  for (const k in s.tiles) {
    const t = s.tiles[k];
    for (const id of [t.terrainId, t.groundId, t.treesId, t.pointsId, t.baseUboId]) if (id) ids.add(id);
    for (const sc in t.visuals) { const v = t.visuals[sc]; if (!v) continue; for (const r of v.recs) { ids.add(r.resId); ids.add(r.uboId); } }
  }
  for (const l of s.landmarks) { ids.add(l.resId); ids.add(l.uboId); }
  return ids;
}
function sweep(s) {
  const used = collectIds(s);
  for (const [id, obj] of resources) {
    if (used.has(id)) continue;
    try { obj.destroy?.(); } catch (e) { console.error(e); }
    resources.delete(id);
  }
}

(async function main() {
  const basemapReady = fetchRaw(MAP_URLS.basemap).catch(() => null);
  const packInfo = await loadPackInfo();
  const cityReady = loadOverview(packInfo).catch(error => {
    console.warn('Overview unavailable, streaming detail tiles', error);
    return null;
  });
  const [atlas, treeAtlas, leafAtlas] = await Promise.all([
    loadAtlas(packInfo.header),
    loadTreeAtlas().catch(err => { console.warn('tree_atlas', err); return null; }),
    loadLeafAtlas().catch(err => { console.warn('leaf_atlas', err); return null; }),
  ]);
  const reader = makeBlockReader(packInfo.header, packInfo.table);
  const area = coverage(packInfo.leaves);
  const R = await pickBackend(stage, atlas, area, treeAtlas, leafAtlas?.data);
  const clock = mountClock(stage, () => invalidate());   // time of day and its time-lapse
  const weather = mountWeather(clock.bar, () => invalidate());   // its place is at the end of the clock's bar
  const canvas = R.canvas;
  // Always-resident coarse basemap (make_basemap.py), loaded off the critical path: state and detail tiles start
  // while it downloads/parses, then it is attached and the view redraws.
  let basemap = null, basemapUbo = null, skyline = [], riverInView = () => false, drawn = null;
  const basemapTask = basemapReady.then(async res => {
    if (!res?.ok) return null;
    const gz = new Uint8Array(await res.arrayBuffer());
    const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
    const raw = new Uint8Array(await new Response(stream).arrayBuffer());
    const dv = new DataView(raw.buffer, raw.byteOffset);
    if (new TextDecoder().decode(raw.subarray(0, 4)) !== 'LQB3') return null;
    const nv = dv.getUint32(4, true), ni = dv.getUint32(8, true);
    const wvn = dv.getUint32(12, true), win = dv.getUint32(16, true);
    let off = 20;
    const vertices = raw.subarray(off, off + nv * 28); off += nv * 28;
    const indices = raw.subarray(off, off + ni * 4); off += ni * 4;
    const waterVertices = raw.subarray(off, off + wvn * 12); off += wvn * 12;
    const waterIndices = raw.subarray(off, off + win * 4);
    riverInView = riverIndex(waterVertices, waterIndices);
    const map = R.buildBasemap({ vertexCount: nv, indexCount: ni, vertices, indices, waterVertexCount: wvn, waterIndexCount: win, waterVertices, waterIndices });
    off += win * 4;
    const sky = buildSkyline(raw.subarray(off), R, area);
    map.underlayCount = sky.length ? dv.getUint32(off + 4, true) : ni;
    const ubo = R.makeUbo({ originX: 0, originZ: 0 }, 1);
    if (ubo.data) { ubo.data[6] = 1; ubo.setAlpha(1); }
    return { map, ubo, sky };
  }).catch(err => { console.warn('basemap', err); return null; });

  // ---------------- Solid state ----------------
  const overview = new Map();
  for (const { entry, parts, meshes } of (await cityReady) ?? []) {
    const baseUbo = R.makeUbo(entry, 1);
    if (baseUbo.data) {
      baseUbo.data[6] = 1;
      baseUbo.setAlpha(1);
    }
    const tile = { entry, baseUbo, grounds: [], buildings: [] };
    const cover = meshes.find(m => m.kind === 6);
    if (cover) entry.cover = R.buildCover(cover.bytes);
    for (const part of meshes) {
      if (part.kind === 0) tile.terrain = R.buildTerrain(entry, part.bytes);
      if (part.kind === 5) tile.grounds.push(R.buildColored(entry, part.bytes, part));
      if (part.kind === 1) tile.buildings.push({ res: R.buildBuilding(part.bytes, part), ubo: baseUbo, alpha: 1 });
    }
    entry.detailParts = parts;
    overview.set(entry.key, tile);
  }

  let current = makeInitialState(packInfo);
  // Optional entry views. Home and normal navigation keep their usual behaviour.
  const islandView = new Map([
    ['bam', [[-16610,10,2220],[220,650,870]]],
    ['seonyu', [[-18912,12,1685],[550,365,240]]],
    ['nodeul', [[-13890,420,3540],[0,158,-404]]],
    ['sebit', [[-10272,171,5240],[196,84,0]]],
    ['seorae', [[-10272,367,5620],[260,112,0]]],
  ]).get(new URLSearchParams(location.search).get('island'));
  const junctionView = new URLSearchParams(location.search).get('view') === 'junction'
    ? [[-12054,27,-565],[0,96,9]] : null;
  const bridgeView = junctionView ?? islandView ?? new Map([
    ['seogang', [[-16780,22,2263],[195,56,35]]],
    ['hannam', [[-9300,18,3240],[-143,137,107]]],
    ['yanghwa-stop', [[-18912,17,1865],[0,273,76]]],
    ['yanghwa', [[-18697,23,1749],[147,54,100]]],
    ['seongsu', [[-7150,12,2400],[195,44,60]]],
    ['banpo', [[-10272,8,5070],[155,55,12]]],
    ['cheongdam', [[-4480,11,3420],[180,39,35]]],
  ]).get(new URLSearchParams(location.search).get('bridge'));
  if (bridgeView) {
    const [target,offset] = bridgeView;
    current.camera = { ...current.camera, target, offset, near: 2 };
  }
  const state = () => current, setState = s => { current = s; };

  const roads = roadStreamer(reader, R, () => invalidate());

  let queued = false;
  function invalidate() {
    if (queued || document.hidden) return;
    queued = true;
    requestAnimationFrame(frame);
  }
  document.addEventListener('visibilitychange', invalidate);
  let landmarkStream = null;   // keeps the near levels of the ported landmarks around the eye
  function runCommand(cmd) {
    if (cmd.type === 'loadLandmarks') {
      lastCamera = null;
      landmarkStream = null;
      (async () => {
        try {
          // the landmarks ported from LocationQuest replace the pack's own tower model when present
          const file = await openLandmarks(MAP_URLS.landmarks).catch(err => { console.warn('landmarks.lqb', err); return null; });
          if (file) {
            const res = R.buildLandmarkSet(file);
            landmarkStream = landmarkStreamer(file, res, { onChange: invalidate, onError: err => console.warn('landmarks', err) });
            landmarkStream(camPos(state().camera));
            dispatch({ type: 'landmarksReady', items: [{ key: 'ported', e: null, resId: register(res), uboId: null }] });
            return;
          }
          const made = [];
          for (const e of packInfo.dir.values()) {
            if (!(e.flags & 1)) continue;
            const first = await reader.getBlock(e.firstBlock);
            for (const p of parseParts(first).filter(p => p.kind === 4)) {
              const bytes = await reader.fetchPartBytes(e, p);
              made.push({ key: e.key, e, res: R.buildColored(e, bytes, p), ubo: R.makeUbo(e, 1) });
            }
          }
          // register only at commit time so the resource sweep never sees unreferenced in-flight objects
          const items = made.map(m => ({ key: m.key, e: m.e, resId: register(m.res), uboId: register(m.ubo) }));
          dispatch({ type: 'landmarksReady', items });
        } catch (e) { console.error(e); }
      })();
      return;
    }
    if (cmd.type !== 'runJob') return;
    const { job } = cmd;
    (async () => {
      try {
        const e = packInfo.dir.get(job.key);
        if (job.type === 'base') {
          // Legacy packs only have a directory inside the tile.
          let parts = e.detailParts;
          if (!parts) {
            await reader.fetchBlocks(e, 0, Math.max(1, e.baseBlocks || 1));
            parts = parseParts(await reader.getBlock(e.firstBlock));
          }
          const L = cmd.layers;
          const raw = { terrain: null, ground: null, trees: null, points: null };
          const want = cmd.parts ?? parts.filter(part =>
            (part.kind === 0 && L.terrain) || (part.kind === 5 && L.ground) ||
            (part.kind === 2 && L.trees) || (part.kind === 3 && L.points));
          const blobs = await reader.fetchParts(e, want);
          for (let i = 0; i < want.length; i++) {
            const part = want[i], bytes = blobs[i];
            if (part.kind === 0) raw.terrain = R.buildTerrain(e, bytes);
            else if (part.kind === 5) raw.ground = R.buildColored(e, bytes, part);
            else if (part.kind === 2) raw.trees = R.buildTrees({ entry: e }, bytes);
            else if (part.kind === 3) raw.points = R.buildPoints({ entry: e }, bytes);
          }
          const baseUbo = state().tiles[job.key]?.baseUboId ?? register(R.makeUbo(e, 1));
          const res = {
            terrainId: raw.terrain ? register(raw.terrain) : null, groundId: raw.ground ? register(raw.ground) : null,
            treesId: raw.trees ? register(raw.trees) : null, pointsId: raw.points ? register(raw.points) : null,
            baseUboId: baseUbo,
          };
          dispatch({ type: 'baseReady', jobId: job.id, key: job.key, parts, res });
        } else {
          // one building part per scale: all its blocks in a single Range request
          const ps = cmd.parts || [];
          const blobs = await reader.fetchParts(e, ps);
          const made = [];
          for (let i = 0; i < ps.length; i++) made.push({ res: R.buildBuilding(blobs[i], ps[i]), ubo: R.makeUbo(e, 0) });
          const recs = made.map(m => ({ resId: register(m.res), uboId: register(m.ubo) }));
          dispatch({ type: 'scaleReady', jobId: job.id, key: job.key, scale: job.scale, recs, now: performance.now() });
        }
      } catch (err) {
        dispatch({ type: 'jobFail', jobId: job.id, error: err?.message || String(err) });
      }
    })();
  }

  function dispatch(ev, autoSchedule = true) {
    const s0 = state();
    const { state: s1, commands } = reduce(s0, ev);
    if (s1 !== s0) setState(s1);
    if (ev.type !== 'hover' && ev.type !== 'schedule') invalidate();
    if (s0.tiles !== s1.tiles || s0.landmarks !== s1.landmarks || ev.type.endsWith('Ready')) sweep(s1);
    for (const c of commands) runCommand(c);
    // keep the job pipeline full immediately after a completion (independent of frame rate)
    if (autoSchedule && (ev.type === 'baseReady' || ev.type === 'scaleReady' || ev.type === 'jobFail')) {
      dispatch({ type: 'schedule', now: performance.now(), force: true }, false);
    }
  }

  // ---------------- renderer ----------------
  // Assign disjoint half-open intervals of one screen-space mask. The
  // overview fills only the remaining pixels, even during a three-way fade.
  function setMask(ubo, start, end) {
    if (ubo.alpha !== end || (ubo.start ?? 0) !== start) ubo.setAlpha(end, start);
  }
  function renderState(s, now) {
    const eye = camPos(s.camera);
    const vp = matMul(perspective(FOV, s.viewport.w / Math.max(1, s.viewport.h), s.camera.near, s.camera.far), lookAt(eye, s.camera.target, [0, 1, 0]));
    const tiles = s.layers.far ? skyline.filter(batch => skylineVisible(batch.entry, vp)) : [];
    if (s.layers.ground) for (const batch of islands) {
      if (skylineVisible(batch.entry, vp)) tiles.push(s.layers.trees ? batch : { ...batch, trees: null });
    }
    let coarseCount = 0;
    for (const entry of packInfo.leaves) {
      const city = overview.get(entry.key);
      const td = s.tiles[entry.key];
      if (!city && !td?.baseLoaded) continue;
      if (city && !inFrustum(entry, vp, eye, 1.06)) continue;
      const wide = overviewOnly(entry, eye, s.viewport, s.layers);
      const visuals = new Map();
      let covered = 0;
      if (td) {
        for (const [sc, v] of Object.entries(td.visuals)) {
          if (v.alpha <= 0 || !(+sc === 0 ? s.layers.near : s.layers.far)) continue;
          const end = Math.min(1, covered + v.alpha);
          visuals.set(+sc, v.recs.map(r => {
            const ubo = resources.get(r.uboId);
            setMask(ubo, covered, end);
            return { res: resources.get(r.resId), ubo, alpha: end };
          }));
          covered = end;
        }
      }
      if (city && s.layers.far && covered < 1 - 1e-6) {
        setMask(city.baseUbo, covered, 1);
        visuals.set(3, city.buildings);
        coarseCount++;
      }
      if (!wide && td?.baseLoaded) {
        const terrain = resources.get(td.terrainId);
        tiles.push({ entry, terrain, roads: roads.at(entry, td.parts, terrain, eye), ground: resources.get(td.groundId),
          trees: resources.get(td.treesId), points: resources.get(td.pointsId), baseUbo: resources.get(td.baseUboId), visuals });
      } else if (city) {
        tiles.push({ entry, coarse: true, baseUbo: city.baseUbo, terrain: s.layers.terrain ? city.terrain : null,
          ground: s.layers.ground ? city.grounds[0] : null, visuals });
        if (s.layers.ground && city.grounds[1]) {
          tiles.push({ entry, baseUbo: city.baseUbo, ground: city.grounds[1], visuals: new Map() });
        }
      }
    }
    const landmarks = s.landmarks.map(l => ({ e: l.e, res: resources.get(l.resId), ubo: resources.get(l.uboId) }));
    return R.render(drawn = { eye, target: s.camera.target, vp, now, tiles, landmarks, basemap, basemapUbo, light: weather.light(clock.light) });
  }

  // ---------------- input ----------------
  const keys = new Set();
  let pendingDrag = null;
  const pointers = new Map();   // mouse / pen pointers
  const separation = () => {
    const [a,b] = pointers.values();
    return Math.max(1, Math.hypot(a.x-b.x, a.y-b.y));
  };
  function groundAt(s, clientX, clientY, planeY) {
    const r = canvas.getBoundingClientRect(), w = canvas.clientWidth || s.viewport.w, h = canvas.clientHeight || s.viewport.h;
    const nx = ((clientX - r.left) / w) * 2 - 1, ny = 1 - ((clientY - r.top) / h) * 2;
    return screenGround(s, nx, ny, planeY);
  }

  const ndc = (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    return [((clientX - r.left) / r.width) * 2 - 1, 1 - ((clientY - r.top) / r.height) * 2];
  };
  /** The point of whatever surface the last frame shows at a place on the screen; null for the sky and the far haze. */
  async function surfaceAt(nx, ny) {
    if (!drawn) return null;
    const seen = { camera: { target: drawn.target, offset: drawn.eye.map((x, i) => x - drawn.target[i]) }, viewport: state().viewport };
    const d = await R.distanceAt((nx + 1) / 2, (1 - ny) / 2);
    return d > 0 && d < 20000 ? screenPoint(seen, nx, ny, d) : null;
  }
  /** Turning and the buttons work about what is in the middle of the screen. */
  async function seatCentre() {
    const P = await surfaceAt(0, 0);
    if (P) dispatch({ type: 'camera.seat', P });
  }
  // A pan holds on to the surface itself once its place is known, unless it is (almost) level with the eye or above.
  async function holdSurface(p) {
    const P = await surfaceAt(...ndc(p.x, p.y)), eye = camPos(state().camera);
    if (P && eye[1] - P[1] > 0.05 * Math.hypot(P[0] - eye[0], P[2] - eye[2])) p.anchor = P;
  }

  // The wheel: what lies under the pointer stays there and comes closer by an equal share for an equal turn. The turn
  // is spread over a few frames.
  const wheel = { P: null, left: 0, x: 0, y: 0, at: -1e9, asking: false };
  const stopWheel = () => { wheel.left = 0; wheel.at = -1e9; };
  function turnWheel(e) {
    dispatch({ type: 'camera.stop' });
    const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
    const turn = Math.max(-0.35, Math.min(0.35, px * (e.ctrlKey ? 0.01 : 0.0017)));   // ctrl: two fingers on a trackpad
    if (wheel.left * turn < 0) wheel.left = 0;
    wheel.left += turn;
    const now = performance.now();
    if (now - wheel.at > 350 || Math.hypot(e.clientX - wheel.x, e.clientY - wheel.y) > 8) {
      const [nx, ny] = ndc(e.clientX, e.clientY);
      wheel.x = e.clientX; wheel.y = e.clientY; wheel.asking = true;
      surfaceAt(nx, ny).catch(() => null).then(P => {
        wheel.asking = false;
        if (P) dispatch({ type: 'camera.seat', P });
        wheel.P = P ?? screenPoint(state(), nx, ny);
        invalidate();
      });
    }
    wheel.at = now;
    invalidate();
  }
  function rollWheel(dt) {
    if (state().camera.fly) stopWheel();   // sent elsewhere meanwhile
    if (!wheel.left || wheel.asking) return;
    const step = Math.abs(wheel.left) < 0.002 ? wheel.left : wheel.left * (1 - Math.exp(-dt / 0.06));
    wheel.left -= step;
    dispatch({ type: 'camera.zoomAt', f: Math.exp(step), P: wheel.P });
    if (wheel.left) invalidate();
  }

  // Touch: one finger pans; two fingers pinch-zoom and twist-rotate around the pinch point, drag together
  // horizontally to pan, or drag together vertically to tilt. Double-tap uses the browser's native dblclick.
  const TILT_PER_PX = 0.0045, TILT_MIN = 0.02, TILT_MAX = 1.5;
  const touches = new Map();    // pointerId -> { id, x, y }
  let two = null;               // two-finger gesture recognizer
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function startTwo() {
    const [a, b] = [...touches.values()];
    if (!a || !b) { two = null; return; }
    const o = state().camera.offset, r = Math.hypot(o[0], o[1], o[2]) || 1;
    const phi = Math.acos(clamp(o[1] / r, -1, 1));
    two = {
      ids: [a.id, b.id], mode: 'undecided', phi0: phi, lastPhi: phi,
      px0: a.x, py0: a.y, px1: b.x, py1: b.y, mx0: (a.x + b.x) / 2, my0: (a.y + b.y) / 2,
      sumX0: 0, sumY0: 0, sumX1: 0, sumY1: 0, logScale: 0, rot: 0,
    };
    surfaceAt(...ndc(two.mx0, two.my0)).then(P => { if (P && touches.size === 2) dispatch({ type: 'camera.seat', P }); });
  }

  // Applied once per animation frame from the last processed positions of BOTH fingers, so events that arrive
  // one finger at a time do not look like transient twist/pinch while both fingers are actually moving in parallel.
  function flushTwo() {
    if (!two) return;
    const a = touches.get(two.ids[0]), b = touches.get(two.ids[1]);
    if (!a || !b) return;
    const dx0 = a.x - two.px0, dy0 = a.y - two.py0, dx1 = b.x - two.px1, dy1 = b.y - two.py1;
    if (!dx0 && !dy0 && !dx1 && !dy1) return;
    const ax0 = two.px0, ay0 = two.py0, bx0 = two.px1, by0 = two.py1;
    two.px0 = a.x; two.py0 = a.y; two.px1 = b.x; two.py1 = b.y;
    two.sumX0 += dx0; two.sumY0 += dy0; two.sumX1 += dx1; two.sumY1 += dy1;

    const bd = Math.hypot(bx0 - ax0, by0 - ay0), ad = Math.hypot(b.x - a.x, b.y - a.y);
    let dAng = Math.atan2(b.y - a.y, b.x - a.x) - Math.atan2(by0 - ay0, bx0 - ax0);
    if (dAng > Math.PI) dAng -= Math.PI * 2; else if (dAng < -Math.PI) dAng += Math.PI * 2;
    if (bd < 8 || ad < 8) dAng = 0;
    const logF = Math.log(Math.max(8, ad) / Math.max(8, bd));
    const mx1 = (a.x + b.x) / 2, my1 = (a.y + b.y) / 2, dMx = mx1 - (ax0 + bx0) / 2, dMy = my1 - (ay0 + by0) / 2;

    if (two.mode === 'undecided') {
      two.logScale += logF; two.rot += dAng;
      const cumMx = (two.sumX0 + two.sumX1) / 2, cumMy = (two.sumY0 + two.sumY1) / 2;
      if (Math.abs(two.rot) > 0.05 || Math.abs(two.logScale) > 0.04) two.mode = 'transform';
      else if (Math.abs(cumMx) > 10 && Math.abs(cumMx) > Math.abs(cumMy) * 1.25) two.mode = 'transform';
      else {
        const sameDir = two.sumY0 * two.sumY1 > 0, maxDy = Math.max(Math.abs(two.sumY0), Math.abs(two.sumY1));
        const minDy = Math.min(Math.abs(two.sumY0), Math.abs(two.sumY1));
        const parallel = maxDy > 0 && Math.abs(two.sumY0 - two.sumY1) < maxDy * 0.65;
        if (sameDir && parallel && minDy > 7 && Math.abs(cumMy) > Math.abs(cumMx) * 1.15) two.mode = 'tilt';
      }
      if (two.mode === 'undecided') return;
      // Apply the whole movement since both fingers touched down, including the threshold distance.
      if (two.mode === 'transform') {
        const fTot = Math.exp(-two.logScale);
        if (Math.abs(fTot - 1) < 0.01 && Math.abs(two.rot) < 0.008) {
          const anchor = groundAt(state(), two.mx0, two.my0);
          const hit = anchor ? groundAt(state(), mx1, my1, anchor[1]) : null;
          if (anchor && hit) dispatch({ type: 'camera.grab', anchor, hit });
          else dispatch({ type: 'camera.gesture', f: 1, dTheta: 0, dx: cumMx, dy: cumMy, P: null });
        } else {
          // Full pinch ratio: clamping it per frame would silently lose zoom whenever a frame hitch batches finger movement.
          dispatch({ type: 'camera.gesture', f: fTot, dTheta: clamp(two.rot, -0.8, 0.8),
            dx: cumMx, dy: cumMy, P: screenPoint(state(), ...ndc(mx1, my1)) });
        }
        return;
      }
    }
    if (two.mode === 'transform') {
      const fRaw = bd / Math.max(8, ad);
      // Pure midpoint pan (no pinch/twist): keep the ground point under the previous midpoint under the new one.
      if (Math.abs(fRaw - 1) < 0.01 && Math.abs(dAng) < 0.008) {
        if (!dMx && !dMy) return;
        const anchor = groundAt(state(), (ax0 + bx0) / 2, (ay0 + by0) / 2);
        const hit = anchor ? groundAt(state(), mx1, my1, anchor[1]) : null;
        if (anchor && hit) dispatch({ type: 'camera.grab', anchor, hit });
        else dispatch({ type: 'camera.gesture', f: 1, dTheta: 0, dx: dMx, dy: dMy, P: null });
        return;
      }
      const dTheta = clamp(dAng, -0.8, 0.8);
      dispatch({ type: 'camera.gesture', f: fRaw, dTheta, dx: dMx, dy: dMy, P: screenPoint(state(), ...ndc(mx1, my1)) });
    } else {
      const cumMy = (two.sumY0 + two.sumY1) / 2;
      const want = clamp(two.phi0 - cumMy * TILT_PER_PX, TILT_MIN, TILT_MAX), dPhi = want - two.lastPhi;
      if (Math.abs(dPhi) > 1e-5) {
        dispatch({ type: 'camera.gesture', dPhi });
        two.lastPhi = want;
      }
    }
  }

  function touchDown(e) {
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    pendingDrag = null;
    dispatch({ type: 'camera.stop' }); stopWheel();
    const t = { id: e.pointerId, x: e.clientX, y: e.clientY };
    touches.set(e.pointerId, t);
    two = null;
    if (touches.size === 1) { t.anchor = groundAt(state(), e.clientX, e.clientY); holdSurface(t); }   // grabbed ground point
    else if (touches.size === 2) startTwo();
  }

  function touchMove(e) {
    const t = touches.get(e.pointerId);
    if (!t) return;
    e.preventDefault();
    const dx = e.clientX - t.x, dy = e.clientY - t.y;
    t.x = e.clientX; t.y = e.clientY;
    if (touches.size === 1) {
      if (dx || dy) {
        const hit = t.anchor ? groundAt(state(), e.clientX, e.clientY, t.anchor[1]) : null;
        if (hit) dispatch({ type: 'camera.grab', anchor: t.anchor, hit });
        else { t.anchor = null; dispatch({ type: 'camera.gesture', dx, dy }); }
      }
    } else if (touches.size === 2) {
      if (!two) startTwo();
      invalidate();   // flushTwo() samples both fingers together on the next frame
    }
  }

  function touchEnd(e) {
    if (!touches.has(e.pointerId)) return;
    if (touches.size === 2) flushTwo();
    touches.delete(e.pointerId);
    two = null;
    if (touches.size === 1) {
      const rest = touches.values().next().value;
      rest.anchor = groundAt(state(), rest.x, rest.y);
    } else if (touches.size === 2) startTwo();   // dropped from three fingers to two
  }

  async function zoomBy(f) {
    stopWheel();
    if (!state().camera.fly) await seatCentre();
    dispatch({ type: 'camera.zoomBy', f, now: performance.now() });
  }
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch') { touchDown(e); return; }
    pendingDrag = null;
    dispatch({ type: 'camera.stop' }); stopWheel();
    const anchor = e.button === 0 ? groundAt(state(), e.clientX, e.clientY) : null;
    const p = { x: e.clientX, y: e.clientY, button: e.button, anchor };
    pointers.set(e.pointerId, p);
    if (e.button === 0) holdSurface(p); else seatCentre();
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (e.pointerType === 'touch') { touchMove(e); return; }
    const prev = pointers.get(e.pointerId);
    if (prev) {
      const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
      const before = pointers.size === 2 ? separation() : null;
      prev.x = e.clientX;
      prev.y = e.clientY;
      if (pointers.size === 1) {
        if (prev.button === 0 && prev.anchor) {
          const hit = groundAt(state(), e.clientX, e.clientY, prev.anchor[1]);
          if (hit) { dispatch({ type: 'camera.grab', anchor: prev.anchor, hit }); return; }
          prev.anchor = null;
        }
        if (dx || dy) { pendingDrag = { dx, dy, button: prev.button }; invalidate(); }
        return;
      }
      if (before) {
        const [a,b] = pointers.values();
        const P = screenPoint(state(), ...ndc((a.x+b.x)/2, (a.y+b.y)/2));
        dispatch({ type: 'camera.zoomAt', P, f: before / separation() });
      }
      if (pointers.size <= 2) {
        pendingDrag = { dx: (pendingDrag?.dx ?? 0) + dx/pointers.size,
          dy: (pendingDrag?.dy ?? 0) + dy/pointers.size, button: prev.button };
        invalidate();
      }
    }
    return;
  });
  canvas.addEventListener('lostpointercapture', e => { if (e.pointerType === 'touch') touchEnd(e); else pointers.delete(e.pointerId); });
  canvas.addEventListener('pointerup', e => { if (e.pointerType === 'touch') touchEnd(e); else pointers.delete(e.pointerId); });
  canvas.addEventListener('pointercancel', e => { if (e.pointerType === 'touch') touchEnd(e); else pointers.delete(e.pointerId); });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    turnWheel(e);
    for (const p of pointers.values()) if (p.button === 0) p.anchor = groundAt(state(), p.x, p.y);
  }, { passive: false });
  canvas.addEventListener('dblclick', async e => {
    const P = await surfaceAt(...ndc(e.clientX, e.clientY));
    if (P) dispatch({ type: 'camera.seat', P });
    if (P) dispatch({ type: 'camera.dblzoom', P, now: performance.now() });
  });
  window.addEventListener('keydown', e => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    keys.add(e.code);
    invalidate();
    if (e.code === 'Home') { dispatch({ type: 'camera.home', now: performance.now() }); e.preventDefault(); }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') zoomBy(0.7);
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') zoomBy(1.4);
    if (e.code === 'KeyC') dispatch({ type: 'camera.north', now: performance.now() });
  });
  window.addEventListener('keyup', e => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());

  // ---------------- UI ----------------
  // the picture's size (pace.js): smaller while it moves if the device cannot keep up, full once it stands
  const pace = makePace();
  let inMotion = false, sharpTimer = 0;
  function updateViewport() {
    R.resize(pace.pixels(inMotion));
    dispatch({ type: 'viewport', w: canvas.clientWidth || 1280, h: canvas.clientHeight || 720 });
  }
  new ResizeObserver(updateViewport).observe(stage);
  $('c-in').onclick = () => zoomBy(0.7);
  $('c-out').onclick = () => zoomBy(1.4);
  $('c-home').onclick = () => dispatch({ type: 'camera.home', now: performance.now() });
  $('c-tilt').onclick = async () => { await seatCentre(); dispatch({ type: 'camera.tiltToggle', now: performance.now() }); };
  $('compass').onclick = () => dispatch({ type: 'camera.north', now: performance.now() });

  // Native Fullscreen API first; browsers without element fullscreen (notably iPhone Safari) get an in-page
  // immersive mode that keeps the map + attribution and collapses the viewer controls to the exit button.
  const fullBtn = $('c-full'), tiltBtn = $('c-tilt');
  let pseudoFull = false;
  const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement;
  function updateFullUi() {
    const on = !!fsElement() || pseudoFull;
    document.documentElement.classList.toggle('pseudo-full', pseudoFull && !fsElement());
    fullBtn.textContent = on ? '종료' : '전체';
    fullBtn.title = on ? '전체 화면 종료' : '전체 화면';
    fullBtn.setAttribute('aria-label', fullBtn.title);
  }
  async function enterFull() {
    const el = document.documentElement;
    const req = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen;
    if (req) {
      try {
        const ret = req.call(el);
        if (ret && typeof ret.then === 'function') await ret;
        else await new Promise(resolve => setTimeout(resolve, 200));
        if (fsElement()) { pseudoFull = false; updateFullUi(); return; }
      } catch {}
    }
    pseudoFull = true;
    updateFullUi();
  }
  async function exitFull() {
    if (fsElement()) {
      const fn = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
      try { await fn?.call(document); } catch {}
    }
    if (pseudoFull) { pseudoFull = false; updateFullUi(); }
  }
  fullBtn.onclick = () => { if (fsElement() || pseudoFull) exitFull(); else enterFull(); };
  for (const type of ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']) {
    document.addEventListener(type, () => { if (fsElement()) pseudoFull = false; updateFullUi(); invalidate(); });
  }
  updateFullUi();
  const msgEl = $('msg');
  let tiltLabel = '';
  function updateUi() {
    const c = state().camera, o = c.offset, r = camDist(c);
    const yaw = Math.atan2(-o[0], o[2]);
    const phi = Math.acos(Math.max(-1, Math.min(1, o[1] / r)));
    const deg = ((yaw * 180 / Math.PI) % 360 + 360) % 360;
    const H = canvas.clientHeight || 900, mpp = 2 * r * Math.tan(FOV / 2) / H;
    const raw = mpp * 90, pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const nice = [1, 2, 5, 10].map(k => k * pow).find(v => v >= raw) || 10 * pow;
    $('compassRot').style.transform = `rotate(${-yaw}rad)`;
    $('compassTxt').textContent = Math.round(deg) + '°';
    $('sb-label').textContent = nice >= 1000 ? (nice / 1000) + ' km' : nice + ' m';
    $('sb-line').style.width = Math.round(nice / mpp) + 'px';
    const nextTilt = phi < 0.35 ? '3D' : '2D';
    if (nextTilt !== tiltLabel) {
      tiltLabel = nextTilt;
      tiltBtn.textContent = nextTilt;
      const title = nextTilt === '3D' ? '3D 시점으로 전환' : '탑뷰(2D)로 전환';
      tiltBtn.title = title;
      tiltBtn.setAttribute('aria-label', title);
    }
  }
  let firstFrame = true;

  let lastFrame = performance.now(), lastSched = -Infinity, settleTimer, evictionTimer;
  let lastCamera = null, lastLayers = null, lastViewport = null;
  function schedule() {
    lastSched = performance.now();
    landmarkStream?.(camPos(state().camera));
    roads.sweep(camPos(state().camera));
    dispatch({ type: 'schedule', now: lastSched, force: true });
    invalidate();
  }
  function frame(now) {
    queued = false;
    if (document.hidden) return;
    clock.tick(now);
    flushTwo();
    const since = now - lastFrame, dt = Math.min(0.05, since / 1000);
    lastFrame = now;
    rollWheel(dt);
    const s0 = state();
    const s1 = advance(s0, now, dt, { keys, drag: pendingDrag });
    pendingDrag = null;
    if (s1 !== s0) {
      setState(s1);
      if (s0.tiles !== s1.tiles) sweep(s1);
      invalidate();
    }
    if (s1.camera !== lastCamera || s1.layers !== lastLayers || s1.viewport !== lastViewport) {
      lastCamera = s1.camera;
      lastLayers = s1.layers;
      lastViewport = s1.viewport;
      clearTimeout(settleTimer);
      clearTimeout(evictionTimer);
      if (now - lastSched >= 140) schedule();
      else settleTimer = setTimeout(() => { schedule(); invalidate(); }, 140);
      evictionTimer = setTimeout(schedule, 2800);
    }
    const going = s1.camera !== s0.camera || clock.playing;
    if (going && wasGoing) pace.frame(since, now);
    const flowed = flowing; wasGoing = going; flowing = false;
    if (going) { clearTimeout(sharpTimer); sharpTimer = setTimeout(function sharpen() {
      // not under a finger that rests, nor over a river that flows on
      if (touches.size || clock.playing) { sharpTimer = setTimeout(sharpen, 280); return; }
      if (!flowsHere()) { inMotion = false; invalidate(); }
    }, 280); }
    if (going || flowed || flowsHere()) inMotion = true;
    R.resize(pace.pixels(inMotion));
    renderState(state(), now);
    if (firstFrame) { firstFrame = false; msgEl.textContent = ''; }
    updateUi();
    if (clock.playing) invalidate();
    keepFlowing(now, s1 !== s0);
  }
  // Nothing is drawn while nothing moves, but for two things, at about 30 frames a second and not for those who ask for
  // less motion: the river flows while it is near and in sight, and rain falls (only the finishing pass is drawn again).
  // A view that stops gets two more frames, for the reflections, which come from the frame before, to catch up.
  const stillness = matchMedia('(prefers-reduced-motion: reduce)');
  const FLOW_MS = LITE ? 42 : 26, flowsHere = () => !stillness.matches && riverInView(camPos(state().camera), state().camera.target);
  let echoes = 0, flowTimer = 0, flowing = false, wasGoing = false;
  function keepFlowing(now, moved) {
    if (moved) echoes = 2;
    if (queued) return;
    if (echoes > 0) { echoes--; invalidate(); return; }
    clearTimeout(flowTimer);
    if (stillness.matches) return;
    if (flowsHere()) flowTimer = setTimeout(() => { if (!queued) flowing = true; invalidate(); }, FLOW_MS);
    else if (weather.raining) flowTimer = setTimeout(() => requestAnimationFrame(rainOn), FLOW_MS);
  }
  function rainOn(now) {
    if (queued || document.hidden) return;
    R.rainOn({ ...drawn, now });
    keepFlowing(now, false);
  }
  const islands = [];
  loadIslands(R).then(batches => { islands.push(...batches); invalidate(); })
    .catch(err => console.warn('Island scenery unavailable', err));
  basemapTask.then(result => { if (!result) return; basemap = result.map; basemapUbo = result.ubo; skyline = result.sky; invalidate(); });
  updateViewport();
  runCommand({ type: 'loadLandmarks' });
  invalidate();

  window.__v = {
    clock, pace,
    overviewCount: overview.size, get state() { return state(); }, get backend() { return R.kind; }, dispatch, advance, resources, packInfo, fileBytes: packInfo.header.fileBytes, dirSize: packInfo.dir.size,
    get cam() { return state().camera; }, camDist: () => camDist(state().camera), INIT,
    get tileCount() { return Object.keys(state().tiles).length; }, get landmarks() { return state().landmarks; },
  };
})().catch(err => { console.error(err); $('msg').textContent = '???? ?????: ' + (err?.message || err); });
