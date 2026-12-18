// Pure reducer/state-machine tests (no browser, no GPU, no network).
import assert from 'node:assert/strict';
import { inFrustum, makeInitialState, reduce, advance, camDist, camPos, screenGround, screenPoint, FOV } from './state.js';
import { perspective, lookAt, matMul, offsetToSpherical, sphericalToOffset } from './math.js';

const entry = { key: '0_-12_0', level: 0, tx: -12, tz: 0, tileMeters: 960, originX: -11520, originZ: 0, centerX: -11040, centerZ: 480, qRange: 1280, firstBlock: 0, blockCount: 1, payloadBytes: 1, flags: 1 };
const packInfo = { dir: new Map([[entry.key, entry]]), leaves: [entry] };
const NOW = 1000;
let s = makeInitialState(packInfo);

// 1) schedule emits base job for visible tile near camera (Namsan)
let r = reduce({ ...s, _lastSched: -1e9 }, { type: 'schedule', now: NOW, force: true });
assert.equal(r.commands.length, 1);
assert.equal(r.commands[0].type, 'runJob');
assert.equal(r.commands[0].job.type, 'base');
const baseJob = r.commands[0].job.id;
s = r.state;
assert.equal(s.tiles[entry.key].baseLoaded, false);

// 2) duplicate schedule while job in flight does not start a second job
r = reduce({ ...s, _lastSched: -1e9 }, { type: 'schedule', now: NOW + 200, force: true });
assert.equal(r.commands.length, 0);
s = r.state;

// 3) base completion attaches resources and clears the job
const parts = [{ kind: 1, pal: 0, scale: 0, count: 10, indexCount: 6, byteOffset: 0, byteLength: 100 }, { kind: 1, pal: 1, scale: 3, count: 8, indexCount: 6, byteOffset: 0, byteLength: 100 }];
r = reduce(s, { type: 'baseReady', jobId: baseJob, key: entry.key, parts, res: { terrainId: 'r1', groundId: 'r2', treesId: null, pointsId: null, baseUboId: 'r3' } });
s = r.state;
assert.equal(s.tiles[entry.key].baseLoaded, true);
assert.equal(s.tiles[entry.key].terrainId, 'r1');
assert.equal(Object.keys(s.jobs).length, 0);

// 4) late/duplicate completion for the same job is ignored (no async race corruption)
r = reduce(s, { type: 'baseReady', jobId: baseJob, key: entry.key, parts, res: { terrainId: 'stale', baseUboId: 'stale' } });
assert.equal(r.state, s);

// 5) next schedule requests the building scale that matches screen size (near -> scale 0)
r = reduce({ ...s, _lastSched: -1e9 }, { type: 'schedule', now: NOW + 400, force: true });
const scaleCmd = r.commands.find(c => c.job.type === 'scale' && c.job.scale === 0);
assert.ok(scaleCmd, 'scale 0 job requested');
assert.ok(r.commands.some(c => c.job.scale === 3 && c.job.prefetch), 'far placeholder prefetched');
const scaleJob = scaleCmd.job.id;
s = r.state;

// 6) scale completion activates it with a fade-in; advance() finishes the fade
r = reduce(s, { type: 'scaleReady', jobId: scaleJob, key: entry.key, scale: 0, recs: [{ resId: 'r10', uboId: 'r11' }], now: NOW + 500 });
s = r.state;
assert.equal(s.tiles[entry.key].activeScale, 0);
assert.equal(s.tiles[entry.key].visuals[0].fade.to, 1);
s = advance(s, NOW + 500 + 300, 0.016, null);
assert.equal(s.tiles[entry.key].visuals[0].alpha, 1);
assert.equal(s.tiles[entry.key].visuals[0].fade, null);

// 7) moving far beyond cull distance keeps the tile for the grace period, then unloads (shell sweep frees resources)
const far = { ...s, camera: { ...s.camera, target: [50000, 10, 50000], offset: [200, 235, 400], fly: null } };
r = reduce({ ...far, _lastSched: -1e9 }, { type: 'schedule', now: NOW + 2000, force: true });
assert.equal(Object.keys(r.state.tiles).length, 1, 'grace keeps recently wanted tile');
s = r.state;
r = reduce({ ...s, _lastSched: -1e9 }, { type: 'schedule', now: NOW + 400 + 2600, force: true });
assert.equal(Object.keys(r.state.tiles).length, 0, 'tile unloads after grace');

// 8) failure is recorded on the tile and does not leave a stuck job
let s2 = reduce(makeInitialState(packInfo), { type: 'schedule', now: NOW, force: true });
const j2 = s2.commands[0].job.id; s2 = s2.state;
s2 = reduce(s2, { type: 'jobFail', jobId: j2, error: 'boom' }).state;
assert.equal(s2.tiles[entry.key].failed, 'boom');
assert.equal(s2.tiles[entry.key].baseJob, null);
assert.equal(Object.keys(s2.jobs).length, 0);

