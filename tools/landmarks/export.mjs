// Pulls the landmark meshes the original game builds out of its live scene, in lqm-viewer world coordinates
// (X = e - 210240, Z = 551040 - n, Y = metres above sea level). The game must run with game.patch applied (it tags
// each landmark assembler's meshes as an LQ:* group, keeps their arrays and makes every loaded tile build its near
// detail): see README.md. One region per run; the camera sweeps the region's box so its tiles load.
// usage: node export.mjs <region> <outdir> [margin metres, default 150] [file tag]
//   env LQ_GAME (default http://127.0.0.1:43980), CHROME (path to chrome.exe)
import { chromium } from 'playwright-core';
import { writeFileSync, mkdirSync } from 'node:fs';
const region = process.argv[2] || 'namsan', outDir = process.argv[3] || 'lm-raw', MARGIN = Number(process.argv[4] || 150), TAG = process.argv[5] || '';
mkdirSync(outDir, { recursive: true });
const GAME = process.env.LQ_GAME || 'http://127.0.0.1:43980';
const browser = await chromium.launch({ executablePath: process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const t0 = Date.now(), log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(0) + 's', ...a);
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errs = []; page.on('pageerror', e => errs.push(String(e)));
  await page.goto(`${GAME}/index.html?city=seoul&view=3d&measure=1&region=${region}`, { waitUntil: 'load', timeout: 120000 });
  for (let i = 0; i < 60; i++) { await page.waitForTimeout(2000); if (await page.evaluate(() => !!window.__scene && !!window.__point)) break; }
  await page.waitForTimeout(8000);
  // scene -> world offset, from the game's own projection
  const cal = await page.evaluate(async () => {
    const { epsg5186 } = await import('/src/mapped/tile-index.js');
    const pts = [[37.551169, 126.988227], [37.5600, 126.9800]];
    return pts.map(([lat, lon]) => { const [e, n] = epsg5186(lon, lat); const s = window.__point(lat, lon); return { world: [e - 210240, 551040 - n], scene: s }; });
  });
  const off = [cal[0].world[0] - cal[0].scene[0], cal[0].world[1] - cal[0].scene[2]];
  log('offset', off, 'check', cal[1].world[0] - cal[1].scene[0] - off[0], cal[1].world[1] - cal[1].scene[2] - off[1]);
  const regions = JSON.parse(await (await fetch(`${GAME}/geodata/cities/seoul/regions.json`)).text());
  const bbox = regions.find(r => r.id === region).bbox;
  const corners = await page.evaluate(b => [window.__point(b[1], b[0]), window.__point(b[3], b[2])], bbox);
  const [x0, x1] = [Math.min(corners[0][0], corners[1][0]) - MARGIN, Math.max(corners[0][0], corners[1][0]) + MARGIN];
  const [z0, z1] = [Math.min(corners[0][2], corners[1][2]) - MARGIN, Math.max(corners[0][2], corners[1][2]) + MARGIN];
  const stops = [];
  for (let z = z0; z <= z1 + 1; z += (z1 - z0) / Math.max(1, Math.ceil((z1 - z0) / 450))) for (let x = x0; x <= x1 + 1; x += (x1 - x0) / Math.max(1, Math.ceil((x1 - x0) / 450))) stops.push([x, z]);
  log('stops', stops.length);

  await page.evaluate(off => {
    window.__lqOut = new Map();
    window.__lqOff = off;
    const lin = c => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    const pix = new Map();
    // the texture's pixels (sRGB bytes), read once
    const pixels = tex => {
      if (pix.has(tex)) return pix.get(tex);
      let out = null;
      try {
        const img = tex.image;
        if (img && img.data && img.width) out = { w: img.width, h: img.height, d: img.data, ch: img.data.length / (img.width * img.height) };
        else if (img && img.width) {
          const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
          const x = c.getContext('2d'); x.drawImage(img, 0, 0); out = { w: c.width, h: c.height, d: x.getImageData(0, 0, c.width, c.height).data, ch: 4 };
        }
      } catch (e) { out = null; }
      pix.set(tex, out); return out;
    };
    // a texture's mean colour over a triangle (sampled at its centroid and corners), linear
    const sampleTex = (tex, u, v) => {
      const p = pixels(tex); if (!p) return null;
      const t = tex.matrix && tex.matrixAutoUpdate !== undefined ? tex : null;
      let uu = u, vv = v;
      if (t) { t.updateMatrix(); const e = t.matrix.elements; const nu = e[0] * u + e[3] * v + e[6], nv = e[1] * u + e[4] * v + e[7]; uu = nu; vv = nv; }
      uu = uu - Math.floor(uu); vv = vv - Math.floor(vv);
      if (tex.flipY !== false) vv = 1 - vv;
      const x = Math.min(p.w - 1, Math.floor(uu * p.w)), y = Math.min(p.h - 1, Math.floor(vv * p.h)), i = (y * p.w + x) * p.ch;
      const isFloat = !(p.d instanceof Uint8Array || p.d instanceof Uint8ClampedArray);
      const g = k => isFloat ? p.d[i + Math.min(k, p.ch - 1)] : lin(p.d[i + Math.min(k, p.ch - 1)] / 255);
      return [g(0), g(1), g(2)];
    };
    window.__lqGrab = () => {
      const THREE_M = window.__scene.matrixWorld.constructor;
      let added = 0;
      window.__scene.updateMatrixWorld(true);
      window.__scene.traverse(group => {
        if (!group.name || !group.name.startsWith('LQ:')) return;
        group.traverse(m => {
          if (!m.isMesh) return;
          const mats = [].concat(m.material);
          const mat = mats[0];
          if (!mat || mat.type === 'MeshBasicMaterial' || mat.type === 'ShaderMaterial' || mat.transparent && mat.opacity < 0.2) return;
          // near groups: only the solid parts; signboards are text pictures that per-vertex colour cannot carry
          if ((group.name === 'LQ:seoul' || group.name === 'LQ:hanok') && mat.map) return;
          let geo = m.geometry;
          if (m.isInstancedMesh && (!geo.attributes.position || geo.attributes.position.count === 0) && m.userData.make) geo = m.userData.make();
          if (!geo || !geo.attributes.position || geo.attributes.position.count === 0) return;
          const inst = m.isInstancedMesh ? m.count : 1;
          const P = geo.attributes.position, N = geo.attributes.normal, C = geo.attributes.color, F = geo.attributes.finish, UV = geo.attributes.uv;
          const idx = geo.index ? geo.index.array : null;
          const nTri = (idx ? idx.length : P.count) / 3;
          for (let k = 0; k < inst; k++) {
            const M = new THREE_M();
            if (m.isInstancedMesh) { const im = new THREE_M(); m.getMatrixAt(k, im); M.multiplyMatrices(m.matrixWorld, im); } else M.copy(m.matrixWorld);
            const e = M.elements;
            const px = (x, y, z) => [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]];
            const nx = (x, y, z) => { const a = [e[0] * x + e[4] * y + e[8] * z, e[1] * x + e[5] * y + e[9] * z, e[2] * x + e[6] * y + e[10] * z]; const l = Math.hypot(...a) || 1; return a.map(v => v / l); };
            // fingerprint: group, vertex count and the first vertex's world position
            const f0 = px(P.getX(0), P.getY(0), P.getZ(0));
            const key = group.name + '|' + m.name + '|' + P.count + '|' + f0.map(v => v.toFixed(2)).join(',');
            if (window.__lqOut.has(key)) continue;
            const pos = new Float32Array(P.count * 3), nrm = new Float32Array(P.count * 3), col = new Float32Array(P.count * 3), fin = new Float32Array(P.count * 3);
            const base = mat.color ? [mat.color.r, mat.color.g, mat.color.b] : [1, 1, 1];
            const em = mat.emissive && mat.emissiveIntensity ? Math.max(mat.emissive.r, mat.emissive.g, mat.emissive.b) * mat.emissiveIntensity : 0;
            for (let i = 0; i < P.count; i++) {
              const w = px(P.getX(i), P.getY(i), P.getZ(i));
              pos[i * 3] = w[0] + window.__lqOff[0]; pos[i * 3 + 1] = w[1]; pos[i * 3 + 2] = w[2] + window.__lqOff[1];
              if (N) { const n = nx(N.getX(i), N.getY(i), N.getZ(i)); nrm.set(n, i * 3); }
              let c = base.slice();
              if (C && mat.vertexColors) { c[0] *= C.getX(i); c[1] *= C.getY(i); c[2] *= C.getZ(i); }
              if (mat.map && UV) { const t = sampleTex(mat.map, UV.getX(i), UV.getY(i)); if (t) { c[0] *= t[0]; c[1] *= t[1]; c[2] *= t[2]; } }
              col.set(c, i * 3);
              if (F) fin.set([F.getX(i), F.getY(i), F.getZ(i)], i * 3);
              else fin.set([mat.roughness ?? 0.8, mat.metalness ?? 0, em], i * 3);
            }
            const ix = idx ? Uint32Array.from(idx) : null;
            window.__lqOut.set(key, { group: group.name.slice(3), name: m.name || mat.name || '', pos, nrm, col, fin, idx: ix, hasN: !!N, tris: nTri, side: mat.side });
            added++;
          }
        });
      });
      return added;
    };
  }, off);

  const total = () => page.evaluate(() => { let t = 0; for (const v of window.__lqOut.values()) t += v.tris; return [window.__lqOut.size, t]; });
  // a first wide look, then each stop close enough for the near steps (bus stops, landmarks) to run
  for (let s = 0; s < stops.length; s++) {
    const [x, z] = stops[s];
    await page.evaluate(([x, z]) => { const y = window.__ground(x, z) ?? 0; window.__restore({ target: [x, y, z], offset: [0, 140, 170] }); }, [x, z]);
    let last = -1;
    for (let w = 0; w < 30; w++) {
      await page.waitForTimeout(3000);
      await page.evaluate(() => window.__lqGrab());
      const [n] = await total();
      if (n === last && w >= 4) break;
      last = n;
    }
    log('stop', s + 1, '/', stops.length, ...(await total()));
  }
  // write each mesh as JSON header + binary arrays
  const n = await page.evaluate(() => { window.__lqList = [...window.__lqOut.values()]; return window.__lqList.length; });
  const meshes = [], chunks = [];
  let offset = 0;
  for (let i = 0; i < n; i++) {
    const m = await page.evaluate(i => {
      const v = window.__lqList[i];
      const b64 = a => { const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); let s = ''; for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode.apply(null, u.subarray(k, k + 0x8000)); return btoa(s); };
      return { group: v.group, name: v.name, hasN: v.hasN, side: v.side, nv: v.pos.length / 3, ni: v.idx ? v.idx.length : 0, pos: b64(v.pos), nrm: b64(v.nrm), col: b64(v.col), fin: b64(v.fin), idx: v.idx ? b64(v.idx) : '' };
    }, i);
    const rec = { group: m.group, name: m.name, hasN: m.hasN, side: m.side, nv: m.nv, ni: m.ni, at: offset };
    for (const k of ['pos', 'nrm', 'col', 'fin', 'idx']) { const b = Buffer.from(m[k], 'base64'); chunks.push(b); offset += b.length; }
    meshes.push(rec);
  }
  writeFileSync(`${outDir}/${region}${TAG}.bin`, Buffer.concat(chunks));
  writeFileSync(`${outDir}/${region}${TAG}.json`, JSON.stringify({ region, offset: off, meshes, replaced: await page.evaluate(() => globalThis.__lqReplaced || []) }));
  log('wrote', meshes.length, 'meshes', (offset / 1e6).toFixed(1), 'MB');
  if (errs.length) console.log('page errors:', errs.slice(0, 5).join('\n'));
} finally { await browser.close(); }
