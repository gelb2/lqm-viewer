"""Facade texture atlas generator. The district palettes and wall patterns are ported from
LocationQuest (`game-map/src/world-real/facade-material.js`, `mapped/spatial.js`) and extended
with Seoul wall finishes: stone, precast concrete, metal panels, curtain-wall glass, muted tile
and brick. Outputs a gzip-able atlas blob with two RGBA8 sRGB texture arrays (wall surfaces 512px
x 26 layers, roofs 256px x 22 layers) with full mip chains built in linear light, plus linear
average colours per layer for the far box LOD. Windows are not painted: the building shader lays
them out per wall from the bay/storey coordinates baked into each vertex.
"""
import math, re, gzip, struct
import numpy as np

FACADE_GRID = {'size': 128, 'width': 12.0, 'height': 9.6, 'rows': 3, 'columns': 5}
FACADE_SKIRT = 1.2

DISTRICT_PALETTE = [
    {'facade': '#8b6b5d', 'roof': '#5f8a66', 'trim': '#cbb79a', 'pattern': 'brick', 'frame': '#e6e3da'},
    {'facade': '#c6bfac', 'roof': '#67896c', 'trim': '#a89f8b', 'pattern': 'tile', 'frame': '#4b504e'},
    {'facade': '#7a685f', 'roof': '#6f7a70', 'trim': '#b79f86', 'pattern': 'brick', 'frame': '#dcd9cf'},
    {'facade': '#a7a59f', 'roof': '#7d807b', 'trim': '#8b8983', 'pattern': 'stone', 'frame': '#33393b'},
    {'facade': '#dcd6c8', 'roof': '#8b8e88', 'trim': '#b9a78b', 'pattern': 'stucco', 'frame': '#3c4244'},
    {'facade': '#59626a', 'roof': '#83878a', 'trim': '#3f474d', 'pattern': 'glass', 'frame': '#2a3034'},
    {'facade': '#b3a88f', 'roof': '#7f8b77', 'trim': '#93876f', 'pattern': 'stucco', 'frame': '#7d6a50'},
    {'facade': '#cfd2cf', 'roof': '#8d918f', 'trim': '#7f9299', 'pattern': 'glass', 'frame': '#4c5c63'},
    {'facade': '#aab4b8', 'roof': '#6d7f8a', 'trim': '#7d898e', 'pattern': 'panel', 'frame': '#59646a'},
    {'facade': '#dcd7c9', 'roof': '#8f938f', 'trim': '#c5beae', 'pattern': 'tower', 'accent': '#b39a7c', 'frame': '#59605f'},
    {'facade': '#d6d8d6', 'roof': '#878c8e', 'trim': '#bcc2c3', 'pattern': 'tower', 'accent': '#7d929b', 'frame': '#4d575b'},
    {'facade': '#e0dcd2', 'roof': '#8b8f88', 'trim': '#c9c4b5', 'pattern': 'tower', 'accent': '#8a8f7c', 'frame': '#555b58'},
]
# Finishes 12..24: Seoul non-residential and apartment palettes. The bright red-brick district
# finishes stay behind the first twelve and are only chosen for low-rise houses (wall_finish).
EXTRA_FINISHES = [
    {'facade': '#cfc6b4', 'roof': '#8c908b', 'trim': '#b5a88f', 'pattern': 'stone', 'frame': '#4a4339'},   # 12 warm limestone
    {'facade': '#aeb3b3', 'roof': '#838b8e', 'trim': '#8f9798', 'pattern': 'stone', 'frame': '#394247'},   # 13 granite
    {'facade': '#d4cfc3', 'roof': '#8d918d', 'trim': '#b8b1a2', 'pattern': 'stucco', 'frame': '#5a5f5f'},  # 14 ivory concrete
    {'facade': '#a7a196', 'roof': '#838780', 'trim': '#8f8a7e', 'pattern': 'stucco', 'frame': '#4a4c49'},  # 15 warm concrete
    {'facade': '#62686c', 'roof': '#73797b', 'trim': '#4e5559', 'pattern': 'panel', 'frame': '#262b2f'},   # 16 dark metal panel
    {'facade': '#b9c1c4', 'roof': '#8a9194', 'trim': '#9ba4a7', 'pattern': 'panel', 'frame': '#48535a'},   # 17 silver panel
    {'facade': '#526b7a', 'roof': '#7d878b', 'trim': '#415966', 'pattern': 'glass', 'frame': '#26363f'},   # 18 blue curtain wall
    {'facade': '#43585b', 'roof': '#7c8786', 'trim': '#34484b', 'pattern': 'glass', 'frame': '#223033'},   # 19 green glass
    {'facade': '#6e6253', 'roof': '#86857d', 'trim': '#584f43', 'pattern': 'glass', 'frame': '#332b23'},   # 20 bronze glass
    {'facade': '#d8d4c8', 'roof': '#8f938e', 'trim': '#bfb9ab', 'pattern': 'tile', 'frame': '#5f6563'},    # 21 white tile
    {'facade': '#bfb199', 'roof': '#878b83', 'trim': '#a59880', 'pattern': 'tile', 'frame': '#655e52'},    # 22 beige tile
    {'facade': '#8a8379', 'roof': '#7d827e', 'trim': '#716b62', 'pattern': 'brick', 'frame': '#3f4141'},   # 23 grey brick
    {'facade': '#816c5f', 'roof': '#7d817b', 'trim': '#6e5a4e', 'pattern': 'brick', 'frame': '#d6cfc2'},   # 24 muted brown brick
]
WALL_FINISHES = DISTRICT_PALETTE + EXTRA_FINISHES
FLAT_COLORS = ['#668b72', '#d5d1c4', '#98948b', '#98948b']        # lowHome flat roofs
TILE_COLORS = ['#4a545c', '#7b4b3a', '#3f5d68', '#b15741', '#904937', '#616873']  # pitched roofs

