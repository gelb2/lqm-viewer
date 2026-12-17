// LQM viewer shell: Solid reactive state + pure immutable world reducer + command executor + GPU backends.
import { createSignal, createMemo, createEffect, createRoot } from 'solid-js';
import { v3, perspective, lookAt, matMul } from './math.js';
import { loadPackInfo, loadAtlas, makeBlockReader, parseParts, setStatsListener, fetchRaw, PACK, TILE } from './pack.js';
import { FOV, INIT, HOME_T, HOME_O, makeInitialState, reduce, advance, camPos, camDist, scaleCounts } from './state.js';
import { pickBackend } from './backend.js';
import { openLandmarks, landmarkStreamer } from './landmarks.js';

const $ = id => document.getElementById(id);
const stage = $('stage');

// ---------------- imperative shell: resources + command executor ----------------
const resources = new Map();
const alphaCache = new Map();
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
    resources.delete(id); alphaCache.delete(id);
  }
}

(async function main() {
  // telemetry listener first so the atlas fetch is counted in the HUD byte total
  const [telemetry, setTelemetry] = createSignal({ bytes: 0, requests: 0 });
  setStatsListener(delta => setTelemetry(t => ({ bytes: t.bytes + delta, requests: t.requests + 1 })));
  const packInfo = await loadPackInfo();
  const atlas = await loadAtlas(packInfo.header);
  const reader = makeBlockReader(packInfo.header, packInfo.table);
  const R = await pickBackend(stage, atlas);
  const canvas = R.canvas;
  // always-resident coarse basemap (make_basemap.py): real DEM terrain + far mountain ring in world space,
  // drawn under detail tiles so wide views never show sky through unloaded/out-of-range areas
  let basemap = null, basemapUbo = null;
  try {
    const res = await fetchRaw('/basemap.bin.gz', { cache: 'no-store' });
    if (res.ok) {
      const gz = new Uint8Array(await res.arrayBuffer());
      setTelemetry(t => ({ bytes: t.bytes + gz.length, requests: t.requests + 1 }));
      const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
      const raw = new Uint8Array(await new Response(stream).arrayBuffer());
      const dv = new DataView(raw.buffer, raw.byteOffset);
      if (new TextDecoder().decode(raw.subarray(0, 4)) === 'LQB3') {
        const nv = dv.getUint32(4, true), ni = dv.getUint32(8, true);
        const wvn = dv.getUint32(12, true), win = dv.getUint32(16, true);
        let off = 20;
        const vertices = raw.subarray(off, off + nv * 28); off += nv * 28;
        const indices = raw.subarray(off, off + ni * 4); off += ni * 4;
        const waterVertices = raw.subarray(off, off + wvn * 12); off += wvn * 12;
        const waterIndices = raw.subarray(off, off + win * 4);
        basemap = R.buildBasemap({ vertexCount: nv, indexCount: ni, vertices, indices, waterVertexCount: wvn, waterIndexCount: win, waterVertices, waterIndices });
        basemapUbo = R.makeUbo({ originX: 0, originZ: 0 }, 1);
        if (basemapUbo.data) { basemapUbo.data[6] = 1; basemapUbo.setAlpha(1); }
      }
    }
  } catch (err) { console.warn('basemap', err); }

  // ---------------- Solid state ----------------
  const [state, setState] = createSignal(makeInitialState(packInfo));
  const [drawTris, setDrawTris] = createSignal(0);
  const [logText, setLogText] = createSignal('');

  let landmarkStream = null;   // keeps the near levels of the ported landmarks around the eye
  function runCommand(cmd) {
    if (cmd.type === 'loadLandmarks') {
      (async () => {
        try {
          // the landmarks ported from LocationQuest replace the pack's own tower model when present
          const file = await openLandmarks('landmarks.lqb', n => setTelemetry(t => ({ bytes: t.bytes + n, requests: t.requests + 1 }))).catch(err => { console.warn('landmarks.lqb', err); return null; });
          if (file) {
            const res = R.buildLandmarkSet(file);
            landmarkStream = landmarkStreamer(file, res, { onError: err => console.warn('landmarks', err) });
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
          // base parts (terrain/ground/trees/points) occupy the first contiguous block run: one Range request
          await reader.fetchBlocks(e, 0, Math.max(1, e.baseBlocks || 1));
          const first = await reader.getBlock(e.firstBlock);
          const parts = parseParts(first);
          const L = cmd.layers;
          const raw = { terrain: null, ground: null, trees: null, points: null };
          const want = parts.filter(part =>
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
          const baseUbo = R.makeUbo(e, 1);
          const res = {
            terrainId: raw.terrain ? register(raw.terrain) : null, groundId: raw.ground ? register(raw.ground) : null,
            treesId: raw.trees ? register(raw.trees) : null, pointsId: raw.points ? register(raw.points) : null,
            baseUboId: register(baseUbo),
          };
          dispatch({ type: 'baseReady', jobId: job.id, key: job.key, parts, res });
        } else {
          // one building part per scale: all its blocks in a single Range request
          const ps = cmd.parts || [];
          const blobs = await reader.fetchParts(e, ps);
          const made = [];
          for (let i = 0; i < ps.length; i++) made.push({ res: R.buildBuilding(blobs[i], ps[i]), ubo: R.makeUbo(e, 0) });
          const recs = made.map(m => ({ resId: register(m.res), uboId: register(m.ubo) }));
          for (const r of recs) alphaCache.set(r.uboId, 0);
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
    sweep(s1);   // also reclaims resources registered for events the reducer rejected as stale
    for (const c of commands) runCommand(c);
    // keep the job pipeline full immediately after a completion (independent of frame rate)
    if (autoSchedule && (ev.type === 'baseReady' || ev.type === 'scaleReady' || ev.type === 'jobFail')) {
      dispatch({ type: 'schedule', now: performance.now(), force: true }, false);
    }
  }

  // ---------------- renderer ----------------
  function syncAlphas(s) {
    for (const k in s.tiles) {
      const t = s.tiles[k];
      for (const sc in t.visuals) {
        const v = t.visuals[sc]; if (!v) continue;
        for (const r of v.recs) {
          if (alphaCache.get(r.uboId) !== v.alpha) { resources.get(r.uboId)?.setAlpha(v.alpha); alphaCache.set(r.uboId, v.alpha); }
        }
      }
    }
  }
  function renderState(s, now) {
    syncAlphas(s);
    const eye = camPos(s.camera);
    const vp = matMul(perspective(FOV, s.viewport.w / Math.max(1, s.viewport.h), s.camera.near, s.camera.far), lookAt(eye, s.camera.target, [0, 1, 0]));
    const tiles = [];
    for (const k in s.tiles) {
      const td = s.tiles[k]; if (!td.baseLoaded) continue;
      const vmap = new Map();
      for (const sc in td.visuals) {
        const v = td.visuals[sc]; if (!v || v.alpha <= 0.004) continue;
        vmap.set(+sc, v.recs.map(r => ({ res: resources.get(r.resId), ubo: resources.get(r.uboId), alpha: v.alpha })));
      }
      tiles.push({ entry: td.entry, terrain: resources.get(td.terrainId), ground: resources.get(td.groundId), trees: resources.get(td.treesId), points: resources.get(td.pointsId), baseUbo: resources.get(td.baseUboId), visuals: vmap });
    }
    const landmarks = s.landmarks.map(l => ({ e: l.e, res: resources.get(l.resId), ubo: resources.get(l.uboId) }));
    return R.render({ eye, target: s.camera.target, vp, now, tiles, landmarks, basemap, basemapUbo });
  }

  // ---------------- input ----------------
  const keys = new Set();
  let pendingDrag = null;
  let dragState = null;
  function groundAt(s, clientX, clientY) {
    const r = canvas.getBoundingClientRect(), w = canvas.clientWidth, h = canvas.clientHeight;
    const eye = camPos(s.camera), fwd = v3.norm(v3.sub(s.camera.target, eye));
    const right = v3.norm(v3.cross(fwd, [0, 1, 0])), upv = v3.cross(right, fwd);
    const nx = ((clientX - r.left) / w) * 2 - 1, ny = 1 - ((clientY - r.top) / h) * 2, th = Math.tan(FOV / 2), asp = w / h;
    const dir = v3.norm(v3.add(fwd, v3.add(v3.scale(right, nx * th * asp), v3.scale(upv, ny * th))));
    if (Math.abs(dir[1]) < 1e-6) return null;
    const t = (s.camera.target[1] - eye[1]) / dir[1];
    return t > 0 ? v3.add(eye, v3.scale(dir, t)) : null;
  }
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('pointerdown', e => {
    dispatch({ type: 'camera.stop' });
    dragState = { x: e.clientX, y: e.clientY, button: e.button };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (dragState) {
      const dx = e.clientX - dragState.x, dy = e.clientY - dragState.y;
      if (dx || dy) {
        pendingDrag = { dx, dy, button: dragState.button };
        dragState.x = e.clientX; dragState.y = e.clientY;
      }
    }
    const s = state(), pt = groundAt(s, e.clientX, e.clientY);
    if (pt) {
      const tx = Math.floor(pt[0] / TILE), tz = Math.floor(pt[2] / TILE);
      const id = packInfo.dir.has(`0_${tx}_${tz}`) ? `${tx}_${tz}` : null;
      const lon = 127.115856032 + pt[0] * 1.131498262144e-05, lat = 37.558879749 - pt[2] * 9.010523463290e-06;
      dispatch({ type: 'hover', tile: id, coord: `${lat.toFixed(5)}, ${lon.toFixed(5)}  |  tile ${id ?? '–'}` });
    }
  });
  const endDrag = () => { dragState = null; pendingDrag = null; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const s = state(), P = groundAt(s, e.clientX, e.clientY);
    dispatch({ type: 'camera.zoomAt', f: Math.exp(e.deltaY * 0.0012), P });
  }, { passive: false });
  canvas.addEventListener('dblclick', e => {
    const s = state(), P = groundAt(s, e.clientX, e.clientY);
    if (P) dispatch({ type: 'camera.dblzoom', P, now: performance.now() });
  });
  window.addEventListener('keydown', e => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    keys.add(e.code);
    if (e.code === 'Home') { dispatch({ type: 'camera.home', now: performance.now() }); e.preventDefault(); }
    if (e.code === 'Equal' || e.code === 'NumpadAdd') dispatch({ type: 'camera.zoomBy', f: 0.7, now: performance.now() });
    if (e.code === 'Minus' || e.code === 'NumpadSubtract') dispatch({ type: 'camera.zoomBy', f: 1.4, now: performance.now() });
    if (e.code === 'KeyC') dispatch({ type: 'camera.north', now: performance.now() });
  });
  window.addEventListener('keyup', e => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());

  // ---------------- UI (Solid effects over derived memos) ----------------
  function updateViewport() {
    R.resize();
    dispatch({ type: 'viewport', w: canvas.clientWidth || 1280, h: canvas.clientHeight || 720 });
  }
  window.addEventListener('resize', updateViewport);

  $('c-in').onclick = () => dispatch({ type: 'camera.zoomBy', f: 0.7, now: performance.now() });
  $('c-out').onclick = () => dispatch({ type: 'camera.zoomBy', f: 1.4, now: performance.now() });
  $('c-home').onclick = () => dispatch({ type: 'camera.home', now: performance.now() });
  $('c-tilt').onclick = () => dispatch({ type: 'camera.toggle2d', now: performance.now() });
  $('c-full').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else stage.requestFullscreen?.(); };
  $('compass').onclick = () => dispatch({ type: 'camera.north', now: performance.now() });
  $('b-center').onclick = () => dispatch({ type: 'camera.home', now: performance.now() });
  $('b-reset').onclick = async () => {
    setTelemetry({ bytes: 0, requests: 0 });
    await fetchRaw('/log/reset');
    dispatch({ type: 'reset' });
  };
  for (const id of ['l-terrain', 'l-near', 'l-far', 'l-ground', 'l-trees', 'l-points']) {
    const key = { 'l-terrain': 'terrain', 'l-near': 'near', 'l-far': 'far', 'l-ground': 'ground', 'l-trees': 'trees', 'l-points': 'points' }[id];
    $(id).addEventListener('change', e => dispatch({ type: 'layer.set', name: key, value: e.target.checked }));
  }

  const fmt = b => b >= 1e6 ? (b / 1e6).toFixed(2) + ' MB' : (b / 1e3).toFixed(1) + ' KB';
  const storedBlocks = packInfo.table.reduce((a, m) => a + m.storedLen, 0);

  const hud = createMemo(() => {
    const s = state(), tel = telemetry(), by = scaleCounts(s);
    let loaded = 0; for (const k in s.tiles) if (s.tiles[k].baseLoaded) loaded++;
    const r = tel.bytes / packInfo.header.fileBytes;
    return {
      total: (packInfo.header.fileBytes / 1e6).toFixed(2) + ' MB (저장 블록 ' + (storedBlocks / 1e6).toFixed(2) + ' MB)',
      fetched: fmt(tel.bytes), ratio: (r * 100).toFixed(2) + '%', bar: Math.min(100, r * 100) + '%',
      req: tel.requests + '회', tiles: `${loaded} / ${packInfo.dir.size}`,
      lod: `S0 ${by[0]} · S1 ${by[1]} · S2 ${by[2]} · S3 ${by[3]} | 큐 ${Object.keys(s.jobs).length}`,
      draw: `${drawTris().toLocaleString()} tris · ${s.landmarks.length ? '랜드마크 ' + s.landmarks.length + ' · ' : ''}${s.epoch ? 'epoch ' + s.epoch : 'epoch 0'}`,
    };
  });
  const camUi = createMemo(() => {
    const c = state().camera, o = c.offset, r = camDist(c);
    const yaw = Math.atan2(-o[0], o[2]);
    const phi = Math.acos(Math.max(-1, Math.min(1, o[1] / r)));
    const mode2D = c.mode2D && phi <= 0.18;
    const deg = ((yaw * 180 / Math.PI) % 360 + 360) % 360;
    const H = canvas.clientHeight || 900, mpp = 2 * r * Math.tan(FOV / 2) / H;
    const raw = mpp * 90, pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const nice = [1, 2, 5, 10].map(k => k * pow).find(v => v >= raw) || 10 * pow;
    return { rot: `rotate(${-yaw}rad)`, deg: Math.round(deg) + '°', tilt: mode2D ? '3D' : '2D', sb: nice >= 1000 ? (nice / 1000) + ' km' : nice + ' m', sbw: Math.round(nice / mpp) + 'px', dist: Math.round(r) };
  });
  const status = createMemo(() => {
    const s = state(), h = hud(), c = camUi(), tel = telemetry();
    const by = scaleCounts(s), loaded = [...Object.values(s.tiles)].filter(t => t.baseLoaded).length;
    return `${R.kind === 'webgpu' ? 'WebGPU/WGSL' : 'WebGL2 폴백/GLSL'} · 불변 상태 리듀서 · 타일 ${loaded} (S0 ${by[0]} · S1 ${by[1]} · S2 ${by[2]} · S3 ${by[3]}) · 작업 ${Object.keys(s.jobs).length} · 랜드마크 ${s.landmarks.length} · ${c.dist}m`;
  });

  createRoot(() => {
    createEffect(() => { const h = hud(); $('s-total').textContent = h.total; $('s-fetched').textContent = h.fetched; $('s-ratio').textContent = h.ratio; $('s-bar').style.width = h.bar; $('s-req').textContent = h.req; $('s-tiles').textContent = h.tiles; $('s-lod').textContent = h.lod; $('s-draw').textContent = h.draw; });
    createEffect(() => { const c = camUi(); $('compassRot').style.transform = c.rot; $('compassTxt').textContent = c.deg; $('c-tilt').textContent = c.tilt; $('sb-label').textContent = c.sb; $('sb-line').style.width = c.sbw; });
    createEffect(() => { $('coord').textContent = state().selection.coord; });
    createEffect(() => { $('msg').textContent = status(); });
    createEffect(() => { $('log').textContent = logText(); });
  });

  async function pollLog() {
    try {
      const res = await fetchRaw('/log'); const { requests } = await res.json();
      const last = requests.slice(-14).reverse();
      setLogText(last.map(r => `#${String(r.n).padStart(3)} ${String(r.start).padStart(9)}-${String(r.end).padStart(9)}  ${(r.bytes >= 1024 ? (r.bytes / 1024).toFixed(1) + ' KB' : r.bytes + ' B').padStart(9)}`).join('\n'));
    } catch {}
  }

  // ---------------- boot ----------------
  updateViewport();
  runCommand({ type: 'loadLandmarks' });
  dispatch({ type: 'schedule', now: performance.now() });

  let lastFrame = performance.now(), lastSched = 0, lastLog = 0;
  function frame(now) {
    const dt = Math.min(0.05, (now - lastFrame) / 1000); lastFrame = now;
    const input = { keys, drag: pendingDrag }; pendingDrag = null;
    const s0 = state();
    const s1 = advance(s0, now, dt, input);
    if (s1 !== s0) { setState(s1); sweep(s1); }
    const tris = renderState(state(), now);
    if (now - lastSched > 140) {
      lastSched = now; setDrawTris(Math.round(tris));
      if (landmarkStream) landmarkStream(camPos(state().camera));
      dispatch({ type: 'schedule', now });
    }
    if (now - lastLog > 700) { lastLog = now; pollLog(); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  window.__v = {
    get state() { return state(); }, get backend() { return R.kind; }, dispatch, advance, resources, packInfo, get telemetry() { return telemetry(); }, fileBytes: packInfo.header.fileBytes, dirSize: packInfo.dir.size,
    get cam() { return state().camera; }, camDist: () => camDist(state().camera), INIT, HOME_T, HOME_O,
    get tileCount() { return Object.keys(state().tiles).length; }, get landmarks() { return state().landmarks; },
  };
})().catch(err => { console.error(err); $('msg').textContent = '오류: ' + (err?.message || err); });
