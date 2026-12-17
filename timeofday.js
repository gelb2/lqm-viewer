// The clock: the time of day the city is lit for, and a time-lapse through it.
//
// A bar at the foot of the map: play / pause, the time (HH:MM), a slider over the 24 hours and the speed of the
// time-lapse (game minutes per second). ?t=HH:MM opens at that time, ?time=day|dusk|night at 13:00, 19:15, 22:30, and
// the default is 7:00, the morning the city goes to work in. The light itself comes from shading.js (lightAt).
import { lightAt, START } from './shading.js';

const SPEEDS = [[1, '1분/초'], [10, '10분/초'], [60, '1시간/초'], [240, '4시간/초']];   // game minutes per second
const fmt = h => { const m = Math.floor(h * 60 + 1e-6) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };

function startHour(search) {
  const t = /[?&]t=(\d{1,2}):?(\d{2})?\b/.exec(search);
  if (t) return Math.min(23.99, +t[1] + (+(t[2] || 0)) / 60);
  return START[(/[?&]time=(day|dusk|night)\b/.exec(search) || [0, 'dawn'])[1]];
}

const CSS = `
#tod { position: absolute; left: 50%; bottom: 30px; transform: translateX(-50%); display: flex; align-items: center; gap: 8px;
  padding: 6px 10px; border-radius: 12px; background: rgba(18,24,33,.82); border: 1px solid #2c394b; color: #dbe6f3;
  font: 600 13px/1 system-ui, sans-serif; backdrop-filter: blur(4px); z-index: 5; user-select: none; touch-action: none; }
#tod button { height: 30px; min-width: 30px; border-radius: 8px; background: #1d2734; border: 1px solid #2c394b; color: inherit;
  font: inherit; cursor: pointer; padding: 0 8px; white-space: nowrap; }
#tod button:hover { background: #263345; }
#tod-time { font-variant-numeric: tabular-nums; min-width: 42px; text-align: center; font-size: 15px; }
#tod input { width: min(38vw, 320px); accent-color: #f2b07e; cursor: pointer; }
@media (max-width: 600px) { #tod { bottom: 44px; gap: 6px; padding: 5px 8px; } #tod input { width: 34vw; } }
`;

/** Mounts the bar in `stage`; `invalidate` asks for a frame. Call tick(now) once a frame, read light for the render. */
export function mountClock(stage, invalidate) {
  let hour = startHour(globalThis.location?.search || ''), playing = false, speed = 1, last = null;
  let cached = null, cachedHour = NaN;

  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const bar = document.createElement('div'); bar.id = 'tod';
  bar.innerHTML = `<button id="tod-play" title="타임랩스 재생" aria-label="타임랩스 재생">▶</button><span id="tod-time"></span>` +
    `<input id="tod-slider" type="range" min="0" max="1439" step="1" aria-label="시각"><button id="tod-speed" title="타임랩스 속도"></button>`;
  stage.appendChild(bar);
  const play = bar.querySelector('#tod-play'), time = bar.querySelector('#tod-time'), slider = bar.querySelector('#tod-slider'), speedBtn = bar.querySelector('#tod-speed');
  // keep the map's own pointer and wheel handlers out of the bar
  for (const ev of ['pointerdown', 'wheel', 'dblclick', 'contextmenu']) bar.addEventListener(ev, e => e.stopPropagation());

  const show = () => {
    time.textContent = fmt(hour);
    if (document.activeElement !== slider) slider.value = String(Math.floor(hour * 60) % 1440);
    play.textContent = playing ? '❚❚' : '▶';
    play.title = play.ariaLabel = playing ? '일시정지' : '타임랩스 재생';
    speedBtn.textContent = SPEEDS[speed][1];
  };
  play.onclick = () => { playing = !playing; last = null; show(); invalidate(); };
  speedBtn.onclick = () => { speed = (speed + 1) % SPEEDS.length; show(); };
  slider.oninput = () => { hour = +slider.value / 60; show(); invalidate(); };
  show();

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