# layer ids / material ids shared with make_lqm.py and backend.js
WALL_HANOK = len(WALL_FINISHES)   # 25
WALL_LAYERS = WALL_HANOK + 1      # 26
ROOF_FLAT_PAL = 0          # 0..11  (matId 12..23)
ROOF_FLAT_HOME = 12        # 12..15 (matId 24..27)
ROOF_TILE = 16             # 16..21 (matId 28..33)
ROOF_LAYERS = 22
WALL_SIZE = 512
ROOF_SIZE = 256

# Inferred statutory-style Seoul use zones (assign_zones in make_lqm.py). They drive materials and
# facade families; they are a density inference from the surveyed buildings, not parcel zoning.
ZONE_EXCLUSIVE, ZONE_RES1, ZONE_RES2, ZONE_RES3, ZONE_SEMI_RES, ZONE_NEAR_COMM, ZONE_GENERAL_COMM, ZONE_CENTER_COMM, ZONE_DIST_COMM, ZONE_SEMI_IND, ZONE_GREEN = range(11)
ZONE_NAMES = ['제1·2종 전용주거', '제1종 일반주거', '제2종 일반주거', '제3종 일반주거', '준주거',
              '근린상업', '일반상업', '중심상업', '유통상업', '준공업', '녹지']
FAM_HOUSE, FAM_APT, FAM_OFFICE, FAM_CURTAIN, FAM_SHED, FAM_HANOK, FAM_BLANK = range(7)


def hash_id(s):
    """JS hashId(): FNV-1a over UTF-16 code units, >>>0."""
    h = 2166136261
    for ch in s:
        h ^= ord(ch) & 0xFFFF
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def low_home(item):
    return (item.get('source') == 'gis_buildings' and str(item.get('id') or '').startswith('gis_buildings/11')
            and 1 <= int(item.get('floors') or 0) <= 4
            and item.get('use') in ('단독주택', '공동주택')
            and item.get('roof') != 'hanok')


def building_style(item):
    """Port of mapped/spatial.js buildingStyle(); `facade` names the style outright (make_gap_tiles.py)."""
    if item.get('facade') is not None: return int(item['facade'])
    rid = str(item.get('id') or '')
    role = item.get('role') or ''
    point = item.get('point') or [0, 0]
    use = item.get('use') or ''
    structure = item.get('structure') or ''
    floors = item.get('floors') if item.get('floors') is not None else 1
    year = item.get('year') or 0

    def pick(lst):
        return lst[hash_id(rid) % len(lst)]

    if role == 'apartments' and (floors >= 10 or not use):
        key = '%d,%d' % (math.floor(point[0] / 260.0), math.floor(point[1] / 260.0))
        return 9 + hash_id(key) % 3
    if role == 'parking' or re.search('주차|자동차|창고|공장', use):
        return 8
    if role == 'hospital':
        return 3
    if re.search('철골|판넬', structure) and floors <= 2 and not re.search('철근', structure):
        return 8
    if '단독주택' in use:
        if year >= 2003:
            return pick([4, 3, 4, 2])
        if re.search('블[럭록]|목', structure) or (year and year < 1982):
            return pick([6, 6, 0])
        return pick([0, 2, 0, 1])
    if '공동주택' in use:
        return pick([4, 3, 4]) if year >= 2005 else pick([0, 2, 1])
    if re.search('근린|업무|판매|의료|숙박|교육|종교|문화', use):
        if year >= 2010 and floors >= 4:
            return pick([5, 7, 3])
        if year >= 1998:
            return pick([3, 1, 7, 4])
        return pick([1, 2, 1, 0, 6])
    return pick([6, 1, 8, 2])


