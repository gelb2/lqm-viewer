// The clock: the time of day the city is lit for, and a time-lapse through it.
//
// A bar at the foot of the map: play / pause, the time (HH:MM) and the part of the day, the sun's path over the 24
// hours drawn on the day's own sky (scrub it to set the time) and the speed of the time-lapse (game minutes per
// second). ?t=HH:MM opens at that time, ?time=day|dusk|night at 13:00, 19:15, 22:30, and the default is 7:00, the
// morning the city goes to work in. The light itself comes from shading.js (lightAt, sunAt).
import { lightAt, sunAt, toneMap, START } from './shading.js';

const SPEEDS = [[1, '1분/초'], [10, '10분/초'], [60, '1시간/초'], [240, '4시간/초']];   // game minutes per second
const fmt = h => { const m = Math.floor(h * 60 + 1e-6) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
const elev = h => Math.asin(sunAt(h)[1]) * 180 / Math.PI;
const NOON = 12.53;

function startHour(search) {
  const t = /[?&]t=(\d{1,2}):?(\d{2})?\b/.exec(search);
  if (t) return Math.min(23.99, +t[1] + (+(t[2] || 0)) / 60);
  return START[(/[?&]time=(day|dusk|night)\b/.exec(search) || [0, 'dawn'])[1]];
}

// where the sun crosses the horizon, by bisection on either side of noon
function crossing(a, b) {
  for (let i = 0; i < 40; i++) { const m = (a + b) / 2; (elev(m) > 0) === (elev(a) > 0) ? a = m : b = m; }
  return (a + b) / 2;
}
const RISE = crossing(0.6, NOON), SET = crossing(NOON, 24.5);

// the part of the day, as one would say it
function phase(h, e) {
  const am = h < NOON && h > 0.6;
  if (e < -12) return h >= 3 && h < 12 ? ['새벽', 'moon'] : h >= 23 || h < 3 ? ['한밤', 'moon'] : ['밤', 'moon'];
  if (e < 0) return am ? ['여명', 'rise'] : ['저녁 어스름', 'set'];
  if (e < 12) return am ? ['해 뜰 무렵', 'rise'] : ['해 질 녘', 'set'];
  if (e < 35) return am ? ['아침', 'sun'] : ['오후', 'sun'];
  return ['한낮', 'sun'];
}

// the track: x is the clock (0..1440 minutes), y the sun's height from 70 degrees (top) to -45 (bottom)
const W = 1440, H = 60, E_TOP = 70, E_BOT = -45;
const Y = e => (E_TOP - e) / (E_TOP - E_BOT) * H, HY = Y(0);
const css = c => `rgb(${c.map(x => Math.round(x * 255)).join(',')})`;
const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
// the sun's own colour by its height: deep orange on the horizon, pale gold high up
const sunColour = e => mix([1.0, 0.52, 0.24], [1.0, 0.93, 0.72], Math.min(1, Math.max(0, e / 25)));

function trackSVG() {
  const zen = [], hor = [];
  for (let m = 0; m <= 1440; m += 20) {
    const L = lightAt(m / 60), o = (m / 1440 * 100).toFixed(2);
    zen.push(`<stop offset="${o}%" stop-color="${css(toneMap(L.skyZen, L.exposure))}"/>`);
    hor.push(`<stop offset="${o}%" stop-color="${css(toneMap(L.skyHor, L.exposure))}"/>`);
  }
  let d = '';
  for (let m = 0; m <= 1440; m += 5) d += (m ? 'L' : 'M') + m + ' ' + Y(elev(m / 60)).toFixed(2);
  const ticks = [3, 6, 9, 12, 15, 18, 21].map(h => `<line x1="${h * 60}" x2="${h * 60}" y1="${H - (h % 6 ? 3 : 6)}" y2="${H}"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
  <defs>
    <linearGradient id="tod-zen">${zen.join('')}</linearGradient>
    <linearGradient id="tod-hor">${hor.join('')}</linearGradient>
    <linearGradient id="tod-fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0.25" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity="1"/></linearGradient>
    <mask id="tod-low"><rect width="${W}" height="${HY}" fill="url(#tod-fade)"/></mask>
    <linearGradient id="tod-warm" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe7b0" stop-opacity=".38"/><stop offset="1" stop-color="#ffb070" stop-opacity="0"/></linearGradient>
    <radialGradient id="tod-dawn"><stop offset="0" stop-color="#ffc07a" stop-opacity=".75"/><stop offset=".45" stop-color="#ff9a6a" stop-opacity=".3"/><stop offset="1" stop-color="#ff9a6a" stop-opacity="0"/></radialGradient>
    <clipPath id="tod-up"><rect width="${W}" height="${HY}"/></clipPath>
    <clipPath id="tod-dn"><rect y="${HY}" width="${W}" height="${H - HY}"/></clipPath>
  </defs>
  <rect width="${W}" height="${HY}" fill="url(#tod-zen)"/>
  <rect width="${W}" height="${HY}" fill="url(#tod-hor)" mask="url(#tod-low)" opacity=".75"/>
  <rect y="${HY}" width="${W}" height="${H - HY}" fill="#070b12" opacity=".78"/>
  <g clip-path="url(#tod-up)">${[RISE, SET].map(h => `<ellipse cx="${h * 60}" cy="${HY}" rx="95" ry="${HY * 0.8}" fill="url(#tod-dawn)"/>`).join('')}</g>
  <path d="${d}L${W} ${HY}L0 ${HY}Z" fill="url(#tod-warm)" clip-path="url(#tod-up)"/>
  <path d="${d}" class="tod-arc" clip-path="url(#tod-up)"/>
  <path d="${d}" class="tod-arc lo" clip-path="url(#tod-dn)"/>
  <line x1="0" x2="${W}" y1="${HY}" y2="${HY}" class="tod-hz"/>
  <g class="tod-ticks">${ticks}</g>
</svg>`;
}

const ICON = {
  play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.2v9.6c0 .5.5.8.9.5l7.3-4.8c.4-.3.4-.8 0-1L5.9 2.7C5.5 2.4 5 2.7 5 3.2z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3" width="3" height="10" rx="1" fill="currentColor"/><rect x="9.5" y="3" width="3" height="10" rx="1" fill="currentColor"/></svg>',
};

const CSS = `
#tod { --glow: #ffd9a0; --sky: #1b2a44; position: absolute; left: 50%; bottom: calc(26px + env(safe-area-inset-bottom));
  transform: translateX(-50%); width: min(640px, calc(100% - 300px)); min-width: 420px; display: flex; align-items: center; gap: 12px;
  padding: 8px 10px 8px 8px; border-radius: 18px; color: #e9eef6; z-index: 5; user-select: none; touch-action: none;
  font: 500 13px/1 system-ui, -apple-system, 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif;
  background: linear-gradient(180deg, color-mix(in srgb, var(--sky) 34%, rgba(14,18,26,.80)), rgba(10,13,20,.86));
  border: 1px solid rgba(255,255,255,.09); box-shadow: 0 10px 30px rgba(0,0,0,.35), inset 0 1px 0 rgba(255,255,255,.06);
  backdrop-filter: blur(10px) saturate(1.2); -webkit-backdrop-filter: blur(10px) saturate(1.2); transition: background .6s; }
#tod button { font: inherit; color: inherit; cursor: pointer; border: 0; -webkit-tap-highlight-color: transparent; }
#tod-play { flex: none; width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; padding: 0;
  background: radial-gradient(circle at 50% 35%, rgba(255,255,255,.16), rgba(255,255,255,.05)); color: var(--glow);
  box-shadow: inset 0 0 0 1px rgba(255,255,255,.12); transition: box-shadow .3s, transform .15s; }
#tod-play svg { width: 16px; height: 16px; }
#tod-play:hover { transform: scale(1.05); }
#tod-play:active { transform: scale(.95); }
#tod.on #tod-play { box-shadow: inset 0 0 0 1px var(--glow), 0 0 14px -2px var(--glow); }
#tod-clock { flex: none; width: 74px; display: flex; flex-direction: column; gap: 5px; }
#tod-time { font: 600 22px/1 system-ui, sans-serif; letter-spacing: .5px; font-variant-numeric: tabular-nums; }
#tod-phase { font-size: 11px; color: var(--glow); opacity: .9; white-space: nowrap; display: flex; align-items: center; gap: 4px; }
#tod-phase i { width: 7px; height: 7px; border-radius: 50%; background: var(--glow); box-shadow: 0 0 6px var(--glow); flex: none; }
#tod-phase i.moon { background: transparent; box-shadow: inset -2px 1px 0 0 #dfe7ff; width: 8px; height: 8px; }
#tod-track { position: relative; flex: 1; height: 46px; border-radius: 10px; overflow: hidden;
  box-shadow: inset 0 0 0 1px rgba(255,255,255,.08); cursor: ew-resize; }
#tod-track svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
#tod-track .tod-arc { fill: none; stroke: rgba(255,240,210,.9); stroke-width: 1.4; vector-effect: non-scaling-stroke; }
#tod-track .tod-arc.lo { stroke: rgba(180,200,240,.22); stroke-dasharray: 2 3; }
#tod-track .tod-hz { stroke: rgba(255,255,255,.28); stroke-width: 1; vector-effect: non-scaling-stroke; }
#tod-track .tod-ticks line { stroke: rgba(255,255,255,.3); stroke-width: 1; vector-effect: non-scaling-stroke; }
#tod-cursor { position: absolute; top: 0; bottom: 0; width: 1px; margin-left: -.5px; pointer-events: none;
  background: linear-gradient(180deg, rgba(255,255,255,0), rgba(255,255,255,.55) 40%, rgba(255,255,255,.1)); }
#tod-sun { position: absolute; width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 50%; pointer-events: none;
  background: var(--sun); box-shadow: 0 0 0 2px rgba(255,255,255,.18), 0 0 12px 3px var(--sun), 0 0 28px 8px color-mix(in srgb, var(--sun) 45%, transparent); }
#tod-sun.down { background: transparent; box-shadow: inset 0 0 0 1.5px rgba(200,215,245,.55); }
.tod-mark { position: absolute; bottom: 3px; transform: translateX(-50%); font-size: 9px; color: rgba(225,232,245,.62);
  font-variant-numeric: tabular-nums; pointer-events: none; white-space: nowrap; }
.tod-mark b { font-weight: 400; opacity: .75; margin-right: 2px; }
#tod-slider { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; pointer-events: none; }
#tod-track:focus-within { box-shadow: inset 0 0 0 1px var(--glow); }
#tod-speed { flex: none; height: 30px; padding: 0 11px; border-radius: 15px; white-space: nowrap; font-size: 12px; font-variant-numeric: tabular-nums;
  background: rgba(255,255,255,.07); box-shadow: inset 0 0 0 1px rgba(255,255,255,.1); }
#tod-speed:hover { background: rgba(255,255,255,.12); }
#tod-speed span { opacity: .55; margin-left: 3px; }
@media (max-width: 760px) {
  #tod { width: calc(100% - 24px); min-width: 0; bottom: calc(42px + env(safe-area-inset-bottom)); gap: 8px; padding: 6px 8px 6px 6px; border-radius: 16px; }
  #tod-play { width: 36px; height: 36px; }
  #tod-clock { width: 58px; gap: 4px; }
  #tod-time { font-size: 18px; }
  #tod-phase { font-size: 10px; }
  #tod-track { height: 42px; }
  #tod-speed { padding: 0 9px; font-size: 11px; }
  #tod-speed span { display: none; }
}
`;

/** Mounts the bar in `stage`; `invalidate` asks for a frame. Call tick(now) once a frame, read light for the render. */
export function mountClock(stage, invalidate) {
  let hour = startHour(globalThis.location?.search || ''), playing = false, speed = 1, last = null;
  let cached = null, cachedHour = NaN, shownMin = -1;

  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const bar = document.createElement('div'); bar.id = 'tod';
  const pct = h => (h / 24 * 100).toFixed(3) + '%';
  bar.innerHTML = `<button id="tod-play"></button>
<div id="tod-clock"><span id="tod-time"></span><span id="tod-phase"><i></i><span></span></span></div>
<div id="tod-track">${trackSVG()}
  <span class="tod-mark" style="left:${pct(RISE)}"><b>해돋이</b>${fmt(RISE)}</span>
  <span class="tod-mark" style="left:${pct(SET)}"><b>해넘이</b>${fmt(SET)}</span>
  <i id="tod-cursor"></i><i id="tod-sun"></i>
  <input id="tod-slider" type="range" min="0" max="1439" step="1" aria-label="시각">
</div>
<button id="tod-speed" title="타임랩스 속도"></button>`;
  stage.appendChild(bar);
  const $ = s => bar.querySelector(s);
  const play = $('#tod-play'), time = $('#tod-time'), phaseIco = $('#tod-phase i'), phaseTxt = $('#tod-phase span'),
    slider = $('#tod-slider'), speedBtn = $('#tod-speed'), sun = $('#tod-sun'), cursor = $('#tod-cursor');
  // keep the map's own pointer and wheel handlers out of the bar
  for (const ev of ['pointerdown', 'wheel', 'dblclick', 'contextmenu']) bar.addEventListener(ev, e => e.stopPropagation());

  const showPlay = () => {
    play.innerHTML = playing ? ICON.pause : ICON.play;
    play.title = play.ariaLabel = playing ? '일시정지' : '타임랩스 재생';
    bar.classList.toggle('on', playing);
  };
  const showSpeed = () => {
    const label = SPEEDS[speed][1];
    speedBtn.innerHTML = label.replace('/초', '<span>/초</span>');
    speedBtn.ariaLabel = `타임랩스 속도 ${label}`;
  };
  const show = () => {
    const e = elev(hour), x = pct(hour);
    sun.style.left = cursor.style.left = x;
    sun.style.top = (Math.min(Y(e), H - 4) / H * 100).toFixed(2) + '%';
    sun.classList.toggle('down', e < -0.8);
    const min = Math.floor(hour * 60 + 1e-6) % 1440;
    if (min === shownMin) return;
    shownMin = min;
    time.textContent = fmt(hour);
    slider.value = String(min);
    const [name, kind] = phase(hour, e);
    phaseTxt.textContent = name;
    phaseIco.className = kind === 'moon' ? 'moon' : '';
    const L = lightAt(hour), sc = sunColour(e);
    bar.style.setProperty('--sky', css(toneMap(L.skyZen, L.exposure)));
    bar.style.setProperty('--sun', css(sc));
    bar.style.setProperty('--glow', kind === 'moon' ? '#c9d6ff' : css(mix(sc, [1, 1, 1], 0.15)));
  };
  play.onclick = () => { playing = !playing; last = null; showPlay(); invalidate(); };
  speedBtn.onclick = () => { speed = (speed + 1) % SPEEDS.length; showSpeed(); };
  slider.oninput = () => { hour = +slider.value / 60; show(); invalidate(); };
  // scrub: the pointer's place on the track is the time (the range input underneath keeps the keyboard)
  const track = $('#tod-track');
  const scrub = e => { const r = track.getBoundingClientRect(); hour = Math.min(1439, Math.max(0, Math.round((e.clientX - r.left) / r.width * 1440))) / 60; show(); invalidate(); };
  track.addEventListener('pointerdown', e => { track.setPointerCapture(e.pointerId); slider.focus({ preventScroll: true }); scrub(e); });
  track.addEventListener('pointermove', e => { if (track.hasPointerCapture(e.pointerId)) scrub(e); });
  slider.onkeydown = e => { if (e.key === ' ') { e.preventDefault(); play.onclick(); } };
  showPlay(); showSpeed(); show();

  return {
    get playing() { return playing; },
    get hour() { return hour; },
    set hour(h) { hour = ((h % 24) + 24) % 24; show(); invalidate(); },
    /** advances the time-lapse to `now` (ms) */
    tick(now) {
      if (playing && last !== null) { hour = (hour + Math.min(0.25, (now - last) / 1000) * SPEEDS[speed][0] / 60) % 24; show(); }
      last = playing ? now : null;
    },
    get light() {
      if (hour !== cachedHour) { cached = lightAt(hour); cachedHour = hour; }
      return cached;
    },
  };
}
