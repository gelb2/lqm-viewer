// Building walls up close. A wall is one flat quad; everything on it is worked out per pixel from the bays and storeys
// baked into its vertices, in metres, along the ray of sight:
//  - an opening is really deep: the ray goes on to the glass behind the wall or meets the side of the opening, and the
//    sun reaches the glass only past its edges;
//  - behind the glass is a room (after van Dongen, "Interior Mapping", 2008): walls, floor, ceiling, some curtains;
//  - what stands out of the wall (outdoor air conditioners, shop signs) is a box the ray can meet before the wall, and
//    throws a shadow on it;
//  - rain has run down from sills and parapets, and shops carry their trade in Hangul (wordMips).
// Beyond the distance where a window is a pixel or two the wall is its mean colour, as in the far boxes.
import { toWGSL } from './glsl.js';
import { FRAMES, FAM_COVER, GLASS_ALB, SUN_K } from './shading.js';

// the first 40 stand over shops on the ground, the rest on the floors above
const WORDS = ['약국', '치킨', '부동산', '편의점', '미용실', '세탁소', '분식', '카페', '식당', '정육점', '문구', '안경',
  '꽃집', '철물점', '인테리어', '사진관', '과일', '빵집', '국밥', '칼국수', '냉면', '삼겹살', '족발·보쌈', '횟집',
  '곱창', '호프', '마트', '반찬', '수선', '컴퓨터 수리', '휴대폰', '커피', '떡집', '만두', '김밥', '돈까스',
  '중화요리', '초밥', '쌀국수', '열쇠·도장', '치과', '한의원', '내과의원', '피부과', '영어학원', '수학학원', '태권도', '당구장',
  'PC방', '헬스', '필라테스', '네일', '노래방', '동물병원', '서점', '피아노', '미술학원', '독서실', '고시원', '법무사',
  '세무회계', '건축사사무소', '요가', '스터디카페'];
/** The signs' words, white on black, 4 x 16 cells of 256 x 64: canvases for the levels of a mipmap. */
export function wordMips() {
  const c = document.createElement('canvas'); c.width = c.height = 1024;
  const g = c.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, 1024, 1024);
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  WORDS.forEach((w, i) => {
    g.font = `${i % 3 ? 800 : 700} 46px "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", "Noto Sans CJK KR", sans-serif`;
    g.fillText(w, (i % 4) * 256 + 128, (i >> 2) * 64 + 34, 236);
  });
  const out = [c];
  for (let s = 512; s >= 1; s >>= 1) {
    const d = document.createElement('canvas'); d.width = d.height = s;
    const h = d.getContext('2d'); h.imageSmoothingQuality = 'high'; h.drawImage(out[out.length - 1], 0, 0, s, s); out.push(d);
  }
  return out;
}

// boards of shop signs: more white, black and dark ones than bright
const BOARDS = [[0.62, 0.61, 0.57], [0.035, 0.035, 0.04], [0.40, 0.055, 0.045], [0.05, 0.11, 0.30], [0.60, 0.59, 0.55], [0.06, 0.19, 0.10],
  [0.55, 0.36, 0.06], [0.10, 0.07, 0.055], [0.62, 0.61, 0.57], [0.42, 0.16, 0.04], [0.05, 0.16, 0.20], [0.17, 0.06, 0.17]];