def storeys(item):
    """Port of mapped/facade-grid.js storeys()."""
    height = float(item.get('heightM') or 0) or 6.0
    floors = item.get('floors') or 0
    count = floors if (floors > 0 and (2.4 < height / floors < 5.2)) else max(1, round(height / 3.2))
    return count, height / count


def hex_rgba(h):
    h = h.lstrip('#')
    if len(h) == 6:
        h += 'ff'
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(h[6:8], 16)


def srgb_to_lin(c):
    c = np.asarray(c, dtype=np.float64) / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lin_to_srgb8(lin):
    lin = np.clip(lin, 0.0, 1.0)
    s = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(lin, 1.0 / 2.4) - 0.055)
    return np.clip(np.rint(s * 255.0), 0, 255).astype(np.uint8)


class Canvas:
    """Tiny sRGB canvas over logical 128x128 coordinates (scaled to `size`)."""
    def __init__(self, size, bg='#000000'):
        self.S = size
        self.scale = size / float(FACADE_GRID['size'])
        r, g, b, _ = hex_rgba(bg)
        self.buf = np.empty((size, size, 3), dtype=np.float64)
        self.buf[:, :] = (r, g, b)

    def rect(self, x, y, w, h, col):
        sc = self.scale
        x0 = int(round(x * sc)); y0 = int(round(y * sc))
        x1 = int(round((x + w) * sc)); y1 = int(round((y + h) * sc))
        x0 = max(0, min(self.S, x0)); y0 = max(0, min(self.S, y0))
        x1 = max(0, min(self.S, x1)); y1 = max(0, min(self.S, y1))
        if x1 <= x0 or y1 <= y0:
            return
        r, g, b, a = hex_rgba(col)
        if a >= 255:
            self.buf[y0:y1, x0:x1, :] = (r, g, b)
        elif a > 0:
            af = a / 255.0
            self.buf[y0:y1, x0:x1, :] = self.buf[y0:y1, x0:x1, :] * (1.0 - af) + np.array((r, g, b), dtype=np.float64) * af

    def rgb8(self):
        return np.clip(np.rint(self.buf), 0, 255).astype(np.uint8)


def _wall_pattern(c, pal, size):
    pat = pal['pattern']
    line = c.rect
    if pat == 'brick':
        for row in range(size):
            line(0, row, size, 0.2, '#e0cdb355')
            x = (row % 2) * 1.25
            while x < size:
                line(x, row, 0.18, 1.0, '#e0cdb344')
                x += 2.5
    elif pat == 'tile':
        at = 0.0
        while at < size:
            line(0, at, size, 0.22, '#57514433')
            line(at, 0, 0.22, size, '#57514433')
            at += 3.2
    elif pat == 'stone':
        row = 0; y = 0.0
        while y < size:
            line(0, y, size, 0.4, '#3c3b3855')
            x = (row % 2) * 8.0
            while x < size:
                line(x, y, 0.4, 10.667, '#3c3b3844')
                x += 16.0
            y += 10.667; row += 1
    elif pat == 'panel':
        x = 0.0
        while x < size:
            line(x, 0, 0.7, size, '#48545a3d')
            x += 2.0
    elif pat == 'tower':
        line(0, 0, 25.6, size, pal['accent'])
        for x in (0, 25.6, 76.8):
            line(x - 0.5, 0, 1.0, size, '#4a463e40')
    elif pat == 'stucco':
        for at in range(26):
            line(hash_id('drip' + str(at)) % size, 0, 0.7, 20 + hash_id('run' + str(at)) % 60, '#5a4f3c16')


