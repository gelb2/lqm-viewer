// Procedural shader material library (single source -> WGSL + GLSL ES 3.00).
//
// Every material is a small function written once in a GLSL-like subset
// (typed declarations, if/else, return; no loops, no `out` params) and
// transpiled to WGSL by `toWGSL`. Materials take wall/roof surface
// coordinates in metres `uv` and pixel footprint `fw` (metres/pixel) so
// patterns stay anti-aliased and fade to an average colour at distance.

export const WALL = {
  CONCRETE_TILE: 0,   // 타일/석재 타일 마감 상가·오피스
  BRICK_RED: 1,       // 적벽돌
  BRICK_BROWN: 2,     // 갈색 벽돌
  STONE: 3,           // 화강석 석재
  STUCCO: 4,          // 스타코/회벽
  GLASS_CURTAIN: 5,   // 유리 커튼월
  TOWER: 6,           // 아파트 타워 (콘크리트 + 포인트 컬러 + 발코니)
  PANEL_METAL: 7,     // 금속 패널/징크
  HANOK: 8,           // 한옥 (회벽 + 목재 기둥 + 창호)
  BRICK_DARK: 9,      // 짙은 색 현대 벽돌
  CONCRETE_BOARD: 10, // 노출 콘크리트 (학교·상가)
  BOX: 63,            // 원거리 상자 LOD (높이 그라디언트)
};

export const ROOF = {
  FLAT: 16,       // 평지붕 방수/콘크리트
  GREEN: 17,      // 옥상 녹화
  SLATE: 18,      // 슬레이트
  GIWA: 19,       // 한옥 기와
  METAL: 20,      // 금속 시트
  TERRACOTTA: 21, // 점토 기와
};

export const MATERIAL_NAMES = {
  [WALL.CONCRETE_TILE]: '타일 마감', [WALL.BRICK_RED]: '적벽돌', [WALL.BRICK_BROWN]: '갈색 벽돌',
  [WALL.STONE]: '석재', [WALL.STUCCO]: '스타코', [WALL.GLASS_CURTAIN]: '유리 커튼월',
  [WALL.TOWER]: '아파트 타워', [WALL.PANEL_METAL]: '금속 패널', [WALL.HANOK]: '한옥',
  [WALL.BRICK_DARK]: '현대 벽돌', [WALL.CONCRETE_BOARD]: '노출 콘크리트',
  [ROOF.FLAT]: '평지붕', [ROOF.GREEN]: '옥상 녹화', [ROOF.SLATE]: '슬레이트',
  [ROOF.GIWA]: '기와', [ROOF.METAL]: '금속 지붕', [ROOF.TERRACOTTA]: '점토 기와',
};