const v3 = a => `vec3(${a.map(x => x.toFixed(5)).join(', ')})`;
const table = (type, name, list) => `${type} ${name}(float k) {\n${list.map((x, i) => `  if (k < ${i}.5) { return ${x}; }`).join('\n')}\n  return ${list[list.length - 1]};\n}\n`;
const SRC = table('vec3', 'frameOf', FRAMES.map(v3)) + table('vec3', 'signOf', BOARDS.map(v3)) + table('float', 'coverOf', FAM_COVER.map(x => x.toFixed(3))) + `
const float FAR_LIT = 0.62;   // a lit window from afar: what comes through glass and curtains
float rectM(vec2 p, vec2 lo, vec2 hi, vec2 w) {
  vec2 a = smoothstep(lo - w, lo + w, p);
  vec2 b = vec2(1.0) - smoothstep(hi - w, hi + w, p);
  return a.x * a.y * b.x * b.y;
}
float lineM(float x, float c, float w, float f) {
  return 1.0 - smoothstep(w - f, w + f, abs(x - c));
}
// shade() with the sun let through in part
vec3 litBy(vec3 alb, vec3 n, float sun) {
  return alb * (SUN_COL * (max(dot(n, SUN_DIR), 0.0) * sun * (1.0 - ${SUN_K.toFixed(3)} * OCC)) + ambient(n));
}
// a ray from a (in front of the wall) to b (on it) and a box over lo..hi: 0 past it, 1 its front, 2 a flank, 3 top or bottom
float boxHit(vec2 a, vec2 b, vec2 lo, vec2 hi) {
  vec2 d = b - a;
  vec2 e = d + (vec2(1.0) - step(vec2(0.00001), abs(d))) * 0.00001;
  vec2 p = (lo - a) / e;
  vec2 q = (hi - a) / e;
  vec2 s = min(p, q);
  vec2 f = max(p, q);
  float into = max(s.x, s.y);
  float away = min(f.x, f.y);
  if (into > away || away < 0.0 || into > 1.0) { return 0.0; }
  if (into <= 0.0) { return 1.0; }
  if (s.x > s.y) { return 2.0; }
  return 3.0;
}
// The opening of a bay: its rectangle as shares of the bay and the storey, and in x, times 4, its kind: 0 none,
// 1 window, 2 the glazed balcony of a flat, 3 ribbon, 4 curtain wall, 5 shop, 6 piloti, 7 door, 8 stair window.
// blind: the side of a house towards its neighbours, with few openings.
vec4 opening(float fam, float gf, float bay, float fl, float sd, float blind) {
  float ct = hash21(vec2(bay * 1.37 + sd * 0.71, sd * 3.1 + 7.0));
  if (fl < 0.0 || fam > 4.5) { return vec4(0.0); }
  if (fl < 1.0) {
    if (gf > 0.5 && gf < 1.5) { return vec4(20.04, -0.2, 0.96, 0.70); }
    if (gf > 1.5 && gf < 2.5) { return vec4(24.07, -0.2, 0.93, 0.86); }
    if (gf > 2.5 && ct > 0.70) { return vec4(28.36, -0.2, 0.64, 0.74); }
  }
  if (fam < 0.5) {
    float c = ct;
    if (blind > 0.5) { c = ct * 0.40; }
    if (c < 0.16) { return vec4(0.0); }
    if (c < 0.27) { return vec4(4.37, 0.56, 0.63, 0.80); }
    if (c < 0.52) { return vec4(4.27, 0.34, 0.73, 0.80); }
    if (c < 0.74) { return vec4(4.16, 0.32, 0.84, 0.80); }
    if (c < 0.90) { return vec4(8.10, 0.06, 0.90, 0.84); }
    return vec4(32.40, 0.16, 0.60, 0.94);
  }
  if (fam < 1.5) {
    if (ct < 0.16) { return vec4(4.36, 0.56, 0.64, 0.80); }
    if (ct < 0.28) { return vec4(4.24, 0.34, 0.76, 0.82); }
    return vec4(8.05, 0.05, 0.95, 0.86);
  }
  if (fam < 2.5) {
    if (ct < 0.10) { return vec4(0.0); }
    if (fract(sd * 0.37) < 0.45) { return vec4(4.14, 0.28, 0.86, 0.80); }
    return vec4(12.03, 0.30, 0.97, 0.82);
  }
  if (fam < 3.5) { return vec4(15.9, 0.0, 1.1, 1.1); }
  if (ct < 0.45) { return vec4(4.08, 0.68, 0.92, 0.86); }
  return vec4(0.0);
}
// the side of a house towards its neighbours
float blindSide(vec3 n, float sd) {
  return step(hash21(vec2(floor(atan(n.z, n.x) * 1.27324 + 0.37), sd)), 0.35);
}
// The lamp behind the opening of a bay: its colour times its brightness, 0 while it is off. The one answer to "is this
// window lit", close by (facade) and far away (lightsAfar).
vec3 lampOf(float kind, float bay, float fl, float sd) {
  float id = hash21(vec2(bay + sd * 0.37, fl * 1.7 + sd * 0.11));
  float u = 1.0 - fract(id * 7.3);
  if (kind > 3.5 && kind < 4.5) { u = hash21(vec2(floor(bay / 5.0) * 3.1 + sd, fl * 2.3)); }   // an office floor is lit by the room, not by the pane
  float on = switchOn(LAMPS, u / 0.34) * (0.40 + 0.55 * fract(id * 23.0));
  if (kind > 4.5 && kind < 5.5) { on = switchOn(SHOPS, u / 0.8) * (0.35 + 0.5 * fract(id * 23.0)); }
  // Korean rooms: mostly daylight-white tubes and panels, some neutral white, a few warm lamps
  float tone = fract(id * 41.0);
  vec3 hue = mix(vec3(0.80, 0.90, 1.0), vec3(1.0, 0.91, 0.76), step(0.58, tone));
  return mix(hue, vec3(1.0, 0.72, 0.43), step(0.80, tone)) * on;
}
// One of the four cells a cell is made of
vec2 cellIn(vec2 c, float level, float sd) {
  float h = hash21(c * 0.73 + vec2(level * 5.3 + sd * 0.17, level * 1.9));
  return c * 2.0 + vec2(step(0.5, h), step(0.5, fract(h * 2.0)));
}
// Of every 2^level by 2^level bays and storeys one window speaks for all, the same one at every coarser level it stays in
vec3 lightsAt(vec2 uvw, vec2 fw, float level, float fam, float gf, float roofLine, float sd, float blind) {
  vec2 c = floor(uvw / exp2(level));
  if (level > 4.5) { c = cellIn(c, 5.0, sd); }
  if (level > 3.5) { c = cellIn(c, 4.0, sd); }
  if (level > 2.5) { c = cellIn(c, 3.0, sd); }
  if (level > 1.5) { c = cellIn(c, 2.0, sd); }
  if (level > 0.5) { c = cellIn(c, 1.0, sd); }
  if (roofLine > 0.0 && c.y + 0.9 > roofLine) { return vec3(0.0); }
  vec4 r = vec4(4.20, 0.25, 0.80, 0.80);             // a far box (fam 9) has the same window everywhere
  if (fam < 8.5) { r = opening(fam, gf, c.x, c.y, sd, blind); }
  float kind = floor((r.x + 0.5) / 4.0);
  if (kind < 0.5 || kind > 5.5) { return vec3(0.0); }
  r.x = r.x - 4.0 * kind;
  vec2 d = (uvw - c - (r.xy + r.zw) * 0.5) / max((r.zw - r.xy) * 0.55, fw * 0.75);
  return lampOf(kind, c.x, c.y, sd) * exp(-dot(d, d));
}
// The lit windows of a wall whose windows are about a pixel or less: points of light where there really are lit windows,
// never closer than a few pixels to each other, so that they neither swim nor merge.
vec3 lightsAfar(vec2 uvw, vec2 fw, float fam, float gf, float roofLine, float sd, float blind) {
  float level = clamp(log2(max(fw.x, fw.y) * 3.2), 0.0, 4.99);
  float l = floor(level);
  float k = smoothstep(0.2, 0.8, level - l);
  if (k <= 0.0) { return lightsAt(uvw, fw, l, fam, gf, roofLine, sd, blind); }
  vec3 next = lightsAt(uvw, fw, l + 1.0, fam, gf, roofLine, sd, blind);
  if (k >= 1.0) { return next; }
  return mix(lightsAt(uvw, fw, l, fam, gf, roofLine, sd, blind), next, k);
}
// is there a sign at the foot of this bay, on a floor above a shop?
float signAbove(float fam, float gf, float bay, float fl, float sd) {
  return step(1.0, fl) * step(fl, 3.0) * step(0.5, gf) * step(gf, 1.5) * step(fam, 2.5) * step(hash21(vec2(bay * 1.9 + sd, fl * 3.7 + 0.5)), 0.30);
}
// an outdoor air conditioner under the window of this bay, in metres from the corner of bay and storey; w = 0: none
vec4 coolerOf(float fam, float gf, float bay, float fl, float sd, float blind, vec2 m) {
  vec4 o = opening(fam, gf, bay, fl, sd, blind);
  float k = floor((o.x + 0.5) / 4.0);
  float h = hash21(vec2(bay * 2.3 + sd * 0.19, fl * 5.1 + sd * 0.53));
  if (k < 0.5 || k > 1.5 || o.y > 0.5 || h > 0.42 || fl < 1.0 || m.x < 2.2 || signAbove(fam, gf, bay, fl, sd) > 0.5) { return vec4(0.0); }
  float x = mix(0.55, m.x - 1.4, fract(h * 37.0));
  float y = o.y * m.y - 0.74;
  return vec4(x, y, x + 0.82, y + 0.58);
}
// The room behind the glass, entered at p (metres from its corner) along d (z into the house); size w, h, deep.
// Light falls in from the window by day and from the ceiling when the lamp is on.
vec3 roomAt(vec2 p, vec3 d, vec3 size, float id, vec3 day, vec3 lamp, float shop) {
  float tx = (step(0.0, d.x) * size.x - p.x) / (d.x + (step(0.0, d.x) - 0.5) * 0.0002);
  float ty = (step(0.0, d.y) * size.y - p.y) / (d.y + (step(0.0, d.y) - 0.5) * 0.0002);
  float tz = size.z / max(d.z, 0.001);
  float reach = min(tx, min(ty, tz));
  vec3 h = vec3(p, 0.0) + d * reach;
  vec3 alb = mix(vec3(0.62, 0.58, 0.50), vec3(0.66, 0.67, 0.66), fract(id * 19.0));
  float top = 0.0;
  if (ty <= tx && ty <= tz) {
    if (d.y > 0.0) {
      alb = vec3(0.72, 0.71, 0.68);
      top = 1.0;
    } else {
      alb = mix(vec3(0.30, 0.19, 0.11), vec3(0.36, 0.34, 0.31), step(0.6, fract(id * 7.0)));
    }
  } else if (tz <= tx) {
    // what stands along the back wall: a chest, a cupboard, shelves in a shop
    float c = floor(h.x / 0.9);
    float r = hash21(vec2(c + id * 31.0, id * 17.0));
    float tall = mix(0.5, 1.9, r * r) + shop * 0.7;
    float piece = step(h.y, tall) * step(0.25 - 0.25 * shop, fract(r * 7.0));
    vec3 wood = mix(vec3(0.16, 0.11, 0.07), vec3(0.42, 0.40, 0.37), fract(r * 13.0));
    if (shop > 0.5) {
      vec3 goods = vec3(0.5) + 0.4 * cos(6.28 * (vec3(0.0, 0.33, 0.67) + vec3(hash21(floor(h.xy * vec2(5.0, 3.0)) + vec2(id)))));
      wood = mix(vec3(0.42, 0.30, 0.18), goods, 0.6) * (0.35 + 0.65 * step(0.16, fract(h.y * 3.0)));
    }
    alb = mix(alb, wood, piece);
  }
  float corner = 0.65 + 0.35 * smoothstep(0.0, 0.5, min(min(h.x, size.x - h.x), min(h.y, size.y - h.y)) + top * 0.2);
  vec3 up = vec3(h.x - size.x * 0.5, h.y - size.y, h.z - size.z * 0.5);
  float glow = 0.35 + 1.3 / (1.0 + dot(up, up) * 0.35);
  float fixture = top * step(abs(up.x), 0.45) * step(abs(up.z), 0.45);
  return alb * corner * (day * exp(-h.z * 0.42) + lamp * glow) + lamp * fixture * 3.0;
}
// Radiance of a wall at uvw (bays, storeys). gx, gy: its steps from pixel to pixel; t: the unit vector along the wall
// in which the bays count up; m: the size of a bay and a storey in metres.
vec3 facade(vec2 uvw, vec2 fwIn, vec2 gx, vec2 gy, vec3 wallTex, float mat, float sd, float fam, float gf, float roofLine, vec3 n, vec3 t, vec2 m, vec3 V) {
  float tint = 0.9 + 0.2 * fract(sd * 37.0 / 101.0);
  vec3 wallAlb = wallTex * tint;
  if (fam > 6.5) {
    // things on roofs (make_lqm.py): a yellow or blue water tank, steel, grey paint
    vec3 paint = vec3(0.30, 0.31, 0.31);
    if (gf < 0.5) { paint = vec3(0.62, 0.40, 0.06); }
    else if (gf < 1.5) { paint = vec3(0.07, 0.20, 0.42); }
    else if (gf < 2.5) { paint = vec3(0.46, 0.48, 0.50); }
    return shade(paint * (0.80 + 0.20 * step(0.10, fract(uvw.y * 3.0))), n);
  }
  vec2 fw = max(fwIn, vec2(0.0001));
  vec2 fm = fw * m;                                  // a pixel, in metres
  float vs = uvw.y;
  vec2 wm = uvw * m;
  // weather: patches, streaks down from the top, splashes at the foot; some houses are older than others
  float age = fract(sd * 0.173);
  float close = 1.0 - smoothstep(0.10, 0.30, max(fm.x, fm.y));
  float streak = vnoise(vec2(wm.x * 3.1 + sd * 3.7, wm.y * 0.25 + sd));
  if (fam < 4.5 || fam > 5.5) {
    wallAlb = wallAlb * mix(1.0, 0.78 + 0.44 * vnoise(wm * 0.21 + vec2(sd, sd * 0.7)), 0.30 + 0.45 * age);
    wallAlb = wallAlb * (1.0 - 0.28 * (1.0 - smoothstep(0.0, 1.0, wm.y)) * (0.5 + 0.5 * streak));
    if (roofLine > 0.0) {
      float down = max((roofLine - vs) * m.y, 0.0);
      wallAlb = wallAlb * (1.0 - close * (0.10 + 0.38 * age) * exp(-down * 0.45) * smoothstep(0.42, 0.78, streak));
    }
  }
  if (roofLine > 0.0 && vs >= roofLine) {
    // parapet above the roof line, with a pale concrete coping along its top
    float cop = smoothstep(0.17 - fw.y, 0.17 + fw.y, vs - roofLine);
    return shade(mix(wallAlb * 0.94, vec3(0.50, 0.49, 0.46) * (0.8 + 0.3 * streak), cop * 0.8), n);
  }
  float ao = mix(0.62, 1.0, smoothstep(-0.25, 0.45, vs));
  float fl = floor(vs);
  float bay = floor(uvw.x);
  vec2 p = vec2(uvw.x - bay, vs - fl);
  vec2 q = p * m;
  // floor slabs: a band at the foot of every storey with a dark joint under it
  if (fam < 4.5 && fl >= 1.0) {
    wallAlb = wallAlb * (1.0 + (0.08 + 0.10 * step(0.5, fam) * step(fam, 1.5)) * (1.0 - smoothstep(0.035 - fw.y, 0.035 + fw.y, p.y)));
    wallAlb = wallAlb * (1.0 - 0.35 * close * (lineM(q.y, 0.0, 0.012, fm.y) + lineM(q.y, m.y, 0.012, fm.y)));
  }
  float share = coverOf(fam);
  vec3 farRad = shade(mix(wallAlb, ${v3(GLASS_ALB)}, share), n) * ao + WIN_GLOW * share;
  float fade = smoothstep(0.20, 0.45, max(fw.x, fw.y));
  float blind = blindSide(n, sd) * step(fam, 0.5);
  if (fade > 0.0 && fam < 4.5 && max(LAMPS, SHOPS) > 0.001) { farRad = farRad + FAR_LIT * lightsAfar(uvw, fw, fam, gf, roofLine, sd, blind); }
  if (fade >= 0.999 || fam > 4.5) { return mix(shade(wallAlb, n) * ao, farRad, fade); }

  // sight and sun in the wall's own frame: along it, up, out of it
  vec3 E = vec3(dot(V, t), V.y, max(dot(V, n), 0.03));
  vec3 S = vec3(dot(SUN_DIR, t), SUN_DIR.y, dot(SUN_DIR, n));
  float sunny = step(0.02, S.z);
  vec2 slope = E.xy / E.z;
  vec2 sunSlope = S.xy / max(S.z, 0.02);
  float nearby = 1.0 - smoothstep(0.02, 0.06, max(fm.x, fm.y));
  float dressed = step(fam, 2.5) * (1.0 - step(0.5, fam) * step(fam, 1.5)) * step(0.001, nearby);   // pipes and coolers hang here

  vec4 r = opening(fam, gf, bay, fl, sd, blind);
  float kind = floor((r.x + 0.5) / 4.0);
  r = vec4(r.x - 4.0 * kind, r.y, r.z, r.w);
  vec2 lo = r.xy * m;
  vec2 hi = r.zw * m;
  float shop = step(4.5, kind) * step(kind, 5.5);

  // ---- the bare wall: what hangs on it shades it
  float sun = 1.0;
  if (kind == 1.0 || kind == 8.0) {
    float drop = min(0.07 * max(sunSlope.y, 0.0), 0.5);
    float lean = clamp(0.07 * sunSlope.x, -0.5, 0.5);
    sun = 1.0 - 0.85 * rectM(q, vec2(lo.x - 0.07 - lean, lo.y - 0.07 - drop), vec2(hi.x + 0.07 - lean, lo.y - 0.02), fm + vec2(0.01));
    // dirt washed off the sill
    float under = (lo.y - q.y) / 1.3;
    float dirt = step(0.0, under) * max(1.0 - under, 0.0) * smoothstep(lo.x - 0.12, lo.x + 0.05, q.x) * (1.0 - smoothstep(hi.x - 0.05, hi.x + 0.12, q.x));
    wallAlb = wallAlb * (1.0 - close * (0.12 + 0.35 * age) * dirt * smoothstep(0.30, 0.75, vnoise(vec2(wm.x * 7.0 + sd, wm.y * 0.5))));
  }
  // rain and gas pipes run up between some bays of houses and offices, over the shops
  float run = hash21(vec2(floor(uvw.x + 0.5) * 3.3 + sd * 0.7, 2.9));
  float px = (uvw.x - floor(uvw.x + 0.5)) * m.x;
  float thick = mix(0.028, 0.05, step(0.16, run));
  float piped = dressed * step(run, 0.30) * step(step(0.5, gf) * step(gf, 1.5), fl);
  if (piped > 0.5) { sun = sun * (1.0 - 0.7 * nearby * lineM(px + (thick + 0.05) * clamp(sunSlope.x, -2.0, 2.0), 0.0, thick, fm.x + 0.01)); }
  vec4 ac = vec4(0.0);
  if (dressed > 0.5) {
    ac = coolerOf(fam, gf, bay, fl, sd, blind, m);
    if (ac.w > 0.0) { sun = sun * (1.0 - nearby * min(boxHit(q + sunSlope * 0.30, q, ac.xy, ac.zw), 1.0)); }
  }
  vec3 rad = litBy(wallAlb, n, sun);
  if (piped > 0.5) {
    float across = clamp(px / thick, -1.0, 1.0);
    vec3 pn = normalize(n * sqrt(1.0 - 0.96 * across * across) + t * across);
    vec3 pipe = mix(vec3(0.62, 0.45, 0.10), vec3(0.55, 0.55, 0.53), step(0.07, run));
    rad = mix(rad, shade(pipe * (1.0 - 0.4 * lineM(fract(wm.y / 1.5), 0.5, 0.02, fm.y)), pn), nearby * lineM(px, 0.0, thick, fm.x));
  }

  if (kind > 0.5) {
    float deep = 0.16;
    if (kind == 2.0) { deep = 0.30; }
    if (kind == 3.0) { deep = 0.20; }
    if (kind == 4.0) { deep = 0.05; }
    if (kind == 5.0) { deep = 0.35; }
    if (kind == 6.0) { deep = 4.5; }
    if (kind == 7.0) { deep = 0.25; }
    vec2 g = q - slope * deep;                       // where the ray meets the glass
    float mouth = rectM(q, lo, hi, fm);
    float seen = rectM(g, lo, hi, fm);
    // the side of the opening it meets otherwise
    vec2 over = max(lo - g, g - hi) / max(abs(g - q), vec2(0.0001));
    vec3 sideN = t * sign(slope.x);
    float flank = 1.0;
    if (over.y > over.x) {
      sideN = vec3(0.0, sign(slope.y), 0.0);
      flank = 0.0;
    }
    vec3 reveal = litBy(wallAlb * 0.92, sideN, sunny * 0.6) * mix(0.62, 0.85, flank);
    vec2 at = g + sunSlope * deep;                   // where the light on the glass came in
    float lit = sunny * rectM(at, lo, hi, fm + vec2(0.015));
    vec2 pg = g / m;
    float u = (pg.x - r.x) / (r.z - r.x);
    float h = (pg.y - r.y) / (r.w - r.y);
    vec2 size = hi - lo;

    vec3 frame = frameOf(mat);
    if (kind == 2.0 && fract(sd * 0.29) < 0.5) { frame = vec3(0.70, 0.70, 0.68); }
    if (kind == 5.0) { frame = vec3(0.10, 0.10, 0.11); }
    float fb = 0.055;
    if (kind == 4.0) { fb = 0.0; }
    float pane = rectM(g, lo + vec2(fb), hi - vec2(fb), fm);
    float parts = 1.0;
    if (kind == 1.0 && size.x > 1.3) { parts = 2.0; }
    if (kind == 2.0) {
      parts = 4.0;
      if (size.x < 2.0) { parts = 2.0; }
    }
    if (kind == 3.0 || kind == 5.0) { parts = 3.0; }
    float bars = 0.0;
    if (parts > 1.5) {
      float w = fract(u * parts + 0.5) - 0.5;
      bars = lineM(w * size.x / parts, 0.0, 0.028, fm.x) * step(0.5, u * parts) * step(u * parts, parts - 0.5);
    }
    if (kind == 4.0) { bars = max(max(lineM(g.x, 0.0, 0.035, fm.x), lineM(g.x, m.x, 0.035, fm.x)), max(lineM(g.y, 0.92, 0.03, fm.y), lineM(g.y, 0.0, 0.04, fm.y))); }
    if (kind == 3.0 || (kind == 1.0 && parts > 1.5 && fam > 1.5)) { bars = max(bars, lineM(h * size.y, 0.72 * size.y, 0.022, fm.y)); }
    float glassM = pane * (1.0 - bars);

    // ---- glass
    float id = hash21(vec2(bay + sd * 0.37, fl * 1.7 + sd * 0.11));
    float sash = floor(u * parts);
    vec3 lamp = lampOf(kind, bay, fl, sd);
    vec3 day = ambient(n) * 0.55 + SUN_COL * (0.10 * lit * max(S.z, 0.0));
    vec3 room = day * 0.12 + lamp * 0.4;
    if (nearby > 0.0) {
      vec3 size3 = vec3(m.x, m.y - 0.25, 4.2 + 2.0 * fract(id * 5.0));
      vec2 inAt = vec2(clamp(g.x, 0.0, m.x), clamp(g.y, 0.0, size3.y));
      room = mix(room, roomAt(inAt, vec3(-E.x, -E.y, E.z), size3, id, day * (1.0 + 0.2 * shop), lamp, shop), nearby);
    }
    // curtains to the sides, or drawn, or a blind from the top
    float k = fract(id * 5.7);
    float cloth = 0.0;
    float folds = 0.80 + 0.20 * sin(g.x * 44.0 + 3.0 * sin(g.x * 9.0)) * (1.0 - smoothstep(0.02, 0.05, fm.x));
    if (kind == 1.0 || kind == 2.0 || kind == 3.0) {
      if (k > 0.40) { cloth = max(1.0 - smoothstep(0.16, 0.18, u), smoothstep(0.82, 0.84, u)); }
      if (k > 0.66) { cloth = step(u, 0.35 + 0.65 * fract(id * 17.0)); }
      if (k > 0.82) {
        cloth = step(1.0 - h, 0.20 + 0.65 * fract(id * 17.0));
        folds = mix(0.72 + 0.28 * step(0.3, fract(g.y * 18.0)), 0.92, smoothstep(0.01, 0.02, fm.y));
      }
      if (fam > 1.5 && k <= 0.66) {
        cloth = step(0.35, fract(id * 3.1)) * step(1.0 - h, 0.15 + 0.5 * fract(id * 17.0));
        folds = 0.9;
      }
    }
    vec3 fabric = mix(vec3(0.62, 0.54, 0.42), vec3(0.76, 0.76, 0.72), fract(id * 13.0));
    if (fract(id * 61.0) > 0.85) { fabric = vec3(0.30, 0.36, 0.42); }
    vec3 inside = mix(room, fabric * folds * (day * 0.75 + lamp * 0.55), cloth * 0.94);
    if (kind == 8.0) { inside = day * 0.25 + lamp * 0.35; }
    // sheets of glass never hang quite true: each mirrors a slightly different piece of sky
    float wob = hash21(vec2(sash + bay * 7.0, fl + sd));
    vec3 ng = normalize(n + (vec3(fract(wob * 31.0), 0.5, fract(wob * 47.0)) - vec3(0.5)) * 0.035);
    vec3 R = reflect(-V, ng);
    float F = 0.05 + 0.95 * pow(1.0 - max(dot(ng, V), 0.0), 5.0);
    float mirror = 0.20 + 0.12 * step(3.5, kind) * step(kind, 4.5);
    vec3 sky = skyRad(R);
    vec3 glass = inside * ((1.0 - F) * (1.0 - mirror)) + sky * mix(F, 1.0, mirror) + SUN_COL * (0.25 * lit * pow(max(dot(R, SUN_DIR), 0.0), 300.0));
    if (kind == 4.0) {
      // the opaque glass in front of the floor slab
      float slab = 1.0 - smoothstep(0.92 - fm.y, 0.92 + fm.y, g.y);
      glass = mix(glass, litBy(vec3(0.07, 0.085, 0.10), n, 1.0) + sky * mix(F, 1.0, 0.16), slab);
    }
    if (kind == 5.0) {
      // a poster on some panes, or the shutter down
      float post = hash21(vec2(sash + bay * 5.0, sd + 1.3));
      if (post < 0.45) {
        float paper = rectM(vec2(fract(u * parts), h), vec2(0.20, 0.40), vec2(0.40 + 0.5 * post, 0.62), vec2(fm.x * parts / size.x, fm.y / size.y));
        glass = mix(glass, litBy(vec3(0.46, 0.44, 0.40) + 0.16 * cos(6.28 * (vec3(0.0, 0.33, 0.67) + vec3(post * 9.0))), n, lit), paper * 0.9);
      }
      if (hash21(vec2(bay * 3.1 + sd, 9.7)) < 0.16) {
        float slat = mix(0.86 + 0.14 * step(0.5, fract(g.y * 11.0)), 0.93, smoothstep(0.02, 0.05, fm.y));
        glass = litBy(vec3(0.36, 0.37, 0.38) * slat, n, lit);
      }
    }
    if (kind == 6.0) {
      glass = ambient(n) * 0.05;
      reveal = ambient(n) * wallAlb * mix(0.20, 0.10, flank);
    }
    if (kind == 7.0) {
      float leaf = rectM(vec2(u, h), vec2(0.18, 0.12), vec2(0.82, 0.94), fm / size);
      glass = mix(litBy(vec3(0.16, 0.13, 0.10), n, lit), glass, leaf * 0.75);
    }
    vec3 hole = mix(reveal, mix(litBy(frame, n, lit), glass, glassM), seen);

    // a flat's balcony: a rail of bars, or a solid apron, before the glass
    if (kind == 2.0) {
      float rail = 1.0 - smoothstep(lo.y + 1.0 - fm.y, lo.y + 1.0 + fm.y, q.y);
      if (fract(sd * 0.61) < 0.55) {
        float rungs = mix(lineM(fract(q.x / 0.12) * 0.12, 0.06, 0.011, fm.x), 0.18, smoothstep(0.012, 0.03, fm.x));
        hole = mix(hole, shade(vec3(0.20, 0.21, 0.22), n), max(rungs * rail, lineM(q.y, lo.y + 1.04, 0.028, fm.y)));
      } else {
        hole = mix(hole, shade(wallAlb * 1.06, n), rail);
        hole = mix(hole, shade(vec3(0.60, 0.60, 0.57), n), lineM(q.y, lo.y + 1.0, 0.03, fm.y));
      }
    }
    rad = mix(rad, hole, mouth);
    if (kind == 1.0 || kind == 8.0) {
      rad = mix(rad, shade(vec3(0.50, 0.49, 0.46), normalize(n + vec3(0.0, 0.5, 0.0))), rectM(q, vec2(lo.x - 0.07, lo.y - 0.07), vec2(hi.x + 0.07, lo.y), fm));
    }
  }

  // ---- signs: over every shop, and on some bays of the floors above
  float above = signAbove(fam, gf, bay, fl, sd);
  if (shop > 0.5 || above > 0.5) {
    vec2 a = vec2(0.06, 0.725 * m.y);
    vec2 b = vec2(m.x - 0.06, 0.95 * m.y);
    if (above > 0.5) {
      a = vec2(0.12, 0.02 * m.y);
      b = vec2(m.x - 0.12, 0.26 * m.y);
    }
    vec2 f0 = q + slope * 0.16;
    float hit = boxHit(f0, q, a, b);
    if (hit > 0.5) {
      float pick = hash21(vec2(bay * 7.31 + sd * 1.13 + floor(atan(n.z, n.x) * 1.27324 + 0.37) * 3.7, 3.3 + fl * 5.9));
      vec3 board = signOf(floor(pick * 11.99));
      vec3 ink = vec3(0.86, 0.85, 0.80);
      if (dot(board, vec3(0.3, 0.6, 0.1)) > 0.4) { ink = 0.5 * signOf(1.0 + floor(fract(pick * 31.0) * 4.99)) * step(0.5, abs(floor(fract(pick * 31.0) * 4.99) - 3.0)); }
      float word = floor(fract(pick * 57.0) * 39.99);
      if (above > 0.5) { word = 40.0 + floor(fract(pick * 57.0) * 23.99); }
      vec2 mid = (a + b) * 0.5;
      float tall = min((b.y - a.y) * 0.92, (b.x - a.x) * 0.25);
      vec2 c = (f0 - mid) / vec2(tall * 4.0, tall) * vec2(READ, 1.0) + vec2(0.5);
      vec2 cell = vec2(word - 4.0 * floor(word / 4.0), floor(word / 4.0));
      vec2 scale = m / vec2(tall * 4.0, tall) * vec2(0.25, 0.0625);
      float text = wordAt((cell + vec2(c.x, 1.0 - c.y)) * vec2(0.25, 0.0625), gx * scale, gy * scale);
      text = text * step(0.01, c.x) * step(c.x, 0.99) * step(0.02, c.y) * step(c.y, 0.98);
      vec3 alb = mix(board, ink, smoothstep(0.25, 0.65, text));
      alb = mix(vec3(0.25), alb, rectM(f0, a + vec2(0.025), b - vec2(0.025), fm));
      float glow = 0.9 * switchOn(SHOPS, hash21(vec2(bay + sd * 0.29, 7.7 + fl)));
      vec3 face = shade(alb, n) + alb * (0.06 + glow);
      if (hit > 2.5) { face = shade(vec3(0.30), vec3(0.0, sign(slope.y), 0.0)) * (0.6 + 0.3 * sign(slope.y)); }
      else if (hit > 1.5) { face = shade(vec3(0.30), t * sign(slope.x)); }
      rad = face;
    } else {
      rad = rad * (1.0 - 0.45 * sunny * min(boxHit(q + sunSlope * 0.16, q, a, b), 1.0));
    }
  }
  // ---- outdoor units: this bay's, or that of the bay the ray came over
  if (dressed > 0.5) {
    vec2 f1 = q + slope * 0.30;
    vec2 off = floor(f1 / m);
    vec2 base = vec2(0.0);
    if (ac.w <= 0.0 && abs(off.x) + abs(off.y) > 0.5) {
      ac = coolerOf(fam, gf, bay + off.x, fl + off.y, sd, blind, m);
      base = off * m;
    }
    if (ac.w > 0.0) {
      float hit1 = boxHit(f1 - base, q - base, ac.xy, ac.zw);
      if (hit1 > 0.5) {
        vec2 c1 = (f1 - base - ac.xy) / (ac.zw - ac.xy);
        vec3 unit = vec3(0.66, 0.65, 0.60) * (0.85 + 0.15 * age);
        vec3 nn = n;
        if (hit1 > 2.5) { nn = vec3(0.0, sign(slope.y), 0.0); }
        else if (hit1 > 1.5) { nn = t * sign(slope.x); }
        else {
          float ring = length((c1 - vec2(0.36, 0.5)) * vec2(0.82, 0.58));
          float fan = 1.0 - smoothstep(0.235 - fm.x, 0.235 + fm.x, ring);
          float grille = mix(step(0.5, fract(ring * 26.0)), 0.5, smoothstep(0.006, 0.02, fm.x));
          unit = mix(unit, vec3(0.10, 0.10, 0.11) + vec3(0.22 * grille), fan);
        }
        rad = mix(rad, shade(unit, nn), nearby);
      }
    }
  }
  return mix(rad * ao, farRad, fade);
}
`;
// READ: 1 where the bays count up from left to right as seen from outside, -1 where the words would come out mirrored
export const GLSL_FACADE = 'float READ = 1.0;\nuniform highp sampler2D uWords;\nfloat wordAt(vec2 uv, vec2 gx, vec2 gy) { return textureGrad(uWords, uv, gx, gy).r; }\n' + SRC;
export const WGSL_FACADE = `var<private> READ: f32 = 1.0;
@group(0) @binding(17) var words: texture_2d<f32>;
fn wordAt(uv: vec2<f32>, gx: vec2<f32>, gy: vec2<f32>) -> f32 { return textureSampleGrad(words, boundarySampler, uv, gx, gy).r; }
` + toWGSL(SRC);