def wall_finish(item, zone, style, fam, gf=0, floors=0, area=0.0):
    """Wall finish layer for a building from its inferred Seoul use zone and building type.
    Legacy brick finishes 0/2 are confined to low-rise houses; shops, offices, apartments and
    large buildings draw from stone, concrete, metal panel, curtain-wall glass and muted tile/brick."""
    if item.get('facade') is not None:
        return max(0, min(WALL_HANOK - 1, int(item['facade'])))
    rid = str(item.get('id') or '')
    def pick(opts):
        return opts[hash_id('finish|' + rid) % len(opts)]
    if fam == FAM_SHED:
        return pick((16, 8, 17, 15, 13, 21))
    if fam == FAM_CURTAIN:
        if zone in (ZONE_EXCLUSIVE, ZONE_RES1, ZONE_RES2, ZONE_RES3):
            return pick((4, 12, 14, 21, 22, 1))
        return pick((5, 7, 18, 19, 20, 8, 17, 16, 13))
    if fam == FAM_APT:
        return pick((9, 10, 11, 1, 4, 12, 13, 14, 21, 22, 15))
    if fam == FAM_OFFICE:
        if zone in (ZONE_CENTER_COMM, ZONE_GENERAL_COMM, ZONE_SEMI_RES, ZONE_DIST_COMM, ZONE_SEMI_IND):
            return pick((3, 8, 12, 13, 14, 15, 16, 17, 21, 5, 7, 18, 20, 9, 10, 11))
        return pick((3, 12, 14, 15, 21, 4, 13, 8, 1))
    # FAM_HOUSE / FAM_BLANK
    if floors >= 5 or area >= 600.0:
        return pick((1, 4, 12, 14, 15, 21, 22, 13, 23, 24, 3))
    if zone == ZONE_GREEN:
        return pick((4, 6, 15, 21, 22, 23, 24, 12))
    if gf == 1 or zone in (ZONE_NEAR_COMM, ZONE_GENERAL_COMM, ZONE_CENTER_COMM, ZONE_DIST_COMM):
        if floors >= 3:
            return pick((1, 3, 4, 6, 8, 12, 14, 15, 21, 22, 23, 24, 13, 16))
        return pick((1, 4, 6, 12, 14, 15, 21, 22, 23, 24, 3, 13))
    if zone in (ZONE_RES3, ZONE_SEMI_RES):
        return pick((1, 4, 12, 14, 15, 21, 22, 13, 6))
    return pick((4, 6, 1, 12, 14, 15, 21, 22, 23, 24, 0, 2))


def wall_surface(index, size=WALL_SIZE):
    """Wall surface only (no painted windows or storey trims): the shader lays windows out per wall.
    The tile covers 3 bays x 3 storeys (~10 m x 9 m), close to the original 12 m x 9.6 m scale."""
    pal = WALL_FINISHES[index]
    g = FACADE_GRID
    c = Canvas(size, pal['facade'])
    _wall_pattern(c, pal, g['size'])
    img = c.rgb8().astype(np.float64)
    # soft weathering at three scales instead of single-pixel specks, so a repeated tile does not read as
    # wallpaper and close up the wall does not sparkle
    n = _tile_noise(size, 6, 300 + index) * 0.5 + _tile_noise(size, 24, 340 + index) * 0.3 + _tile_noise(size, 96, 380 + index) * 0.2
    img *= (0.92 + 0.14 * n)[:, :, None]
    return np.clip(np.rint(img), 0, 255).astype(np.uint8)