const LIB = `
float wmod(float a, float b) {
  return a - b * floor(a / b);
}

float hash3(float n) {
  return fract(sin(n * 12.9898) * 43758.5453);
}

float fbm2(vec2 p) {
  return vnoise(p) * 0.55 + vnoise(p * 2.03 + vec2(11.7, 5.3)) * 0.30 + vnoise(p * 4.11 + vec2(3.3, 7.9)) * 0.15;
}

// ---------------- wall materials ----------------

vec3 mat_brick(vec2 uv, int seed, vec2 fw, vec3 ca, vec3 cb, vec3 cc, vec3 mc) {
  float L = 0.22;
  float H = 0.08;
  float row = floor(uv.y / H);
  float shift = fract(row * 0.5) * 0.5;
  float cu = uv.x / L + shift + float(seed) * 0.137;
  float col = floor(cu);
  float fx = fract(cu);
  float fy = fract(uv.y / H);
  float dx = min(fx, 1.0 - fx) * L;
  float dy = min(fy, 1.0 - fy) * H;
  float aa = clamp(max(fw.x, fw.y) * 0.75, 0.0015, 0.02);
  float joint = 1.0 - smoothstep(0.0040, 0.0040 + aa, min(dx, dy));
  float hb = hash21(vec2(col, row) + vec2(float(seed) * 0.71, float(seed) * 0.31));
  float hc = hash21(vec2(col + 17.0, row + 5.0) + vec2(float(seed) * 0.53, 1.7));
  float hm = hash21(vec2(col * 1.7, row * 2.3) + vec2(float(seed)));
  vec3 bc = mix(ca, cb, smoothstep(0.30, 0.95, hb));
  bc = mix(bc, cc, smoothstep(0.72, 1.0, hc) * 0.85);
  bc = bc * (0.88 + 0.22 * hm);
  bc = bc * (1.0 - 0.18 * (1.0 - smoothstep(0.0, 0.014, min(dx, dy))));
  vec3 mcol = mc * (0.86 + 0.22 * vnoise(uv * 5.0));
  vec3 c = mix(bc, mcol, joint * 0.9);
  c = c * (0.86 + 0.24 * fbm2(uv * 0.42 + vec2(float(seed) * 1.3, 0.0)));
  vec3 avg = mix(mix(ca, cb, 0.6), mc, 0.10) * 0.96;
  return mix(c, avg, smoothstep(0.045, 0.22, max(fw.x, fw.y)) * 0.85);
}

vec3 mat_wall(int id, vec2 uv, int seed, vec2 fw) {
  float s = float(seed);
  float h1 = hash3(s * 0.173 + 0.5);
  float h2 = hash3(s * 0.317 + 2.1);
  float h3 = hash3(s * 0.713 + 4.7);
  float fwm = max(fw.x, fw.y);
  if (id == 1) {
    return mat_brick(uv, seed, fw, vec3(0.56, 0.33, 0.25), vec3(0.69, 0.43, 0.31), vec3(0.43, 0.25, 0.20), vec3(0.76, 0.72, 0.64));
  }
  if (id == 2) {
    return mat_brick(uv, seed, fw, vec3(0.44, 0.28, 0.22), vec3(0.55, 0.36, 0.27), vec3(0.33, 0.22, 0.18), vec3(0.68, 0.64, 0.56));
  }
  if (id == 9) {
    return mat_brick(uv, seed, fw, vec3(0.30, 0.27, 0.26), vec3(0.40, 0.36, 0.33), vec3(0.22, 0.20, 0.20), vec3(0.52, 0.50, 0.46));
  }
  if (id == 0) {
    vec3 base = mix(vec3(0.79, 0.76, 0.69), vec3(0.70, 0.67, 0.61), h1);
    base = mix(base, vec3(0.80, 0.80, 0.78), step(0.72, h2) * 0.7);
    float T = 0.34;
    vec2 tp = uv / T + vec2(s * 0.05, s * 0.03);
    vec2 tf = fract(tp);
    vec2 tc = floor(tp);
    float dx = min(tf.x, 1.0 - tf.x) * T;
    float dy = min(tf.y, 1.0 - tf.y) * T;
    float aa = clamp(fwm * 0.75, 0.0015, 0.02);
    float gr = 1.0 - smoothstep(0.0025, 0.0025 + aa, min(dx, dy));
    float th = hash21(tc + vec2(s * 0.41, s * 0.27));
    vec3 c = base * (0.92 + 0.14 * th);
    c = c * (1.0 - 0.08 * (1.0 - smoothstep(0.0, 0.05, min(dx, dy))));
    c = mix(c, base * 0.60, gr * 0.75);
    c = c * (0.90 + 0.18 * fbm2(uv * 0.30 + vec2(s, 0.0)));
    float rs = smoothstep(0.55, 0.85, vnoise(vec2(uv.x * 1.9 + s, uv.y * 0.16)));
    c = c * (1.0 - 0.10 * rs);
    vec3 avg = base * 0.95;
    return mix(c, avg, smoothstep(0.06, 0.24, fwm));
  }
  if (id == 3) {
    float L = 0.92;
    float H = 0.46;
    float row = floor(uv.y / H);
    float shift = fract(row * 0.5) * 0.5;
    float cu = uv.x / L + shift + s * 0.07;
    float col = floor(cu);
    float fx = fract(cu);
    float fy = fract(uv.y / H);
    float dx = min(fx, 1.0 - fx) * L;
    float dy = min(fy, 1.0 - fy) * H;
    float aa = clamp(fwm * 0.75, 0.002, 0.03);
    float joint = 1.0 - smoothstep(0.006, 0.006 + aa, min(dx, dy));
    float th = hash21(vec2(col, row) + vec2(s * 0.61, s * 0.19));
    vec3 c = mix(vec3(0.68, 0.67, 0.64), vec3(0.57, 0.56, 0.53), th);
    c = c * (0.86 + 0.28 * fbm2(uv * 1.7 + vec2(s)));
    float sp = vnoise(uv * 9.0 + vec2(s * 3.0));
    c = c * (0.92 + 0.16 * sp);
    c = c * (1.0 - 0.16 * (1.0 - smoothstep(0.0, 0.03, min(dx, dy))));
    c = mix(c, vec3(0.42, 0.41, 0.39), joint * 0.8);
    vec3 avg = vec3(0.61, 0.60, 0.57);
    return mix(c, avg, smoothstep(0.08, 0.40, fwm));
  }
  if (id == 4) {
    vec3 base = mix(vec3(0.86, 0.83, 0.76), vec3(0.82, 0.79, 0.70), h1);
    base = mix(base, vec3(0.84, 0.82, 0.78), step(0.70, h2) * 0.8);
    float n = fbm2(uv * 0.55 + vec2(s));
    float grain = vnoise(uv * 7.0 + vec2(s * 2.0));
    vec3 c = base * (0.88 + 0.18 * n) * (0.95 + 0.10 * grain);
    float rs = smoothstep(0.52, 0.86, vnoise(vec2(uv.x * 2.6 + s * 2.0, uv.y * 0.14)));
    c = c * (1.0 - 0.13 * rs);
    float cr = abs(vnoise(uv * 0.9 + vec2(s * 4.0)) - 0.5);
    c = c * (1.0 - 0.16 * (1.0 - smoothstep(0.0, 0.012, cr)) * (1.0 - smoothstep(0.02, 0.08, fwm)));
    vec3 avg = base * 0.96;
    return mix(c, avg, smoothstep(0.15, 0.6, fwm));
  }
  if (id == 5) {
    float FH = 3.45;
    float BW = 1.55;
    float fl = floor(uv.y / FH);
    float fy = fract(uv.y / FH) * FH;
    float bx = uv.x / BW + s * 0.13;
    float bxi = floor(bx);
    float fx = fract(bx) * BW;
    float dFrame = min(min(fx, BW - fx), min(fy, FH - fy));
    float aa = clamp(fwm * 0.8, 0.002, 0.05);
    float frame = 1.0 - smoothstep(0.035, 0.035 + aa, dFrame);
    float spandrel = 1.0 - smoothstep(0.95, 0.95 + aa * 2.0, fy);
    vec3 frameCol = vec3(0.16, 0.19, 0.22);
    vec3 spCol = vec3(0.20, 0.24, 0.27) * (0.9 + 0.2 * fbm2(vec2(uv.x * 1.3, fl * 3.7 + s)));
    float paneH = hash21(vec2(bxi, fl) + vec2(s * 0.37, s * 0.91));
    float sky = clamp((fy - 0.95) / (FH - 0.95), 0.0, 1.0);
    vec3 gLow = vec3(0.17, 0.25, 0.33);
    vec3 gHigh = vec3(0.42, 0.55, 0.66);
    vec3 glass = mix(gLow, gHigh, clamp(sky * 0.65 + 0.25 * paneH, 0.0, 1.0));
    float cloud = fbm2(vec2(uv.x * 0.22 + sky * 0.6, fl * 0.9 + uv.y * 0.05) + vec2(s));
    glass = mix(glass, vec3(0.66, 0.74, 0.80), smoothstep(0.45, 0.78, cloud) * 0.45);
    float glint = smoothstep(0.75, 0.95, fract(uv.x * 0.09 + uv.y * 0.045 + s * 0.11)) * 0.22;
    glass = glass + vec3(0.8, 0.86, 0.9) * glint;
    glass = glass * (0.86 + 0.26 * paneH);
    vec3 c = mix(glass, spCol, spandrel);
    c = mix(c, frameCol, frame);
    vec3 avg = mix(mix(gLow, gHigh, 0.55), spCol, 0.28);
    avg = mix(avg, frameCol, 0.14);
    return mix(c, avg, smoothstep(0.20, 0.95, fwm));
  }
  if (id == 6) {
    vec3 base = mix(vec3(0.85, 0.83, 0.78), vec3(0.83, 0.84, 0.83), h1);
    base = mix(base, vec3(0.88, 0.86, 0.81), h2 * 0.6);
    vec3 accent = mix(vec3(0.68, 0.58, 0.45), vec3(0.48, 0.56, 0.60), h3);
    accent = mix(accent, vec3(0.53, 0.56, 0.47), step(0.62, h1) * h2);
    float FH = 2.92;
    float fy = fract(uv.y / FH);
    float stripe = step(fract((uv.x + s * 1.7) / 14.5), 0.19);
    float band = 1.0 - smoothstep(0.035, 0.06, fy);
    vec3 c = base * (0.92 + 0.12 * fbm2(vec2(uv.x * 0.5, uv.y * 0.5) + vec2(s)));
    float pjx = fract(uv.x / 3.6 + 0.5);
    float pj = 1.0 - smoothstep(0.02, 0.05, min(pjx, 1.0 - pjx) * 3.6);
    c = c * (1.0 - 0.10 * pj * (1.0 - smoothstep(0.03, 0.12, fwm)));
    c = mix(c, accent * (0.94 + 0.10 * vnoise(uv * vec2(1.5, 0.5) + vec2(s))), stripe * 0.92);
    c = mix(c, mix(base, accent, stripe * 0.35) * 0.86, band);
    vec3 avg = mix(base * 0.93, accent, 0.10);
    return mix(c, avg, smoothstep(0.08, 0.45, fwm) * 0.85);
  }
  if (id == 7) {
    vec3 base = mix(vec3(0.60, 0.66, 0.70), vec3(0.66, 0.67, 0.68), h1);
    base = mix(base, vec3(0.55, 0.58, 0.62), h2 * 0.5);
    float RW = 0.52;
    float RH = 1.15;
    float rx = fract(uv.x / RW);
    float ry = uv.y / RH;
    float groove = 1.0 - smoothstep(0.03, 0.075, min(rx, 1.0 - rx) * RW);
    float hi = smoothstep(0.0, 0.12, rx) * (1.0 - smoothstep(0.12, 0.42, rx));
    float sh = 1.0 - smoothstep(0.0, 0.09, rx);
    float lit1 = 0.86 + 0.26 * hi - 0.16 * sh;
    float rowf = fract(ry);
    float seam = 1.0 - smoothstep(0.018, 0.04, min(rowf, 1.0 - rowf) * RH);
    float panelHash = hash21(vec2(floor(uv.x / RW), floor(ry)) + vec2(s * 0.3, s * 0.7));
    vec3 c = base * lit1 * (0.92 + 0.14 * panelHash);
    c = c * (0.90 + 0.18 * vnoise(vec2(uv.x * 0.4, uv.y * 3.2) + vec2(s)));
    c = mix(c, base * 0.52, max(groove, seam) * 0.8);
    vec3 avg = base * 0.92;
    return mix(c, avg, smoothstep(0.05, 0.25, fwm));
  }
  if (id == 8) {
    float PW = 2.5;
    float px = uv.x / PW + s * 0.07;
    float fx = fract(px) * PW;
    vec3 plaster = vec3(0.86, 0.82, 0.72) * (0.92 + 0.14 * fbm2(uv * 0.8 + vec2(s)));
    vec3 wood = vec3(0.29, 0.19, 0.12) * (0.82 + 0.32 * vnoise(vec2(uv.x * 0.6, uv.y * 7.0) + vec2(s)));
    vec3 woodD = wood * 0.72;
    vec3 stone = vec3(0.56, 0.55, 0.52) * (0.86 + 0.26 * fbm2(uv * 2.0 + vec2(s)));
    vec3 c = plaster;
    float wx = fx / PW;
    float wy = (uv.y - 1.15) / 1.45;
    if (wy > 0.0 && wy < 1.0 && wx > 0.16 && wx < 0.84) {
      vec3 paper = vec3(0.90, 0.86, 0.74) * (0.92 + 0.12 * vnoise(uv * 2.0 + vec2(s)));
      float latU = fract(fx / 0.165);
      float latV = fract((uv.y - 1.15) / 0.165);
      float bu = 1.0 - smoothstep(0.09, 0.19, min(latU, 1.0 - latU));
      float bv = 1.0 - smoothstep(0.09, 0.19, min(latV, 1.0 - latV));
      c = mix(paper, wood, max(bu, bv));
    }
    c = mix(c, stone, 1.0 - smoothstep(0.42, 0.48, uv.y));
    float post = 1.0 - smoothstep(0.09, 0.13, min(fx, PW - fx));
    post = post * smoothstep(0.40, 0.46, uv.y);
    float beam = smoothstep(2.60, 2.66, uv.y) * (1.0 - smoothstep(2.96, 3.02, uv.y));
    float rail = smoothstep(0.95, 1.0, uv.y) * (1.0 - smoothstep(1.10, 1.15, uv.y));
    c = mix(c, wood, max(max(post, beam), rail));
    c = mix(c, woodD, clamp(post * 0.55 + beam * 0.35 + rail * 0.3, 0.0, 1.0));
    vec3 avg = vec3(0.66, 0.62, 0.53);
    return mix(c, avg, smoothstep(0.07, 0.30, fwm));
  }
  if (id == 10) {
    vec3 base = mix(vec3(0.63, 0.63, 0.61), vec3(0.70, 0.69, 0.66), h1);
    vec3 c = base * (0.86 + 0.24 * fbm2(uv * 0.4 + vec2(s)));
    float fy = fract(uv.y / 0.6);
    float aa = clamp(fw.y * 0.8, 0.004, 0.03);
    float ln = 1.0 - smoothstep(0.006, 0.006 + aa, min(fy, 1.0 - fy) * 0.6);
    c = c * (1.0 - 0.16 * ln);
    float tx2 = fract(uv.x / 1.8 + 0.5) - 0.5;
    float ty2 = fract(uv.y / 1.2) - 0.5;
    float hole = 1.0 - smoothstep(0.02, 0.035, length(vec2(tx2 * 1.8, ty2 * 1.2)));
    c = c * (1.0 - 0.35 * hole * (1.0 - smoothstep(0.03, 0.10, fwm)));
    float rs = smoothstep(0.50, 0.85, vnoise(vec2(uv.x * 1.7 + s, uv.y * 0.12)));
    c = c * (1.0 - 0.16 * rs);
    vec3 avg = base * 0.92;
    return mix(c, avg, smoothstep(0.08, 0.35, fwm));
  }
  return vec3(0.70, 0.70, 0.68);
}

// ---------------- roof materials ----------------

vec3 mat_roof(int id, vec2 uv, int seed, vec2 fw) {
  float s = float(seed);
  float h1 = hash3(s * 0.211 + 1.3);
  float fwm = max(fw.x, fw.y);
  if (id == 16) {
    vec3 base = mix(vec3(0.52, 0.51, 0.48), vec3(0.46, 0.46, 0.44), h1);
    vec3 c = base * (0.84 + 0.30 * fbm2(uv * 0.45 + vec2(s)));
    float sx = fract(uv.x / 2.2 + 0.3);
    float seam = 1.0 - smoothstep(0.012, 0.012 + clamp(fw.x * 0.8, 0.003, 0.03), min(sx, 1.0 - sx) * 2.2);
    c = c * (1.0 - 0.16 * seam);
    float g = vnoise(uv * 6.0 + vec2(s * 1.7));
    c = c * (0.92 + 0.16 * g);
    float damp = smoothstep(0.55, 0.80, fbm2(uv * 0.18 + vec2(s * 2.0, 3.0)));
    c = mix(c, c * vec3(0.74, 0.76, 0.78), damp * 0.6);
    vec3 avg = base * 0.94;
    return mix(c, avg, smoothstep(0.06, 0.30, fwm));
  }
  if (id == 17) {
    float n = fbm2(uv * 0.55 + vec2(s));
    float n2 = vnoise(uv * 2.2 + vec2(s * 2.0));
    vec3 c = mix(vec3(0.26, 0.38, 0.22), vec3(0.40, 0.50, 0.27), smoothstep(0.3, 0.7, n));
    c = mix(c, vec3(0.50, 0.48, 0.30), smoothstep(0.62, 0.85, n2) * 0.5);
    float bx = min(fract(uv.x / 4.4), 1.0 - fract(uv.x / 4.4)) * 4.4;
    float bz = min(fract(uv.y / 4.4), 1.0 - fract(uv.y / 4.4)) * 4.4;
    float border = 1.0 - smoothstep(0.22, 0.30, min(bx, bz));
    c = mix(c, vec3(0.62, 0.60, 0.55), border);
    vec3 avg = vec3(0.35, 0.44, 0.26);
    return mix(c, avg, smoothstep(0.12, 0.5, fwm));
  }
  if (id == 18) {
    float TW = 0.32;
    float TH = 0.30;
    float row = floor(uv.y / TH);
    float shift = fract(row * 0.5) * 0.5;
    float cu = uv.x / TW + shift + s * 0.19;
    float col = floor(cu);
    float fx = fract(cu);
    float fy = fract(uv.y / TH);
    float dx = min(fx, 1.0 - fx) * TW;
    float dy = min(fy, 1.0 - fy) * TH;
    float aa = clamp(fwm * 0.75, 0.002, 0.02);
    float gap = 1.0 - smoothstep(0.006, 0.006 + aa, min(dx, dy));
    float th = hash21(vec2(col, row) + vec2(s * 0.43, s * 0.21));
    vec3 c = mix(vec3(0.28, 0.31, 0.35), vec3(0.38, 0.41, 0.45), th);
    c = c * (0.80 + 0.28 * smoothstep(0.0, 0.45, fy));
    c = c * (0.92 + 0.16 * fbm2(uv * 0.6 + vec2(s)));
    c = mix(c, vec3(0.14, 0.16, 0.18), gap * 0.8);
    vec3 avg = vec3(0.31, 0.34, 0.38);
    return mix(c, avg, smoothstep(0.04, 0.20, fwm));
  }
  if (id == 19 || id == 21) {
    float RW = 0.27;
    float RH = 0.36;
    float rx = fract(uv.x / RW + float(seed) * 0.11);
    float ry = fract(uv.y / RH);
    float roll = 0.62 + 0.50 * sin(rx * 3.14159);
    float aa = clamp(fwm * 0.75, 0.002, 0.02);
    float dRx = min(rx, 1.0 - rx) * RW;
    float dRy = min(ry, 1.0 - ry) * RH;
    float groove = 1.0 - smoothstep(0.008, 0.008 + aa, dRx);
    float lap = 1.0 - smoothstep(0.006, 0.006 + aa, dRy);
    float th = hash21(vec2(floor(uv.x / RW + float(seed) * 0.11), floor(uv.y / RH)) + vec2(s * 0.3));
    vec3 cA = vec3(0.25, 0.27, 0.30);
    vec3 cB = vec3(0.33, 0.35, 0.38);
    vec3 cD = vec3(0.15, 0.17, 0.19);
    if (id == 21) {
      cA = vec3(0.55, 0.29, 0.18);
      cB = vec3(0.70, 0.40, 0.25);
      cD = vec3(0.34, 0.17, 0.10);
    }
    vec3 c = mix(cA, cB, th * 0.7 + 0.15) * roll;
    c = c * (1.0 - 0.18 * lap);
    c = mix(c, cD, groove * 0.75);
    float moss = smoothstep(0.60, 0.82, fbm2(uv * 0.45 + vec2(s * 1.3, 2.0)));
    if (id == 19) {
      c = mix(c, vec3(0.30, 0.32, 0.27), moss * 0.35);
    }
    c = c * (0.88 + 0.20 * fbm2(uv * 0.35 + vec2(s)));
    vec3 avg = (cA + cB) * 0.42;
    return mix(c, avg, smoothstep(0.04, 0.20, fwm));
  }
  if (id == 20) {
    vec3 base = mix(vec3(0.50, 0.56, 0.61), vec3(0.60, 0.64, 0.67), h1);
    float RW = 0.50;
    float rx = fract(uv.x / RW);
    float rib = 1.0 - smoothstep(0.035, 0.06, min(rx, 1.0 - rx) * RW);
    float shade = 0.90 + 0.14 * sin(rx * 6.2831);
    vec3 c = base * shade * (0.90 + 0.20 * vnoise(vec2(uv.x * 0.5, uv.y * 0.8) + vec2(s)));
    c = mix(c, base * 0.48, rib * 0.8);
    vec3 avg = base * 0.90;
    return mix(c, avg, smoothstep(0.06, 0.30, fwm));
  }
  return vec3(0.50, 0.50, 0.50);
}

// ---------------- window modules ----------------

int win_kind(int id) {
  if (id == 5 || id == 8) {
    return 0;
  }
  if (id == 6) {
    return 3;
  }
  if (id == 7 || id == 10) {
    return 2;
  }
  return 1;
}

vec3 win_glass(float h, float fx, float fy, vec3 dark, vec3 light) {
  vec3 g = mix(dark, light, clamp((1.0 - fy) * 0.5 + 0.22 * h, 0.0, 1.0));
  float refl = smoothstep(0.35, 0.80, fract(fx * 0.6 + fy * 0.45 + h * 0.7));
  g = mix(g, light * 1.12, refl * 0.32);
  float blind = step(0.72, h);
  float bh = 0.25 + 0.55 * fract(h * 7.3);
  float cover = blind * smoothstep(1.0 - bh - 0.03, 1.0 - bh, fy);
  vec3 cloth = mix(vec3(0.82, 0.78, 0.68), vec3(0.64, 0.67, 0.70), fract(h * 3.7));
  g = mix(g, cloth * (0.86 + 0.10 * sin(fy * 44.0)), cover * 0.82);
  g = g * (1.0 - 0.30 * (1.0 - smoothstep(0.0, 0.18, 1.0 - fy)));
  return g;
}

vec3 mat_facade(int id, vec2 uv, int seed, vec2 fw) {
  float s = float(seed);
  vec3 c = mat_wall(id, uv, seed, fw);
  vec3 baseC = c;
  int kind = win_kind(id);
  float win = 0.0;
  float fwm = max(fw.x, fw.y);
  if (kind == 1) {
    float FH = 3.05;
    float BW = 2.55;
    float GH = 3.70;
    float SB = 3.2;
    float shop = step(0.30, hash3(s * 0.917 + 3.0));
    float fadeP = 1.0 - smoothstep(0.34, 1.10, max(fw.x / BW, fw.y / FH));
    if (uv.y < GH && shop > 0.5) {
      float sbx = uv.x / SB + s * 0.41;
      float si = floor(sbx);
      float fx = fract(sbx);
      float hs = hash21(vec2(si, 7.0) + vec2(s * 0.77, s * 0.21));
      float inGlass = step(0.07, fx) * step(fx, 0.93) * step(0.32, uv.y) * step(uv.y, 2.98);
      float mull = 1.0 - step(0.055, abs(fract(fx * 2.0 + 0.5) - 0.5));
      vec3 glass = mix(vec3(0.15, 0.20, 0.24), vec3(0.34, 0.42, 0.48), clamp(0.15 + 0.45 * uv.y / 3.0 + 0.25 * hs, 0.0, 1.0));
      float lit = step(0.60, hs);
      glass = mix(glass, vec3(0.72, 0.58, 0.36) * (0.55 + 0.40 * fract(hs * 5.1)), lit * 0.58);
      float door = 1.0 - step(0.028, abs(fx - 0.5 - 0.32 * (fract(hs * 3.0) - 0.5)));
      float band = step(3.06, uv.y) * step(uv.y, 3.50) * step(0.02, fx) * step(fx, 0.98);
      vec3 bandCol = mix(vec3(0.82, 0.81, 0.78), vec3(0.28, 0.33, 0.37), step(0.50, hs));
      bandCol = mix(bandCol, vec3(0.58, 0.34, 0.25), step(0.80, fract(hs * 9.1)) * 0.75);
      bandCol = mix(bandCol, vec3(0.28, 0.46, 0.38), step(0.62, fract(hs * 13.7)) * 0.55);
      vec3 cd = baseC;
      cd = mix(cd, glass, inGlass * (1.0 - mull * 0.85) * (1.0 - door * 0.6));
      cd = mix(cd, bandCol, band * 0.92);
      float pier = 1.0 - step(0.07, fx) * step(fx, 0.93);
      cd = mix(cd, baseC * 0.84, pier * 0.7 * step(uv.y, 3.06));
      cd = mix(cd, cd * 0.72, step(uv.y, 0.32) * step(0.07, fx) * step(fx, 0.93) * 0.6);
      vec3 avgS = mix(baseC, vec3(0.27, 0.33, 0.38), 0.50);
      avgS = mix(avgS, vec3(0.70, 0.68, 0.63), 0.10);
      float fadeS = 1.0 - smoothstep(0.35, 1.0, max(fw.x / SB, fw.y / GH));
      c = mix(avgS, cd, fadeS);
      win = inGlass * fadeS * 0.75;
    } else {
      float fv = uv.y - GH * step(0.5, shop);
      float row = floor(fv / FH);
      float fy = fract(fv / FH);
      float bx = uv.x / BW + s * 0.23;
      float col = floor(bx);
      float fx = fract(bx);
      float wx0 = 0.235;
      float wx1 = 0.765;
      float wy0 = 0.30;
      float wy1 = 0.74;
      float winIn = step(wx0, fx) * step(fx, wx1) * step(wy0, fy) * step(fy, wy1);
      float fr = 0.032;
      float inner = step(wx0 + fr, fx) * step(fx, wx1 - fr) * step(wy0 + fr * 1.2, fy) * step(fy, wy1 - fr * 0.6);
      float frame = winIn * (1.0 - inner);
      float pfx = (fx - wx0 - fr) / (wx1 - wx0 - 2.0 * fr);
      float pfy = (fy - wy0 - fr * 1.2) / (wy1 - wy0 - fr * 1.8);
      float hw = hash21(vec2(col, row) + vec2(s * 0.53, s * 0.29));
      vec3 glass = win_glass(hw, pfx, pfy, vec3(0.13, 0.19, 0.25), vec3(0.38, 0.49, 0.59));
      float mv = 1.0 - step(0.05, abs(pfx - 0.5));
      glass = mix(glass, vec3(0.84, 0.84, 0.82), mv * 0.72);
      float mh = 1.0 - step(0.05, abs(pfy - 0.52));
      glass = mix(glass, vec3(0.84, 0.84, 0.82), mh * 0.45);
      vec3 frameCol = mix(vec3(0.88, 0.87, 0.83), vec3(0.30, 0.33, 0.36), step(0.70, hash3(s * 0.41 + 1.0)));
      vec3 cd = baseC;
      cd = mix(cd, frameCol, frame);
      cd = mix(cd, glass, inner);
      float sill = step(wx0 - 0.025, fx) * step(fx, wx1 + 0.025) * step(wy0 - 0.07, fy) * step(fy, wy0);
      cd = mix(cd, cd * 0.64, sill * 0.6);
      float ledge = step(wx0 - 0.03, fx) * step(fx, wx1 + 0.03) * step(wy0 - 0.035, fy) * step(fy, wy0);
      cd = mix(cd, frameCol * 0.92, ledge * 0.85);
      cd = cd * (1.0 - 0.10 * (1.0 - smoothstep(0.0, 0.04, fy)) * (1.0 - winIn));
      float cov = (wx1 - wx0) * (wy1 - wy0);
      vec3 avgW = mix(baseC, vec3(0.25, 0.33, 0.40), cov * 0.9);
      c = mix(avgW, cd, fadeP);
      win = winIn * fadeP;
    }
  } else if (kind == 2) {
    float FH = 3.4;
    float BW = 1.7;
    float row = floor(uv.y / FH);
    float fy = fract(uv.y / FH);
    float bx = uv.x / BW + s * 0.17;
    float fx = fract(bx);
    float col = floor(bx);
    float inY = step(0.44, fy) * step(fy, 0.80);
    float fr = 0.022;
    float inner = inY * step(fr, fy - 0.44) * step(fy, 0.80 - fr) * step(0.025, fx) * step(fx, 0.975);
    float hw = hash21(vec2(col, row) + vec2(s * 0.67, s * 0.13));
    float pfy = (fy - 0.44) / 0.36;
    vec3 glass = win_glass(hw, fx, pfy, vec3(0.15, 0.22, 0.29), vec3(0.40, 0.52, 0.62));
    vec3 frameCol = vec3(0.22, 0.25, 0.28);
    vec3 cd = baseC;
    cd = mix(cd, frameCol, inY * (1.0 - inner));
    cd = mix(cd, glass, inner);
    float fadeW = 1.0 - smoothstep(0.34, 1.10, max(fw.x / BW, fw.y / FH));
    float cov = 0.36 * 0.95;
    vec3 avgW = mix(baseC, vec3(0.28, 0.36, 0.43), cov);
    c = mix(avgW, cd, fadeW);
    win = inner * fadeW;
  } else if (kind == 3) {
    float FH = 2.92;
    float BW = 4.2;
    float row = floor(uv.y / FH);
    float fy = fract(uv.y / FH);
    float bx = uv.x / BW + s * 0.29;
    float fx = fract(bx);
    float col = floor(bx);
    float gx0 = 0.10;
    float gx1 = 0.90;
    float gy0 = 0.30;
    float gy1 = 0.78;
    float inG = step(gx0, fx) * step(fx, gx1) * step(gy0, fy) * step(fy, gy1);
    float frx = 0.022;
    float fry = 0.030;
    float inner = step(gx0 + frx, fx) * step(fx, gx1 - frx) * step(gy0 + fry, fy) * step(fy, gy1 - fry);
    float div = 1.0 - step(0.030, abs(fx - 0.58));
    float mm = 1.0 - step(0.012, abs(fract((fx - gx0) / (gx1 - gx0) * 3.0 + 0.5) - 0.5));
    float mull = max(div, mm);
    float hw = hash21(vec2(col, row) + vec2(s * 0.31, s * 0.57));
    float pfx = (fx - gx0) / (gx1 - gx0);
    float pfy = (fy - gy0) / (gy1 - gy0);
    vec3 glass = win_glass(hw, pfx, pfy, vec3(0.17, 0.24, 0.31), vec3(0.44, 0.56, 0.66));
    float rail = step(gx0 - 0.02, fx) * step(fx, gx1 + 0.02) * step(0.165, fy) * step(fy, 0.285);
    vec3 railCol = vec3(0.30, 0.40, 0.46) * (0.85 + 0.25 * hash21(vec2(col, row + 9.0) + vec2(s)));
    float railPost = 1.0 - step(0.10, abs(fract(fx * 20.0) - 0.5));
    vec3 rectW = mix(vec3(0.86, 0.86, 0.83), vec3(0.30, 0.33, 0.36), step(0.75, hash3(s * 0.27 + 2.0)));
    vec3 cd = baseC;
    cd = mix(cd, rectW, inG * (1.0 - inner));
    cd = mix(cd, railCol, rail * 0.82);
    cd = mix(cd, railCol * 0.62, rail * railPost * 0.5);
    cd = mix(cd, glass, inner * (1.0 - mull));
    cd = mix(cd, rectW * 0.95, inner * mull);
    cd = cd * (1.0 - 0.10 * (1.0 - smoothstep(0.0, 0.03, fy)) * (1.0 - inG));
    float fadeW = 1.0 - smoothstep(0.34, 1.10, max(fw.x / BW, fw.y / FH));
    float cov = (gx1 - gx0) * (gy1 - gy0) + (gx1 - gx0 + 0.04) * 0.13;
    vec3 avgW = mix(baseC, mix(vec3(0.30, 0.38, 0.45), vec3(0.44, 0.50, 0.55), 0.4), cov);
    c = mix(avgW, cd, fadeW);
    win = inner * fadeW;
  }
  float wm = 1.0 - win;
  float grimeFade = 1.0 - smoothstep(0.25, 1.4, fwm);
  float streak = smoothstep(0.52, 0.86, vnoise(vec2(uv.x * 1.9 + s * 2.0, uv.y * 0.09 + s * 0.7)));
  c = c * (1.0 - 0.15 * streak * wm * grimeFade);
  float splash = (1.0 - smoothstep(0.25, 1.9, uv.y)) * wm;
  c = mix(c, c * vec3(0.64, 0.62, 0.59), splash * 0.5 * (0.35 + 0.65 * grimeFade));
  return c;
}
`;

