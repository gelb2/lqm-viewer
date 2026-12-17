import { fileURLToPath } from 'node:url';
import { chromium } from './node_modules/playwright-core/index.mjs';
import { chromePath } from './tools/chrome.mjs';
const GPU_ARGS = process.env.FORCE_WEBGL
  ? ['--disable-features=WebGPU,Vulkan,WebGPUService', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']
  : ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-webgpu-adapter=swiftshader', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'];
const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: GPU_ARGS });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
await page.goto('http://127.0.0.1:' + (process.env.PORT || 43970) + '/', { waitUntil: 'load' });
await page.waitForTimeout(6500);
const snap = async (label) => {
  const r = await page.evaluate(() => {
    const v = window.__v, s = v.state, by = { 0: 0, 1: 0, 2: 0, 3: 0 };
    let loaded = 0;
    for (const t of Object.values(s.tiles)) { if (t.baseLoaded) loaded++; if (t.activeScale !== null) by[t.activeScale]++; }
    return { backend: v.backend, tiles: Object.keys(s.tiles).length, loaded, by, fetched: v.telemetry.bytes, reqs: v.telemetry.requests, pack: v.fileBytes, landmarks: v.landmarks.length, jobs: Object.keys(s.jobs).length, draw: document.getElementById('s-draw').textContent };
  });
  console.log(label, JSON.stringify(r));
  return r;
};
await snap('boot:');
console.log('HUD:', await page.textContent('#s-fetched'), '|', await page.textContent('#s-ratio'), '|', await page.textContent('#s-lod'));
await page.screenshot({ path: fileURLToPath(new URL('solid-near.png', import.meta.url)) });
await page.evaluate(() => { const v = window.__v; v.dispatch({ type: 'camera.fly', target: [v.INIT.x, v.INIT.y + 5, v.INIT.z], offset: [750, 900, 1500], now: performance.now(), dur: 1 }); });
await page.waitForTimeout(6000);
await snap('mid:');
await page.screenshot({ path: fileURLToPath(new URL('solid-mid.png', import.meta.url)) });
await page.evaluate(() => { const v = window.__v; v.dispatch({ type: 'camera.fly', target: [v.INIT.x, v.INIT.y + 5, v.INIT.z], offset: [1500, 3400, 4000], now: performance.now(), dur: 1 }); });
await page.waitForTimeout(8000);
await snap('far:');
console.log('HUD far:', await page.textContent('#s-fetched'), '|', await page.textContent('#s-ratio'), '|', await page.textContent('#s-lod'), '|', await page.textContent('#s-draw'));
await page.screenshot({ path: fileURLToPath(new URL('solid-far.png', import.meta.url)) });
await page.evaluate(() => { const v = window.__v; v.dispatch({ type: 'camera.fly', target: [v.INIT.x, v.INIT.y + 5, v.INIT.z], offset: [200, 235, 400], now: performance.now(), dur: 1 }); });
await page.waitForTimeout(6000);
await snap('back near:');
console.log('errors', errors.slice(0, 5));
await browser.close();