def hanok_tile(size=WALL_SIZE):
    """Hanok wall module (plaster + timber frame + paper lattice + stone base)."""
    c = Canvas(size, '#d9d3c3')
    # logical space: x 0..128 = 12 m, y 0..128 = 9.6 m (3 bands of 3.2 m)
    pxm = 128.0 / 12.0      # logical units per metre horizontally
    pym = 128.0 / 9.6       # logical units per metre vertically
    band = 128.0 / 3.0
    wood = '#4a3324'; wood_d = '#39271c'
    paper = '#e9e1cb'
    for b in range(3):
        top = b * band
        # plaster mottling
        for i in range(40):
            h = hash_id('hp%d_%d' % (b, i))
            c.rect(h % 128, top + (h >> 9) % 40, 2.5 + (h >> 5) % 6, 1.2, '#ffffff10' if h % 2 else '#3a302418')
        # top beam and bottom rail
        c.rect(0, top, 128, 0.42 * pym, wood)
        c.rect(0, top + band - 0.30 * pym, 128, 0.30 * pym, wood_d)
        # posts every bay (2.4 m); aligned columns: bay width 12/5 = 2.4 m
        bay = 128.0 / 5.0
        for k in range(5):
            cx = k * bay
            c.rect(cx - 0.11 * pxm, top + 0.42 * pym, 0.22 * pxm, band - 0.72 * pym, wood)
            c.rect(cx + 0.07 * pxm, top + 0.42 * pym, 0.06 * pxm, band - 0.72 * pym, '#2c1e15')
        if b == 2:
            # ground band: stone base + lattice windows
            base_h = 0.42 * pym
            c.rect(0, top + band - base_h, 128, base_h, '#9b968c')
            x = 0.0
            while x < 128:
                c.rect(x, top + band - base_h, 0.25, base_h, '#7d786f')
                x += 0.9 * pxm
            for k in range(5):
                x0 = k * bay + 0.11 * pxm + 0.22
                x1 = (k + 1) * bay - 0.11 * pxm - 0.22
                y0 = top + band - 2.72 * pym
                y1 = top + band - 0.72 * pym
                c.rect(x0 - 0.5, y0 - 0.5, x1 - x0 + 1.0, y1 - y0 + 1.0, '#3f2c1f')
                c.rect(x0, y0, x1 - x0, y1 - y0, paper)
                step = 0.165 * pxm
                xx = x0 + step
                while xx < x1 - 0.2:
                    c.rect(xx, y0, 0.9, y1 - y0, wood)
                    xx += step
                yy = y0 + 0.165 * pym
                while yy < y1 - 0.2:
                    c.rect(x0, yy, x1 - x0, 0.9, wood)
                    yy += 0.165 * pym
    return c.rgb8()


def _tile_noise(size, cells, seed):
    r = np.random.default_rng(seed)
    grid = r.random((cells, cells))
    xs = np.arange(size) / float(size) * cells
    i0 = np.floor(xs).astype(int)
    f = xs - i0
    f = f * f * (3.0 - 2.0 * f)
    i1 = (i0 + 1) % cells
    i0 = i0 % cells
    a = grid[i0][:, i0]; b = grid[i0][:, i1]
    c2 = grid[i1][:, i0]; d = grid[i1][:, i1]
    fx = f[None, :]; fy = f[:, None]
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c2 * (1 - fx) + d * fx) * fy


def flat_roof_tile(hexcol, seed, size=ROOF_SIZE):
    base = np.array(hex_rgba(hexcol)[:3], dtype=np.float64) / 255.0
    n1 = _tile_noise(size, 4, seed * 11 + 1)
    n2 = _tile_noise(size, 16, seed * 11 + 2)
    n3 = _tile_noise(size, 64, seed * 11 + 3)
    mult = 0.88 + 0.14 * n1 + 0.09 * n2 + 0.05 * n3
    img = base[None, None, :] * mult[:, :, None]
    # damp patches
    damp = np.clip((n2 - 0.62) / 0.28, 0.0, 1.0) * 0.22
    img = img * (1.0 - damp[:, :, None]) + (base * 0.62)[None, None, :] * damp[:, :, None]
    # expansion joints every 2 m (texture = 8 m)
    q = size // 4
    joint = np.zeros((size, size), dtype=bool)
    joint[0:2, :] = True; joint[:, 0:2] = True
    joint[q - 1:q + 1, :] = True; joint[:, q - 1:q + 1] = True
    img[joint] *= 0.72
    return np.clip(np.rint(img * 255.0), 0, 255).astype(np.uint8)


