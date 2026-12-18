// The weather: clear to downpour, chosen at the end of the clock's bar (timeofday.js). It bends the clock's light
// (weatherLight) and tells the shaders how hard it rains and how wet things are (shading.js RAINFALL, WETNESS); the
// falling drops are drawn on a canvas of their own over the map. A change comes on over a few seconds, the ground
// dries slower than the rain stops. ?weather=cloudy|drizzle|rain|heavy opens in it.
import { level } from './shading.js';

const CLOUD = '<path d="M4.6 10.4h6.5a2.4 2.4 0 0 0 .3-4.8 3.6 3.6 0 0 0-6.9-.6 2.75 2.75 0 0 0 .1 5.4z"/>';
// label, cloud cover, rain, icon (16 px, drawn in strokes)
const modes = {
  clear: ['맑음', 0, 0, '<circle cx="8" cy="8" r="2.7"/><path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1"/>'],
  cloudy: ['흐림', .74, 0, `<g transform="translate(0 1)">${CLOUD}</g>`],
  drizzle: ['이슬비', .8, .22, CLOUD + '<path d="M6 12.4v.9M10 12.4v.9"/>'],
  rain: ['비', .93, .6, CLOUD + '<path d="M5.6 12.3l-.6 2M8.3 12.3l-.6 2M11 12.3l-.6 2"/>'],
  heavy: ['폭우', 1, 1, CLOUD + '<path d="M4.9 12l-1 3M7.1 12l-1 3M9.3 12l-1 3M11.5 12l-1 3"/>'],
};
const icon = id => `<svg viewBox="0 0 16 16" aria-hidden="true">${modes[id][3]}</svg>`;

const CSS = `
#wx { position: relative; flex: none; height: 100%; display: flex; align-items: center; padding-left: 13px; }
#wx::before { content: ''; position: absolute; left: 0; top: 14px; bottom: 14px; width: 1px; background: rgba(255,255,255,.12); }
#wx svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.15; stroke-linecap: round; stroke-linejoin: round; }
#tod #wx-now { display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 8px; margin-right: -8px; border-radius: 6px; font-size: 11px;
  white-space: nowrap; color: rgba(255,255,255,.72); transition: color .15s, background .15s; }
#wx-now span { min-width: 31px; text-align: left; }
#tod #wx-now:hover, #tod #wx-now[aria-expanded=true] { color: rgba(255,255,255,.95); background: rgba(255,255,255,.06); }
#wx-menu { position: absolute; right: -17px; bottom: calc(100% + 9px); display: flex; gap: 2px; padding: 5px; border-radius: 10px;
  background: rgba(16,18,22,.88); border: 1px solid rgba(255,255,255,.07);
  opacity: 0; transform: translateY(4px); visibility: hidden; transition: opacity .15s, transform .15s, visibility .15s; }
#wx-menu.open { opacity: 1; transform: none; visibility: visible; }
#tod #wx-menu button { width: 50px; height: 48px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
  border-radius: 6px; font-size: 10px; color: rgba(255,255,255,.5); transition: color .15s, background .15s; }
#tod #wx-menu button:hover { color: rgba(255,255,255,.92); }
#tod #wx-menu button[aria-checked=true] { color: #fff; background: rgba(255,255,255,.1); }
@media (max-width: 760px) {
  #wx { padding-left: 7px; } #wx-now span { display: none; } #tod #wx-now { width: 32px; padding: 0; justify-content: center; margin-right: -6px; }
  #wx-menu { right: -13px; }
}
@media (prefers-reduced-motion: reduce) { #wx-menu { transition: none; } }
`;
const scale = (v, k) => v.map(x => x * k);
/** The clock's light under this much cloud (0..1), rain (0..1) and wetness (0..1). */
export function weatherLight(light, cloud, rain, wet) {
  if (!cloud && !wet && !rain) return light;
  const l = { ...light, rain, wet, overcast: cloud }, sun = 1 - cloud * .98;
  l.sun = scale(light.sun, sun); l.halo = scale(light.halo, sun); l.fill = scale(light.fill, sun);
  l.glare *= sun * sun; l.glow *= sun;
  l.hazeDensity += .00008 * cloud + .00036 * rain;
  l.cloud = light.cloud.map(x => x - .37 * cloud);
  // the colour goes out of the sky, not its light: what the sun no longer sends straight down comes from all of it
  for (const key of ['skyZen', 'skyHor', 'zenith', 'horizon', 'low', 'air', 'haze', 'cloudDark', 'hemiSky', 'envSky']) {
    const v = light[key], mean = .25 * v[0] + .6 * v[1] + .15 * v[2], k = key === 'hemiSky' || key === 'envSky' ? 1.22 - .30 * rain : .96 - .24 * rain;
    l[key] = v.map((x, i) => x * (1 - cloud) + mean * [.94, .985, 1.04][i] * cloud * k);
  }
  // after dark a low ceiling gives the city its own light back
  const lit = cloud * light.street;
  const glow = { skyZen: .030, skyHor: .040, zenith: .030, horizon: .040, low: .026, air: .034, haze: .040, cloudDark: .022, hemiSky: .034 };
  for (const key in glow) l[key] = l[key].map((x, i) => x + glow[key] * [1.08, .95, .97][i] * lit);
  l.cityGlow = scale(light.cityGlow, 1 - .75 * cloud);
  // the far trees carry their light baked in: dim them as the near ones are
  const was = level(light), now = level(l);
  l.gain = light.gain.map((x, i) => x * now[i] / was[i]);
  return l;
}

