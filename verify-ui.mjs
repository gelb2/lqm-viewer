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
await page.waitForTimeout(5000);
const cam = () => page.evaluate(() => {
  const v = window.__v, c = v.state.camera, o = c.offset, r = v.camDist();
  return { dist: Math.round(r), ty: Math.round(o[1] / r * 100) / 100, tx: Math.round(c.target[0]), tz: Math.round(c.target[2]),
    deg: document.getElementById('compassTxt').textContent, sb: document.getElementById('sb-label').textContent, tilt: document.getElementById('c-tilt').textContent };
});
console.log('initial', JSON.stringify(await cam()));
await page.click('#c-out'); await page.waitForTimeout(700); console.log('zoom-out', JSON.stringify(await cam()));
await page.click('#c-tilt'); await page.waitForTimeout(900); console.log('2D', JSON.stringify(await cam()));
await page.click('#c-tilt'); await page.waitForTimeout(900); console.log('3D', JSON.stringify(await cam()));
const box = await page.locator('#stage').boundingBox();
const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
await page.mouse.move(cx, cy); await page.mouse.down({ button: 'right' }); await page.mouse.move(cx + 180, cy + 30, { steps: 8 }); await page.mouse.up({ button: 'right' });
await page.waitForTimeout(500); console.log('right-drag', JSON.stringify(await cam()));
await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx + 120, cy + 40, { steps: 8 }); await page.mouse.up();
await page.waitForTimeout(500); console.log('left-drag', JSON.stringify(await cam()));
const d0 = (await cam()).dist;
await page.mouse.move(cx + 200, cy); await page.mouse.wheel(0, -600); await page.waitForTimeout(600);
console.log('wheel', JSON.stringify(await cam()), 'was', d0);
const d1 = (await cam()).dist;
await page.mouse.dblclick(cx - 60, cy - 40); await page.waitForTimeout(900);
console.log('dblclick', JSON.stringify(await cam()), 'was', d1);
const t0 = await cam();
await page.keyboard.down('KeyW'); await page.waitForTimeout(600); await page.keyboard.up('KeyW'); await page.waitForTimeout(200);
const t1 = await cam(); console.log('W moved', t1.tx - t0.tx, t1.tz - t0.tz);
await page.click('#compass'); await page.waitForTimeout(700); console.log('compass', JSON.stringify(await cam()));
await page.click('#c-home'); await page.waitForTimeout(1000); console.log('home', JSON.stringify(await cam()));
await page.mouse.move(cx - 50, cy + 60); await page.waitForTimeout(200);
console.log('coord:', await page.textContent('#coord'));
await page.screenshot({ path: fileURLToPath(new URL('solid-ui.png', import.meta.url)) });
console.log('errors', errors.slice(0, 5));
await browser.close();
