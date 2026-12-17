import { chromium } from './node_modules/playwright-core/index.mjs';
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-webgpu-adapter=swiftshader', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
await page.goto('http://127.0.0.1:43970/', { waitUntil: 'load' });
await page.waitForTimeout(6500);
const snap = async (label) => {
  const r = await page.evaluate(() => {
    const v = window.__v; const by = { 0: 0, 1: 0, 2: 0, 3: 0 };
    for (const t of v.tileData.values()) { if (t.activeScale !== null && t.activeScale !== undefined) by[t.activeScale]++; }
    return { tiles: v.tileData.size, by, fetched: v.stats.bytes, reqs: v.stats.requests, pack: v.header.fileBytes, landmarks: v.landmarks.length, draw: document.getElementById('s-draw').textContent };
  });
  console.log(label, JSON.stringify(r));
  return r;
};
const s1 = await snap('boot:');
console.log('HUD:', await page.textContent('#s-fetched'), '|', await page.textContent('#s-ratio'), '|', await page.textContent('#s-lod'));
await page.screenshot({ path: 'C:/workspace/lqm-viewer/wgpu-near.png' });
await page.evaluate(() => { const v = window.__v; v.cam.target = [v.INIT.x, v.INIT.y + 5, v.INIT.z]; v.cam.offset = [750, 900, 1500]; });
await page.waitForTimeout(6000);
await snap('mid:');
await page.screenshot({ path: 'C:/workspace/lqm-viewer/wgpu-mid.png' });
await page.evaluate(() => { const v = window.__v; v.cam.target = [v.INIT.x, v.INIT.y + 5, v.INIT.z]; v.cam.offset = [1500, 3400, 4000]; });
await page.waitForTimeout(8000);
await snap('far:');
console.log('HUD far:', await page.textContent('#s-fetched'), '|', await page.textContent('#s-ratio'), '|', await page.textContent('#s-lod'), '|', await page.textContent('#s-draw'));
await page.screenshot({ path: 'C:/workspace/lqm-viewer/wgpu-far.png' });
await page.evaluate(() => { const v = window.__v; v.cam.target = [v.INIT.x, v.INIT.y + 5, v.INIT.z]; v.cam.offset = [200, 235, 400]; });
await page.waitForTimeout(6000);
await snap('back near:');
console.log('errors', errors.slice(0, 5));
await browser.close();