// 9) stale completion after failure is ignored
s2 = reduce(s2, { type: 'baseReady', jobId: j2, key: entry.key, parts, res: {} }).state;
assert.equal(s2.tiles[entry.key].baseLoaded, false);

// 10) layer toggle resets tiles/jobs deterministically (in-flight completions become stale)
r = reduce(s, { type: 'layer.set', name: 'ground', value: false });
assert.equal(Object.keys(r.state.tiles).length, 0);
assert.equal(Object.keys(r.state.jobs).length, 0);
assert.equal(r.state.layers.ground, false);

// 11) camera fly is a pure timed transition
r = reduce(makeInitialState(packInfo), { type: 'camera.fly', target: [entry.centerX, 5, entry.centerZ], offset: [100, 100, 100], now: NOW, dur: 100 });
let s3 = r.state;
s3 = advance(s3, NOW + 50, 0.016, null);
assert.ok(s3.camera.fly);
s3 = advance(s3, NOW + 200, 0.016, null);
assert.deepEqual(s3.camera.target, [entry.centerX, 5, entry.centerZ]);
assert.equal(s3.camera.fly, null);

import { constrainTarget, coverage } from './coverage.js';
const l = [[0,0],[0,1],[1,0]].map(([tx,tz]) => ({tx,tz,originX:tx*960,originZ:tz*960,tileMeters:960}));
assert.deepEqual(constrainTarget([1500,5,1200], l), [1500,5,672]);
assert.deepEqual(constrainTarget([-100,5,-100], l), [288,5,288]);
const area = coverage(l);
assert.ok(area.hidden(3000,3000));
assert.ok(!area.hidden(480,480));

// 12) pan tracks the finger at max zoom and low pitch: vertical ground pan compensates screen foreshortening
{
  const st = { ...makeInitialState({ dir: new Map(), leaves: [] }), viewport: { w: 390, h: 844 } };
  const t0 = st.camera.target, hor = reduce(st, { type: 'camera.gesture', dx: 100, dy: 0 }).state.camera.target;
  const ver = reduce(st, { type: 'camera.gesture', dx: 0, dy: 100 }).state.camera.target;
  const hd = Math.hypot(hor[0] - t0[0], hor[2] - t0[2]), vd = Math.hypot(ver[0] - t0[0], ver[2] - t0[2]);
  const sinPitch = st.camera.offset[1] / Math.hypot(...st.camera.offset);
  assert.ok(Math.abs(vd / hd - 1 / sinPitch) < 0.02, 'vertical pan compensates for camera pitch');
  const adv = advance(st, 0, 0.016, { keys: new Set(), drag: { dx: 0, dy: 100, button: 0 } });
  const ad = Math.hypot(adv.camera.target[0] - t0[0], adv.camera.target[2] - t0[2]);
  assert.ok(Math.abs(ad - vd) < 1e-6, 'mouse drag shares the pitch-compensated pan');
}
// 13) A prefetched scale starts at zero. Reverse halfway without losing
// coverage, then zoom out to the resident city before the reversal ends.
{
  const e = {...entry, detailParts: parts};
  const old = s.tiles[entry.key];
  const tile = {...old, entry:e, visuals:{...old.visuals,1:{recs:[],alpha:0,fade:null}}};
  let st = {...s, leaves:[e], tiles:{[e.key]:tile}};
  const zoom = (height,now) => {
    const camera = {...st.camera, target:[e.centerX,25,e.centerZ], offset:[0,height,1]};
    st = reduce({...st,camera},{type:'schedule',force:true,now}).state;
  };
  const step = now => { st = advance(st,now,0.016,null); return st.tiles[e.key].visuals; };
  zoom(1500,2000);
  assert.equal(st.tiles[e.key].activeScale,1);
  let v = step(2360);
  assert.equal(v[0].alpha,0.5);
  assert.equal(v[1].alpha,0.5);
  zoom(500,2360);
  assert.equal(step(2359)[0].alpha,0.5);
  v = step(2450);
  assert.ok(v[0].alpha>0.5);
  assert.ok(Math.abs(v[0].alpha+v[1].alpha-1)<1e-6);
  zoom(6000,2450);
  v = step(2810);
  assert.ok(Math.abs(v[0].alpha+v[1].alpha-0.5)<1e-6);
  assert.deepEqual(step(3200),{});
}
// 14) ground-anchored pan: the grabbed ground point stays under the new pointer NDC at any zoom and pitch
{
  const base = { ...makeInitialState({ dir: new Map(), leaves: [] }), viewport: { w: 390, h: 844 } };
  const theta0 = offsetToSpherical(base.camera.offset).theta;
  const project = (st, pt) => {
    const eye = camPos(st.camera);
    const m = matMul(perspective(FOV, st.viewport.w / st.viewport.h, st.camera.near, st.camera.far), lookAt(eye, st.camera.target, [0, 1, 0]));
    const cx = m[0]*pt[0] + m[4]*pt[1] + m[8]*pt[2] + m[12];
    const cy = m[1]*pt[0] + m[5]*pt[1] + m[9]*pt[2] + m[13];
    const cw = m[3]*pt[0] + m[7]*pt[1] + m[11]*pt[2] + m[15];
    return [cx / cw, cy / cw];
  };
  for (const [r, phi] of [[505, 1.087], [25, 1.087], [25, 1.45], [500, 0.08], [200, 1.3]]) {
    const st = { ...base, camera: { ...base.camera, offset: sphericalToOffset(r, theta0 + 0.3, phi) } };
    const from = [-0.25, -0.15], to = [0.2, -0.3];
    const anchor = screenGround(st, from[0], from[1]), hit = anchor && screenGround(st, to[0], to[1], anchor[1]);
    assert.ok(anchor && hit, `ground hit exists at r=${r} phi=${phi}`);
    const moved = reduce(st, { type: 'camera.grab', anchor, hit }).state;
    const p = project(moved, anchor);
    assert.ok(Math.hypot(p[0] - to[0], p[1] - to[1]) < 2e-4, `grab tracks pointer at r=${r} phi=${phi} (err ${Math.hypot(p[0]-to[0], p[1]-to[1])})`);
    assert.deepEqual(moved.camera.offset, st.camera.offset);
  }
}
// 15) a large pinch ratio in one frame is applied in full (no per-frame zoom clamp loss after a frame hitch)
{
  const s = { ...makeInitialState({ dir: new Map(), leaves: [] }), viewport: { w: 390, h: 844 } };
  const r0 = camDist(s.camera);
  assert.ok(Math.abs(camDist(reduce(s, { type: 'camera.gesture', f: 0.25 }).state.camera) / r0 - 0.25) < 1e-9);
  assert.ok(Math.abs(camDist(reduce(s, { type: 'camera.gesture', f: 4 }).state.camera) / r0 - 4) < 1e-9);
}
// 16) zoom reaches the surface under the pointer, whatever the height of the target was, and keeps it under the pointer
{
  let s = { ...makeInitialState({ dir: new Map(), leaves: [] }), viewport: { w: 1600, h: 900 } };
  const nx = 0.3, ny = -0.4, eye = camPos(s.camera), P = screenGround(s, nx, ny, 10);
  s = reduce(s, { type: 'camera.seat', P }).state;
  assert.ok(camPos(s.camera).every((x, i) => Math.abs(x - eye[i]) < 1e-6), 'seating does not move the eye');
  for (let i = 0; i < 40; i++) s = reduce(s, { type: 'camera.zoomAt', f: 0.85, P }).state;
  assert.ok(Math.hypot(...camPos(s.camera).map((x, i) => x - P[i])) < 20);
  assert.ok(screenPoint(s, nx, ny).every((x, i) => Math.abs(x - P[i]) < 1e-6));
}
console.log('state-machine and boundary tests passed');

