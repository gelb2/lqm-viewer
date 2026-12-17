"""Original LocationQuest facade texture generator ported to offline numpy baking.

Faithful port of `game-map/src/world-real/facade-material.js` (facadeTile,
wallPattern) + `mapped/spatial.js` (hashId, buildingStyle, districtPalette) +
`mapped/facade-grid.js` (facadeGrid, facadeWindow). Outputs a gzip-able atlas
blob with two RGBA8 sRGB texture arrays (walls 512px x 13 layers, roofs 256px x
22 layers) with full mip chains, plus linear average colours per layer for the
far box LOD.
"""
import math, re, gzip, struct
import numpy as np

FACADE_GRID = {'size': 128, 'width': 12.0, 'height': 9.6, 'rows': 3, 'columns': 5}
FACADE_SKIRT = 1.2

DISTRICT_PALETTE = [
    {'facade': '#9c5f48', 'roof': '#5f8a66', 'trim': '#cbb79a', 'pattern': 'brick', 'frame': '#e6e3da'},
    {'facade': '#c6bfac', 'roof': '#67896c', 'trim': '#a89f8b', 'pattern': 'tile', 'frame': '#4b504e'},
    {'facade': '#80503f', 'roof': '#6f7a70', 'trim': '#b79f86', 'pattern': 'brick', 'frame': '#dcd9cf'},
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
FLAT_COLORS = ['#668b72', '#d5d1c4', '#98948b', '#98948b']        # lowHome flat roofs
TILE_COLORS = ['#4a545c', '#7b4b3a', '#3f5d68', '#b15741', '#904937', '#616873']  # pitched roofs

# layer ids / material ids shared with make_lqm.py and backend.js
WALL_LAYERS = 13           # 0..11 districtPalette, 12 hanok
WALL_HANOK = 12
ROOF_FLAT_PAL = 0          # 0..11  (matId 12..23)
ROOF_FLAT_HOME = 12        # 12..15 (matId 24..27)
ROOF_TILE = 16             # 16..21 (matId 28..33)
ROOF_LAYERS = 22
WALL_SIZE = 512
ROOF_SIZE = 256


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
    """Verbatim port of mapped/spatial.js buildingStyle()."""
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


def _facade_window(row, col):
    return {'x': col * 25 + 4, 'y': row * 42 + 6}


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
    trim = pal['trim']
    for row in range(FACADE_GRID['rows']):
        line(0, _facade_window(row, 0)['y'] + 30, size, 3.0 if pat == 'glass' else 1.6, trim)


def facade_tile(index, size=WALL_SIZE):
    """Port of facade-material.js facadeTile(palette, index, 'color')."""
    pal = DISTRICT_PALETTE[index]
    pat = pal['pattern']
    g = FACADE_GRID
    c = Canvas(size, pal['facade'])
    for i in range(850):
        noise = hash_id('%d,%d' % (index, i))
        col = '#efdfb024' if noise % 3 == 0 else '#322d2616'
        c.rect(noise % g['size'], (noise >> 14) % g['size'], (noise % 3 + 1) * 0.4, 0.4, col)
    _wall_pattern(c, pal, g['size'])
    for row in range(g['rows']):
        wy = _facade_window(row, 0)['y']
        if pat == 'glass':
            c.rect(0, wy + 1, g['size'], 20, '#4d6a73')
        for col in range(g['columns']):
            w = _facade_window(row, col)
            x, y = w['x'], w['y']
            c.rect(x, y, 18, 22, pal['frame'])
            c.rect(x + 1.4, y + 1.6, 15.2, 18.6, ['#31474b', '#2b3c40', '#3a4c4c'][(row + col * 2 + index) % 3])
            c.rect(x + 1.4, y + 1.6, 15.2, 5, '#68848588')
            c.rect(x + 8.4, y + 1.6, 1.2, 18.6, pal['frame'])
            if pat == 'brick' and col % 2 == 0:
                post = 1.0
                while post < 18:
                    c.rect(x + post, y + 11, 0.5, 10, '#cfd2cc')
                    post += 2.4
                c.rect(x, y + 11, 18, 0.7, '#cfd2cc')
    return c.rgb8()


def hanok_tile(size=WALL_SIZE):
    """Hanok wall module (plaster + timber frame + paper lattice + stone base)."""
    c = Canvas(size, '#d9d3c3')
    g = FACADE_GRID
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
    """Flip vertically (row 0 = bottom of facade / v=0) and build display-space mips.
    Textures are sampled as raw bytes (no sRGB decode) and the far box colour is the
    mean of the same space, so zooming between box LOD and textured mesh keeps colour."""
    rgb = rgb8[::-1].astype(np.float64)
    h, w, _ = rgb.shape
    img = np.concatenate([rgb, np.full((h, w, 1), 255.0)], axis=2)  # RGBA8
    levels = []
    avg = None
    while True:
        b = np.clip(np.rint(img), 0, 255).astype(np.uint8)
        levels.append(b)
        if img.shape[0] == 1:
            avg = b.reshape(4)[:3].astype(np.float64) / 255.0
            break
        img = (img[0::2, 0::2] + img[0::2, 1::2] + img[1::2, 0::2] + img[1::2, 1::2]) * 0.25
    return levels, avg


def build_atlas():
    """Returns (stored_bytes_gz, raw_bytes, meta)."""
    wall_rgb = [facade_tile(i) for i in range(12)] + [hanok_tile()]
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
    for lv in range(len(wall_chains[0])):
        for layer in range(WALL_LAYERS):
            raw += wall_chains[layer][lv].tobytes()
    for lv in range(len(roof_chains[0])):
        for layer in range(ROOF_LAYERS):
            raw += roof_chains[layer][lv].tobytes()
    raw = bytes(raw)
    stored = gzip.compress(raw, 9)
    meta = {
        'wall_avg': [[float(x) for x in a] for a in wall_avg],
        'roof_avg': [[float(x) for x in a] for a in roof_avg],
        'wall_size': WALL_SIZE, 'wall_layers': WALL_LAYERS, 'wall_levels': len(wall_chains[0]),
        'roof_size': ROOF_SIZE, 'roof_layers': ROOF_LAYERS, 'roof_levels': len(roof_chains[0]),
    }
    return stored, raw, meta
