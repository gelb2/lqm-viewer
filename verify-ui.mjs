import { chromium } from './node_modules/playwright-core/index.mjs';
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 200)); });
await page.goto('http://127.0.0.1:43970/', { waitUntil: 'load' });
await page.waitForTimeout(4500);
const cam = () => page.evaluate(() => { const v = window.__v; const o = v.camera.position.clone().sub(v.controls.target); return { dist: Math.round(o.length()), ty: Math.round(o.y / o.length() * 100) / 100, tx: Math.round(v.controls.target.x), tz: Math.round(v.controls.target.z), deg: document.getElementById('compassTxt').textContent, sb: document.getElementById('sb-label').textContent, tilt: document.getElementById('c-tilt').textContent }; });
const c0 = await cam(); console.log('initial', JSON.stringify(c0));
await page.click('#c-out'); await page.waitForTimeout(600); console.log('after zoom-out', JSON.stringify(await cam()));
await page.click('#c-tilt'); await page.waitForTimeout(800); console.log('after 2D', JSON.stringify(await cam()));
await page.click('#c-tilt'); await page.waitForTimeout(800); console.log('after 3D', JSON.stringify(await cam()));
// right-drag rotate on canvas
const box = await page.locator('#stage').boundingBox();
const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
await page.mouse.move(cx, cy); await page.mouse.down({ button: 'right' }); await page.mouse.move(cx + 180, cy + 30, { steps: 8 }); await page.mouse.up({ button: 'right' });
await page.waitForTimeout(400); console.log('after right-drag', JSON.stringify(await cam()));
// left-drag pan
await page.mouse.move(cx, cy); await page.mouse.down(); await page.mouse.move(cx + 120, cy + 40, { steps: 8 }); await page.mouse.up();
await page.waitForTimeout(400); console.log('after left-drag', JSON.stringify(await cam()));
// wheel zoom toward cursor
const dBefore = (await cam()).dist;
await page.mouse.move(cx + 200, cy); await page.mouse.wheel(0, -600); await page.waitForTimeout(500);
console.log('after wheel zoom', JSON.stringify(await cam()), 'was', dBefore);
// dblclick zoom
const dB = (await cam()).dist;
await page.mouse.dblclick(cx - 60, cy - 40); await page.waitForTimeout(800);
console.log('after dblclick', JSON.stringify(await cam()), 'was', dB);
// keyboard pan
const tB = await cam();
await page.keyboard.down('KeyW'); await page.waitForTimeout(600); await page.keyboard.up('KeyW'); await page.waitForTimeout(200);
const tA = await cam(); console.log('after W', tA.tx - tB.tx, tA.tz - tB.tz);
// compass click + home
await page.click('#compass'); await page.waitForTimeout(600); console.log('after compass', JSON.stringify(await cam()));
await page.click('#c-home'); await page.waitForTimeout(900); console.log('after home', JSON.stringify(await cam()));
await page.mouse.move(cx - 50, cy + 60); await page.waitForTimeout(150);
console.log('coord:', await page.textContent('#coord'));
await page.screenshot({ path: 'C:/workspace/lqm-viewer/ui.png' });
console.log('errors', errors.slice(0, 5));
await browser.close();
