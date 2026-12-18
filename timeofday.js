// The clock: the time of day the city is lit for, and a time-lapse through it.
//
// A quiet bar at the foot of the map: play / pause, the time (HH:MM) with the part of the day under it, a hairline
// over the 24 hours (brighter between sunrise and sunset; scrub it to set the time) and the speed of the time-lapse
// (game minutes per second); Space plays and pauses. ?t=HH:MM opens at that time, ?time=day|dusk|night at 13:00, 17:36, 22:30, and the
// default is 8:06, the morning the city goes to work in, with the time-lapse already playing on load. The light itself comes from shading.js (lightAt, sunAt).
import { lightAt, sunAt, START, NOON } from './shading.js';

const SPEEDS = [[1, '1분/초'], [10, '10분/초'], [60, '1시간/초'], [240, '4시간/초']];   // game minutes per second
const fmt = h => { const m = Math.floor(h * 60 + 1e-6) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
const elev = h => Math.asin(sunAt(h)[1]) * 180 / Math.PI;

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
  if (e < -6) return h >= 4 && h < NOON ? '새벽' : '밤';
  if (e < 10) return h < NOON ? '새벽' : '저녁';
  if (e < 30) return h < NOON ? '아침' : '오후';
  return '낮';
}

const pct = h => (h / 24 * 100).toFixed(3) + '%';
const ICON = {
  play: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.8v8.4L10 6z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 2h2v8H3zM7 2h2v8H7z" fill="currentColor"/></svg>',
};

const CSS = `
#tod { position: absolute; left: 50%; bottom: calc(24px + env(safe-area-inset-bottom)); transform: translateX(-50%);
  width: min(620px, calc(100% - 320px)); min-width: 440px; height: 48px; box-sizing: border-box; padding: 0 16px 0 8px;
  display: flex; align-items: center; gap: 14px; z-index: 5; user-select: none; touch-action: none;
  color: rgba(255,255,255,.92); font: 400 12px/1 -apple-system, system-ui, 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif;
  background: rgba(16,18,22,.66); border: 1px solid rgba(255,255,255,.07); border-radius: 10px;
  backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); }
#tod button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; -webkit-tap-highlight-color: transparent; }
#tod button:focus-visible { outline: 1px solid rgba(255,255,255,.5); outline-offset: 2px; }
#tod-play { flex: none; width: 32px; height: 32px; display: grid; place-items: center; border-radius: 6px; opacity: .85; transition: opacity .15s, background .15s; }
#tod-play:hover { opacity: 1; background: rgba(255,255,255,.06); }
#tod-play svg { width: 11px; height: 11px; }
#tod-clock { flex: none; width: 50px; display: flex; flex-direction: column; gap: 4px; }
#tod-time { font-size: 17px; font-weight: 300; letter-spacing: .01em; font-variant-numeric: tabular-nums; }
#tod-phase { font-size: 10px; color: rgba(255,255,255,.45); letter-spacing: .04em; }
#tod-track { position: relative; flex: 1; height: 100%; cursor: ew-resize; }
#tod-line, #tod-day { position: absolute; top: 19px; height: 1px; pointer-events: none; }
#tod-line { left: 0; right: 0; background: rgba(255,255,255,.16); }
#tod-day { background: rgba(255,255,255,.62); }
#tod-hours { position: absolute; left: 0; right: 0; top: 28px; pointer-events: none; }
#tod-hours span { position: absolute; transform: translateX(-50%); font-size: 9px; color: rgba(255,255,255,.32); font-variant-numeric: tabular-nums; }
#tod-hours span:first-child { transform: none; }
#tod-hours span:last-child { transform: translateX(-100%); }
#tod-knob { position: absolute; top: 19.5px; width: 9px; height: 9px; margin: -4.5px 0 0 -4.5px; border-radius: 50%; pointer-events: none;
  background: #fff; box-shadow: 0 0 0 3px rgba(16,18,22,.9); transition: transform .12s; }
#tod-track:active #tod-knob { transform: scale(1.3); }
#tod-slider { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; pointer-events: none; }
#tod-track:focus-within #tod-knob { box-shadow: 0 0 0 3px rgba(16,18,22,.9), 0 0 0 4px rgba(255,255,255,.5); }
#tod-speed { flex: none; font-size: 11px; color: rgba(255,255,255,.55); font-variant-numeric: tabular-nums; white-space: nowrap;
  min-width: 48px; text-align: right; transition: color .15s; }
#tod-speed:hover { color: rgba(255,255,255,.92); }
@media (max-width: 760px) {
  #tod { width: calc(100% - 24px); min-width: 0; bottom: calc(40px + env(safe-area-inset-bottom)); gap: 10px; padding: 0 12px 0 4px; }
  #tod-hours span:nth-child(even) { display: none; }
}
`;