def tile_roof_tile(hexcol, size=ROOF_SIZE):
    # texture covers 4 m x 4 m: 12 rolls (0.333 m) x 10 courses (0.4 m)
    xs = (np.arange(size) + 0.5) * (4.0 / size)
    ys = (np.arange(size) + 0.5) * (4.0 / size)
    X, Y = np.meshgrid(xs, ys)
    RW = 4.0 / 12.0; RH = 4.0 / 10.0
    rx = (X / RW) % 1.0
    ry = (Y / RH) % 1.0
    tx = np.floor(X / RW); ty = np.floor(Y / RH)
    h = np.sin(tx * 127.1 + ty * 311.7) * 43758.5453
    h = h - np.floor(h)
    roll = 0.58 + 0.52 * np.sin(np.pi * rx)
    bright = 0.84 + 0.26 * h
    groove = np.clip(1.0 - np.minimum(rx, 1.0 - rx) / 0.055, 0.0, 1.0)
    lap = np.clip(1.0 - np.minimum(ry, 1.0 - ry) / 0.04, 0.0, 1.0)
    grain = 0.93 + 0.14 * _tile_noise(size, 32, 17)
    base = srgb_to_lin(np.array(hex_rgba(hexcol)[:3], dtype=np.uint8))
    lin = base[None, None, :] * (roll * bright * grain)[:, :, None]
    lin *= (1.0 - 0.20 * lap)[:, :, None]
    lin = lin * (1.0 - 0.55 * groove[:, :, None]) + (base * 0.35)[None, None, :] * (0.55 * groove[:, :, None])
    return lin_to_srgb8(lin)


def mip_chain(rgb8):
    """Flip vertically (row 0 = bottom of facade / v=0) and build mips in linear light.
    Textures are uploaded as sRGB (the GPU decodes on sampling); averaging in linear keeps distant
    facades from darkening, and the 1x1 level is the linear average used by the far box LOD."""
    lin = srgb_to_lin(rgb8[::-1])
    levels = []
    while True:
        s8 = lin_to_srgb8(lin)
        levels.append(np.concatenate([s8, np.full(s8.shape[:2] + (1,), 255, dtype=np.uint8)], axis=2))
        if lin.shape[0] == 1:
            avg = lin.reshape(3).astype(np.float64)
            break
        lin = (lin[0::2, 0::2] + lin[0::2, 1::2] + lin[1::2, 0::2] + lin[1::2, 1::2]) * 0.25
    return levels, avg


def build_atlas(horizon=None):
    """Returns (stored_bytes_gz, raw_bytes, meta). `horizon` = optional day horizon band panorama
    {w, h, levels (count), elMin, elMax, mips: [RGBA8 sRGB bytes per level]} appended after the arrays."""
    wall_rgb = [wall_surface(i) for i in range(WALL_HANOK)] + [hanok_tile()]
    roof_rgb = ([flat_roof_tile(DISTRICT_PALETTE[i]['roof'], 100 + i) for i in range(12)]
                + [flat_roof_tile(FLAT_COLORS[i], 200 + i) for i in range(4)]
                + [tile_roof_tile(TILE_COLORS[i]) for i in range(6)])
    wall_chains = []; wall_avg = []
    for t in wall_rgb:
        lv, avg = mip_chain(t); wall_chains.append(lv); wall_avg.append(avg)
    roof_chains = []; roof_avg = []
    for t in roof_rgb:
        lv, avg = mip_chain(t); roof_chains.append(lv); roof_avg.append(avg)
    raw = bytearray()
    raw += b'LQA1' + struct.pack('<IIIIII', WALL_SIZE, WALL_LAYERS, ROOF_SIZE, ROOF_LAYERS,
                                 int(math.log2(WALL_SIZE)) + 1, int(math.log2(ROOF_SIZE)) + 1)
    if horizon:
        raw += struct.pack('<IIIIffff', horizon['w'], horizon['h'], horizon['levels'], 0,
                           float(horizon['elMin']), float(horizon['elMax']), 0.0, 0.0)
    else:
        raw += struct.pack('<IIIIffff', 0, 0, 0, 0, 0.0, 0.0, 0.0, 0.0)
    for lv in range(len(wall_chains[0])):
        for layer in range(WALL_LAYERS):
            raw += wall_chains[layer][lv].tobytes()
    for lv in range(len(roof_chains[0])):
        for layer in range(ROOF_LAYERS):
            raw += roof_chains[layer][lv].tobytes()
    if horizon:
        for m in horizon['mips']:
            raw += m
    raw = bytes(raw)
    stored = gzip.compress(raw, 9)
    meta = {
        'wall_avg': [[float(x) for x in a] for a in wall_avg],
        'roof_avg': [[float(x) for x in a] for a in roof_avg],
        'wall_size': WALL_SIZE, 'wall_layers': WALL_LAYERS, 'wall_levels': len(wall_chains[0]),
        'roof_size': ROOF_SIZE, 'roof_layers': ROOF_LAYERS, 'roof_levels': len(roof_chains[0]),
    }
    return stored, raw, meta