// At portrait aspect the whole view can pass between the tile's left and right corners.
{
  const eye = [entry.centerX, 180, 1500];
  const vp = matMul(perspective(FOV, 0.35, 2, 8000), lookAt(eye, [entry.centerX, 0, 480], [0, 1, 0]));
  assert.ok(inFrustum(entry, vp, eye));
  assert.ok(!inFrustum({ ...entry, originX: entry.originX + 3000 }, vp, eye));
  assert.ok(!inFrustum({ ...entry, originZ: 3000 }, vp, eye));
}

// The picture's size follows the device (pace.js): model devices that take so long a pixel, or are held back otherwise.
{
  const { makePace, LEVELS } = await import('./pace.js');
  const run = (start, ms, seconds) => {   // ms(pixels): what a frame takes; shown on a 60 Hz screen
    const p = makePace(start), took = []; let t = 0, changes = 0;
    while (t < seconds * 1000) { const d = Math.ceil(ms(p.pixels(true)) / 16.67 - 0.01) * 16.67; t += d; if (p.frame(d, t)) changes++; took.push(d); }
    return { level: p.level, changes, last: took.slice(-30).reduce((a, b) => a + b) / 30 };
  };
  const fast = run(0, () => 5, 60); assert.equal(fast.level, 0); assert.equal(fast.changes, 0);
  assert.equal(run(2, () => 5, 60).level, 0);                                       // a strong phone earns the full picture
  const slow = run(2, n => n / 1600000 * 60, 120); assert.ok(slow.last < 24, 'a slow phone must reach a smooth level'); assert.ok(slow.changes < 12, 'and settle there');
  assert.equal(run(2, n => n / 1600000 * 300, 60).level, LEVELS.length - 1);        // a very slow one ends at the smallest
  assert.equal(run(2, n => n / 1600000 * 1500, 30).level, LEVELS.length - 1);       // even at one frame a second
  assert.ok(run(2, () => 33, 25).level <= 2);                                       // held at 30 Hz: fewer pixels would not help
  assert.equal(makePace(4).pixels(false), LEVELS[1]);
}
console.log('frame pace tests passed');