/** Puts the choice into `bar` and the rain over `stage`; `invalidate` asks for a frame. Returns (the clock's light, the
 * camera's distance, how steeply it looks down 0..1) => the light to draw with. */
export function mountWeather(stage, bar, invalidate) {
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const asked = new URLSearchParams(location.search).get('weather');
  let mode = Object.hasOwn(modes, asked) ? asked : 'clear';
  const box = document.createElement('div'); box.id = 'wx';
  box.innerHTML = `<button id="wx-now" aria-haspopup="true" aria-controls="wx-menu"></button>
<div id="wx-menu" role="radiogroup" aria-label="날씨">${Object.entries(modes).map(([id, m]) => `<button role="radio" data-id="${id}">${icon(id)}${m[0]}</button>`).join('')}</div>`;
  bar.appendChild(box);
  const current = box.querySelector('#wx-now'), menu = box.querySelector('#wx-menu'), items = [...menu.children];
  const show = () => {
    current.innerHTML = `${icon(mode)}<span>${modes[mode][0]}</span>`;
    current.title = current.ariaLabel = `날씨: ${modes[mode][0]}`;
    for (const b of items) { const on = b.dataset.id === mode; b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; }
  };
  const open = on => { menu.classList.toggle('open', on); current.setAttribute('aria-expanded', on); };
  current.onclick = () => open(!menu.classList.contains('open'));
  addEventListener('pointerdown', e => { if (!box.contains(e.target)) open(false); }, true);
  box.addEventListener('keydown', e => {
    if (e.key === 'Escape') { if (menu.classList.contains('open')) { open(false); current.focus(); e.stopPropagation(); } return; }
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key], at = items.indexOf(document.activeElement);
    if (d && at >= 0) { const b = items[(at + d + items.length) % items.length]; choose(b.dataset.id); b.focus(); }
    e.stopPropagation();   // not for the map
  });
  for (const b of items) b.onclick = () => { choose(b.dataset.id); open(false); };
  show(); open(false);

  const layer = document.createElement('canvas');
  layer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1;display:none';
  stage.append(layer);
  const ctx=layer.getContext('2d');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  let [,cloud,rain]=modes[mode], wet=Math.sqrt(rain), zoom=1, fall=1, bright=1;
  let start=0, from, frame=0, painted=-100;
  const drops=Array.from({length:1600},()=>[Math.random(),Math.random(),Math.random()]);
  function draw(now) {
    const w=stage.clientWidth,h=stage.clientHeight;
    const ratio=Math.min(1,1100/Math.max(w,h,1));
    if(layer.width!==Math.round(w*ratio)||layer.height!==Math.round(h*ratio)){
      layer.width=Math.round(w*ratio);layer.height=Math.round(h*ratio);
    }
    ctx.setTransform(ratio,0,0,ratio,0,0);
    ctx.clearRect(0,0,w,h);
    const t=reduced.matches?0:now*.001;
    const count=Math.min(drops.length,w*h*.00145*rain);
    for(let k=0;k<3;k++){
      ctx.beginPath();
      for(let i=k;i<count;i+=3){
        const [a,b,s]=drops[i], dist=t*(290+k*155+120*s);
        const x=((a*(w+40)-dist*.18)%(w+40)+w+40)%(w+40)-20;
        const y=(b*(h+60)+dist)%(h+60)-30;
        const len=(5+6*k+7*s)*(.55+.65*rain)*zoom*fall;
        ctx.moveTo(x,y);ctx.lineTo(x-len*.18,y+len);
      }
      ctx.lineWidth=.65+k*.27;
      ctx.strokeStyle='rgba(205,228,245,'+((.10+.052*k)*zoom*bright)+')';
      ctx.stroke();
    }
  }
  function wake(){if(!frame&&!document.hidden)frame=requestAnimationFrame(tick)}
  function tick(now){
    frame=0;
    if(from){
      const a=Math.min(1,Math.max(0,(now-start)/2800)), f=a*a*(3-2*a);
      const [,c,r]=modes[mode];
      cloud=from[0]+(c-from[0])*f;
      rain=from[1]+(r-from[1])*f;
      const target=Math.sqrt(r), dry=target<from[2];
      const u=dry?Math.min(1,Math.max(0,(now-start-1400)/13000)):f;
      wet=from[2]+(target-from[2])*u;
      if(a===1&&u===1){cloud=c;rain=r;wet=target;from=null}
      invalidate();
    }
    if(rain>.001){
      layer.style.display='block';
      if(now-painted>=32||reduced.matches){draw(now);painted=now}
    }else layer.style.display='none';
    if(from || (rain>.001&&!reduced.matches))wake();
  }
  function choose(id) {
    if (id === mode) return;
    mode = id; show();
    from = [cloud, rain, wet]; start = performance.now();
    const url = new URL(location.href); if (id === 'clear') url.searchParams.delete('weather'); else url.searchParams.set('weather', id);
    history.replaceState(history.state, '', url); wake();
  }
  document.addEventListener('visibilitychange',wake);
  reduced.addEventListener('change',wake);
  window.addEventListener('resize',wake);
  wake();
  return (light, distance, down) => {
    zoom = Math.max(.32, Math.min(1, 1400 / Math.max(1, distance)));
    fall = Math.max(.25, Math.sqrt(Math.max(0, 1 - down * down)));   // seen from above the drops come at no length
    const l = weatherLight(light, cloud, rain, wet);
    bright = .5 + .5 * Math.min(1, level(l)[1] / .25);   // drops show the light there is
    return l;
  };
}
