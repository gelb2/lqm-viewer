// How many pixels to draw. Nearly all of a frame's cost is per pixel (the river, the facades, the finishing passes), and
// a phone has as many pixels as a desktop with a tenth of its power, so while the picture moves its size follows the
// time frames really take; once it stands still it is drawn once more, sharp.

const query = globalThis.location?.search || '';
/** A phone or tablet (or ?lite=1; ?lite=0 for none): shorter reflections and a slower river (water.js, glitter.js). */
export const LITE = /[?&]lite=1\b/.test(query) || (!/[?&]lite=0\b/.test(query) && !!globalThis.matchMedia?.('(pointer: coarse)').matches);
export const LEVELS = [1600000, 1150000, 800000, 570000, 400000];
const SLOW = 24, FAST = 18.5;   // ms between frames: too slow below 42 a second; keeping up with a 60 Hz screen

export function makePace(start = LITE ? 2 : 0) {
  let level = start, seen = [], calm = 0, ceiling = 0, holdUntil = -Infinity, raisedAt = -Infinity;
  let origin = start, before = 0, useless = 0;   // the level a run of drops began at, the time before the last, drops in vain
  return {
    get level() { return level; },
    /** Pixels for a frame in motion, or for one that stays. */
    pixels: moving => LEVELS[moving ? level : level >= 4 ? 1 : 0],
    /** The time a frame in motion took; `now` in ms. True if the level changed. */
    frame(ms, now) {
      if (!(ms > 0)) return false;
      // judged by the middle one of 14, or of those of a second and a half on a device too slow for that
      seen.push(ms); if (seen.length < 14 && (seen.length < 3 || seen.reduce((a, b) => a + b) < 1500)) return false;
      const mid = seen.sort((a, b) => a - b)[seen.length >> 1]; seen = [];
      if (before) {   // did the last drop help? if two in a row do not, the pixels are not to blame (a 30 Hz screen, the CPU)
        useless = mid > before * 0.88 && mid > SLOW ? useless + 1 : 0; before = 0;
        if (useless >= 2) { useless = 0; level = origin; holdUntil = now + 30000; return true; }
      }
      if (mid > SLOW && now >= holdUntil) {
        calm = 0; if (level === LEVELS.length - 1) return false;
        if (now - raisedAt < 12000) ceiling = Math.max(ceiling, level + 1);   // it was the last raise that was too much
        if (!useless) origin = level;
        before = mid; level = Math.min(LEVELS.length - 1, level + (mid > 48 ? 2 : 1)); return true;
      }
      calm = mid < FAST ? calm + 1 : 0;
      if (calm >= 5 && level > ceiling && now >= holdUntil) { calm = 0; level--; raisedAt = now; return true; }
      return false;
    },
  };
}