const WGSL_TYPE = { float: 'f32', int: 'i32', bool: 'bool', vec2: 'vec2<f32>', vec3: 'vec3<f32>', vec4: 'vec4<f32>' };
const castWGSL = (s) => s.replace(/\bfloat\(/g, 'f32(').replace(/\bint\(/g, 'i32(');

/** Transpile the GLSL-subset library source into WGSL. */
export function toWGSL(src) {
  return src.split('\n').map((line) => {
    const fn = line.match(/^(float|vec2|vec3|vec4|int|bool)\s+(\w+)\s*\(([^)]*)\)\s*\{\s*$/);
    if (fn) {
      const params = fn[3].trim() ? fn[3].split(',').map((p) => {
        const m = p.trim().match(/^(float|vec2|vec3|vec4|int|bool)\s+(\w+)$/);
        return `${m[2]}: ${WGSL_TYPE[m[1]]}`;
      }).join(', ') : '';
      return `fn ${fn[2]}(${params}) -> ${WGSL_TYPE[fn[1]]} {`;
    }
    const decl = line.match(/^(\s*)(float|vec2|vec3|vec4|int|bool)\s+(\w+)\s*=\s*(.*)$/);
    if (decl) return `${decl[1]}var ${decl[3]}: ${WGSL_TYPE[decl[2]]} = ${castWGSL(decl[4])}`;
    return castWGSL(line);
  }).join('\n');
}

export const materialLibGLSL = () => LIB;
export const materialLibWGSL = () => toWGSL(LIB);
