import { chromium } from './node_modules/playwright-core/index.mjs';
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
await page.goto('http://127.0.0.1:43970/', { waitUntil: 'load' });
await page.waitForTimeout(6000);
const snap = async (label) => {
  const r = await page.evaluate(() => {
    const v = window.__v; const by = { 0: [], 1: [], 2: [], 3: [] };
    for (const t of v.tileData.values()) { const s = t.activeScale; if (s !== null && s !== undefined) by[s].push(t.key); }
    return { tiles: v.tileData.size, by: { 0: by[0].length, 1: by[1].length, 2: by[2].length, 3: by[3].length }, keys: [...v.tileData.keys()].sort().join(','),
      fetched: v.stats.bytes, reqs: v.stats.requests, landmarks: v.landmarks.length, draw: document.getElementById('s-draw').textContent };
  });
  console.log(label, JSON.stringify(r));
  return r;
};
const s1 = await snap('boot:');
console.log('HUD:', await page.textContent('#s-fetched'), '|', await page.textContent('#s-ratio'), '|', await page.textContent('#s-lod'));
await page.screenshot({ path: 'C:/workspace/lqm-viewer/scale-near.png' });
await page.evaluate(() => { const v = window.__v; v.controls.target.set(v.INIT.x, v.INIT.y + 5, v.INIT.z); v.camera.position.set(v.INIT.x + 750, v.INIT.y + 900, v.INIT.z + 1500); v.controls.update(); });
await page.waitForTimeout(5000);
const s2 = await snap('mid:');
await page.screenshot({ path: 'C:/workspace/lqm-viewer/scale-mid.png' });
await page.evaluate(() => { const v = window.__v; v.controls.target.set(v.INIT.x, v.INIT.y + 5, v.INIT.z); v.camera.position.set(v.INIT.x + 1500, v.INIT.y + 3400, v.INIT.z + 4000); v.controls.update(); });
await page.waitForTimeout(7000);
const s3 = await snap('far:');
console.log('HUD far:', await page.textContent('#s-fetched'), '|', await page.textContent('#s-ratio'), '|', await page.textContent('#s-lod'), '|', await page.textContent('#s-draw'));
await page.screenshot({ path: 'C:/workspace/lqm-viewer/scale-far.png' });
await page.evaluate(() => { const v = window.__v; v.controls.target.set(v.INIT.x, v.INIT.y + 5, v.INIT.z); v.camera.position.set(v.INIT.x + 200, v.INIT.y + 235, v.INIT.z + 400); v.controls.update(); });
await page.waitForTimeout(5000);
const s4 = await snap('back near:');
console.log('errors', errors.slice(0, 5));
await browser.close();