/** Mounts the bar in `stage`; `invalidate` asks for a frame. Call tick(now) once a frame, read light for the render. */
export function mountClock(stage, invalidate) {
  let hour = startHour(globalThis.location?.search || ''), playing = true, speed = 1, last = null;
  let cached = null, cachedHour = NaN, shownMin = -1;

  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const bar = document.createElement('div'); bar.id = 'tod';
  bar.innerHTML = `<button id="tod-play"></button>
<div id="tod-clock"><span id="tod-time"></span><span id="tod-phase"></span></div>
<div id="tod-track" title="해 뜨는 시각 ${fmt(RISE)} · 해 지는 시각 ${fmt(SET)}">
  <i id="tod-line"></i><i id="tod-day" style="left:${pct(RISE)};width:calc(${pct(SET)} - ${pct(RISE)})"></i>
  <div id="tod-hours">${[0, 6, 12, 18, 24].map(h => `<span style="left:${pct(h)}">${String(h).padStart(2, '0')}</span>`).join('')}</div>
  <input id="tod-slider" type="range" min="0" max="1439" step="1" aria-label="시각"><i id="tod-knob"></i>
</div>
<button id="tod-speed" title="타임랩스 속도"></button>`;
  stage.appendChild(bar);
  const $ = s => bar.querySelector(s);
  const play = $('#tod-play'), time = $('#tod-time'), phaseEl = $('#tod-phase'), slider = $('#tod-slider'),
    speedBtn = $('#tod-speed'), knob = $('#tod-knob'), track = $('#tod-track');
  // keep the map's own pointer and wheel handlers out of the bar
  for (const ev of ['pointerdown', 'wheel', 'dblclick', 'contextmenu']) bar.addEventListener(ev, e => e.stopPropagation());

  const showPlay = () => {
    play.innerHTML = playing ? ICON.pause : ICON.play;
    play.title = play.ariaLabel = playing ? '일시정지' : '타임랩스 재생';
  };
  const showSpeed = () => { speedBtn.textContent = SPEEDS[speed][1]; speedBtn.ariaLabel = `타임랩스 속도 ${SPEEDS[speed][1]}`; };
  const show = () => {
    knob.style.left = pct(hour);
    const min = Math.floor(hour * 60 + 1e-6) % 1440;
    if (min === shownMin) return;
    shownMin = min;
    time.textContent = fmt(hour);
    slider.value = String(min);
    phaseEl.textContent = phase(hour, elev(hour));
  };
  play.onclick = () => { playing = !playing; last = null; showPlay(); invalidate(); };
  speedBtn.onclick = () => { speed = (speed + 1) % SPEEDS.length; showSpeed(); };
  slider.oninput = () => { hour = +slider.value / 60; show(); invalidate(); };
  // scrub: the pointer's place on the track is the time (the range input underneath keeps the keyboard)
  const scrub = e => { const r = track.getBoundingClientRect(); hour = Math.min(1439, Math.max(0, Math.round((e.clientX - r.left) / r.width * 1440))) / 60; show(); invalidate(); };
  track.addEventListener('pointerdown', e => { track.setPointerCapture(e.pointerId); slider.focus({ preventScroll: true }); scrub(e); });
  track.addEventListener('pointermove', e => { if (track.hasPointerCapture(e.pointerId)) scrub(e); });
  // Space plays and pauses from anywhere on the page, as in a video player, except while typing. It is taken before a
  // focused button sees it, so it never also presses that button.
  const typing = t => t && (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && t.type !== 'range'));
  addEventListener('keydown', e => {
    if (e.code !== 'Space' || typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault(); e.stopPropagation();
    if (!e.repeat) play.onclick();
  }, true);
  addEventListener('keyup', e => { if (e.code === 'Space' && !typing(e.target)) e.preventDefault(); }, true);
  showPlay(); showSpeed(); show();

  return {
    bar,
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
