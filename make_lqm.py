from functools import lru_cache
import sys, os, gzip, json, struct, math, time, zlib, hashlib, re
sys.stdout.reconfigure(encoding="utf-8")
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from pathlib import Path
from contextlib import contextmanager
from tempfile import NamedTemporaryFile
import inspect
import shutil
import tempfile
os.environ["OPENBLAS_NUM_THREADS"] = "1"
import numpy as np
import mapbox_earcut as earcut
from matplotlib.path import Path as MPath
import roads as RD
import textures as TX

SRC = os.environ.get("LQM_SRC") or str(Path(__file__).resolve().parent.parent / "LocationQuest" / "game-map" / "public" / "cities" / "seoul" / "tiles")
# Tiles for the gap the survey left along the river (make_gap_tiles.py), in the same layer format.
SRC_EXTRA = str(Path(__file__).resolve().parent / "tiles_extra")
def tile_dir(td):
    p = os.path.join(SRC, td)
    return p if os.path.isdir(p) else os.path.join(SRC_EXTRA, td)
OUT = os.environ.get("LQM_OUT") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "seoul.lqm")
PAGE = 4096
BLK = 65536
YMAX = 1024.0
CHUNK_V = 60000
MARGIN = 160.0

def quant(vals, half):
    R = half + MARGIN
    return np.clip(np.rint((np.asarray(vals, dtype=np.float64) + R) / (2 * R) * 65535.0), 0, 65535).astype(np.uint16)
def qy(v): return np.clip(np.rint(np.asarray(v, dtype=np.float64) / YMAX * 65535.0), 0, 65535).astype(np.uint16)

class Terrain:
    def __init__(self, el):
        self.cols = int(el.get("cols", 89)); self.rows = int(el.get("rows", 89))
        self.ox, self.oz = el.get("origin", [-528, -528]); self.pitch = float(el.get("pitch", 12))
        self.h = np.array(el.get("heights") or [], dtype=np.float64)
    def at(self, x, z):
        fx = np.clip((np.asarray(x) - self.ox) / self.pitch, 0, self.cols - 1.001)
        fz = np.clip((np.asarray(z) - self.oz) / self.pitch, 0, self.rows - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int)
        tx = fx - ix; tz = fz - iz
        h = self.h.reshape(self.rows, self.cols)
        return (h[iz, ix] * (1 - tx) * (1 - tz) + h[iz, ix + 1] * tx * (1 - tz) + h[iz + 1, ix] * (1 - tx) * tz + h[iz + 1, ix + 1] * tx * tz)
    def mesh_at(self, x, z):
        """Height on the triangulated terrain mesh the viewer renders (diagonal (ix+1,iz)-(ix,iz+1)), not bilinear."""
        fx = np.clip((np.asarray(x, dtype=np.float64) - self.ox) / self.pitch, 0, self.cols - 1.001)
        fz = np.clip((np.asarray(z, dtype=np.float64) - self.oz) / self.pitch, 0, self.rows - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int)
        tx = fx - ix; tz = fz - iz
        h = self.h.reshape(self.rows, self.cols)
        ha = h[iz, ix]; hb = h[iz, ix + 1]; hc = h[iz + 1, ix]; hd = h[iz + 1, ix + 1]
        return np.where(tx + tz <= 1.0, ha + (hb - ha) * tx + (hc - ha) * tz, hd + (hc - hd) * (1 - tx) + (hb - hd) * (1 - tz))
    def _normals(self):
        """Smooth per-grid-node normals with the same central differences decodeTerrain() uses."""
        grid = getattr(self, "_nrm", None)
        if grid is None:
            h = np.rint(self.h.reshape(self.rows, self.cols) * 10.0) / 10.0
            l = np.concatenate([h[:, :1], h[:, :-1]], axis=1); r = np.concatenate([h[:, 1:], h[:, -1:]], axis=1)
            u = np.concatenate([h[:1, :], h[:-1, :]], axis=0); d = np.concatenate([h[1:, :], h[-1:, :]], axis=0)
            nx = (l - r) / (2.0 * self.pitch); nz = (u - d) / (2.0 * self.pitch)
            inv = 1.0 / np.sqrt(nx * nx + 1.0 + nz * nz)
            grid = self._nrm = (nx * inv, inv, nz * inv)
        return grid
    def normal_at(self, x, z):
        """Smooth terrain normal at (x, z), interpolated across the rendered mesh triangles."""
        fx = np.clip((np.asarray(x, dtype=np.float64) - self.ox) / self.pitch, 0, self.cols - 1.001)
        fz = np.clip((np.asarray(z, dtype=np.float64) - self.oz) / self.pitch, 0, self.rows - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int)
        tx = fx - ix; tz = fz - iz
        gx, gy, gz = self._normals()
        low = tx + tz <= 1.0
        def at(g):
            a = g[iz, ix]; b = g[iz, ix + 1]; c = g[iz + 1, ix]; d = g[iz + 1, ix + 1]
            return np.where(low, a + (b - a) * tx + (c - a) * tz, d + (c - d) * (1 - tx) + (b - d) * (1 - tz))
        return at(gx), at(gy), at(gz)

def clean_ring(r):
    pts = [(float(p[0]), float(p[1])) for p in r]
    if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-9 and abs(pts[0][1] - pts[-1][1]) < 1e-9: pts = pts[:-1]
    return pts

def triangulate(rings):
    flat = []; ends = []
    for ring in rings:
        flat.extend(ring); ends.append(len(flat))
    if len(flat) < 3: return flat, np.zeros(0, dtype=np.int32)
    v = np.asarray(flat, dtype=np.float64).reshape(-1, 2)
    tris = earcut.triangulate_float64(v, np.asarray(ends, dtype=np.uint32))
    return flat, tris.astype(np.int32)


# Facade coordinates baked into every building vertex (decoded in backend.js):
#   walls  u = bays + WALL_U0, v = storeys + WALL_V0, both in 1/100 steps (unorm16 * 655.35)
#   roofs  u, v = metres + ROOF_OFF in 0.05 m steps (unorm16 * 3276.75); the offset keeps tile-local
#          negative coordinates positive and is a multiple of every roof texture period (8 m / 4 m)
WALL_U0 = 16.0; WALL_V0 = 8.0; ROOF_OFF = 640.0
def quant_wall(v, off):
    return np.clip(np.rint((np.asarray(v, dtype=np.float64) + off) * 100.0), 0, 65535).astype(np.uint16)
def quant_roof(v):
    return np.clip(np.rint((np.asarray(v, dtype=np.float64) + ROOF_OFF) / 0.05), 0, 65535).astype(np.uint16)

# kind word: bits 0-1 kind (0 wall, 1 roof, 2 box), 2-4 window family, 5-6 ground floor,
#            8-15 roof line in storeys when the wall runs on up into a parapet (0: no parapet)
FAM_HOUSE, FAM_APT, FAM_OFFICE, FAM_CURTAIN, FAM_SHED, FAM_HANOK, FAM_BLANK = 0, 1, 2, 3, 4, 5, 6
FAM_GEAR = 7   # what stands on a flat roof; its ground-floor bits say which paint: yellow, blue, steel, grey
GF_SAME, GF_SHOP, GF_PILOTI, GF_HOUSE = 0, 1, 2, 3
BAY_TARGET = {FAM_HOUSE: 3.3, FAM_APT: 2.9, FAM_OFFICE: 3.6, FAM_CURTAIN: 1.8, FAM_SHED: 4.5, FAM_HANOK: 2.4, FAM_BLANK: 3.4}
# mean share of a wall that is glass for each family (the shader uses the same table when windows
# shrink below a pixel, so the far box colour matches the textured mesh)
FAM_COVER = {FAM_HOUSE: 0.22, FAM_APT: 0.45, FAM_OFFICE: 0.44, FAM_CURTAIN: 0.78, FAM_SHED: 0.06, FAM_HANOK: 0.0, FAM_BLANK: 0.0}
GLASS_ALB = np.array([0.055, 0.065, 0.075])
def kind_word(kind, fam=0, gf=0, roofline=0):
    return int(kind) | (int(fam) << 2) | (int(gf) << 5) | (min(255, int(roofline)) << 8)
def tint_of(seed):
    return 0.9 + 0.2 * ((int(seed) * 37) % 101) / 100.0

class FacadeBuilder:
    """Near-building mesh: 16B interleaved vertex (pos unorm16x4 + facade unorm16x4); pos.w is the sky-visibility code.
    facade = (u, v, matId | seed<<6, kind word) with u/v already quantised by the caller."""
    def __init__(self, half=480.0):
        self.half = half; self.chunks = []; self._new()
    def _new(self):
        self.x = []; self.y = []; self.z = []; self.u = []; self.v = []; self.attr = []; self.kind = []; self.ao = []; self.idx = []; self.n = 0
    def add(self, xs, ys, zs, qu, qv, tris, mat_id, seed, kind, ao=0):
        xs = np.asarray(xs); ys = np.asarray(ys); zs = np.asarray(zs)
        tris = np.asarray(tris, dtype=np.int64).reshape(-1, 3)
        if len(xs) == 0 or len(tris) == 0: return
        if self.n + len(xs) > CHUNK_V:
            self.flush(); base = 0
        else: base = self.n
        self.x.append(xs); self.y.append(ys); self.z.append(zs)
        self.u.append(np.asarray(qu, dtype=np.uint16)); self.v.append(np.asarray(qv, dtype=np.uint16))
        self.ao.append(np.broadcast_to(np.asarray(ao, dtype=np.uint16), (len(xs),)).copy())
        m16 = int(mat_id) | ((int(seed) & 1023) << 6)
        self.attr.append(np.full(len(xs), m16, dtype=np.uint16))
        self.kind.append(np.full(len(xs), int(kind), dtype=np.uint16))
        self.idx.append((tris + base).astype(np.uint16).ravel())
        self.n += len(xs)
    def flush(self):
        if not self.x: self._new(); return
        x = np.concatenate(self.x); y = np.concatenate(self.y); z = np.concatenate(self.z)
        u = np.concatenate(self.u); v = np.concatenate(self.v); attr = np.concatenate(self.attr); kind = np.concatenate(self.kind)
        idx = np.concatenate(self.idx); n = len(x)
        pos = np.stack([quant(x, self.half), qy(y), quant(z, self.half), np.concatenate(self.ao)], axis=1).astype("<u2")
        fac = np.stack([u, v, attr, kind], axis=1).astype("<u2")
        data = np.concatenate([pos, fac], axis=1).astype("<u2").tobytes() + idx.astype("<u2").tobytes()
        self.chunks.append((1, 0, n, len(idx), data, 0))
        self._new()
    def finish(self):
        self.flush(); return self.chunks

class ColorBoxBuilder:
    """Far box LOD: same 16B vertex layout; facade = (linear avg wall/roof rgb, kind=2)."""
    def __init__(self, half, scale=0):
        self.half = half; self.scale = scale; self.chunks = []; self._new()
    def _new(self):
        self.x = []; self.y = []; self.z = []; self.rgb = []; self.words = []; self.idx = []; self.n = 0
    def add(self, xs, ys, zs, rgbs, tris, word):
        xs = np.asarray(xs); ys = np.asarray(ys); zs = np.asarray(zs); rgbs = np.asarray(rgbs, dtype=np.float64)
        tris = np.asarray(tris, dtype=np.int64).reshape(-1, 3)
        if len(xs) == 0 or len(tris) == 0: return
        if self.n + len(xs) > CHUNK_V:
            self.flush(); base = 0
        else: base = self.n
        self.x.append(xs); self.y.append(ys); self.z.append(zs); self.rgb.append(rgbs); self.words.append(np.full(len(xs), word, dtype=np.uint16))
        self.idx.append((tris + base).astype(np.uint16).ravel())
        self.n += len(xs)
    def flush(self):
        if not self.x: self._new(); return
        x = np.concatenate(self.x); y = np.concatenate(self.y); z = np.concatenate(self.z); rgb = np.concatenate(self.rgb)
        idx = np.concatenate(self.idx); n = len(x)
        pos = np.stack([quant(x, self.half), qy(y), quant(z, self.half), np.zeros(n, dtype=np.uint16)], axis=1).astype("<u2")
        c16 = np.clip(np.rint(rgb * 65535.0), 0, 65535).astype(np.uint16)
        fac = np.stack([c16[:, 0], c16[:, 1], c16[:, 2], np.concatenate(self.words)], axis=1).astype("<u2")
        data = np.concatenate([pos, fac], axis=1).astype("<u2").tobytes() + idx.astype("<u2").tobytes()
        self.chunks.append((1, 1, n, len(idx), data, self.scale))
        self._new()
    def finish(self):
        self.flush(); return self.chunks

def _frame(outer):
    pts = outer; n = len(pts)
    best = 0.0; bi = 0
    for i in range(n):
        x0, z0 = pts[i]; x1, z1 = pts[(i + 1) % n]
        d = math.hypot(x1 - x0, z1 - z0)
        if d > best: best = d; bi = i
    if best < 1e-6: return None
    x0, z0 = pts[bi]; x1, z1 = pts[(bi + 1) % n]
    tx = (x1 - x0) / best; tz = (z1 - z0) / best
    nx = -tz; nz = tx
    ts = [p[0] * tx + p[1] * tz for p in pts]
    ns = [p[0] * nx + p[1] * nz for p in pts]
    return tx, tz, nx, nz, min(ts), max(ts), min(ns), max(ns)

def resolve_building(it):
    """Style (original buildingStyle), roof layer/geometry and seed for a building."""
    ring = it.get("ring")
    if not ring: return None
    outer = clean_ring(ring)
    if len(outer) < 3: return None
    holes = [clean_ring(h) for h in (it.get("holes") or []) if h and len(h) >= 4]
    rid = str(it.get("id") or "")
    style = TX.building_style(it)
    roof = it.get("roof") or "flat"
    home = TX.low_home(it)
    tone = TX.hash_id("roof" + rid)
    seed = TX.hash_id("seed" + rid) % 1024
    zone = it.get("_zone")
    if zone is None: zone = _zone_single(it)
    floors = int(it.get("floors") or 0)
    if floors <= 0:
        floors = max(1, int(round(float(it.get("heightM") or 6.0) / 3.2)))
    area = abs(ring_area2(outer)) / 2.0
    fam, gf = facade_family(it, style, roof, zone, area)
    wall_layer = TX.WALL_HANOK if roof == "hanok" else TX.wall_finish(it, zone, style, fam, gf, floors, area)
    shape = "flat"; rise = 0.0; fr = None
    if roof == "hanok": shape = "hip"
    elif roof == "pitched": shape = "gable"
    if shape != "flat":
        fr = _frame(outer)
        if holes or fr is None:
            shape = "flat"
        else:
            tx, tz, nx, nz, t0, t1, n0, n1 = fr
            w = t1 - t0; d = n1 - n0
            if w < 1.2 or d < 1.2:
                shape = "flat"
            elif shape == "gable":
                rise = min(2.8, d * 0.235 + 0.12)
            else:
                rise = min(2.6, d * 0.42 + 0.25)
    if shape == "flat":
        if home: roof_mid = 12 + TX.ROOF_FLAT_HOME + (tone % 4)
        else: roof_mid = 12 + TX.ROOF_FLAT_PAL + style
    else:
        if roof == "hanok": ti = 0
        elif home: ti = 5 if (tone % 4) < 2 else 3 + (tone % 2)
        else: ti = TX.hash_id(rid) % 3
        roof_mid = 12 + TX.ROOF_TILE + ti
    return {"outer": outer, "holes": holes, "style": style, "zone": zone, "wall_layer": wall_layer, "roof_mid": roof_mid,
            "seed": seed, "shape": shape, "rise": rise, "frame": fr, "fam": fam, "gf": gf}

TRADING = re.compile('근린|판매|업무|숙박|위락|의료')

# ---- inferred Seoul use zones ----------------------------------------------------------------------
# Approximate the statutory use-zone character (centre/general/neighbourhood commercial, semi-residential,
# residential classes, semi-industrial, distribution, exclusive housing) from the surveyed building stock:
# local floor-area density, coverage, floor count, trading share and tall-building share over a 240 m window.
# Official parcel zoning is not in the source tiles, so this is a density proxy used only to steer materials
# and facade families; it is not presented as an official zoning map.
ZONE_CELL = 80.0
ZONE_GRID = 12

def _zone_density(it):
    ring = it.get("ring") or []
    if len(ring) < 3: return None
    area = abs(ring_area2(ring)) / 2.0
    if area <= 0.0: return None
    role = it.get("role") or ""
    use = it.get("use") or ""
    floors = int(it.get("floors") or 0)
    height = float(it.get("heightM") or 0) or 6.0
    if floors <= 0: floors = max(1, int(round(height / 3.2)))
    trading = bool(it.get("shops")) or bool(TRADING.search(use)) or role in ("retail", "commercial")
    industrial = role == "industrial" or (TX.building_style(it) == 8 and not trading and role not in ("retail", "commercial"))
    residential = role in ("house", "apartments", "residential", "dormitory") or ("주택" in use or "아파트" in use)
    tall = floors >= 10 or height >= 24.0
    pt = it.get("point") or ring[0]
    ix = int(np.clip(math.floor((pt[0] + 480.0) / ZONE_CELL), 0, ZONE_GRID - 1))
    iz = int(np.clip(math.floor((pt[1] + 480.0) / ZONE_CELL), 0, ZONE_GRID - 1))
    return area, floors, trading, industrial, residential, tall, role, ix, iz

def _zone_pick(area, floors, trading, industrial, residential, tall, role, ix, iz, fa, ar, tr, tl, apt, hs):
    land = (min(ZONE_GRID, iz + 2) - max(0, iz - 1)) * (min(ZONE_GRID, ix + 2) - max(0, ix - 1)) * ZONE_CELL * ZONE_CELL
    def local(arr):
        return float(arr[max(0, iz - 1):min(ZONE_GRID, iz + 2), max(0, ix - 1):min(ZONE_GRID, ix + 2)].sum())
    fsum = local(fa); asum = local(ar)
    far = fsum / land
    avgf = fsum / max(asum, 1.0)
    trsh = local(tr) / max(fsum, 1.0)
    tlsh = local(tl) / max(fsum, 1.0)
    aptsh = local(apt) / max(fsum, 1.0)
    hssh = local(hs) / max(fsum, 1.0)
    if industrial:
        return TX.ZONE_SEMI_IND
    if role == "apartments":
        if trsh >= 0.22 and floors < 15: return TX.ZONE_SEMI_RES
        return TX.ZONE_RES3 if (floors >= 8 or far >= 2.2 or aptsh >= 0.30) else TX.ZONE_RES2
    if residential and floors >= 5 and not trading:
        return TX.ZONE_RES3 if (floors >= 10 or far >= 2.5) else TX.ZONE_RES2
    if trading or role in ("retail", "commercial"):
        if floors <= 5 and area >= 900.0 and trsh >= 0.20: return TX.ZONE_DIST_COMM
        if far >= 3.2 and tlsh >= 0.22 and floors >= 10: return TX.ZONE_CENTER_COMM
        if far >= 2.4 and tlsh >= 0.16 and (floors >= 7 or avgf >= 2.8): return TX.ZONE_GENERAL_COMM
        if avgf >= 3.0 and floors >= 5 and far >= 1.8: return TX.ZONE_GENERAL_COMM
        return TX.ZONE_NEAR_COMM if floors <= 6 else TX.ZONE_GENERAL_COMM
    if floors >= 10 or (tall and far >= 2.4):
        return TX.ZONE_CENTER_COMM if (far >= 3.2 and tlsh >= 0.22) else TX.ZONE_GENERAL_COMM
    if floors >= 5:
        if trsh >= 0.12: return TX.ZONE_SEMI_RES
        return TX.ZONE_RES3 if (hssh >= 0.25 or aptsh >= 0.25) else TX.ZONE_GENERAL_COMM
    if residential:
        if far < 0.55 and avgf <= 1.8 and hssh >= 0.45: return TX.ZONE_EXCLUSIVE
        if floors <= 3 and far < 1.1: return TX.ZONE_RES1
        return TX.ZONE_RES2
    return TX.ZONE_RES1 if floors <= 3 else TX.ZONE_RES2

def assign_zones(items):
    """Tag every building item with `_zone` (TX.ZONE_*) from a 3 x 3 cell density window."""
    if not items: return items
    sh = (ZONE_GRID, ZONE_GRID)
    ar = np.zeros(sh); fa = np.zeros(sh); tr = np.zeros(sh); tl = np.zeros(sh); apt = np.zeros(sh); hs = np.zeros(sh)
    rows = []
    for it in items:
        a = _zone_density(it)
        rows.append(a)
        if a is None: continue
        area, floors, trading, industrial, residential, tall, role, ix, iz = a
        f = area * min(floors, 50)
        ar[iz, ix] += area; fa[iz, ix] += f
        if trading: tr[iz, ix] += f
        if tall: tl[iz, ix] += f
        if role == "apartments": apt[iz, ix] += f
        elif residential: hs[iz, ix] += f
    for it, a in zip(items, rows):
        if a is None: continue
        area, floors, trading, industrial, residential, tall, role, ix, iz = a
        it["_zone"] = _zone_pick(area, floors, trading, industrial, residential, tall, role, ix, iz, fa, ar, tr, tl, apt, hs)
    return items

def _zone_single(it):
    """Fallback for a building baked outside its tile (neighbouring AO footprints, standalone tiles)."""
    a = _zone_density(it)
    if a is None: return TX.ZONE_RES2
    area, floors, trading, industrial, residential, tall, role, ix, iz = a
    if industrial: return TX.ZONE_SEMI_IND
    if role == "apartments": return TX.ZONE_RES3 if floors >= 8 else TX.ZONE_RES2
    if trading or role in ("retail", "commercial"):
        if floors <= 5 and area >= 900.0: return TX.ZONE_DIST_COMM
        return TX.ZONE_GENERAL_COMM if floors >= 7 else TX.ZONE_NEAR_COMM
    if floors >= 10: return TX.ZONE_GENERAL_COMM
    if residential and floors <= 3: return TX.ZONE_RES1
    return TX.ZONE_RES2

def facade_family(it, style, roof, zone=None, area=0.0):
    """Window family and ground-floor treatment from the register and inferred use zone."""
    if zone is None: zone = _zone_single(it)
    use = it.get("use") or ""; role = it.get("role") or ""
    floors = int(it.get("floors") or 0); year = int(it.get("year") or 0)
    trading = bool(it.get("shops")) or bool(TRADING.search(use)) or role in ("retail", "commercial")
    commercial_zone = zone in (TX.ZONE_CENTER_COMM, TX.ZONE_GENERAL_COMM, TX.ZONE_SEMI_RES)
    if roof == "hanok": return FAM_HANOK, GF_SAME
    if style == 8: return FAM_SHED, GF_SAME
    if style in (9, 10, 11): return FAM_APT, (GF_SHOP if trading and zone in (TX.ZONE_SEMI_RES, TX.ZONE_CENTER_COMM, TX.ZONE_GENERAL_COMM) else GF_SAME)
    if role == "apartments" and floors >= 5: return FAM_APT, (GF_SHOP if trading and zone in (TX.ZONE_SEMI_RES, TX.ZONE_CENTER_COMM, TX.ZONE_GENERAL_COMM) else GF_SAME)
    if style in (5, 7) and floors >= 3: return FAM_CURTAIN, (GF_SHOP if trading else GF_SAME)
    if commercial_zone and floors >= 8 and role not in ("apartments", "house") and year >= 1995:
        return (FAM_CURTAIN if (zone == TX.ZONE_CENTER_COMM and (year >= 2000 or style in (3, 4))) else FAM_OFFICE), (GF_SHOP if trading else GF_SAME)
    if trading and floors >= 3 and "주택" not in use: return FAM_OFFICE, GF_SHOP
    if "공동주택" in use and floors >= 4 and year >= 1995: return FAM_HOUSE, GF_PILOTI
    if trading: return FAM_HOUSE, GF_SHOP
    if "단독주택" in use or role == "house": return FAM_HOUSE, GF_HOUSE
    return FAM_HOUSE, GF_SAME

def _thin_ring(ring, tol):
    """Closed ring without the corners closer than `tol` metres to the line between their neighbours (Douglas-Peucker
    on the two halves between the corners farthest apart)."""
    P = np.asarray(ring, dtype=np.float64); n = len(P)
    if n <= 4: return P
    a = int(np.argmax(((P - P.mean(0)) ** 2).sum(1))); P = np.roll(P, -a, axis=0)
    b = int(np.argmax(((P - P[0]) ** 2).sum(1))); Q = np.vstack([P, P[:1]])
    keep = {0, b}; todo = [(0, b), (b, n)]
    while todo:
        i, j = todo.pop()
        if j - i < 2: continue
        A, D = Q[i], Q[j] - Q[i]; R = Q[i + 1:j] - A; L2 = float(D @ D) or 1e-12
        t = np.clip(R @ D / L2, 0.0, 1.0); off = np.hypot(*(R - t[:, None] * D).T)
        k = int(np.argmax(off))
        if off[k] > tol: keep.add(i + 1 + k); todo += [(i, i + 1 + k), (i + 1 + k, j)]
    return P[sorted(keep)]

def _turned(ring, positive):
    return ring if (ring_area2(ring) > 0) == positive else ring[::-1]

FAR_TOL = 1.2        # metres a far outline may leave the surveyed one
FAR_YARD = 60.0      # smallest courtyard kept, square metres
def gable(fam, height, span, longest):
    """The end wall of a tall slab of flats: it has no windows."""
    return fam == FAM_APT and height > 22.0 and 5.0 <= span <= 17.0 and longest >= 1.8 * span
FAR_BLANK = 1 << 10   # in the word of a far box's wall: no windows, by day or night

def far_outline(outer, holes, detailed):
    """Rings a building stands on from afar. A plain one: the tightest rectangle round it, in its own direction and
    drawn in to the surveyed area, four corners. `detailed` (the buildings seen across the city): where a rectangle
    misses the shape, the thinned outline with its courtyards (a stadium keeps its curve)."""
    P = np.asarray(outer, dtype=np.float64)
    area = abs(ring_area2(outer)) / 2.0
    yards = [h for h in holes if abs(ring_area2(h)) / 2.0 >= FAR_YARD] if detailed else []
    D = np.roll(P, -1, axis=0) - P; L = np.hypot(D[:, 0], D[:, 1]); D = D[L > 1e-3] / L[L > 1e-3][:, None]
    if not len(D): return None
    s = P @ D.T; t = P @ np.stack([-D[:, 1], D[:, 0]])      # along and across every edge direction
    w = np.ptp(s, axis=0); d = np.ptp(t, axis=0); k = int(np.argmin(w * d)); box = float(w[k] * d[k])
    if box < 0.25: return None
    if detailed and (yards or area < 0.9 * box):
        ring = _thin_ring(P, FAR_TOL)
        if len(ring) >= 3 and abs(ring_area2(ring)) / 2.0 > 0.8 * area:
            return [_turned(ring, True)] + [_turned(h, False) for h in (_thin_ring(y, FAR_TOL) for y in yards) if len(h) >= 3]
    f = min(1.0, max(0.7, math.sqrt(area / box)))
    cs, ct = (s[:, k].min() + s[:, k].max()) / 2, (t[:, k].min() + t[:, k].max()) / 2; a, b = w[k] * f / 2, d[k] * f / 2
    e, g = D[k], np.array([-D[k][1], D[k][0]])
    return [_turned(np.array([(cs + i * a) * e + (ct + j * b) * g for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))]), True)]

def building_boxes(items, terrain, wall_avg, roof_avg):
    """The buildings as seen from afar, leaf-local: (x0,x1,z0,z1,base,top, wall_linear_rgb, roof_linear_rgb, word,
    rings); the extent is the surveyed one, the rings (far_outline) are what is drawn."""
    out = []
    for it in items:
        info = resolve_building(it)
        if not info: continue
        outer = info["outer"]
        pt = it.get("point") or outer[0]
        ground = float(terrain.at(pt[0], pt[1]))
        bY = it.get("baseY")
        baseY = float(bY) if bY is not None else ground
        h = float(it.get("heightM") or 0)
        if not (h > 0): h = 6.0
        h = min(h, 300.0)
        xs = [p[0] for p in outer]; zs = [p[1] for p in outer]
        x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
        if x1 - x0 < 0.5 or z1 - z0 < 0.5: continue
        cov = FAM_COVER[info["fam"]]
        wrgb = (np.asarray(wall_avg[info["wall_layer"]]) * tint_of(info["seed"]) * (1.0 - cov) + GLASS_ALB * cov).tolist()
        rrgb = roof_avg[info["roof_mid"] - 12]
        # Same class and transition seed on all 12 vertices, at every scale.
        area, height = (x1-x0)*(z1-z0), h + 0.3
        if area >= 700 or height >= 24 or (area >= 300 and height >= 15):
            last = 3
        elif area >= 200:
            last = 2
        elif area >= 50 or height >= 12:
            last = 1
        else:
            last = 0
        word = 2 | ((info["seed"] & 63) << 2) | (last << 8)
        rings = far_outline(outer, info["holes"], last == 3)
        if rings: out.append((x0, x1, z0, z1, baseY - 0.3, baseY + h, wrgb, rrgb, word, rings, info["fam"]))
    return out

def box_mesh(boxes, half, scale=0):
    bb = ColorBoxBuilder(half, scale)
    for (_, _, _, _, base, top, wrgb, rrgb, word, rings, fam) in boxes:
        # corners at the foot, at the wall head and on the roof, n each
        flat, roof = triangulate([r.tolist() for r in rings])
        P = np.asarray(flat, dtype=np.float64); n = len(P)
        xs = np.tile(P[:, 0], 3); zs = np.tile(P[:, 1], 3); ys = np.repeat([base, top, top], n)
        rgbs = np.array([wrgb] * (2 * n) + [rrgb] * n, dtype=np.float64)
        i = np.arange(n); j = i + 1; at = 0
        for r in rings: j[at + len(r) - 1] = at; at += len(r)
        span = np.hypot(P[j, 0] - P[i, 0], P[j, 1] - P[i, 1])
        blank = np.array([gable(fam, top - base, s, span.max()) for s in span], dtype=bool)
        for k in np.nonzero(blank)[0]:
            a, b = P[k], P[j[k]]
            bb.add([a[0], b[0], b[0], a[0]], [base, base, top, top], [a[1], b[1], b[1], a[1]], [wrgb] * 4, [(0, 1, 2), (0, 2, 3)], word | FAR_BLANK)
        i, j = i[~blank], j[~blank]
        tris = np.concatenate([np.stack([i, j, j + n], 1), np.stack([i, j + n, i + n], 1), roof.reshape(-1, 3) + 2 * n])
        bb.add(xs, ys, zs, rgbs, tris, word)
    return bb.finish()

def add_roof(fb, info, outer, baseY, storey_h, roof_y, top_y):
    fr = _frame(outer)
    if fr is None: return False
    tx, tz, nx, nz, t0, t1, n0, n1 = fr
    shape = info["shape"]; w = t1 - t0; d = n1 - n0
    nc = (n0 + n1) * 0.5
    rise = info["rise"]
    wall_mat = info["wall_layer"]; roof_mat = info["roof_mid"]; seed = info["seed"]
    def world(t, n): return (t * tx + n * nx, t * tz + n * nz)
    xs = []; ys = []; zs = []; us = []; vs = []; tris = []
    def emit(verts, itris):
        o = len(xs)
        for (t, n, y, uu, vv) in verts:
            x, z = world(t, n)
            xs.append(x); zs.append(z); ys.append(y); us.append(uu); vs.append(vv)
        for tr in itris: tris.append((o + tr[0], o + tr[1], o + tr[2]))
    def roof_out():
        fb.add(xs, ys, zs, quant_roof(us), quant_roof(vs), np.array(tris, dtype=np.int64), roof_mat, seed, kind_word(1))

    if shape == "gable":
        ov = min(0.42, 0.12 * d + 0.18); ot = 0.16
        te0, te1 = t0 - ot, t1 + ot
        nlo, nhi = n0 - ov, n1 + ov
        uL = w + 2 * ot
        vL = math.hypot(nc - nlo, rise)
        emit([(te0, nlo, roof_y, 0.0, 0.0), (te1, nlo, roof_y, uL, 0.0), (te1, nc, top_y, uL, vL), (te0, nc, top_y, 0.0, vL)], [(0, 1, 2), (0, 2, 3)])
        emit([(te1, nhi, roof_y, 0.0, 0.0), (te0, nhi, roof_y, uL, 0.0), (te0, nc, top_y, uL, vL), (te1, nc, top_y, 0.0, vL)], [(0, 1, 2), (0, 2, 3)])
        roof_out()
        # gable end walls: plain wall surface above the eave (no windows)
        bw = BAY_TARGET[FAM_BLANK]
        for t_end in (t0, t1):
            gx = []; gy = []; gz = []; gu = []; gv = []
            for (t, n, y, uu) in ((t_end, n0, roof_y, 0.0), (t_end, n1, roof_y, d), (t_end, nc, top_y, d * 0.5)):
                x, z = world(t, n)
                gx.append(x); gz.append(z); gy.append(y); gu.append(uu / bw); gv.append((y - baseY) / storey_h)
            fb.add(gx, gy, gz, quant_wall(gu, WALL_U0), quant_wall(gv, WALL_V0), np.array([(0, 1, 2)], dtype=np.int64), wall_mat, seed, kind_word(0, FAM_BLANK))
        return True

    # hip roof (hanok giwa)
    ov = min(0.65, 0.16 * d + 0.30)
    inset = min(w * 0.30, d * 0.85)
    te0, te1 = t0 - ov, t1 + ov
    nlo, nhi = n0 - ov, n1 + ov
    r0 = (t0 + inset, nc); r1 = (t1 - inset, nc)
    uL = w + 2 * ov
    nL = d + 2 * ov
    vL = math.hypot(nc - nlo, rise)
    vH = math.hypot(inset, rise)
    emit([(te0, nlo, roof_y, 0.0, 0.0), (te1, nlo, roof_y, uL, 0.0), (r1[0], r1[1], top_y, uL, vL), (r0[0], r0[1], top_y, 0.0, vL)], [(0, 1, 2), (0, 2, 3)])
    emit([(te1, nhi, roof_y, 0.0, 0.0), (te0, nhi, roof_y, uL, 0.0), (r0[0], r0[1], top_y, uL, vL), (r1[0], r1[1], top_y, 0.0, vL)], [(0, 1, 2), (0, 2, 3)])
    emit([(te0, nlo, roof_y, 0.0, 0.0), (te0, nhi, roof_y, nL, 0.0), (r0[0], r0[1], top_y, nL * 0.5, vH)], [(0, 1, 2)])
    emit([(te1, nlo, roof_y, 0.0, 0.0), (te1, nhi, roof_y, nL, 0.0), (r1[0], r1[1], top_y, nL * 0.5, vH)], [(0, 1, 2)])
    roof_out()
    return True

def building_geometry(it, terrain):
    """Shared per-building numbers: info, base, wall top, roof top, storey height."""
    info = resolve_building(it)
    if not info: return None
    outer = info["outer"]
    pt = it.get("point") or outer[0]
    ground = float(terrain.at(pt[0], pt[1]))
    bY = it.get("baseY")
    baseY = float(bY) if bY is not None else ground
    h = float(it.get("heightM") or 0)
    if not (h > 0): h = 6.0
    h = min(h, 300.0)
    h_wall = max(1.0, h - info["rise"])
    floors = it.get("floors") or 0
    if floors > 0 and (2.4 < h_wall / floors < 5.2): count = floors
    else:
        typical = {FAM_OFFICE: 3.8, FAM_CURTAIN: 3.9, FAM_SHED: 4.5, FAM_HANOK: 3.4}.get(info["fam"], 2.9)
        count = max(1, round(h_wall / typical))
    return {"info": info, "ground": ground, "baseY": baseY, "roof_y": baseY + h_wall, "top_y": baseY + h, "storey_h": h_wall / count}

def ring_area2(r):
    a = 0.0
    for i in range(len(r)):
        x0, z0 = r[i]; x1, z1 = r[(i + 1) % len(r)]
        a += x0 * z1 - x1 * z0
    return a

PARTY_STEPS = (0.9, 0.2)   # metres out from a wall to look for a neighbour: near it, and flush against it
def party_walls(geoms):
    """For every outer-ring edge: None if open, else (roof height of the building standing against it, flush).
    An edge counts as shared when at least two of three points 0.9 m outside it fall inside a neighbour; it is
    flush when the same holds 0.2 m out, i.e. the neighbour's wall covers it and it can never be seen."""
    paths = []; tops = []; boxes = []
    for g in geoms:
        if g is None: paths.append(None); tops.append(0.0); boxes.append(None); continue
        r = np.asarray(g["info"]["outer"], dtype=np.float64)
        paths.append(MPath(np.vstack([r, r[:1]]), closed=True)); tops.append(g["roof_y"])
        boxes.append((r[:, 0].min(), r[:, 1].min(), r[:, 0].max(), r[:, 1].max()))
    CELL = 24.0; grid = {}
    for i, bx in enumerate(boxes):
        if bx is None: continue
        for cx in range(int(math.floor(bx[0] / CELL)), int(math.floor(bx[2] / CELL)) + 1):
            for cz in range(int(math.floor(bx[1] / CELL)), int(math.floor(bx[3] / CELL)) + 1):
                grid.setdefault((cx, cz), []).append(i)
    out = []
    for i, g in enumerate(geoms):
        if g is None: out.append(None); continue
        ring = g["info"]["outer"]; n = len(ring)
        sign = 1.0 if ring_area2(ring) > 0 else -1.0
        pts = []
        for k in range(n):
            ax, az = ring[k]; bx2, bz = ring[(k + 1) % n]
            L = math.hypot(bx2 - ax, bz - az)
            if L < 1e-6: L = 1e-6
            # outward normal: for counter-clockwise (positive area) rings it is (dz, -dx)
            for step in PARTY_STEPS:
                ox = (bz - az) / L * sign * step; oz = -(bx2 - ax) / L * sign * step
                for t in (0.2, 0.5, 0.8):
                    pts.append((ax + (bx2 - ax) * t + ox, az + (bz - az) * t + oz))
        pts = np.asarray(pts)
        hits = np.zeros(len(pts), dtype=bool); htop = np.full(len(pts), -1e9)
        bx = boxes[i]; cand = set()
        for cx in range(int(math.floor((bx[0] - 2) / CELL)), int(math.floor((bx[2] + 2) / CELL)) + 1):
            for cz in range(int(math.floor((bx[1] - 2) / CELL)), int(math.floor((bx[3] + 2) / CELL)) + 1):
                cand.update(grid.get((cx, cz), ()))
        cand.discard(i)
        for j in cand:
            bj = boxes[j]
            if bj[0] > bx[2] + 2 or bj[2] < bx[0] - 2 or bj[1] > bx[3] + 2 or bj[3] < bx[1] - 2: continue
            inside = paths[j].contains_points(pts)
            if inside.any():
                hits |= inside; htop = np.where(inside, np.maximum(htop, tops[j]), htop)
        res = []
        for k in range(n):
            h3 = hits[k * 6:k * 6 + 3]; f3 = hits[k * 6 + 3:k * 6 + 6]
            if h3.sum() >= 2:
                top = float(htop[k * 6:k * 6 + 6][np.concatenate([h3, f3])].max())
                res.append((top, bool(f3.sum() >= 2)))
            else:
                res.append(None)
        out.append(res)
    return out

# ---- how much sky each wall and roof sees (baked ambient occlusion) ----
# The tile and AO_EXT round it (the neighbouring tiles' buildings included, so tile edges do not show) are laid onto a
# 1 m height field: terrain, and every footprint at its roof height. From each wall, 0.5 m out, the horizon is found
# in 13 directions across the half space in front of it (16 steps out to ~125 m, the wall's own building left out),
# and the sky it leaves, cosine-weighted, is measured at AO_LEVELS metres above the ground in front of the wall (on a
# slope the wall's base can lie metres under it). That profile is fitted
# as mix(a0, a1, smoothstep(0, Hs, storeys)) and packed into the vertex's spare pos.w as occlusion (1 - visibility):
# bits 0-5 the base's (x63), 6-10 the top's (x31), 11-15 Hs - 1 in storeys. Roofs keep one value (centre, 16
# directions round). 0 is open sky, so walls and roofs baked without it stay as they were.
AO_RES, AO_EXT = 1.0, 600.0
AO_N = int(2 * AO_EXT / AO_RES)
AO_DIRS = np.radians(np.linspace(-78.0, 78.0, 13))
AO_STEPS = 1.38 ** np.arange(16)
AO_LEVELS = np.array([0.5, 2.0, 4.0, 7.0, 11.0, 16.0, 24.0, 35.0, 50.0, 75.0, 110.0])

@lru_cache(maxsize=1)
def ao_neighbours(tx, tz):
    """(footprint ring in this tile's frame, top) of the buildings of the eight tiles round this one."""
    out = []
    for dx in (-1, 0, 1):
        for dz in (-1, 0, 1):
            if dx == 0 and dz == 0: continue
            p = tile_dir(f"{tx + dx}_{tz + dz}")
            if not os.path.isdir(p): continue
            layers = {}
            for f in os.listdir(p):
                k = f.split("-")[0]
                if f.endswith(".json.gz") and k in ("structures", "elevation"):
                    layers[k] = json.load(gzip.open(os.path.join(p, f)))["data"]
            if "structures" not in layers or "elevation" not in layers: continue
            layers = drop_landmark_buildings(filter_sensitive_layers(layers, tx + dx, tz + dz))
            ter = Terrain(layers["elevation"])
            nb_buildings = (layers["structures"] or {}).get("buildings") or []
            assign_zones(nb_buildings)
            for it in nb_buildings:
                g = building_geometry(it, ter)
                if not g: continue
                ring = [(x + dx * 960.0, z + dz * 960.0) for x, z in g["info"]["outer"]]
                if min(x for x,z in ring)>AO_EXT or max(x for x,z in ring)<-AO_EXT or min(z for x,z in ring)>AO_EXT or max(z for x,z in ring)<-AO_EXT: continue
                out.append((ring, g["roof_y"] + 0.5 * (g["top_y"] - g["roof_y"])))
    return out

def ao_field(geoms, terrain, extra):
    from PIL import Image, ImageDraw
    xs = (np.arange(AO_N) + 0.5) * AO_RES - AO_EXT
    X, Z = np.meshgrid(xs, xs)
    H = terrain.at(X, Z).astype(np.float32)
    shapes = [(g["info"]["outer"], g["roof_y"] + 0.5 * (g["top_y"] - g["roof_y"]), i + 1) for i, g in enumerate(geoms) if g]
    shapes += [(ring, top, len(geoms) + 1 + j) for j, (ring, top) in enumerate(extra)]
    tops = np.zeros(len(geoms) + len(extra) + 1, np.float32)
    img = Image.new("I", (AO_N, AO_N), 0); dr = ImageDraw.Draw(img)
    for ring, top, gid in sorted(shapes, key=lambda t: t[1]):
        tops[gid] = top
        dr.polygon([((x + AO_EXT) / AO_RES, (z + AO_EXT) / AO_RES) for x, z in ring], fill=gid)
    I = np.asarray(img, dtype=np.int32)
    return np.where(I > 0, np.maximum(tops[I], H), H), I

def _ao_look(F, x, z):
    ix = np.clip(((x + AO_EXT) / AO_RES).astype(np.int32), 0, AO_N - 1)
    iz = np.clip(((z + AO_EXT) / AO_RES).astype(np.int32), 0, AO_N - 1)
    return F[iz, ix]

def ao_walls(H, I, w, base, storey, height, terrain):
    """w: (building index, mid x, mid z, outward normal x, z) per wall -> occlusion codes."""
    if len(w) == 0: return np.zeros(0, np.uint16)
    own = w[:, 0].astype(np.int32) + 1
    nx = w[:, 3]; nz = w[:, 4]
    # heights count from the ground in front of the wall: on a slope the base can lie metres under it
    gw = np.maximum(base, terrain.at(w[:, 1] + nx * 0.6, w[:, 2] + nz * 0.6))
    c, s = np.cos(AO_DIRS), np.sin(AO_DIRS)
    dx = nx[:, None] * c - nz[:, None] * s; dz = nx[:, None] * s + nz[:, None] * c
    px = (w[:, 1] + nx * 0.5)[:, None, None] + dx[:, :, None] * AO_STEPS
    pz = (w[:, 2] + nz * 0.5)[:, None, None] + dz[:, :, None] * AO_STEPS
    hs = np.where(_ao_look(I, px, pz) == own[:, None, None], -1e4, _ao_look(H, px, pz))
    wt = np.cos(AO_DIRS)
    vis = np.empty((len(w), len(AO_LEVELS)))
    for k, lv in enumerate(AO_LEVELS):
        h = np.arctan(np.maximum(np.max((hs - (gw[:, None, None] + lv)) / AO_STEPS, axis=2), 0.0))
        vis[:, k] = (((np.pi / 4 - h / 2 - np.sin(2 * h) / 4) / (np.pi / 4)) * wt).sum(1) / wt.sum()
    # fit mix(a0, a1, smoothstep(0, Hs, storeys)) over the levels the wall reaches
    lift = (gw - base)[:, None]
    st = (lift + AO_LEVELS[None, :]) / storey[:, None]
    use = (lift + AO_LEVELS[None, :] <= np.maximum(height[:, None], lift + 0.5)).astype(np.float64)
    best = None
    for Hs in range(1, 33):
        t = np.clip(st / Hs, 0, 1); S = t * t * (3 - 2 * t)
        A0 = (1 - S) * use; A1 = S * use; y = vis * use
        a00 = (A0 * A0).sum(1); a01 = (A0 * A1).sum(1); a11 = (A1 * A1).sum(1); b0 = (A0 * y).sum(1); b1 = (A1 * y).sum(1)
        det = a00 * a11 - a01 * a01; ok = np.abs(det) > 1e-6; dd = np.where(ok, det, 1.0)
        mean = y.sum(1) / use.sum(1)
        a0 = np.clip(np.where(ok, (b0 * a11 - b1 * a01) / dd, mean), 0, 1)
        a1 = np.clip(np.where(ok, (b1 * a00 - b0 * a01) / dd, mean), 0, 1)
        err = ((a0[:, None] * (1 - S) + a1[:, None] * S - vis) ** 2 * use).sum(1)
        if best is None: best = [err, a0, a1, np.full(len(w), Hs)]
        else:
            m = err < best[0]
            best = [np.where(m, v, b) for v, b in zip([err, a0, a1, np.full(len(w), Hs)], best)]
    _, a0, a1, hs_ = best
    o0 = np.clip(np.rint((1 - a0) * 63), 0, 63).astype(np.int64); o1 = np.clip(np.rint((1 - a1) * 31), 0, 31).astype(np.int64)
    return (o0 | (o1 << 6) | ((hs_.astype(np.int64) - 1) << 11)).astype(np.uint16)

def ao_roofs(H, x, z, y):
    a = np.linspace(0, 2 * np.pi, 16, endpoint=False)
    px = x[:, None, None] + np.cos(a)[None, :, None] * AO_STEPS; pz = z[:, None, None] + np.sin(a)[None, :, None] * AO_STEPS
    e = np.max((_ao_look(H, px, pz) - (y[:, None, None] + 0.3)) / AO_STEPS, axis=2)
    vis = (np.cos(np.arctan(np.maximum(e, 0.0))) ** 2).mean(1)
    o0 = np.clip(np.rint((1 - vis) * 63), 0, 63).astype(np.int64); o1 = np.clip(np.rint((1 - vis) * 31), 0, 31).astype(np.int64)
    return (o0 | (o1 << 6)).astype(np.uint16)

def _inside(x, z, ring):
    hit = False; n = len(ring)
    for i in range(n):
        ax, az = ring[i]; bx, bz = ring[i - 1]
        if (az > z) != (bz > z) and x < (bx - ax) * (z - az) / (bz - az) + ax: hit = not hit
    return hit

def add_rooftop(fb, info, outer, holes, roof_y, ao):
    """What stands on a flat roof in Seoul: the head of the stairs, a water tank, the outdoor units of the offices
    below. Placed by the building's seed, each wholly inside the outline and clear of the others."""
    fam = info["fam"]; seed = info["seed"]
    if fam not in (FAM_HOUSE, FAM_APT, FAM_OFFICE, FAM_CURTAIN): return
    area = abs(ring_area2(outer)) / 2.0
    fr = _frame(outer)
    if area < 60.0 or fr is None: return
    tx, tz, nx, nz, t0, t1, n0, n1 = fr
    rng = np.random.default_rng([int(seed), int(abs(outer[0][0]) * 10), int(abs(outer[0][1]) * 10)])
    taken = []
    def world(t, n): return t * tx + n * nx, t * tz + n * nz
    def place(a, b, at=None):
        for k in range(6):
            t = at[0] if at and k == 0 else t0 + (t1 - t0) * rng.uniform(0.12, 0.88)
            n = at[1] if at and k == 0 else n0 + (n1 - n0) * rng.uniform(0.15, 0.85)
            h = a / 2 + 0.7; g = b / 2 + 0.7
            if any(abs(t - q[0]) < h + q[2] and abs(n - q[1]) < g + q[3] for q in taken): continue
            probe = [world(t + i * h, n + j * g) for i in (-1, 0, 1) for j in (-1, 0, 1)]
            if all(_inside(x, z, outer) and not any(_inside(x, z, hole) for hole in holes) for x, z in probe):
                taken.append((t, n, a / 2, b / 2)); return t, n
        return None
    def prism(ring, y0, y1, wall_mat, kw, cap_mat, cap_kw):
        k = len(ring); xs = []; ys = []; zs = []; us = []; vs = []; tris = []; run = 0.0
        for i in range(k):
            a = ring[i]; b = ring[(i + 1) % k]; o = len(xs); e = math.hypot(b[0] - a[0], b[1] - a[1]) / 3.4
            xs += [a[0], b[0], b[0], a[0]]; zs += [a[1], b[1], b[1], a[1]]; ys += [y0, y0, y1, y1]
            us += [run, run + e, run + e, run]; vs += [0.0, 0.0, (y1 - y0) / 2.9, (y1 - y0) / 2.9]; run += e
            tris += [(o, o + 1, o + 2), (o, o + 2, o + 3)]
        fb.add(xs, ys, zs, quant_wall(us, WALL_U0), quant_wall(vs, WALL_V0), tris, wall_mat, seed, kw, ao)
        cx = [p[0] for p in ring]; cz = [p[1] for p in ring]
        cu, cv = (quant_roof(cx), quant_roof(cz)) if cap_kw & 3 else (quant_wall([0.5] * k, WALL_U0), quant_wall([0.5] * k, WALL_V0))
        fb.add(cx, [y1] * k, cz, cu, cv, [(0, i, i + 1) for i in range(1, k - 1)], cap_mat, seed, cap_kw, ao)
    def box(t, n, a, b, y0, y1, *rest):
        prism([world(t + i * a / 2, n + j * b / 2) for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1))], y0, y1, *rest)
    wall = (info["wall_layer"], kind_word(0, FAM_BLANK), info["roof_mid"], kind_word(1))
    gear = lambda paint: (info["wall_layer"], kind_word(0, FAM_GEAR, paint), info["wall_layer"], kind_word(0, FAM_GEAR, paint))
    long = t1 - t0
    if fam == FAM_APT and area > 250.0:
        cores = max(1, min(6, int(round(long / 24.0))))
        for i in range(cores):
            at = place(5.0, 5.5, (t0 + long * (i + 0.5) / cores, (n0 + n1) / 2))
            if at: box(*at, 5.0, 5.5, roof_y, roof_y + 4.2, *wall)
        return
    if rng.random() < (0.8 if fam == FAM_HOUSE else 0.95):
        big = area > 260.0; a, b, h = (5.2, 4.2, 3.4) if big else (3.2, 2.8, 2.6)
        at = place(a, b, (t0 + long * rng.choice([0.22, 0.5, 0.78]), n0 + (n1 - n0) * rng.uniform(0.35, 0.65)))
        if at: box(*at, a, b, roof_y, roof_y + h, *wall)
    if fam == FAM_HOUSE and rng.random() < 0.45:
        at = place(1.9, 1.9)
        if at:
            c = world(*at); paint = int(rng.choice([0, 0, 1, 1, 2]))
            prism([(c[0] + 0.85 * math.cos(q * math.pi / 3), c[1] + 0.85 * math.sin(q * math.pi / 3)) for q in range(6)], roof_y, roof_y + 1.75, *gear(paint))
    if fam in (FAM_OFFICE, FAM_CURTAIN):
        for _ in range(min(5, 1 + int(area / 160.0))):
            a = float(rng.uniform(1.6, 3.6)); at = place(a, 1.1)
            if at: box(*at, a, 1.1, roof_y, roof_y + float(rng.uniform(1.1, 1.8)), *gear(int(rng.choice([2, 3]))))

def building_mesh_near(items, terrain, tx=None, tz=None):
    fb = FacadeBuilder(480.0)
    geoms = [building_geometry(it, terrain) for it in items]
    party = party_walls(geoms)
    stats = {"edges": 0, "party": 0}
    # sky visibility of every wall (keyed by building, ring, edge) and roof
    wall_ao, roof_ao = {}, {}
    if tx is not None:
        H, I = ao_field(geoms, terrain, ao_neighbours(tx, tz))
        keys, rows = [], []
        for gi, g in enumerate(geoms):
            if g is None: continue
            for ri, rg in enumerate([g["info"]["outer"]] + g["info"]["holes"]):
                n = len(rg)
                # outward: the right of each edge on a positively wound outer ring; into the courtyard for a hole
                area = sum(rg[k][0] * rg[(k + 1) % n][1] - rg[(k + 1) % n][0] * rg[k][1] for k in range(n))
                sgn = 1.0 if (area > 0) == (ri == 0) else -1.0
                for k in range(n):
                    ax, az = rg[k]; bx2, bz = rg[(k + 1) % n]
                    span = math.hypot(bx2 - ax, bz - az)
                    if span < 0.08: continue
                    keys.append((gi, ri, k)); rows.append((gi, (ax + bx2) / 2, (az + bz) / 2, sgn * (bz - az) / span, -sgn * (bx2 - ax) / span))
        if rows:
            w = np.array(rows); gi = w[:, 0].astype(int)
            codes = ao_walls(H, I, w, np.array([geoms[i]["baseY"] for i in gi]), np.array([geoms[i]["storey_h"] for i in gi]),
                             np.array([geoms[i]["roof_y"] - geoms[i]["baseY"] for i in gi]), terrain)
            wall_ao = dict(zip(keys, codes.tolist()))
        live = [i for i, g in enumerate(geoms) if g]
        if live:
            cx = np.array([np.mean([p[0] for p in geoms[i]["info"]["outer"]]) for i in live])
            cz = np.array([np.mean([p[1] for p in geoms[i]["info"]["outer"]]) for i in live])
            roof_ao = dict(zip(live, ao_roofs(H, cx, cz, np.array([geoms[i]["roof_y"] for i in live])).tolist()))
    for gi, (g, pw) in enumerate(zip(geoms, party)):
        if g is None: continue
        info = g["info"]; outer = info["outer"]; holes = info["holes"]
        wall_mat = info["wall_layer"]; roof_mat = info["roof_mid"]; seed = info["seed"]
        fam = info["fam"]; gf = info["gf"]
        baseY = g["baseY"]; roof_y = g["roof_y"]; top_y = g["top_y"]; storey_h = g["storey_h"]
        bottom = min(baseY - TX.FACADE_SKIRT, g["ground"] - 0.3)
        flat_roof = info["shape"] == "flat"
        parapet = 0.0
        if flat_roof and fam not in (FAM_HANOK, FAM_SHED):
            parapet = 1.0 if roof_y - baseY > 9.0 else 0.6
        def vst(y): return (y - baseY) / storey_h
        roofline = int(round(vst(roof_y))) if parapet > 0 else 0
        wall_top = roof_y + parapet
        vx = []; vy = []; vz = []; qu = []; qv = []; tris = []; kinds = []; va = []
        def quad(ax, az, bx2, bz, y0, y1, u0, u1, v0, v1, kw, ao=0):
            o = len(vx)
            vx.extend([ax, bx2, bx2, ax]); vz.extend([az, bz, bz, az]); vy.extend([y0, y0, y1, y1]); va.extend([ao] * 4)
            qu.extend(quant_wall([u0, u1, u1, u0], WALL_U0)); qv.extend(quant_wall([v0, v0, v1, v1], WALL_V0))
            tris.extend([(o, o + 1, o + 2), (o, o + 2, o + 3)]); kinds.append(kw)
        def flush():
            # one add() per kind word so the packed kind stays per-vertex
            nonlocal vx, vy, vz, qu, qv, tris, kinds, va
            for kw in sorted(set(kinds)):
                sel = [q for q, k in enumerate(kinds) if k == kw]
                ix = []; ex = []; ey = []; ez = []; eu = []; ev = []; ea = []
                for q in sel:
                    o = len(ex)
                    for c in range(4):
                        src = q * 4 + c
                        ex.append(vx[src]); ey.append(vy[src]); ez.append(vz[src]); eu.append(qu[src]); ev.append(qv[src]); ea.append(va[src])
                    ix.extend([(o, o + 1, o + 2), (o, o + 2, o + 3)])
                fb.add(ex, ey, ez, eu, ev, np.array(ix, dtype=np.int64), wall_mat, seed, kw, ea)
            vx = []; vy = []; vz = []; qu = []; qv = []; tris = []; kinds = []; va = []
        rings = [(outer, pw)] + [(h, None) for h in holes]
        longest = max(math.hypot(outer[i][0] - outer[i - 1][0], outer[i][1] - outer[i - 1][1]) for i in range(len(outer)))
        for ri, (rg, rpw) in enumerate(rings):
            n = len(rg)
            for k in range(n):
                ax, az = rg[k]; bx2, bz = rg[(k + 1) % n]
                span = math.hypot(bx2 - ax, bz - az)
                if span < 0.08: continue
                if len(vx) + 12 > CHUNK_V - 16: flush()
                stats["edges"] += 1
                efam = fam if span >= 1.6 else FAM_BLANK
                if gable(fam, roof_y - baseY, span, longest): efam = FAM_BLANK
                nb = max(1, int(round(span / BAY_TARGET[efam])))
                u1 = float(nb) if efam != FAM_BLANK else span / BAY_TARGET[FAM_BLANK]
                split = bottom; flush_wall = False
                epw = rpw[k] if rpw is not None else None
                if epw is not None:
                    stats["party"] += 1
                    split = min(max(epw[0], bottom), roof_y); flush_wall = epw[1]
                # the wall runs on above the roof as a parapet; the shader knows the roof line from the kind word
                # a flush party wall is covered by the neighbour's own wall: drawing both would only z-fight
                ao = wall_ao.get((gi, ri, k), 0)
                if split > bottom + 0.05 and not flush_wall:
                    quad(ax, az, bx2, bz, bottom, split, 0.0, u1, vst(bottom), vst(split), kind_word(0, FAM_BLANK, 0, roofline), ao)
                if wall_top > split + 0.05:
                    quad(ax, az, bx2, bz, split, wall_top, 0.0, u1, vst(split), vst(wall_top), kind_word(0, efam, gf, roofline), ao)
        flush()
        rings_only = [outer] + holes
        if flat_roof or not add_roof(fb, info, outer, baseY, storey_h, roof_y, top_y):
            flat, cap = triangulate(rings_only)
            if len(cap):
                cx = [p[0] for p in flat]; cz = [p[1] for p in flat]; cy = [roof_y] * len(flat)
                ct = [(int(t[0]), int(t[1]), int(t[2])) for t in cap.reshape(-1, 3)]
                fb.add(cx, cy, cz, quant_roof(cx), quant_roof(cz), np.array(ct, dtype=np.int64), roof_mat, seed, kind_word(1), roof_ao.get(gi, 0))
            if flat_roof: add_rooftop(fb, info, outer, holes, roof_y, roof_ao.get(gi, 0))
    PARTY_STATS[0] += stats["edges"]; PARTY_STATS[1] += stats["party"]
    return fb.finish()
PARTY_STATS = [0, 0]
GROUND_STATS = []

# The same surveyed outline can have a different local elevation in each tile.
DECK_HEIGHTS = {}

def tile_decks(data):
    decks = list(data["mobility"].get("bridges", []))
    decks.extend(b for b in data.get("edge", {}).get("bridges", [])
                 if b.get("role") == "official_deck_outline")
    return decks

def approach_edges(decks, terrain=None):
    ends = []
    for deck in decks:
        if deck.get("role") != "official_deck_outline" or deck.get("widthM", 0) < 8:
            continue
        ring = clean_ring(deck["ring"])
        if len(ring) < 3:
            continue
        center, axis, low, high = bridge_axis(ring)
        for a, b in zip(ring, ring[1:] + ring[:1]):
            dx, dz = b[0] - a[0], b[1] - a[1]
            length = math.hypot(dx, dz)
            if length < 1 or abs(dx * axis[0] + dz * axis[1]) >= .6 * length:
                continue
            # The source cuts outlines at the padded tile boundary.
            if any(abs(a[k]) >= 639.99 and a[k] == b[k] for k in (0, 1)):
                continue
            along = ((np.asarray(a) + b) * .5 - center) @ axis
            if min(along - low, high - along) > deck["widthM"]:
                continue
            ends.append((a, b, float(deck_y_at(deck, (a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, terrain))))
    return ends

# Ground overlays (parks, roads, paved areas, streams) are triangulated flat first; draping heights only at the ring
# vertices turned a large park or ridge road into one planar sheet hovering over valleys and sinking under ridges.
# Split the longest edge of any triangle whose plane leaves the rendered terrain by more than GROUND_TOL, keeping the
# mesh conforming through shared midpoints, and refine near bridge ends so the road ramp still follows the deck.
GROUND_TOL = 0.42
GROUND_MIN_EDGE = 2.0
GROUND_LEVELS = 16

def drape_ground(flat, tris, terrain, offset, ends=(), tol=GROUND_TOL):
    pts = [(float(p[0]), float(p[1])) for p in flat]
    faces = [(int(a), int(b), int(c)) for a, b, c in np.asarray(tris, dtype=np.int64).reshape(-1, 3)]
    mids = {}
    boxes = [(min(a[0], b[0]) - 24.0, min(a[1], b[1]) - 24.0, max(a[0], b[0]) + 24.0, max(a[1], b[1]) + 24.0)
             for a, b, _ in ends]
    for _ in range(GROUND_LEVELS):
        if not faces: break
        P = np.asarray(pts, dtype=np.float64); F = np.asarray(faces, dtype=np.int64)
        VH = terrain.mesh_at(P[:, 0], P[:, 1])
        A, B, C = P[F[:, 0]], P[F[:, 1]], P[F[:, 2]]
        hA, hB, hC = VH[F[:, 0]], VH[F[:, 1]], VH[F[:, 2]]
        AB, BC, CA = A - B, B - C, C - A
        L = np.stack([np.hypot(AB[:, 0], AB[:, 1]), np.hypot(BC[:, 0], BC[:, 1]), np.hypot(CA[:, 0], CA[:, 1])], axis=1)
        cen = (A + B + C) / 3.0
        err = np.abs(terrain.mesh_at(cen[:, 0], cen[:, 1]) - (hA + hB + hC) / 3.0)
        for (p, q), (hp, hq) in (((A, B), (hA, hB)), ((B, C), (hB, hC)), ((C, A), (hC, hA))):
            m = (p + q) * 0.5
            err = np.maximum(err, np.abs(terrain.mesh_at(m[:, 0], m[:, 1]) - (hp + hq) * 0.5))
        longest = np.argmax(L, axis=1)
        maxlen = L[np.arange(len(F)), longest]
        split = (err > tol) & (maxlen > GROUND_MIN_EDGE)
        if boxes:
            x0 = np.minimum(np.minimum(A[:, 0], B[:, 0]), C[:, 0]); x1 = np.maximum(np.maximum(A[:, 0], B[:, 0]), C[:, 0])
            z0 = np.minimum(np.minimum(A[:, 1], B[:, 1]), C[:, 1]); z1 = np.maximum(np.maximum(A[:, 1], B[:, 1]), C[:, 1])
            near_end = np.zeros(len(F), dtype=bool)
            for l, t, r, b in boxes:
                near_end |= (x1 >= l) & (x0 <= r) & (z1 >= t) & (z0 <= b)
            split |= near_end & (maxlen > 3.0)
        if not split.any(): break
        marks = set()
        for fi in np.nonzero(split)[0]:
            k = int(longest[fi]); i, j = int(F[fi, k]), int(F[fi, (k + 1) % 3])
            marks.add((i, j) if i < j else (j, i))
        for i, j in sorted(marks):
            if (i, j) in mids: continue
            a, b = pts[i], pts[j]
            mids[(i, j)] = len(pts); pts.append(((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5))
        out = []
        for a, b, c in faces:
            mAB = mids.get((a, b) if a < b else (b, a))
            mBC = mids.get((b, c) if b < c else (c, b))
            mCA = mids.get((c, a) if c < a else (a, c))
            n = (mAB is not None) + (mBC is not None) + (mCA is not None)
            if n == 0: out.append((a, b, c))
            elif n == 3: out += [(a, mAB, mCA), (mAB, b, mBC), (mCA, mBC, c), (mAB, mBC, mCA)]
            elif n == 1:
                if mAB is not None: out += [(a, mAB, c), (mAB, b, c)]
                elif mBC is not None: out += [(b, mBC, a), (mBC, c, a)]
                else: out += [(c, mCA, b), (mCA, a, b)]
            else:
                if mCA is None: out += [(mAB, b, mBC), (a, mAB, mBC), (a, mBC, c)]
                elif mAB is None: out += [(mBC, c, mCA), (b, mBC, mCA), (b, mCA, a)]
                else: out += [(mCA, a, mAB), (c, mCA, mAB), (c, mAB, b)]
        faces = out
    pts = np.asarray(pts, dtype=np.float64)
    ys = terrain.mesh_at(pts[:, 0], pts[:, 1]) + offset
    if ends: ys += approach_rise(pts, ends, terrain, offset)
    return pts, np.asarray(faces, dtype=np.int64), ys

def approach_rise(pts, ends, terrain, offset=0.0):
    """How far a road stands above the ground at `pts`, climbing to the bridge decks whose ends are near."""
    pts = np.asarray(pts, dtype=np.float64)
    rise = np.zeros(len(pts)); nearest = np.full(len(pts), 24.0)
    for a, b, y in ends:
        delta = np.subtract(b, a)
        relative = pts - a
        fraction = np.clip((relative @ delta) / (delta @ delta), 0.0, 1.0)
        dist = np.linalg.norm(relative - fraction[:, None] * delta, axis=1)
        use = dist < nearest
        nearest[use] = dist[use]
        t = np.clip((dist[use] - 2.0) / 22.0, 0.0, 1.0)
        target = y + max(0.0, offset - 0.85)
        ground = terrain.mesh_at(pts[use, 0], pts[use, 1]) + offset
        rise[use] = (target - ground) * (1.0 - t * t * (3.0 - 2.0 * t))
    return rise

def summit_flagstones(tx, tz):
    """The paved square around Namsan's pavilion, as squares (x, z, half side): namsan-summit.js pave()'s 60 cm grid."""
    if (tx, tz) != (-12, 0): return []
    px, pz = -290.939155, 321.415555
    cells = ((i+.5, j+.5) for j in range(-21, 28) for i in range(-19, 48))
    return [(px+x*.6, pz+z*.6, .3) for x, z in cells
            if math.hypot(x*.6,z*.6) < 12.5 or (6 < x*.6 < 24 and -3 < z*.6 < min(16,19-x*.6*.25))]

def ground_plan(d, tx, tz, size):
    """Tile-local material plan. RLE keeps the random-access terrain part small. From close by, roads.py draws it."""
    from PIL import Image, ImageDraw
    side = size * 2 if size > 128 else size
    img = Image.new("L", (side, side))
    draw = ImageDraw.Draw(img)
    def points(ring):
        return [(math.floor((x+480)*side/960), math.floor((z+480)*side/960)) for x,z in ring]
    def paint(items, value):
        for it in items or []:
            r = it.get("ring") or []
            if len(r) < 3: continue
            if size == 128:
                if value == 1 and abs(ring_signed_area(clean_ring(r))) < 3000: continue
                if value == 92 and (it.get("widthM") or 0) < 12: continue
            if not it.get("holes"):
                draw.polygon(points(r), fill=value)
            else:
                mask = Image.new("1", img.size)
                pen = ImageDraw.Draw(mask)
                pen.polygon(points(r), fill=1)
                for h in it["holes"]:
                    if len(h) >= 3: pen.polygon(points(h), fill=0)
                img.paste(value, (0,0,side,side), mask)
    mob, street = d["mobility"], d.get("street") or {}
    paint((d.get("surface") or {}).get("green"), 1)
    paint(mob.get("roads"), 92)
    if size > 128:
        paint(mob.get("bikePaths"), 92)
        paint(street.get("parkingLots"), 113)
        paint(street.get("roadSurfaces"), 142)
        # striped: half paint, half asphalt, and so a middling grey from afar
        paint(street.get("crosswalks"), 168)
        paint(street.get("humps"), 140)
    # also beneath the pavilion, so that missing landmark chunks cannot expose a bright hole in the middle
    for x, z, r in summit_flagstones(tx, tz):
        draw.rectangle(points([(x-r,z-r),(x+r,z+r)]), fill=96)
    for ring in tile_sensitive_rings(tx, tz):
        draw.polygon(points(ring), fill=1)
    # Store 1..4 covered subsamples and their average material in a byte.
    # Zero is reserved for bare terrain. Keep coverage separate from brightness.
    target = (size, size)
    weight = np.asarray(img.point([0]+[4]*255).resize(target, Image.Resampling.BOX), dtype=np.uint16)
    value = np.asarray(img.resize(target, Image.Resampling.BOX), dtype=np.uint16)
    shade = np.minimum(62, (value + weight//2) // np.maximum(1,weight))
    pixels = np.where(weight, (weight-1)*64+shade+1, 0).astype(np.uint8).ravel()
    # Force periodic breaks so even a uniform tile fits 16-bit run lengths.
    starts = np.union1d(np.flatnonzero(pixels[1:] != pixels[:-1])+1, np.arange(0,len(pixels),65535))
    lengths = np.diff(starts, append=len(pixels)).astype("<u2")
    return struct.pack("<II", size, len(starts)) + lengths.tobytes() + pixels[starts].tobytes()


def build_roads(d, terrain, tx, tz):
    ends = approach_edges(tile_decks(d), terrain)
    stones = summit_flagstones(tx, tz)
    part = RD.build(d, tile_sensitive_rings(tx, tz), RD.squares(stones) if stones else None,
                             (lambda pts: np.maximum(0, approach_rise(pts, ends, terrain))) if ends else None)
    return [part]


def build_grounds(d, terrain, tx, tz):
    cm = ColoredMesh()
    decks = tile_decks(d)
    for deck in decks:
        if deck.get("sourceId") in DECK_HEIGHTS:
            deck["deckY"] = DECK_HEIGHTS[deck["sourceId"]]
    ends = approach_edges(decks, terrain)
    bodies = build_water(cm, (d.get("surface") or {}).get("water") or [], terrain)
    # Only the elevated approach needs geometry. Taper it back into the painted road.
    if ends:
        for it in d["mobility"].get("roads") or []:
            if it.get("role") in ("cycleway","footway","steps","path","pedestrian"): continue
            ring = clean_ring(it.get("ring") or [])
            if len(ring) < 3: continue
            xs,zs = zip(*ring)
            nearby = [(a,b,y) for a,b,y in ends
                      if min(xs)-24 <= max(a[0],b[0]) and max(xs)+24 >= min(a[0],b[0])
                      and min(zs)-24 <= max(a[1],b[1]) and max(zs)+24 >= min(a[1],b[1])]
            if nearby:
                cm.poly([ring]+[clean_ring(h) for h in it.get("holes") or [] if len(h)>=3],
                        0.0, terrain, (0.36,0.37,0.38), 3, nearby, tol=.08)
    build_bridges(cm, decks, terrain, bodies)
    if cm.n == 0: return []
    GROUND_STATS.append(cm.n)
    # chunk if > 65535 verts (rare)
    return [pack_colored(cm, 5)]

# ---------------------------------------------------------------- water and bridges
TILE_HALF = 480.0
WATER_COL = (0.42, 0.50, 0.44)        # Han River body colour: green-grey, not pool blue
BANK_COL = (0.55, 0.53, 0.49)         # stone and concrete revetment
CONCRETE = (0.62, 0.61, 0.58); CONCRETE_DK = (0.47, 0.46, 0.44); DECK_COL = (0.30, 0.31, 0.32)
STEEL_GREY = (0.40, 0.42, 0.44); LAMP_GREY = (0.62, 0.63, 0.64); ARCH_RED = (0.62, 0.10, 0.08); LANE_W = (0.84, 0.84, 0.80); LANE_Y = (0.86, 0.66, 0.16)
M_GRASS, M_WATER, M_ASPHALT, M_PAVED, M_PAINT, M_CONCRETE, M_STEEL = 1, 2, 3, 4, 5, 6, 7
M_LAMP, M_BRIDGE = 9, 10                   # bridge lamp head (glows at night), bridge deck (asphalt, lit like the roads)
# Bridge structure, lit at night in the bridge's own colours: girder faces (an LED line along the top edge), piers,
# their caps and the deck's underside (uplights from the waterline), arch ribs (floodlit). Their vertices carry, in the
# word that holds a packed normal elsewhere, the bridge's palette * 256 + the height within the part (0 foot, 255 top).
M_GIRDER, M_PIER, M_ARCH = 11, 12, 13
M_JET = 14
BRIDGE_MATS = (M_BRIDGE, M_GIRDER, M_PIER, M_ARCH, M_JET)
# Night palettes (backend.js BRIDGE_PAL): 0 warm white, 1 cool white, 2 gold, 3 blue, 4 violet, 5 cyan, 6 teal-green,
# 7 amber, 8 rainbow drifting along the deck, 9 red. After how Seoul's Han river bridges are lit, roughly.
BRIDGE_PALETTE = {
    "반포대교": 8, "잠수교": 8, "한강대교": 2, "동작대교": 4, "성수대교": 3, "동호대교": 5, "마포대교": 1,
    "원효대교": 6, "한남대교": 7, "잠실대교": 3, "올림픽대교": 2, "청담대교": 4, "영동대교": 7, "양화대교": 1,
    "서강대교": 9, "가양대교": 4, "성산대교": 0, "천호대교": 6, "광진교": 3, "방화대교": 5, "행주대교": 0,
    "월드컵대교": 1, "암사대교": 5, "강동대교": 7, "구리암사대교": 5,
}

def bridge_palette(name):
    """A bridge's night palette: by name where Seoul lights it so, else warm or cool white by the name."""
    if name in BRIDGE_PALETTE: return BRIDGE_PALETTE[name]
    return zlib.crc32((name or "").encode("utf-8")) & 1

def tag_bridge(cm, i0, pal, lo, hi):
    """Marks the vertices from i0 on as bridge structure of palette `pal`: lo, hi give each its part's foot and top
    (numbers, or functions of x, z)."""
    for i in range(i0, cm.n):
        a = lo(cm.x[i], cm.z[i]) if callable(lo) else lo; b = hi(cm.x[i], cm.z[i]) if callable(hi) else hi
        v = 1.0 if b - a < 1e-3 else min(1.0, max(0.0, (cm.y[i] - a) / (b - a)))
        cm.nw[i] = (pal << 8) | int(round(v * 255))

def clip_square(ring, h=TILE_HALF):
    """Sutherland-Hodgman clip of a ring to the tile square. Returns the ring and, per edge, whether it lies on the cut."""
    pts = list(ring)
    for axis, sign in ((0, 1), (0, -1), (1, 1), (1, -1)):
        if not pts: break
        out = []
        inside = lambda p: p[axis] * sign <= h
        for i in range(len(pts)):
            a, b = pts[i - 1], pts[i]
            ia, ib = inside(a), inside(b)
            if ia != ib:
                t = (h * sign - a[axis]) / (b[axis] - a[axis])
                q = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
                q = tuple(sign * h if k == axis else q[k] for k in (0, 1))
                out.append(q)
            if ib: out.append(b)
        pts = out
    # drop repeats
    res = []
    for p in pts:
        if not res or abs(p[0] - res[-1][0]) > 1e-6 or abs(p[1] - res[-1][1]) > 1e-6: res.append(p)
    if len(res) > 1 and abs(res[0][0] - res[-1][0]) < 1e-6 and abs(res[0][1] - res[-1][1]) < 1e-6: res.pop()
    on_cut = []
    for i in range(len(res)):
        a, b = res[i], res[(i + 1) % len(res)]
        on_cut.append(any(abs(a[k]) >= h - 1e-6 and abs(b[k]) >= h - 1e-6 and abs(a[k] - b[k]) < 1e-6 for k in (0, 1)))
    return res, on_cut

def ring_signed_area(r):
    return 0.5 * sum(r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1] for i in range(len(r)))

class WaterBody:
    def __init__(self, ring, holes, level):
        self.level = level
        self.paths = [MPath(np.asarray(ring + [ring[0]]))] + [MPath(np.asarray(h + [h[0]])) for h in holes]
        xs = [p[0] for p in ring]; zs = [p[1] for p in ring]; self.bb = (min(xs), max(xs), min(zs), max(zs))
    def contains(self, pts):
        pts = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
        inside = self.paths[0].contains_points(pts)
        for h in self.paths[1:]: inside &= ~h.contains_points(pts)
        return inside

def water_at(bodies, pts):
    """Water level under each point, or nan where it is dry."""
    pts = np.asarray(pts, dtype=np.float64).reshape(-1, 2); lv = np.full(len(pts), np.nan)
    for b in bodies:
        hit = b.contains(pts) & np.isnan(lv)
        lv[hit] = b.level
    return lv

WATER_BED = 1.5      # how far under its level the ground under level water is cut
WATER_BANK = 0.0     # the most the first ground nodes beside level water may stand above it

def carve_water_beds(d, terrain):
    """Level water lies at the low ground under it, so most of the surveyed ground under a river stood level with the
    surface or above it (to 14 m on the Han), and came through it or flickered against it. Decide each body's level
    from the ground as surveyed, then cut the ground grid inside level water to WATER_BED under it. Streams that keep
    following a falling bed are left alone. Runs before anything reads the ground of the tile's grid."""
    items = (d.get("surface") or {}).get("water") or []
    if not items or terrain.h.size == 0: return
    H = terrain.h.reshape(terrain.rows, terrain.cols)
    gx, gz = np.meshgrid(terrain.ox + np.arange(terrain.cols) * terrain.pitch, terrain.oz + np.arange(terrain.rows) * terrain.pitch)
    nodes = np.stack([gx.ravel(), gz.ravel()], axis=1)
    plans = []
    for it in items:
        r = it.get("ring")
        if not r: continue
        ring = clean_ring(r)
        if len(ring) < 3: continue
        holes = [clean_ring(h) for h in (it.get("holes") or []) if h and len(h) >= 4]
        body = WaterBody(ring, holes, 0.0)
        x0, x1, z0, z1 = body.bb
        step = max(6.0, min(x1 - x0, z1 - z0) / 12.0)
        sx, sz = np.meshgrid(np.arange(x0, x1 + step, step), np.arange(z0, z1 + step, step))
        g = np.stack([sx.ravel(), sz.ravel()], axis=1); g = g[body.contains(g)]
        samples = np.concatenate([terrain.at(g[:, 0], g[:, 1]) if len(g) else np.zeros(0), terrain.at([p[0] for p in ring], [p[1] for p in ring])])
        lo, hi = float(np.percentile(samples, 8)), float(np.percentile(samples, 60))
        flat = hi - lo < 2.5
        it["_bed"] = (flat, lo + 0.35 if flat else float(np.median(samples)) + 0.35)
        if flat: plans.append((body, it["_bed"][1]))
    for body, level in plans:
        x0, x1, z0, z1 = body.bb
        near = (nodes[:, 0] >= x0 - 1) & (nodes[:, 0] <= x1 + 1) & (nodes[:, 1] >= z0 - 1) & (nodes[:, 1] <= z1 + 1)
        idx = np.nonzero(near)[0]
        if not len(idx): continue
        inside = idx[body.contains(nodes[idx])]
        flat_h = H.reshape(-1)
        flat_h[inside] = np.minimum(flat_h[inside], level - WATER_BED)
        # the first ground nodes on the bank come down to the water's level, or the slope of a grid cell that holds
        # both water and bank rises through the water before the shore
        wet = np.zeros(H.shape, dtype=bool); wet.reshape(-1)[inside] = True
        bank = np.zeros_like(wet)
        bank[1:, :] |= wet[:-1, :]; bank[:-1, :] |= wet[1:, :]; bank[:, 1:] |= wet[:, :-1]; bank[:, :-1] |= wet[:, 1:]
        bank &= ~wet
        H[bank] = np.minimum(H[bank], level + WATER_BANK)
    terrain.h = H.reshape(-1)

def build_water(cm, items, terrain):
    """Water lies level, at the low ground under it: a river does not drape over the bed like a cloth. A stream whose
    bed falls more than a couple of metres along its course keeps following the ground. Every shore gets a strip of
    stone revetment, so the water meets the bank at an edge instead of a colour change."""
    bodies = []
    for it in items:
        r = it.get("ring")
        if not r: continue
        ring = clean_ring(r)
        if len(ring) < 3: continue
        holes = [clean_ring(h) for h in (it.get("holes") or []) if h and len(h) >= 4]
        body = WaterBody(ring, holes, 0.0)
        x0, x1, z0, z1 = body.bb
        step = max(6.0, min(x1 - x0, z1 - z0) / 12.0)
        gx, gz = np.meshgrid(np.arange(x0, x1 + step, step), np.arange(z0, z1 + step, step))
        g = np.stack([gx.ravel(), gz.ravel()], axis=1); g = g[body.contains(g)]
        samples = np.concatenate([terrain.at(g[:, 0], g[:, 1]) if len(g) else np.zeros(0), terrain.at([p[0] for p in ring], [p[1] for p in ring])])
        lo, hi = float(np.percentile(samples, 8)), float(np.percentile(samples, 60))
        level_flat = hi - lo < 2.5
        body.level = lo + 0.35 if level_flat else float(np.median(samples)) + 0.35
        if "_bed" in it: level_flat, body.level = it["_bed"]     # decided before the bed was cut (carve_water_beds)
        bodies.append(body)
        cr, cut = clip_square(ring)
        if len(cr) < 3: continue
        chs = [c for c in (clip_square(h)[0] for h in holes) if len(c) >= 3]
        if level_flat:
            cm.flat([cr] + chs, body.level, WATER_COL, M_WATER)
        else:
            cm.poly([cr] + chs, 0.72, terrain, WATER_COL, M_WATER)
        # revetment: a 2.6 m strip rising from the waterline onto the bank, outward from every shore edge
        for rr, cc in [(cr, cut)] + [(c, [False] * len(c)) for c in chs]:
            outward = 1.0 if ring_signed_area(rr) > 0 else -1.0
            if rr is not cr: outward = -outward
            m = len(rr)
            for k in range(m):
                if cc[k]: continue
                (ax, az), (bx, bz) = rr[k], rr[(k + 1) % m]
                L = math.hypot(bx - ax, bz - az)
                if L < 0.3: continue
                nx, nz = (bz - az) / L * outward * 2.6, -(bx - ax) / L * outward * 2.6
                wa = body.level if level_flat else float(terrain.at(ax, az)) + 0.35
                wb = body.level if level_flat else float(terrain.at(bx, bz)) + 0.35
                ta = max(float(terrain.at(ax + nx, az + nz)) + 0.5, wa + 0.6); tb = max(float(terrain.at(bx + nx, bz + nz)) + 0.5, wb + 0.6)
                cm.quad3((ax, wa - 0.6, az), (bx, wb - 0.6, bz), (bx + nx, tb, bz + nz), (ax + nx, ta, az + nz), BANK_COL, M_CONCRETE)
    return bodies

def bridge_axis(ring):
    pts = np.asarray(ring, dtype=np.float64); c = pts.mean(axis=0)
    w, v = np.linalg.eigh(np.cov((pts - c).T))
    ax = v[:, int(np.argmax(w))]
    t = (pts - c) @ ax
    return c, ax, float(t.min()), float(t.max())

def cross_sections(ring, c, ax, s):
    """The spans of deck across the axis at distance s along it: [(t0, t1), ...] measured along the normal."""
    nx, nz = -ax[1], ax[0]; px, pz = c[0] + ax[0] * s, c[1] + ax[1] * s
    hits = []
    m = len(ring)
    for k in range(m):
        (ax0, az0), (bx0, bz0) = ring[k], ring[(k + 1) % m]
        # solve p + t*n = a + u*(b-a)
        dx, dz = bx0 - ax0, bz0 - az0
        den = nx * dz - nz * dx
        if abs(den) < 1e-9: continue
        ex, ez = ax0 - px, az0 - pz
        t = (ex * dz - ez * dx) / den; u = (ex * nz - ez * nx) / den
        if 0.0 <= u < 1.0: hits.append(t)
    hits.sort()
    return [(hits[i], hits[i + 1]) for i in range(0, len(hits) - 1, 2)]

ARCHES = {"양화대교": dict(span=112.0, rise=20.0, col=(.84,.86,.82), twin=True), "서강대교": dict(span=150.0, rise=27.0, col=ARCH_RED)}
ARCH_SITES = {}     # name -> (centre x, z, axis) in world metres, found once over the whole river
CUR_ORIGIN = [0.0, 0.0]

# Deck profiles. The records give one deck height per tile piece, taken where the bridge crosses the river; held level
# to the edge of the outline the deck stood metres above the bank, and the slip roads that are part of the outline
# ended in the air over the streets they lead to. A carriageway of the record that leaves the outline on dry land lands
# there: from the landing, at the level of the street it meets, a ramp climbs back along that carriageway at DECK_GRADE
# until it reaches the deck's height. The deck under a ramp's carriageway follows the ramp; beside it (the main line
# next to a slip road) it keeps its height, blending over DECK_BLEND metres. Ramps are found once over all tiles, per
# bridge (the outlines of one bridge share its name), and travel with DECK_HEIGHTS under "profile:" keys so every tile
# agrees on them.
DECK_GRADE = 0.06
DECK_MAX_GRADE = 0.12   # where the carriageway is too short to climb at DECK_GRADE
DECK_LANDING = 0.12      # the deck's height above the ground where it lands: the level of the streets leading on
DECK_BLEND = 4.0
_DECK_RAMPS = {}

def deck_group(it):
    return it.get("name") or it.get("sourceId") or ""

def _ramp_arrays(name, prof):
    got = _DECK_RAMPS.get(name)
    if got is None:
        got = []
        for pts, ys, half in prof[1]:
            P = np.asarray(pts, dtype=np.float64); Y = np.asarray(ys, dtype=np.float64)
            if len(P) >= 2: got.append((P[:-1], P[1:] - P[:-1], Y[:-1], Y[1:] - Y[:-1], float(half)))
        _DECK_RAMPS[name] = got
    return got

# The Hannam survey includes riverside roads passing UNDER both ends.
# Use the longitudinal station for the entire deck, including the separate
# carriageway outlines. A transverse road must never lower one strip of it.
HANNAM_AXIS = (0.60, 0.80)

def hannam_through(path):
    if len(path)<2: return False
    dx,dz = path[-1][0]-path[0][0], path[-1][1]-path[0][1]
    return abs(dx*HANNAM_AXIS[0]+dz*HANNAM_AXIS[1]) > .8*math.hypot(dx,dz)

def hannam_grade(prof, x, z):
    top, ramps = prof
    h = top
    for path, heights, _ in ramps:
        if not hannam_through(path): continue
        start,end = path[0],path[-1]
        ux,uz = HANNAM_AXIS
        run = (end[0]-start[0])*ux+(end[1]-start[1])*uz
        distance = ((x-start[0])*ux+(z-start[1])*uz)*(1 if run>0 else -1)
        # Ease the crest into the level main span with a bounded gradient.
        length = max(abs(run), (top-heights[0])*1.5/DECK_MAX_GRADE)
        t = max(0.,min(1.,distance/length))
        h = min(h,heights[0]+(top-heights[0])*t*t*(3-2*t))
    return h

def deck_y_at(it, x, z, terrain=None):
    """Height of the deck of record `it` at tile-local (x, z): its recorded height, or the height of a ramp whose
    carriageway it lies on; never in the ground under it."""
    top = float(it.get("deckY") or 0.0)
    name = deck_group(it); prof = DECK_HEIGHTS.get("profile:" + name)
    if not prof:
        return top
    top = float(prof[0])
    X, Z = float(x) + CUR_ORIGIN[0], float(z) + CUR_ORIGIN[1]
    if name == "한남대교": return hannam_grade(prof,X,Z)
    h = top
    for A, D, Y0, DY, half in _ramp_arrays(name, prof):
        L2 = (D * D).sum(axis=1); L2[L2 == 0] = 1e-12
        t = np.clip(((X - A[:, 0]) * D[:, 0] + (Z - A[:, 1]) * D[:, 1]) / L2, 0.0, 1.0)
        dist = np.hypot(A[:, 0] + D[:, 0] * t - X, A[:, 1] + D[:, 1] * t - Z)
        k = int(np.argmin(dist)); d = float(dist[k])
        if d > half + DECK_BLEND: continue
        y = float(Y0[k] + DY[k] * t[k])
        w = 1.0 if d <= half else 1.0 - (d - half) / DECK_BLEND
        h = min(h, top + (y - top) * w * w * (3.0 - 2.0 * w))
    if terrain is not None:
        h = max(h, min(top, float(terrain.at(x, z)) + DECK_LANDING))
    return h

def deck_profiles(groups, waters, grounds):
    """groups: name -> (world rings, recorded heights, world carriageway paths with widths and tile cuts); grounds:
    (tx, tz) -> Terrain. Fills DECK_HEIGHTS["profile:..."] with the bridge's height and its ramps."""
    def ground(x, z):
        tx, tz = int(math.floor(x / 960.0)), int(math.floor(z / 960.0)); t = grounds.get((tx, tz))
        return float("nan") if t is None else float(t.at(x - (tx * 960 + 480), z - (tz * 960 + 480)))
    def project(path, p):
        """(distance, index of segment, fraction) of the point of `path` nearest to p."""
        best = (1e18, 0, 0.0)
        for i in range(len(path) - 1):
            a, b = path[i], path[i + 1]; dx, dz = b[0] - a[0], b[1] - a[1]; L2 = dx * dx + dz * dz or 1e-12
            t = min(1.0, max(0.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / L2))
            d = math.hypot(a[0] + dx * t - p[0], a[1] + dz * t - p[1])
            if d < best[0]: best = (d, i, t)
        return best
    count = 0; why = {"cut": 0, "junction": 0, "water": 0, "level": 0, "short": 0}
    for name, (rings, ys, paths) in groups.items():
        top = max(ys); outline = [MPath(np.asarray(r + [r[0]])) for r in rings]
        if name == "한남대교": paths = [row for row in paths if hannam_through(row[0])]
        ramps = []; seen = []
        for path, w, cut in paths:
            for rev in (False, True):
                pts = path[::-1] if rev else path                    # pts[-1] is the end looked at
                end, prev = pts[-1], pts[-2]
                if cut(end): why["cut"] += 1; continue                 # the record stops at its tile's padded edge
                d = math.hypot(end[0] - prev[0], end[1] - prev[1])
                if d < 1e-6: continue
                ux, uz = (end[0] - prev[0]) / d, (end[1] - prev[1]) / d
                # where the carriageway, carried on straight, leaves the outline; still inside after 40 m it meets
                # another carriageway of the deck, a junction rather than an end
                exit_ = next(((end[0] + ux * t, end[1] + uz * t) for t in np.arange(2.0, 42.0, 2.0)
                              if not any(pp.contains_point((end[0] + ux * t, end[1] + uz * t)) for pp in outline)), None)
                if exit_ is None: why["junction"] += 1; continue
                if waters and not np.isnan(water_at(waters, [exit_])[0]): why["water"] += 1; continue
                g = ground(*exit_)
                if math.isnan(g) or top - (g + DECK_LANDING) < 0.3: why["level"] += 1; continue
                if any(math.hypot(exit_[0] - q[0], exit_[1] - q[1]) < 3.0 for q in seen): continue
                seen.append(exit_)
                # walk back from the landing along the carriageway until the ramp has climbed to the deck. The records
                # break a carriageway into pieces at junctions and at the tile cuts: where one piece stops, the walk
                # goes on along the piece that carries on ahead in the same direction within 30 m
                y = g + DECK_LANDING; need = (top - y) / DECK_GRADE
                line = [tuple(exit_), tuple(end)]; run = math.hypot(exit_[0] - end[0], exit_[1] - end[1])
                cur = pts[::-1]; i = 0; hops = 0; used = {id(path)}; wet = False
                while run < need:
                    if i + 1 >= len(cur):
                        here = cur[-1]; hx, hz = here[0] - cur[-2][0], here[1] - cur[-2][1]; hl = math.hypot(hx, hz) or 1.0
                        hx, hz = hx / hl, hz / hl; best = None
                        for p2, w2, c2 in paths:
                            if id(p2) in used: continue
                            dd, k, t = project(p2, here)
                            if dd > 30.0: continue
                            a2, b2 = p2[k], p2[k + 1]; sx, sz = b2[0] - a2[0], b2[1] - a2[1]; sl = math.hypot(sx, sz) or 1.0
                            al = (sx * hx + sz * hz) / sl
                            if abs(al) < 0.8: continue
                            q = (a2[0] + sx * t, a2[1] + sz * t)
                            if (q[0] - here[0]) * hx + (q[1] - here[1]) * hz < -2.0: continue   # behind
                            if best is None or dd < best[0]:
                                nxt = p2[k + 1:] if al > 0 else p2[:k + 1][::-1]
                                best = (dd, p2, [q] + list(nxt))
                        if best is None or hops >= 12: break
                        used.add(id(best[1])); cur = [here] + best[2]; i = 0; hops += 1
                        continue
                    a, b = cur[i], cur[i + 1]; L = math.hypot(b[0] - a[0], b[1] - a[1])
                    if waters and not np.isnan(water_at(waters, [b])[0]):
                        # the river: a ramp does not dip over the water, it has to climb on the land
                        wet = True; break
                    if run + L >= need:
                        f = (need - run) / max(L, 1e-9); line.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)); run = need; break
                    line.append(tuple(b)); run += L; i += 1
                grade = DECK_GRADE if run >= need - 1e-6 else (top - y) / max(run, 1.0)
                if grade > DECK_MAX_GRADE and wet: why["short"] += 1; continue   # the record stops at the bank
                grade = min(grade, DECK_MAX_GRADE)
                hs = [y]; acc = 0.0
                for q in range(1, len(line)):
                    acc += math.hypot(line[q][0] - line[q - 1][0], line[q][1] - line[q - 1][1]); hs.append(min(top, y + grade * acc))
                ramps.append(([[float(a), float(b)] for a, b in line], [float(v) for v in hs], max(1.5, w / 2.0 + (9.0 if name == "반포대교" and w > 19 else 2.0))))   # Banpo flares where it lands
        if ramps:
            DECK_HEIGHTS["profile:" + name] = [float(top), ramps]
            count += len(ramps)
    print("deck profiles", sum(1 for k in DECK_HEIGHTS if k.startswith("profile:")), "bridges,", count, "ramps; other carriageway ends:", why)

def find_arch_sites(dirs):
    """An arch spans the middle of the widest stretch of water its bridge crosses. Each tile only holds a piece of
    the bridge and of the river, so the spot is found once from all of them, and every tile then agrees on it."""
    pieces = {n: [] for n in ARCHES}; waters = []; groups = {}; grounds = {}
    for td in dirs:
        tx, tz = [int(x) for x in td.split("_")]; ox, oz = tx * 960 + 480, tz * 960 + 480
        p = tile_dir(td); layers = {}
        for f in os.listdir(p):
            k = f.split("-")[0]
            if k in ("mobility", "surface", "edge", "elevation") and f.endswith(".json.gz"): layers[k] = json.load(gzip.open(os.path.join(p, f)))["data"]
        if layers.get("elevation"): grounds[(tx, tz)] = Terrain(layers["elevation"])
        for b in tile_decks(layers):
            if b.get("role") == "official_deck_outline" and b.get("ring") and b.get("deckY") is not None:
                g = groups.setdefault(deck_group(b), ([], [], []))
                g[0].append([(x + ox, z + oz) for x, z in clean_ring(b["ring"])]); g[1].append(float(b["deckY"]))
                cut = lambda p, ox=ox, oz=oz: max(abs(p[0] - ox), abs(p[1] - oz)) > 630.0
                for mid in b.get("middles") or []:
                    if len(mid.get("path") or []) >= 2: g[2].append(([(x + ox, z + oz) for x, z in mid["path"]], float(mid.get("widthM") or 0.0), cut))
            if b.get("sourceId") and b.get("role") == "official_deck_outline":
                key = b["sourceId"]
                DECK_HEIGHTS[key] = max(DECK_HEIGHTS.get(key, b["deckY"]), b["deckY"])
            if b.get("name") in pieces and b.get("ring"): pieces[b["name"]].append([(x + ox, z + oz) for x, z in clean_ring(b["ring"])])
        for w in (layers.get("surface") or {}).get("water") or []:
            if w.get("ring"):
                waters.append(WaterBody([(x + ox, z + oz) for x, z in clean_ring(w["ring"])], [[(x + ox, z + oz) for x, z in clean_ring(h)] for h in (w.get("holes") or []) if h and len(h) >= 4], 0.0))
    deck_profiles(groups, waters, grounds)
    for name, rings in pieces.items():
        if not rings: continue
        c, ax, smin, smax = bridge_axis([p for r in rings for p in r])
        ss = np.arange(smin, smax, 1.0)
        pts = np.stack([c[0] + ax[0] * ss, c[1] + ax[1] * ss], axis=1)
        wet = ~np.isnan(water_at(waters, pts))
        best = (0, 0); i = 0
        while i < len(ss):
            if wet[i]:
                j = i
                while j < len(ss) and wet[j]: j += 1
                if j - i > best[1] - best[0]: best = (i, j)
                i = j
            else: i += 1
        if best[1] - best[0] < ARCHES[name]["span"]: continue
        sc = (ss[best[0]] + ss[best[1] - 1]) / 2
        ARCH_SITES[name] = (float(c[0] + ax[0] * sc), float(c[1] + ax[1] * sc), ax)
        print("arch", name, "at", round(ARCH_SITES[name][0]), round(ARCH_SITES[name][1]), "water run", best[1] - best[0], "m")

def yanghwa_section(t):
    """Seonyu transition in world metres, from the arch exit to the south tile seam."""
    # Hermite interpolation matches both measured kerbs and approach headings.
    k=t*t*(3-2*t)
    def curb(x0,x1,m0,m1):
        return x0+(x1-x0)*k+140*t*(1-t)*((1-t)*m0-t*m1)
    west=curb(-18798.5001,-18895.3565,-.978,-.644)
    east=curb(-18745.795,-18853.0562,-.966,-.627)
    # Widen the shoulders independently of the through lanes for the bus bays.
    bay=math.sin(math.pi*t)**4
    return west-8*bay,east+6*bay,(west+east)*.5,1780+140*t


def yanghwa_outline(ring):
    # Retain the northern survey up to the tangent point. Replace both skew ends
    # with one continuous strip, so no end barrier is drawn across the roadway.
    west=[]; east=[]
    for i in range(41):
        l,r,_,z=yanghwa_section(i/40)
        west.append((l+18720,z-1440))
        east.append((r+18720,z-1440))
    out=[]
    for a,b in zip(ring,ring[1:]+ring[:1]):
        if a[1]<340: out.append(a)
        if a[1]<340<=b[1]:
            out.extend(east+west[::-1] if a[0]>-140 else west+east[::-1])
    return out


def build_bridges(cm, items, terrain, bodies):
    """Bridge decks stand at their recorded deck height on piers, with a girder, crash barriers, a hand rail and
    lamps, rather than lying painted on the river. Several records describe one bridge (the outline of each
    carriageway and of both together): only the largest of overlapping outlines is built."""
    decks = []
    for it in items:
        r = it.get("ring"); y = it.get("deckY")
        if not r or y is None: continue
        ring = clean_ring(r)
        if tuple(CUR_ORIGIN)==(-18720,1440):
            if it.get("sourceId") in ("bridges/180","bridges/183"): continue
            if it.get("sourceId")=="bridges/543": ring=yanghwa_outline(ring)
        if len(ring) < 3: continue
        area = abs(ring_signed_area(ring))
        if area < 4.0: continue
        xs = [p[0] for p in ring]; zs = [p[1] for p in ring]
        decks.append(dict(it=it, ring=ring, y=float(y), area=area, bb=(min(xs), max(xs), min(zs), max(zs)), path=MPath(np.asarray(ring + [ring[0]]))))
    decks.sort(key=lambda d: (-d["area"], d["it"].get("name") not in BRIDGE_PALETTE))
    kept = []
    for d in decks:
        dup = False
        for k in kept:
            if k["ring"] == d["ring"]: dup = True; break      # Banpo bridge is recorded twice, once without its name
            if abs(k["y"] - d["y"]) > 1.5: continue
            b = d["bb"]; kb = k["bb"]
            if b[1] < kb[0] or b[0] > kb[1] or b[3] < kb[2] or b[2] > kb[3]: continue
            inside = k["path"].contains_points(np.asarray(d["ring"])).mean()
            if inside > 0.7: dup = True; break
        if not dup: kept.append(d)
    built_arch = set()
    for d in kept:
        it = d["it"]; ring = d["ring"]
        Y = lambda x, z, it=it: float(deck_y_at(it, x, z, terrain))
        width = float(it.get("widthM") or 8.0)
        road = width >= (8.0 if it.get("source") == "bridges" else 6.0) or it.get("role") == "trunk"
        c, ax, smin, smax = bridge_axis(ring)
        length = smax - smin
        big = road and length > 250.0
        thick = 2.6 if big else (1.6 if road and length > 60.0 else 0.8)
        pal = bridge_palette(it.get("name") or "") if road else 0
        cr, cut = clip_square(ring)
        if len(cr) >= 3:
            # deck and soffit in slabs across the axis, so each vertex can take the profile's height
            for slab in deck_slabs(cr, c, ax, smin, smax):
                cm.surface([slab], Y, DECK_COL if road else (0.50, 0.49, 0.46), M_BRIDGE if road else M_PAVED)
                i0 = cm.n
                cm.surface([slab], lambda x, z: Y(x, z) - thick, CONCRETE_DK, M_PIER)
                tag_bridge(cm, i0, pal, 0.0, 0.0)
            m = len(cr)
            for k in range(m):
                if cut[k]: continue
                (xa, za), (xb, zb) = cr[k], cr[(k + 1) % m]
                L = math.hypot(xb - xa, zb - za)
                if L < 0.05: continue
                along = abs(((xb - xa) * ax[0] + (zb - za) * ax[1]) / L)
                side = not (along < 0.6 and L < width * 1.5)      # barrier and rail only along the sides, not across the ends
                # Hangang bridge's outline takes in both carriageways: its ends are wider than that, and jogged
                if it.get("name") == "한강대교" and (along < 0.6 or L < 4.0): side = False
                n = max(1, int(math.ceil(L / 8.0)))
                for q in range(n):
                    x0, z0 = xa + (xb - xa) * q / n, za + (zb - za) * q / n
                    x1, z1 = xa + (xb - xa) * (q + 1) / n, za + (zb - za) * (q + 1) / n
                    y0, y1 = Y(x0, z0), Y(x1, z1)
                    # girder face
                    i0 = cm.n
                    cm.quad3((x0, y0 - thick, z0), (x1, y1 - thick, z1), (x1, y1, z1), (x0, y0, z0), CONCRETE if big else CONCRETE_DK, M_GIRDER)
                    tag_bridge(cm, i0, pal, lambda x, z: Y(x, z) - thick, Y)
                    if not side: continue
                    if road:
                        cm.quad3((x0, y0, z0), (x1, y1, z1), (x1, y1 + 0.95, z1), (x0, y0 + 0.95, z0), CONCRETE, M_CONCRETE)
                        cm.beam((x0, y0 + 1.25, z0), (x1, y1 + 1.25, z1), 0.05, STEEL_GREY, 4, M_STEEL)
                    else:
                        cm.beam((x0, y0 + 1.1, z0), (x1, y1 + 1.1, z1), 0.04, STEEL_GREY, 4, M_STEEL)
                if road and side and big and L > 25.0:
                    nl = int(L // 24.0)     # one pole pair per street-glow cell
                    # inward: towards the deck's middle
                    inx, inz = -(zb - za) / L, (xb - xa) / L
                    if not d["path"].contains_point(((xa + xb) / 2 + inx * 2.0, (za + zb) / 2 + inz * 2.0)): inx, inz = -inx, -inz
                    for j in range(nl):
                        t = (j + 0.5) / nl; lx, lz = xa + (xb - xa) * t - inx * 0.3, za + (zb - za) * t - inz * 0.3
                        y = Y(lx, lz)
                        cm.beam((lx, y + 0.9, lz), (lx, y + 10.0, lz), 0.12, LAMP_GREY, 4, M_STEEL)
                        cm.beam((lx, y + 10.0, lz), (lx + inx * 2.2, y + 10.4, lz + inz * 2.2), 0.07, LAMP_GREY, 4, M_STEEL)
                        cm.box(lx + inx * 2.6, lz + inz * 2.6, inx, inz, 0.9, 0.35, y + 10.15, y + 10.45, LAMP_GREY, M_LAMP)
        # lane markings, by the original's rule (roads.js markStretch): yellow double line in the middle, dashed white
        # lanes, solid white edges. The records repeat a carriageway under each overlapping outline: a middle that runs
        # along one already painted is skipped.
        if road:
            lines = it.get("middles") or []
            if it.get("name") == "한남대교":
                lines = [m for m in lines if hannam_through(m.get("path") or [])]
            paint_middles(cm, lines, lambda x, z: Y(x, z) + 0.04)
        # piers: rows across the deck at even spacing along it, wherever the deck stands clear of the ground
        name = it.get("name")
        if name in BRIDGE_PALETTE and length > 80 and width >= 8 and len(cr)>=3:
            river_structure(cm, name, ring, c, ax, Y, thick, bodies, pal)
        arch = ARCHES.get(it.get("name") or "")
        arch_c = None
        site = ARCH_SITES.get(it.get("name") or "")
        if arch and site:
            # the global spot, in this tile's coordinates, measured along this piece's own axis
            lx, lz = site[0] - CUR_ORIGIN[0], site[1] - CUR_ORIGIN[1]
            arch_c = float((lx - c[0]) * ax[0] + (lz - c[1]) * ax[1])
        spacing = 48.0 if big else (30.0 if length > 60.0 else 18.0)
        nsp = max(1, int(round(length / spacing)))
        for kk in range(1, nsp):
            s = smin + length * kk / nsp
            if arch_c is not None and abs(s - arch_c) < arch["span"] / 2 + 4: continue
            for (t0, t1) in cross_sections(ring, c, ax, s):
                w = t1 - t0
                if w < 2.0: continue
                nx, nz = -ax[1], ax[0]
                mx, mz = c[0] + ax[0] * s + nx * (t0 + t1) / 2, c[1] + ax[1] * s + nz * (t0 + t1) / 2
                if max(abs(mx), abs(mz)) > TILE_HALF: continue
                under = Y(mx, mz) - thick
                cols = max(1, int(round(w / 13.0))) if road else 1
                offs = [t0 + w * (j + 0.5) / cols for j in range(cols)]
                if name in ("청담대교","반포대교") and w>=17:
                    offs = [t0+2.1,t1-2.1]
                pts = [(c[0] + ax[0] * s + nx * o, c[1] + ax[1] * s + nz * o) for o in offs]
                gy = terrain.at([p[0] for p in pts], [p[1] for p in pts]); lv = water_at(bodies, pts)
                if np.all(under - gy < 2.2): continue
                cap = 1.6 if big else 0.9
                # the pier's foot: the water, or the ground where it stands on the bank
                base = float(np.nanmin(np.where(np.isnan(lv), gy, np.minimum(gy, lv))))
                i0 = cm.n
                cm.box(mx, mz, nx, nz, w - 0.4, 2.4 if big else 1.4, under - cap, under, CONCRETE, M_PIER)
                for (px, pz), g, l in zip(pts, gy, lv):
                    foot = min(float(g), l if not np.isnan(l) else 1e9) - 1.0
                    if under - cap - foot < 0.5: continue
                    r = 1.5 if big else (0.9 if road else 0.35)
                    cm.column(px, pz, r, foot, under - cap, CONCRETE, M_PIER, 8, 1.6 if big else 1.0, ax[0], ax[1])
                    if not np.isnan(l):
                        # pile cap at the waterline: what makes a pier read as standing in the river
                        cm.column(px, pz, r * 1.9, l - 0.5, l + 0.9, CONCRETE_DK, M_PIER, 8, 1.5 if big else 1.0, ax[0], ax[1])
                tag_bridge(cm, i0, pal, base, under)
        if arch_c is not None and name not in built_arch and cross_sections(ring,c,ax,arch_c) and max(abs(c[0] + ax[0] * arch_c), abs(c[1] + ax[1] * arch_c)) <= TILE_HALF:
            i0 = cm.n
            ay = Y(c[0] + ax[0] * arch_c, c[1] + ax[1] * arch_c)
            build_arch(cm, ring, c, ax, arch_c, ay, arch)
            built_arch.add(name)
            tag_bridge(cm, i0, pal, ay, ay + arch["rise"] + 1.6)

def deck_slabs(ring, c, ax, smin, smax, step=8.0):
    """The deck outline cut across its axis into slabs at most `step` long."""
    n = max(1, int(math.ceil((smax - smin) / step)))
    cuts = [smin + (smax - smin) * k / n for k in range(n + 1)]
    cuts[0] -= 1.0; cuts[-1] += 1.0
    out = []
    for s0, s1 in zip(cuts, cuts[1:]):
        poly = list(ring)
        for s_cut, sign in ((s0, 1.0), (s1, -1.0)):
            if not poly: break
            f = lambda p: sign * ((p[0] - c[0]) * ax[0] + (p[1] - c[1]) * ax[1] - s_cut)
            res = []
            for i in range(len(poly)):
                a, b = poly[i - 1], poly[i]; fa, fb = f(a), f(b)
                if (fa >= 0) != (fb >= 0):
                    t = fa / (fa - fb); res.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
                if fb >= 0: res.append(b)
            poly = res
        if len(poly) >= 3 and abs(ring_signed_area(poly)) > 0.01: out.append(poly)
    return out

def _poly_dist(pt, path):
    best = 1e9
    for (a, b) in zip(path, path[1:]):
        dx, dz = b[0] - a[0], b[1] - a[1]; L2 = dx * dx + dz * dz
        t = 0.0 if L2 < 1e-9 else max(0.0, min(1.0, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dz) / L2))
        best = min(best, math.hypot(pt[0] - a[0] - t * dx, pt[1] - a[1] - t * dz))
    return best

def paint_line(cm, path, off, wid, y, col, dash=None):
    """y: a height, or a function (x, z) -> height; then long marks are cut so they follow it."""
    Y = y if callable(y) else (lambda x, z: y)
    run = 0.0
    for (a, b) in zip(path, path[1:]):
        L = math.hypot(b[0] - a[0], b[1] - a[1])
        if L < 0.05: continue
        ux, uz = (b[0] - a[0]) / L, (b[1] - a[1]) / L; nx, nz = -uz, ux
        pieces = []
        if dash:
            period = dash[0] + dash[1]; t = 0.0
            while t < L:
                ph = (run + t) % period
                if ph < dash[0]:
                    t1 = min(L, t + dash[0] - ph); pieces.append((t, t1)); t = t1
                else:
                    t = min(L, t + period - ph)
        else:
            pieces.append((0.0, L))
        if callable(y):
            pieces = [(t0 + (t1 - t0) * k / n, t0 + (t1 - t0) * (k + 1) / n) for t0, t1 in pieces for n in [max(1, int(math.ceil((t1 - t0) / 8.0)))] for k in range(n)]
        for (t0, t1) in pieces:
            mx = (a[0] + ux * (t0 + t1) / 2, a[1] + uz * (t0 + t1) / 2)
            if max(abs(mx[0]), abs(mx[1])) > TILE_HALF: continue
            p0 = (a[0] + ux * t0 + nx * (off - wid / 2), a[1] + uz * t0 + nz * (off - wid / 2))
            p1 = (a[0] + ux * t1 + nx * (off - wid / 2), a[1] + uz * t1 + nz * (off - wid / 2))
            y0, y1 = Y(p0[0], p0[1]), Y(p1[0], p1[1])
            cm.quad3((p0[0], y0, p0[1]), (p1[0], y1, p1[1]), (p1[0] + nx * wid, y1, p1[1] + nz * wid), (p0[0] + nx * wid, y0, p0[1] + nz * wid), col, M_PAINT)
        run += L

def paint_middles(cm, middles, y):
    done = []
    items = []
    for mid in middles:
        path = mid.get("path") or []
        if len(path) < 2: continue
        L = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(path, path[1:]))
        items.append((L, path, float(mid.get("widthM") or 0)))
    items.sort(key=lambda t: -t[0])
    for L, path, w in items:
        if L < 8.0: continue
        probe = [path[len(path) // 2], path[0], path[-1]]
        if any(sum(_poly_dist(p, dp) < dw / 2 for p in probe) >= 2 for dp, dw in done): continue
        done.append((path, w))
        half = w / 2
        if w < 5.4:
            for sd in (-1, 1): paint_line(cm, path, sd * (half - 0.32), 0.12, y, LANE_W)
            continue
        lanes = max(1, int((half - 0.3) // 3))
        for sh in ((-0.16, 0.16) if w > 12 else (0.0,)): paint_line(cm, path, sh, 0.14, y, LANE_Y)
        for sd in (-1, 1):
            for ln in range(1, lanes): paint_line(cm, path, sd * (half - 0.4) * ln / lanes, 0.13, y, LANE_W, (3.0, 8.0))
            paint_line(cm, path, sd * (half - 0.4), 0.14, y, LANE_W)

def river_structure(cm, name, ring, c, ax, Y, thick, bodies, pal):
    """Sample both deck edges together. All sections follow the existing road grade."""
    steel = {"성수대교":(.76,.35,.17),"반포대교":(.32,.49,.55),"청담대교":(.35,.54,.52),
             "동호대교":(.36,.53,.58),"한남대교":(.46,.56,.59),"영동대교":(.57,.63,.61),
             "잠실대교":(.40,.60,.61),"원효대교":(.49,.63,.56)}.get(name,(.55,.60,.63))
    lo,hi = np.min((np.asarray(ring)-c)@ax),np.max((np.asarray(ring)-c)@ax)
    if hi-lo<4: return
    samples = []
    for s in np.linspace(lo+.1,hi-.1,1+math.ceil((hi-lo)/9)):
        spans = cross_sections(ring,c,ax,s)
        if not spans: samples.append(None); continue
        l,r = max(spans,key=lambda pair:pair[1]-pair[0])
        x,z = c + s*ax + (l+r)*.5*np.array([-ax[1],ax[0]])
        samples.append((x,Y(x,z),z,(r-l)/2))
    water = water_at(bodies,[(p[0],p[2]) if p else (0,0) for p in samples])
    def pt(p,t,h):
        return p[0]-ax[1]*t,p[1]+h,p[2]+ax[0]*t
    for k,(p,q) in enumerate(zip(samples,samples[1:])):
        if not p or not q or min(p[3],q[3])<3 or math.hypot(p[0]-q[0],p[2]-q[2])>16: continue
        # sections run across the tile cut, half a step over it: cutting the deck first left a gap at every oblique seam
        if max(abs(p[0]+q[0]),abs(p[2]+q[2]))/2 > TILE_HALF+4.5: continue
        start=cm.n
        level = water[k] if np.isfinite(water[k]) else water[k+1]
        wet = np.isfinite(level)
        for sign in (-1,1):
            a,b = sign*(p[3]-.45),sign*(q[3]-.45)
            # Edge flange below the safety barrier.
            cm.beam(pt(p,a,-thick),pt(q,b,-thick),.42,steel,4,M_ARCH)
            if name=="성수대교" and wet:
                A,B=pt(p,a,-thick),pt(q,b,-thick)
                C,D=pt(p,a,-7.2),pt(q,b,-7.2)
                cm.beam(C,D,.41,steel,4,M_ARCH)
                cm.beam(A,C,.23,steel,4,M_ARCH)
                cm.beam(A if k%2 else C,D if k%2 else B,.31,steel,4,M_ARCH)
        if name in ("청담대교","반포대교") and min(p[3],q[3])>8 and (wet or name=="청담대교"):
            rail = name=="청담대교"
            w = 5.1 if rail else 5.8
            h = -8.5 if rail else -7.8
            cm.quad3(pt(p,-w,h),pt(p,w,h),pt(q,w,h),pt(q,-w,h),DECK_COL,M_BRIDGE)
            for side in (-w,w):
                cm.beam(pt(p,side,h-.36),pt(q,side,h-.36),.62,steel,4,M_ARCH)
                cm.beam(pt(p,side,h+.65),pt(q,side,h+.65),.12,STEEL_GREY,4,M_STEEL)
                if rail:
                    for t in (-.72,.72):
                        cm.beam(pt(p,side*.43+t,h+.12),pt(q,side*.43+t,h+.12),.10,STEEL_GREY,4,M_STEEL)
            if k%2==0:
                cm.beam(pt(p,-w,h-.6),pt(p,w,h-.6),.46,steel,4,M_ARCH)
                for t in (-w,w):
                    cm.beam(pt(p,t,h-.5),pt(p,t,-thick),.28,steel,4,M_ARCH)
        tag_bridge(cm,start,pal,p[1]-9,p[1])
        if name=="반포대교" and wet and p[1]>level+4:
            # The fountain: one unbroken sheet of water off each side. The shader cuts it into falling streams, and
            # only after dark. The height byte carries the distance along the fall (0 nozzle, 1 river) instead.
            for side in (-1,1):
                fall=lambda e,f: pt(e,side*(e[3]+16*f),-1.3+3*f-(e[1]-level+1.7)*f*f)
                for j in range(8):
                    f,g=j/8,(j+1)/8; i0=cm.n
                    cm.quad3(fall(p,f),fall(q,f),fall(q,g),fall(p,g),(.68,.81,.86),M_JET)
                    for i,v in zip(range(i0,cm.n),(f,f,g,g)): cm.nw[i]=(pal<<8)|int(round(v*255))


def build_arch(cm, ring, c, ax, sc, y, a):
    """A Nielsen arch: two ribs over the main span, crossed hangers down to the deck edges, braces across the top."""
    span, rise, col = a["span"], a["rise"], a["col"]
    secs = cross_sections(ring, c, ax, sc)
    if not secs: return
    t0, t1 = max(secs, key=lambda q: q[1] - q[0])
    nx, nz = -ax[1], ax[0]
    def P(s, t, h): return (c[0] + ax[0] * s + nx * t, h, c[1] + ax[1] * s + nz * t)
    seg = 24
    ribs = []
    edges = [t0+.8,t1-.8]
    if a.get("twin") and t1-t0>24:
        edges = [t0+.8,(t0+t1)/2-.65,(t0+t1)/2+.65,t1-.8]
    for t in edges:
        pts = []
        for i in range(seg + 1):
            u = -1.0 + 2.0 * i / seg
            pts.append(P(sc + u * span / 2, t, y + 0.6 + rise * (1.0 - u * u)))
        for p, q in zip(pts, pts[1:]): cm.beam(p, q, 0.95, col, 4, M_ARCH)
        # tie girder along the deck edge
        cm.beam(P(sc - span / 2, t, y + 0.3), P(sc + span / 2, t, y + 0.3), 0.7, col, 4, M_ARCH)
        ribs.append((t, pts))
        # crossed hangers
        nh = 14
        for i in range(1, nh):
            u = -1.0 + 2.0 * i / nh
            top = P(sc + u * span / 2, t, y + 0.6 + rise * (1.0 - u * u))
            for du in ((0.0,) if a.get("twin") else (-0.16, 0.16)):
                v = max(-1.0, min(1.0, u + du))
                cm.beam(top, P(sc + v * span / 2, t, y + 0.9), 0.11, (0.72, 0.74, 0.73), 4, M_ARCH)
    for i in range(4, seg - 3, 3):
        for j in range(0,len(ribs),2):
            cm.beam(ribs[j][1][i], ribs[j+1][1][i], 0.38, col, 4, M_ARCH)
    for end in (-1,1):
        for t in (t0+2,t1-2):
            x,_,z=P(sc+end*span/2,t,y)
            cm.column(x,z,2.1,0,y-.9,CONCRETE,M_PIER,8,1.5,*ax)

# ---------------------------------------------------------------- trees and street furniture
# Instances keep the 8-byte layout (x, z, y as u16, then two bytes), sorted so each kind is one contiguous run:
#   trees   byte 6 = shape * 16 + tint, byte 7 = height in decimetres
#   points  byte 6 = kind, byte 7 = yaw (local +z turned towards the road), 256 steps a turn
# Shapes: 0 round broadleaf, 1 upright oval, 2 pine, 3 cone. Tints index the table in props.js.
TREE_SPECIES = {   # species -> (shape, tint, height m)
    "은행나무": (1, 1, 11.0), "은행나무 암나무": (1, 1, 11.0), "양버즘나무": (0, 2, 13.0), "느티나무": (0, 3, 11.0),
    "이팝나무": (0, 4, 7.0), "벚나무류": (0, 5, 7.0), "왕벚나무": (0, 5, 7.5), "회화나무": (0, 3, 9.0), "소나무": (2, 6, 7.0),
    "금강송": (2, 6, 9.0), "반송": (0, 6, 3.5), "칠엽수": (0, 2, 9.0), "대왕참나무": (1, 3, 9.0), "메타세쿼이아": (3, 7, 15.0),
    "배롱나무": (0, 8, 4.0), "단풍나무": (0, 8, 6.0), "복자기": (0, 8, 6.0), "튜울립나무": (1, 2, 10.0), "꽃사과나무": (0, 5, 4.5),
    "살구나무": (0, 5, 5.0), "팽나무": (0, 3, 9.0), "산수유": (0, 4, 4.0), "라일락": (0, 4, 3.5), "공작단풍": (0, 8, 2.5),
    "중국단풍": (0, 8, 7.0), "목련": (0, 4, 6.0), "무궁화": (0, 4, 3.0), "향나무": (3, 7, 4.0), "측백나무": (3, 7, 5.0),
    "히말라야시다": (3, 7, 10.0), "선주목": (3, 7, 3.0), "잣나무류": (3, 7, 8.0), "느릅나무": (0, 3, 9.0),
}
TREE_DEFAULT = (0, 0, 7.0)
POINT_KIND = {("lamps", None): 0, ("stops", None): 1, ("signals", None): 2, ("signals", "traffic_sign"): 3,
              ("signals", "hydrant"): 4, ("signals", "subway_entrance"): 5, ("signals", "bench"): 6, ("signals", "power_box"): 7}

# ---------------------------------------------------------------- sensitive zones (drawn as forest)
# Domestic map convention: military / security sites are shown as forest with no buildings or street furniture.
# polygons in sensitive_zones.json are WGS84 rings; the viewer's world mapping is linear around Seoul.
SENSITIVE_ZONE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sensitive_zones.json")
def _ring_contains(ring, x, z):
    hit = False; n = len(ring); j = n - 1
    for i in range(n):
        xi, zi = ring[i]; xj, zj = ring[j]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: hit = not hit
        j = i
    return hit
def _load_sensitive():
    try:
        z = json.load(open(SENSITIVE_ZONE_FILE, encoding="utf-8"))
    except Exception:
        return []
    out = []
    for ring in z.get("polygons") or []:
        pts = []
        for lon, lat in ring:
            wx = (lon - 127.115856032) / 1.131498262144e-05
            wz = (37.558879749 - lat) / 9.010523463290e-06
            pts.append((wx, wz))
        if len(pts) >= 3: out.append(pts)
    return out
SENSITIVE_POLYS = _load_sensitive()
SENSITIVE_BOUNDS = [(min(xs), max(xs), min(zs), max(zs), ring)
                    for ring in SENSITIVE_POLYS for xs, zs in [zip(*ring)]]

def sens_contains(wx, wz):
    for left, right, top, bottom, ring in SENSITIVE_BOUNDS:
        if left <= wx <= right and top <= wz <= bottom and _ring_contains(ring, wx, wz):
            return True
    return False
def in_sensitive(tx, tz, pt):
    if not SENSITIVE_POLYS: return False
    return sens_contains(tx * 960 + 480 + pt[0], tz * 960 + 480 + pt[1])
def tile_sensitive_rings(tx, tz):
    if not SENSITIVE_POLYS: return []
    out = []
    for ring in SENSITIVE_POLYS:
        local = [(p[0] - (tx * 960 + 480), p[1] - (tz * 960 + 480)) for p in ring]
        clipped, _ = clip_square(local, TILE_HALF - 0.25)
        if len(clipped) >= 3: out.append(clipped)
    return out
def filter_sensitive_items(items, tx, tz):
    if not SENSITIVE_POLYS or not items: return items
    out = []
    for it in items:
        pts = []
        p = it.get("point")
        if p is not None: pts.append(p)
        for k in ("ring", "path", "points"):
            v = it.get(k)
            if v and isinstance(v[0], (list, tuple)): pts.extend(v)
        drop = False
        for q in pts:
            if isinstance(q[0], (int, float)) and in_sensitive(tx, tz, q): drop = True; break
        if not drop: out.append(it)
    return out
# ---------------------------------------------------------------- landmark footprints
# The landmarks ported from LocationQuest (landmarks.lqb, tools/landmarks) stand where a building is recorded; the
# list of those buildings comes with them, and the bake leaves them out so the model is not drawn inside a box.
LANDMARK_REPLACED_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "landmarks_replaced.json")
LANDMARK_REPLACED = set(json.load(open(LANDMARK_REPLACED_FILE, encoding="utf-8"))) if os.path.exists(LANDMARK_REPLACED_FILE) else set()
def drop_landmark_buildings(d):
    st = d.get("structures")
    if LANDMARK_REPLACED and st is not None and st.get("buildings") is not None:
        st["buildings"] = [b for b in st["buildings"] if b.get("sourceId") not in LANDMARK_REPLACED]
    return d

# The landmark models themselves (not only the buildings they replace: gates, walls, plazas and towers reach past
# those) keep trees off: the far level of every model is laid onto a LANDMARK_CELL grid wherever it stands more than
# LANDMARK_LIFT over the ground, and a tree goes when its crown would reach a covered cell.
LANDMARK_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "landmarks.lqb")
LANDMARK_CELL = 1.5
LANDMARK_LIFT = 1.0
_LANDMARK_TRIS = None

def landmark_file_digest():
    if not os.path.exists(LANDMARK_FILE): return None
    with open(LANDMARK_FILE, "rb") as f: return hashlib.file_digest(f, "sha256").hexdigest()

def _landmark_tris():
    """World-space triangles of every landmark's far level: array (n, 3, 3)."""
    global _LANDMARK_TRIS
    if _LANDMARK_TRIS is not None: return _LANDMARK_TRIS
    tris = []
    if os.path.exists(LANDMARK_FILE):
        raw = open(LANDMARK_FILE, "rb").read()
        if raw[:4] == b"LQLM":
            dir_b, far_b = struct.unpack_from("<II", raw, 8)
            far_at = 16 + dir_b + ((4 - ((16 + dir_b) & 3)) & 3)
            chunks = json.loads(raw[16:16 + dir_b])["chunks"]
            far = gzip.decompress(raw[far_at:far_at + far_b])
            for ch in chunks:
                f = ch.get("far")
                if not f or not f.get("ni"): continue
                q = np.frombuffer(far, dtype=np.int16, count=f["nv"] * 8, offset=f["v"]).reshape(-1, 8)[:, :3]
                pos = np.asarray(ch["c"]) + q.astype(np.float64) / 32767.0 * np.asarray(ch["h"])
                idx = np.frombuffer(far, dtype=np.uint32 if f["i32"] else np.uint16, count=f["ni"], offset=f["i"]).astype(np.int64)
                tris.append(pos[idx.reshape(-1, 3)])
    _LANDMARK_TRIS = np.concatenate(tris) if tris else np.zeros((0, 3, 3))
    return _LANDMARK_TRIS

def landmark_cover(tx, tz, terrain):
    """Set of (i, j) LANDMARK_CELL cells of this tile (tile-local, cell = floor(x / LANDMARK_CELL)) a landmark stands on."""
    T = _landmark_tris()
    if not len(T): return set()
    ox, oz = tx * 960 + 480, tz * 960 + 480
    lo = T[:, :, [0, 2]].min(axis=1); hi = T[:, :, [0, 2]].max(axis=1)
    near = (hi[:, 0] > ox - 650) & (lo[:, 0] < ox + 650) & (hi[:, 1] > oz - 650) & (lo[:, 1] < oz + 650)
    C = LANDMARK_CELL; L = T[near].copy(); L[:, :, 0] -= ox; L[:, :, 2] -= oz
    if not len(L): return set()
    # points over each triangle and along its edges (a wall seen from above is only its edges), triangles of a size
    # sampled together
    ext = np.maximum(np.ptp(L[:, :, 0], axis=1), np.ptp(L[:, :, 2], axis=1))
    steps = np.clip(np.ceil(ext / (C * 0.5)), 2, 80).astype(int)
    found = []
    for n in np.unique(steps):
        G = L[steps == n]
        a, b = np.meshgrid(np.arange(n + 1), np.arange(n + 1)); keep = (a + b) <= n
        u = (a[keep] / n)[None, :, None]; v = (b[keep] / n)[None, :, None]
        P = (G[:, None, 0] + (G[:, None, 1] - G[:, None, 0]) * u + (G[:, None, 2] - G[:, None, 0]) * v).reshape(-1, 3)
        P = P[(np.abs(P[:, 0]) < 650) & (np.abs(P[:, 2]) < 650)]
        if not len(P): continue
        up = P[:, 1] > terrain.at(P[:, 0], P[:, 2]) + LANDMARK_LIFT
        found.append(np.unique(np.floor(P[up][:, [0, 2]] / C).astype(np.int64), axis=0))
    if not found: return set()
    return set(map(tuple, np.unique(np.concatenate(found), axis=0).tolist()))

def landmark_clear(cells, xs, zs, reach):
    """Mask of the points (tile-local) with no covered cell within `reach` metres (per point)."""
    xs = np.asarray(xs, dtype=np.float64); zs = np.asarray(zs, dtype=np.float64); reach = np.broadcast_to(np.asarray(reach, dtype=np.float64), xs.shape)
    ok = np.ones(len(xs), dtype=bool)
    if not cells or not len(xs): return ok
    C = LANDMARK_CELL; R = int(math.ceil(float(reach.max()) / C)) + 1
    ci = np.floor(xs / C).astype(int); cj = np.floor(zs / C).astype(int)
    for di in range(-R, R + 1):
        for dj in range(-R, R + 1):
            gap = max(0.0, math.hypot(di, dj) - 1.0) * C
            hit = np.fromiter(((i + di, j + dj) in cells for i, j in zip(ci.tolist(), cj.tolist())), dtype=bool, count=len(xs))
            ok &= ~(hit & (gap <= reach))
    return ok

def filter_sensitive_layers(d, tx, tz):
    if not SENSITIVE_POLYS: return d
    st = d.get("structures")
    if st is not None and st.get("buildings") is not None:
        st["buildings"] = filter_sensitive_items(st["buildings"], tx, tz)
    street = d.get("street")
    if street:
        for k in ("parkingLots", "roadSurfaces", "crosswalks", "humps", "lamps", "stops", "signals"):
            if street.get(k): street[k] = filter_sensitive_items(street[k], tx, tz)
    mob = d.get("mobility")
    if mob:
        for k in ("roads", "bikePaths"):
            if mob.get(k): mob[k] = filter_sensitive_items(mob[k], tx, tz)
    return d

def _inside_tile(pt):
    return abs(pt[0]) <= TILE_HALF and abs(pt[1]) <= TILE_HALF

def _cell(x, z):
    """Sort key inside one kind: 240 m coarse cell first, then a 60 m subcell. The viewer draws far impostors per
    coarse cell and near 3D meshes per fine subcell, so only trees around the eye pay for near geometry."""
    fx = min(15, max(0, int((x + TILE_HALF) // 60.0))); fz = min(15, max(0, int((z + TILE_HALF) // 60.0)))
    coarse = (fz >> 2) * 4 + (fx >> 2); fine = fz * 16 + fx
    return coarse * 256 + fine

# ---------------------------------------------------------------- woodland (ported from LocationQuest mapped/woodland.js)
# Trees stand on a 7 m lattice where the satellite cover ('0' = tree cover) or an OSM wood/forest polygon says so,
# clear of buildings, roads, water, fields, trails and the city wall. Species follow the forest-type grid.
WOOD_PITCH = 7.0
WOOD_THIN = (WOOD_PITCH / 10.5) ** 2
# species order of the original project: pine, oak, acacia, cherry, ginkgo, maple -> lqm (shape, tint)
WOOD_KINDS = [(2, 6), (0, 3), (0, 2), (0, 5), (1, 1), (0, 8)]
WOOD_NEEDLES = {'n': .85, 'b': .1, 'm': .45, 'A': .38, 'B': .36, 'C': .4, 'D': .31, 'E': .14, 'F': .52, 'G': .45, 'H': .32, 'I': .35, 'J': .5, 'K': .43, 'L': .35,
                '1': .22, '2': .36, '3': .5, '4': .3, '5': 0, '6': .15, '7': .17, '8': .3, '9': .3}
WOOD_BROAD = [(1, .52), (2, .24), (3, .1), (5, .14)]
WOOD_GARDEN = [(0, .2), (1, .25), (3, .25), (5, .2), (4, .1)]
WOOD_FOOTPATH = ("cycleway", "footway", "steps", "path", "pedestrian")

def _wood_hash(gx, gz):
    h = ((gx.astype(np.int64) * 374761393 + gz.astype(np.int64) * 668265263) & 0xffffffff)
    h = ((h ^ (h >> 13)) * 1274126177) & 0xffffffff
    return ((h ^ (h >> 16)) & 0xffffffff).astype(np.uint32)

def _wood_entries(items):
    out = []
    for it in items or []:
        ring = clean_ring(it.get("ring") or [])
        if len(ring) < 3: continue
        xs = [p[0] for p in ring]; zs = [p[1] for p in ring]
        holes = [clean_ring(h) for h in (it.get("holes") or []) if h and len(h) >= 3]
        out.append((min(xs), max(xs), min(zs), max(zs), MPath(np.asarray(ring, dtype=np.float64)),
                    [MPath(np.asarray(h, dtype=np.float64)) for h in holes]))
    return out

def _wood_inside(px, pz, entries):
    hit = np.zeros(len(px), dtype=bool)
    for x0, x1, z0, z1, path, holes in entries:
        sel = (~hit) & (px >= x0) & (px <= x1) & (pz >= z0) & (pz <= z1)
        if not sel.any(): continue
        ix = np.nonzero(sel)[0]; q = np.column_stack([px[ix], pz[ix]])
        ins = path.contains_points(q)
        for hp in holes: ins &= ~hp.contains_points(q)
        hit[ix[ins]] = True
    return hit

def _wood_within(px, pz, entries, reach, touch=None):
    hit = np.zeros(len(px), dtype=bool)
    for x0, x1, z0, z1, path, holes in entries:
        sel = (px > x0 - reach) & (px < x1 + reach) & (pz > z0 - reach) & (pz < z1 + reach)
        if not sel.any(): continue
        ix = np.nonzero(sel)[0]
        if touch is None:
            hit[ix] = True; continue
        q = np.column_stack([px[ix], pz[ix]])
        ins = np.zeros(len(ix), dtype=bool)
        for dx, dz in ((0.0, 0.0), (touch, 0.0), (-touch, 0.0), (0.0, touch), (0.0, -touch)):
            qq = q + (dx, dz)
            inside = path.contains_points(qq)
            for hp in holes: inside &= ~hp.contains_points(qq)
            ins |= inside
        hit[ix[ins]] = True
    return hit

def _wood_wall_mask(px, pz, street):
    hit = np.zeros(len(px), dtype=bool)
    for f in (street or {}).get("fences") or []:
        if f.get("role") != "city_wall": continue
        path = f.get("path") or []
        for (ax, az), (bx, bz) in zip(path, path[1:]):
            dx, dz = bx - ax, bz - az; l2 = dx * dx + dz * dz
            if l2 <= 0: continue
            sel = (px > min(ax, bx) - 6.0) & (px < max(ax, bx) + 6.0) & (pz > min(az, bz) - 6.0) & (pz < max(az, bz) + 6.0)
            if not sel.any(): continue
            ix = np.nonzero(sel)[0]
            t = np.clip(((px[ix] - ax) * dx + (pz[ix] - az) * dz) / l2, 0.0, 1.0)
            hit[ix[(px[ix] - ax - t * dx) ** 2 + (pz[ix] - az - t * dz) ** 2 < 36.0]] = True
    return hit

def _wood_sensitive_mask(px, pz, tx, tz):
    hit = np.zeros(len(px), dtype=bool)
    if not SENSITIVE_POLYS: return hit
    wx = tx * 960.0 + 480.0 + px; wz = tz * 960.0 + 480.0 + pz
    for left, right, top, bottom, ring in SENSITIVE_BOUNDS:
        sel = (~hit) & (wx >= left) & (wx <= right) & (wz >= top) & (wz <= bottom)
        if not sel.any(): continue
        ix = np.nonzero(sel)[0]
        inside = np.zeros(len(ix), dtype=bool)
        xs = [p[0] for p in ring]; zs = [p[1] for p in ring]
        for k, j in enumerate(ix):
            x, z = wx[j], wz[j]; c = False; n = len(ring)
            for i in range(n):
                xi, zi = xs[i], zs[i]; xj, zj = xs[i - 1], zs[i - 1]
                if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi: c = not c
            inside[k] = c
        hit[ix[inside]] = True
    return hit

def _pick_kind(weights, part):
    out = np.full(len(part), weights[-1][0], dtype=np.int32); acc = np.zeros(len(part), dtype=bool); cum = 0.0
    for kind, share in weights:
        take = (~acc) & (part < cum + share); out[take] = kind; acc |= take; cum += share
    return out

def build_woodland(d, terrain, tx, tz):
    cover = (d.get("elevation") or {}).get("cover")
    if not cover or not cover.get("cells"): return []
    def grid_at(grid, cells, xs, zs):
        cols, rows = int(grid["cols"]), int(grid["rows"]); ox, oz = grid["origin"]; pitch = float(grid["pitch"])
        ci = np.floor((xs - ox) / pitch + 0.5).astype(int); ri = np.floor((zs - oz) / pitch + 0.5).astype(int)
        valid = (ci >= 0) & (ci < cols) & (ri >= 0) & (ri < rows)
        arr = np.frombuffer(cells.encode("ascii"), dtype=np.uint8)
        out = np.zeros(len(xs), dtype=np.uint8); out[valid] = arr[ri[valid] * cols + ci[valid]]
        return out, valid
    wx0, wz0 = tx * 960.0, tz * 960.0
    gxs = np.arange(math.ceil(wx0 / WOOD_PITCH) * WOOD_PITCH, wx0 + 960.0, WOOD_PITCH)
    gzs = np.arange(math.ceil(wz0 / WOOD_PITCH) * WOOD_PITCH, wz0 + 960.0, WOOD_PITCH)
    GX, GZ = np.meshgrid(gxs, gzs)
    seed = _wood_hash(np.rint(GX).astype(np.int64), np.rint(GZ).astype(np.int64))
    x = GX - (wx0 + 480.0) + ((seed % 100).astype(np.float64) / 100.0 - 0.5) * 5.4
    z = GZ - (wz0 + 480.0) + (((seed >> 8) % 100).astype(np.float64) / 100.0 - 0.5) * 5.4
    keep = (np.abs(x) <= TILE_HALF - 0.01) & (np.abs(z) <= TILE_HALF - 0.01)
    x = x[keep]; z = z[keep]; seed = seed[keep]
    if len(x) == 0: return []
    kind, valid = grid_at(cover, cover["cells"], x, z)
    keep = valid.copy()
    chance = ((seed >> 16) % 100).astype(np.int32)
    surf = d.get("surface") or {}
    green = surf.get("green") or []
    wood_entries = _wood_entries([s for s in green if s.get("role") in ("wood", "forest")])
    wood = _wood_inside(x, z, wood_entries) if wood_entries else np.zeros(len(x), dtype=bool)
    street = d.get("street") or {}; mob = d.get("mobility") or {}
    buildings = _wood_entries((d.get("structures") or {}).get("buildings") or [])
    walls = _wood_within(x, z, buildings, 8.0, 5.2) if buildings else np.zeros(len(x), dtype=bool)
    wood &= ~walls
    planted = wood | ((chance < 46 * WOOD_THIN) & (kind != 48))
    keep &= (kind == 48) | (((kind == 49) | (kind == 50)) & (chance <= 5 * WOOD_THIN)) | planted
    keep &= ~(chance > 92)
    ix = np.nonzero(keep)[0]
    if len(ix) == 0: return []
    px = x[ix]; pz = z[ix]; sd = seed[ix]; kk = kind[ix]; ws = wood[ix]; pl = planted[ix]
    # the satellite cover's rare shrub/grass planting on tower estates (buildings such as towers) is omitted here
    built = _wood_within(px, pz, buildings, 20.0, None) if buildings else np.zeros(len(px), dtype=bool)
    paved = _wood_within(px, pz, _wood_entries([*(mob.get("roads") or []), *(mob.get("bikePaths") or []),
                        *(street.get("roadSurfaces") or []), *(street.get("parkingLots") or [])]), 6.0, 5.0)
    wet = _wood_within(px, pz, _wood_entries([*(surf.get("water") or []), *(surf.get("riverZone") or [])]), 9.0, 8.0)
    field = _wood_within(px, pz, _wood_entries([s for s in green if s.get("role") == "pitch"]), 5.0, None)
    trail = _wood_within(px, pz, _wood_entries([r for r in (mob.get("roads") or []) if r.get("role") in WOOD_FOOTPATH]), 9.0, 8.0)
    wall = _wood_wall_mask(px, pz, street)
    sens = _wood_sensitive_mask(px, pz, tx, tz)
    drop = ((~pl) & built) | wet | field | paved | trail | wall | sens
    px, pz, sd, kk, ws = px[~drop], pz[~drop], sd[~drop], kk[~drop], ws[~drop]
    n = len(px)
    if n == 0: return []
    fgrid = (d.get("vegetation") or {}).get("forest")
    if fgrid and fgrid.get("cells"):
        letter, _ = grid_at(fgrid, fgrid["cells"], px, pz)
    else:
        letter = np.full(n, ord("."), dtype=np.uint8)
    needles = np.full(n, 0.25)
    for ch, prob in WOOD_NEEDLES.items():
        needles[letter == ord(ch)] = prob
    part = ((sd >> 20) % 1000).astype(np.float64) / 1000.0
    other = ((sd >> 10) % 1000).astype(np.float64) / 1000.0
    is_wood = ws | (kk == 48)
    species = np.where(part < needles, 0, _pick_kind(WOOD_BROAD, other))
    species = np.where(is_wood, species, _pick_kind(WOOD_GARDEN, part))
    height = (8.5 + (((sd >> 5) % 50).astype(np.float64) / 10.0)) * np.where(species == 0, 1.12, 1.0)
    ys = terrain.mesh_at(px, pz)
    kinds = np.asarray(WOOD_KINDS, dtype=np.int32)[species]
    return list(zip(kinds[:, 0].tolist(), px.tolist(), pz.tolist(), ys.tolist(),
                    (kinds[:, 0] * 16 + kinds[:, 1]).tolist(), np.clip(np.rint(height * 10.0), 0, 255).astype(int).tolist()))

def clear_tree_crowns(rows, footprints):
    """Distance to occupied half-metre cells, including neighbouring tiles."""
    if not rows: return []
    from PIL import Image, ImageDraw
    img = Image.new("L", (2000,2000))
    pen = ImageDraw.Draw(img)
    def pixels(ring):
        return [(math.floor((x+500)*2), math.floor((z+500)*2)) for x,z in ring]
    for ring, holes in footprints:
        if len(ring)<3: continue
        poly = pixels(ring)
        if holes:
            # A courtyard must not erase another building already drawn inside.
            mask = Image.new("1",img.size)
            draw = ImageDraw.Draw(mask)
            draw.polygon(poly,1)
            for hole in holes:
                if len(hole)>=3: draw.polygon(pixels(hole),0)
            img.paste(1,(0,0,*img.size),mask)
        else:
            pen.polygon(poly,1)
    occupied = np.asarray(img)
    if not occupied.any(): return rows
    x,z = np.asarray([(r[1],r[2]) for r in rows]).T
    ix,iz = np.floor((x+500)*2).astype(int),np.floor((z+500)*2).astype(int)
    # Radius per decimetre of encoded height, including the outer leaf cards.
    radius = np.array([(.058,.036,.059,.034)[r[0]] for r in rows])
    height = np.array([r[5] for r in rows])
    reach = height*radius + .08
    limit = math.ceil(2*reach.max()+1)
    free = reach.copy()
    for dz in range(-limit,limit+1):
        for dx in range(-limit,limit+1):
            if dx*dx+dz*dz > limit*limit: continue
            hit = np.flatnonzero(occupied[iz+dz,ix+dx])
            if not hit.size: continue
            gx = np.maximum(0,abs((ix[hit]+dx+.5)*.5-500-x[hit])-.25)
            gz = np.maximum(0,abs((iz[hit]+dz+.5)*.5-500-z[hit])-.25)
            free[hit] = np.minimum(free[hit],np.hypot(gx,gz))
    size = np.minimum(height,np.floor((free-.08)/radius+1e-6).astype(int))
    return [(*r[:5],int(h)) for r,h in zip(rows,size) if h>=min(24,r[5])]


def build_trees(d, terrain, tx, tz):
    rows = []
    for it in (d.get("vegetation") or {}).get("trees", []):
        pt = it.get("point")
        if not pt or not _inside_tile(pt): continue
        name = it.get("speciesCode") or ""
        shape, tint, h = TREE_SPECIES.get(name, TREE_DEFAULT)
        hsh = int(hashlib.md5(str(it.get("id", "")).encode()).hexdigest()[:8], 16)
        h = h * (0.82 + 0.36 * ((hsh & 255) / 255.0))
        rows.append((shape, pt[0], pt[1], float(terrain.at(pt[0], pt[1])), shape * 16 + tint, min(255, int(round(h * 10)))))
    # planted forest over sensitive zones (same instance layout; deterministic jittered grid)
    for ring in tile_sensitive_rings(tx, tz):
        xs_ = [p[0] for p in ring]; zs_ = [p[1] for p in ring]
        x0 = max(-TILE_HALF, math.floor(min(xs_))); x1 = min(TILE_HALF, math.ceil(max(xs_)))
        z0 = max(-TILE_HALF, math.floor(min(zs_))); z1 = min(TILE_HALF, math.ceil(max(zs_)))
        step = 12.0
        for gz in np.arange(z0, z1 + 0.01, step):
            for gx in np.arange(x0, x1 + 0.01, step):
                hsh = hashlib.md5(("forest|%d|%d|%.1f|%.1f" % (tx, tz, gx, gz)).encode()).digest()
                jx = int.from_bytes(hsh[0:2], "little") / 65535.0 - 0.5
                jz = int.from_bytes(hsh[2:4], "little") / 65535.0 - 0.5
                x = float(gx + jx * step * 1.1); z = float(gz + jz * step * 1.1)
                if abs(x) > TILE_HALF or abs(z) > TILE_HALF: continue
                if not sens_contains(x + tx * 960 + 480, z + tz * 960 + 480): continue
                pick = hsh[4] % 10
                spec = (0, 3, 9.5) if pick < 6 else ((1, 3, 10.5) if pick < 9 else (2, 6, 8.0))
                shape, tint, h = spec
                h = h * (0.78 + 0.44 * (hsh[5] / 255.0))
                rows.append((shape, x, z, float(terrain.at(x, z)), shape * 16 + tint, min(255, int(round(h * 10)))))
    rows.extend(build_woodland(d, terrain, tx, tz))
    footprints = [(ring,[]) for ring,_ in ao_neighbours(tx,tz)]
    for item in (d.get("structures") or {}).get("buildings") or []:
        info = resolve_building(item)
        if info: footprints.append((info["outer"],info["holes"]))
    rows = clear_tree_crowns(rows, footprints)
    if rows:
        cover = landmark_cover(tx, tz, terrain)
        if cover:
            # crown reach: about a third of the tree's height
            ok = landmark_clear(cover, [r[1] for r in rows], [r[2] for r in rows], [r[5] * (.058,.036,.059,.034)[r[0]] for r in rows])
            rows = [r for r, k in zip(rows, ok) if k]
    if not rows: return []
    rows.sort(key=lambda r: (r[0], _cell(r[1], r[2])))
    xs, zs, ys = [r[1] for r in rows], [r[2] for r in rows], [r[3] for r in rows]
    data = quant(xs, 480.0).tobytes() + quant(zs, 480.0).tobytes() + qy(ys).tobytes() + np.array([r[4] for r in rows], dtype=np.uint8).tobytes() + np.array([r[5] for r in rows], dtype=np.uint8).tobytes()
    return [(2, 0, len(rows), 0, data)]

def build_points(d, terrain, tx, tz):
    rows = []
    st = d.get("street") or {}
    for k in ("lamps", "stops", "signals"):
        for it in (st.get(k) or []):
            pt = it.get("point")
            if not pt or not _inside_tile(pt) or in_sensitive(tx, tz, pt): continue
            kind = POINT_KIND.get((k, it.get("role")))
            if kind is None: continue
            tr = it.get("toRoad")
            if tr and (tr[0] or tr[1]):
                a = math.atan2(tr[0], tr[1])
            else:
                a = (int(hashlib.md5(str(it.get("id", "")).encode()).hexdigest()[:4], 16) / 65536.0) * 2 * math.pi
            rows.append((kind, pt[0], pt[1], float(terrain.at(pt[0], pt[1])), int(round(a / (2 * math.pi) * 256)) % 256))
    if not rows: return []
    rows.sort(key=lambda r: (r[0], _cell(r[1], r[2])))
    xs, zs, ys = [r[1] for r in rows], [r[2] for r in rows], [r[3] for r in rows]
    data = quant(xs, 480.0).tobytes() + quant(zs, 480.0).tobytes() + qy(ys).tobytes() + np.array([r[0] for r in rows], dtype=np.uint8).tobytes() + np.array([r[4] for r in rows], dtype=np.uint8).tobytes()
    return [(3, 0, len(rows), 0, data)]

# ---------------- landmark: Namsan Seoul Tower (colored mesh, kind 4) ----------------
def rgb(h): return (int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16))

def encode_normal(nx, nz):
    """Packs a terrain normal's x/z tilt into two bytes (u16 in vertex position.w); 0 means 'use the triangle normal'."""
    u = np.clip(np.rint((np.asarray(nx, dtype=np.float64) * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint16)
    v = np.clip(np.rint((np.asarray(nz, dtype=np.float64) * 0.5 + 0.5) * 255.0), 0, 255).astype(np.uint16)
    code = (u | (v << 8)).astype(np.uint16)
    return np.where(code == 0, np.uint16(0x8080), code).astype(np.uint16)

class ColoredMesh:
    def __init__(self):
        self.x = []; self.y = []; self.z = []; self.c = []; self.m = []; self.nw = []; self.idx = []; self.n = 0
    def _push(self, v, col, mat=0, nw=0):
        self.x.append(v[0]); self.y.append(v[1]); self.z.append(v[2]); self.c.extend(col[:3]); self.m.append(mat); self.nw.append(int(nw))
    def lathe(self, cx, cz, profile, sides, col, mat=0):
        col = self._col(col)
        rings = []
        for (r, h) in profile:
            ring = []
            for i in range(sides):
                a = 2 * math.pi * i / sides
                ring.append((cx + r * math.sin(a), h, cz + r * math.cos(a)))
            rings.append(ring)
        base = self.n
        for ring in rings:
            for v in ring: self._push(v, col, mat)
        for k in range(len(rings) - 1):
            for i in range(sides):
                a = base + k * sides + i; b = base + k * sides + (i + 1) % sides
                c = b + sides; d = a + sides
                self.idx += [a, b, c, a, c, d]
        self.n += len(rings) * sides
    def cyl(self, cx, cz, r0, r1, h0, h1, col, sides=32, mat=0):
        self.lathe(cx, cz, [(r0, h0), (r1, h1)], sides, col, mat)
    def poly(self, rings, yoff, terrain, col, mat=0, ends=(), tol=GROUND_TOL):
        flat, tris = triangulate(rings)
        if len(tris) == 0: return
        col = rgb(col) if isinstance(col, str) else tuple(int(round(v * 255.0)) for v in col[:3])
        pts, faces, ys = drape_ground(flat, tris, terrain, yoff, ends, tol)
        if ends:
            lifted = ys > terrain.mesh_at(pts[:,0], pts[:,1]) + .01
            faces = faces[lifted[faces].any(axis=1)]
            if not len(faces): return
            used, remap = np.unique(faces.ravel(), return_inverse=True)
            pts, ys, faces = pts[used], ys[used], remap.reshape(-1,3)
        base = self.n
        nx, _, nz = terrain.normal_at(pts[:, 0], pts[:, 1])
        ncode = encode_normal(nx, nz)
        for i in range(len(pts)):
            self._push((float(pts[i, 0]), float(ys[i]), float(pts[i, 1])), col, mat, ncode[i])
        self.idx.extend([int(v) for v in (faces + base).ravel()])
        self.n += len(pts)
    def _col(self, col):
        if isinstance(col, str): return rgb(col)
        if all(isinstance(v, float) and v <= 1.0 for v in col[:3]): return tuple(int(round(v * 255.0)) for v in col[:3])
        return tuple(int(v) for v in col[:3])
    def tri3(self, a, b, c, col, mat=0):
        col = self._col(col); base = self.n
        for v in (a, b, c): self._push(v, col, mat)
        self.idx += [base, base + 1, base + 2]; self.n += 3
    def quad3(self, a, b, c, d, col, mat=0):
        col = self._col(col); base = self.n
        for v in (a, b, c, d): self._push(v, col, mat)
        self.idx += [base, base + 1, base + 2, base, base + 2, base + 3]; self.n += 4
    def surface(self, rings, Y, col, mat=0):
        """A polygon (with holes) whose vertices stand at Y(x, z)."""
        flat, tris = triangulate(rings)
        if len(tris) == 0: return
        col = self._col(col); base = self.n
        for (x, z) in flat: self._push((float(x), float(Y(x, z)), float(z)), col, mat)
        self.idx.extend([int(v) for v in (tris + base).ravel()]); self.n += len(flat)
    def flat(self, rings, y, col, mat=0):
        """A level polygon (with holes) at height y."""
        flat, tris = triangulate(rings)
        if len(tris) == 0: return
        col = self._col(col); base = self.n
        for (x, z) in flat: self._push((float(x), float(y), float(z)), col, mat)
        self.idx.extend([int(v) for v in (tris + base).ravel()]); self.n += len(flat)
    def prism(self, ring, y0, y1, col, mat=0, top=True, bottom=False):
        """Vertical walls around a closed 2D ring from y0 to y1, with optional caps."""
        m = len(ring)
        for k in range(m):
            (ax, az), (bx, bz) = ring[k], ring[(k + 1) % m]
            self.quad3((ax, y0, az), (bx, y0, bz), (bx, y1, bz), (ax, y1, az), col, mat)
        if top: self.flat([ring], y1, col, mat)
        if bottom: self.flat([ring], y0, col, mat)
    def box(self, cx, cz, ux, uz, along, across, y0, y1, col, mat=0):
        """An upright box centred at (cx, cz): `along` metres in direction (ux, uz), `across` at right angles."""
        ax, az = ux * along / 2, uz * along / 2; px, pz = -uz * across / 2, ux * across / 2
        self.prism([(cx - ax - px, cz - az - pz), (cx + ax - px, cz + az - pz), (cx + ax + px, cz + az + pz), (cx - ax + px, cz - az + pz)], y0, y1, col, mat, True, True)
    def column(self, cx, cz, r, y0, y1, col, mat=0, sides=8, stretch=1.0, ux=1.0, uz=0.0):
        """A rounded column (an n-gon prism), optionally stretched along (ux, uz)."""
        ring = []
        for i in range(sides):
            a = 2 * math.pi * (i + 0.5) / sides; ca, sa = math.cos(a) * r * stretch, math.sin(a) * r
            ring.append((cx + ca * ux - sa * uz, cz + ca * uz + sa * ux))
        self.prism(ring, y0, y1, col, mat, True, False)
    def beam(self, a, b, r, col, sides=4, mat=0):
        col = self._col(col)
        ax, ay, az = a; bx, by, bz = b
        dx, dy, dz = bx - ax, by - ay, bz - az
        L = math.sqrt(dx * dx + dy * dy + dz * dz)
        if L < 1e-6: return
        ux, uy, uz = dx / L, dy / L, dz / L
        # perpendicular basis
        px, py, pz = (0, 1, 0) if abs(uy) < 0.9 else (1, 0, 0)
        tx, ty, tz_ = uy * pz - uz * py, uz * px - ux * pz, ux * py - uy * px
        tl = math.sqrt(tx * tx + ty * ty + tz_ * tz_); tx, ty, tz_ = tx / tl, ty / tl, tz_ / tl
        vx, vy, vz = uy * tz_ - uz * ty, uz * tx - ux * tz_, ux * ty - uy * tx
        base = self.n
        for (cx_, cy_, cz_) in (a, b):
            for i in range(sides):
                ang = 2 * math.pi * i / sides
                ox = math.cos(ang) * tx + math.sin(ang) * vx
                oy = math.cos(ang) * ty + math.sin(ang) * vy
                oz = math.cos(ang) * tz_ + math.sin(ang) * vz
                self._push((cx_ + ox * r, cy_ + oy * r, cz_ + oz * r), col, mat)
        for i in range(sides):
            a0 = base + i; b0 = base + (i + 1) % sides
            c0 = b0 + sides; d0 = a0 + sides
            self.idx += [a0, b0, c0, a0, c0, d0]
        self.n += 2 * sides

def build_namsan_tower(terrain, tx, tz):
    cx = -11279.2 - (tx * 960 + 480)
    cz = 839.3 - (tz * 960 + 480)
    base = float(terrain.at(cx, cz))
    m = ColoredMesh()
    def at(h): return base + h
    rim = '#f0efea'; glass = '#5f6f78'; glass2 = '#6a7980'; rail = '#d9dbdb'; slab = '#d4d6d6'; red = '#c8262e'
    # shaft
    m.lathe(cx, cz, [(6.8, at(0)), (6.8, at(6))], 32, '#cfccc4')
    m.lathe(cx, cz, [(6.3 - 0.5 * y / 94.6, at(y)) for y in (0, 6, 14, 20, 48, 72, 94.6)], 40, '#dcd9d2')
    # observatory flare + decks
    m.lathe(cx, cz, [(r, at(y)) for (r, y) in ((5.8, 94.6), (6, 95.5), (6.8, 96.9), (8.4, 97.25), (11, 97.8), (14.9, 98.65), (15.4, 99))], 40, '#3e4246')
    for (r0, h0, h1, color, r1) in (
        (15.4, 99, 100.2, rim, 15.4), (15.4, 100.2, 106.0, glass, 15.4), (15.4, 106.0, 106.6, rim, 15.4),
        (15.5, 106.6, 107.3, rim, 15.5), (15.4, 107.3, 113.1, glass, 15.4), (15.4, 113.1, 113.7, rim, 15.4),
        (14.0, 113.7, 114.0, rail, 14.0), (13.2, 114.0, 116.2, rim, 13.2), (13.2, 116.2, 120.3, glass2, 13.2),
        (13.2, 120.3, 121.7, rim, 13.2), (13.2, 121.7, 125.8, glass2, 13.2), (13.2, 125.8, 126.9, rim, 13.2),
        (13.78, 126.55, 126.94, rim, 13.78), (9.5, 126.9, 131.3, rim, 9.5), (8.4, 131.3, 131.65, slab, 8.4),
        (4.8, 131.65, 135.35, slab, 4.8), (7.1, 135.35, 135.7, slab, 7.1)):
        m.cyl(cx, cz, r0, r1, at(h0), at(h1), color, 32)
    # mast equipment column (alternating red/white)
    column = [(135.7, 4.0), (150.4, 2.83), (165, 2.83), (176.4, 2.64), (187.8, 2.51), (196.15, 2.05), (204.5, 1.52), (212.4, 1.34)]
    for i in range(1, len(column)):
        y0, r0 = column[i - 1]; y1, r1 = column[i]
        m.cyl(cx, cz, r0, r1, at(y0), at(y1), '#a22029' if i % 2 else '#d5d5ce', 12)
    # lattice truss: 4 corner posts + X-bracing (simplified colour split)
    sections = [(135.7, 150.4, 9.5, 6.6, 6, red, red), (150.4, 165, 6.6, 6.6, 6, '#f2f2ef', '#f2f2ef'),
                (165, 187.8, 6.6, 5.9, 9, red, '#f2f2ef'), (187.8, 204.5, 5.9, 3.6, 9, red, '#f2f2ef'),
                (204.5, 212.4, 3.6, 2.9, 5, red, red)]
    def corner(side, w, y):
        return (cx + (w / 2 if side % 4 < 2 else -w / 2), at(y), cz + (w / 2 if (side + 1) % 4 < 2 else -w / 2))
    for (b0, b1, w0, w1, count, lower, upper) in sections:
        for i in range(count):
            col = lower if i + 0.5 < count / 2 else upper
            r = max(0.09, (w0 + (w1 - w0) * (i + 0.5) / count) * 0.021)
            for s in range(4):
                a = corner(s, w0 + (w1 - w0) * i / count, b0 + (b1 - b0) * i / count)
                b = corner(s + 1, w0 + (w1 - w0) * i / count, b0 + (b1 - b0) * i / count)
                c = corner(s, w0 + (w1 - w0) * (i + 1) / count, b0 + (b1 - b0) * (i + 1) / count)
                d = corner(s + 1, w0 + (w1 - w0) * (i + 1) / count, b0 + (b1 - b0) * (i + 1) / count)
                m.beam(a, c, r, col); m.beam(a, b, r, col); m.beam(a, d, r, col); m.beam(b, c, r, col)
    # platform rings
    for (y, r, col) in ((140, 6.7, red), (165, 5.8, red), (187.8, 5.0, '#f2f2ef'), (204.5, 3.15, red)):
        m.lathe(cx, cz, [(r * 0.5, at(y - 0.48)), (r, at(y - 0.2)), (r, at(y + 0.22)), (r * 0.5, at(y + 0.22))], 24, col)
    # top antenna
    m.cyl(cx, cz, 1.86, 1.86, at(212.55), at(222.75), '#f2f2ef', 16)
    m.lathe(cx, cz, [(1.86, at(222.75)), (1.46, at(223.5)), (0.2, at(223.5))], 16, '#f2f2ef')
    for sx in (-0.5, 0.5):
        m.beam((cx + sx, at(223.5), cz), (cx + sx, at(236.0), cz), 0.13, red)
    m.lathe(cx, cz, [(0.25, at(223.5)), (0.15, at(231)), (0.075, at(236.7))], 12, '#d9d9d6')
    m.lathe(cx, cz, [(0.075, at(236.05)), (0.34, at(236.2)), (0.34, at(236.5)), (0.01, at(236.7))], 12, red)
    return [pack_colored(m, 4)]

def pack_colored(m, kind, pal=0):
    n = m.n; idx = np.asarray(m.idx, dtype=np.uint16)
    if n > 65535: raise ValueError('colored verts > 65535')
    xs = quant(np.asarray(m.x), 480.0); ys = qy(np.asarray(m.y)); zs = quant(np.asarray(m.z), 480.0)
    nw = np.asarray(m.nw, dtype=np.uint16) if len(m.nw) == n else np.zeros(n, dtype=np.uint16)
    pos = np.stack([xs, ys, zs, nw], axis=1).astype("<u2")
    colarr = np.asarray(m.c, dtype=np.uint8).reshape(-1, 3)
    mats = np.asarray(m.m, dtype=np.uint8).reshape(-1, 1)
    rgba = np.concatenate([colarr, mats], axis=1).tobytes()
    data = pos.tobytes() + rgba + idx.astype("<u2").tobytes()
    return (kind, pal, n, len(idx), data)


def pack_payload(parts, level, tx, tz):
    head_len = 32; table_len = 20 * len(parts)
    body = bytearray(); table = bytearray(); base_blocks = 0
    for p in parts:
        kind, pal, cnt, idxc, data = p[:5]
        scale = p[5] if len(p) > 5 else 0
        if kind in (1, 2, 3, 7):  # allow buildings, trees and furniture to stream independently
            cur = head_len + table_len + len(body)
            body += b"\0" * ((-cur) % BLK)
        rel = head_len + table_len + len(body)
        pad = (-len(body)) % 8; body += b"\0" * pad; rel += pad
        table += struct.pack("<BBHIIII", kind, pal, scale, cnt, idxc, rel, len(data))
        body += data
        if kind in (0, 2, 3, 5):   # base parts come first; the whole base + parts table is one block run
            base_blocks = max(base_blocks, (rel + len(data) + BLK - 1) // BLK)
        if kind == 1:
            body += b"\0" * ((-(head_len + table_len + len(body))) % BLK)
    head = struct.pack("<2shhHHII", b"TL", tx, tz, len(parts), level, 0, 0).ljust(32, b"\0")
    return head + bytes(table) + bytes(body), len(parts), base_blocks

def build_horizon(dirs):
    """Bake a 360-degree horizon band (azimuth x elevation) from the surveyed tile elevations:
    distant ridge silhouette + hazy city band + ground haze, so the world does not end at the last tile."""
    tiles = []
    for dd in dirs:
        tx, tz = [int(x) for x in dd.split("_")]
        p = tile_dir(dd)
        f = next((x for x in os.listdir(p) if x.startswith("elevation")), None)
        if not f: continue
        el = json.load(gzip.open(os.path.join(p, f)))["data"]
        tiles.append((tx, tz, el))
    if not tiles: return None
    tx0 = min(t[0] for t in tiles); tx1 = max(t[0] for t in tiles)
    tz0 = min(t[1] for t in tiles); tz1 = max(t[1] for t in tiles)
    nx = (tx1 - tx0) * 80 + 89; nz = (tz1 - tz0) * 80 + 89
    H = np.zeros((nz, nx), dtype=np.float32)
    for tx, tz, el in tiles:
        cols = int(el.get("cols") or 89); rows = int(el.get("rows") or 89)
        ox, oz = el.get("origin") or [-528, -528]
        h = np.asarray(el.get("heights"), dtype=np.float32).reshape(rows, cols)
        gx = int(round(((tx - tx0) * 960 + (ox + 528)) / 12.0))
        gz = int(round(((tz - tz0) * 960 + (oz + 528)) / 12.0))
        if gx < 0 or gz < 0 or gx + cols > nx or gz + rows > nz: continue
        H[gz:gz + rows, gx:gx + cols] = h
    X0 = tx0 * 960 + 480 - 528.0; Z0 = tz0 * 960 + 480 - 528.0
    ex = X0 + (nx - 1) * 6.0; ez = Z0 + (nz - 1) * 6.0
    ix0 = int(round((ex - X0) / 12.0)); iz0 = int(round((ez - Z0) / 12.0))
    eye_h = float(H[iz0, ix0]) + 60.0
    W, HH = 2048, 128
    el_min, el_max = -0.12, 0.30
    az = (np.arange(W, dtype=np.float64) + 0.5) / W * 2.0 * np.pi - np.pi
    max_el = np.full(W, 0.004); max_d = np.full(W, 14000.0)
    dists = 260.0 * (1.028 ** np.arange(0, 200))
    sx = np.sin(az)[:, None]; cz = np.cos(az)[:, None]
    cols = np.arange(W)
    for st in range(0, len(dists), 25):
        d = dists[st:st + 25][None, :]
        wx = ex + sx * d; wz = ez + cz * d
        ix = np.rint((wx - X0) / 12.0).astype(np.int32); iz = np.rint((wz - Z0) / 12.0).astype(np.int32)
        inside = (ix >= 0) & (ix < nx) & (iz >= 0) & (iz < nz)
        hgt = np.zeros_like(wx)
        hgt[inside] = H[np.clip(iz, 0, nz - 1), np.clip(ix, 0, nx - 1)][inside]
        ang = np.arctan2(hgt - eye_h, d)
        ang[~inside] = -1.0
        k = np.argmax(ang, axis=1)
        top = ang[cols, k]; topd = d[0, k]
        upd = top > max_el
        max_el = np.where(upd, top, max_el); max_d = np.where(upd, topd, max_d)
    north = 0.5 - 0.5 * np.cos(az)
    ridge = 0.5 + 0.25 * np.sin(az * 5.0 + 0.4) + 0.17 * np.sin(az * 11.0 + 1.7) + 0.12 * np.sin(az * 23.0 + 0.3) + 0.10 * np.sin(az * 47.0 + 2.1)
    ridge = np.clip(ridge, 0.0, 1.0)
    far_el = 0.006 + (0.010 + 0.018 * north) * ridge + 0.004 * north
    use_far = far_el > max_el
    max_el = np.where(use_far, far_el, max_el); max_d = np.where(use_far, 24000.0, max_d)
    def lin(h):
        v = np.array(TX.hex_rgba(h)[:3], dtype=np.float64) / 255.0
        return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)
    HAZE = lin('#a3bfdf'); SKY_HOR = lin('#b9d3e4'); SKY_ZEN = lin('#2f70b8')
    MGREEN = lin('#33473a'); CITY_A = lin('#8a7f70'); CITY_B = lin('#6f7680'); GROUND = lin('#6a6a5e')
    rows = (np.arange(HH) + 0.5) / HH
    el = (el_min + rows * (el_max - el_min))[:, None]
    E = max_el[None, :]; D = max_d[None, :]
    tsky = np.clip(el / 0.34, 0.0, 1.0) ** 0.7
    sky = SKY_HOR[None, None, :] * (1.0 - tsky[:, :, None]) + SKY_ZEN[None, None, :] * tsky[:, :, None]
    hz = (1.0 - np.exp(-D * 6.0e-5))
    mcol = MGREEN[None, None, :] * (1.0 - hz[:, :, None]) + HAZE[None, None, :] * hz[:, :, None]
    depth = np.maximum(E - el, 0.0)
    shade = 1.0 + 0.12 * np.exp(-((depth - 0.004) / 0.006) ** 2) - 0.08 * np.clip((depth - 0.02) / 0.06, 0.0, 1.0)
    mcol = mcol * shade[:, :, None]
    low = (HAZE * 0.55 + SKY_HOR * 0.45) * 1.02
    lf = np.clip((depth - 0.008) / 0.10, 0.0, 1.0) * 0.85
    mcol = mcol * (1.0 - lf[:, :, None]) + low[None, None, :] * lf[:, :, None]
    streak = 0.5 + 0.25 * np.sin(az * 131.0 + 0.3) * np.sin(az * 53.0 + 1.1) + 0.25 * np.sin(az * 311.0 + 2.0)
    mixc = (0.5 + 0.5 * streak)[None, :, None]
    city = CITY_A[None, None, :] * (1.0 - mixc) + CITY_B[None, None, :] * mixc
    city = city * (0.88 + 0.14 * np.sin(az * 293.0))[None, :, None]
    city = city * 0.55 + HAZE * 0.45
    cmask_top = np.minimum(E, 0.030)
    cm = np.clip((cmask_top - el) / 0.012, 0.0, 1.0) * np.clip((el + 0.05) / 0.01, 0.0, 1.0)
    mcol = mcol * (1.0 - cm[:, :, None]) + city * cm[:, :, None]
    rad = np.where((el < E)[:, :, None], mcol, sky)
    g = np.clip(-el / 0.12, 0.0, 1.0)
    ground = HAZE[None, None, :] * (1.0 - 0.55 * g[:, :, None]) + GROUND[None, None, :] * (0.44 * g[:, :, None])
    rad = np.where((el < 0.0)[:, :, None], ground, rad)
    lin_img = np.clip(rad, 0.0, 1.0)
    mips = []
    while True:
        rgba = np.concatenate([TX.lin_to_srgb8(lin_img), np.full(lin_img.shape[:2] + (1,), 255, dtype=np.uint8)], axis=2)
        mips.append(rgba.tobytes())
        if lin_img.shape[1] == 1 and lin_img.shape[0] == 1: break
        v = (lin_img[0::2] + lin_img[1::2]) * 0.5 if lin_img.shape[0] >= 2 else lin_img
        lin_img = (v[:, 0::2] + v[:, 1::2]) * 0.5
    print("horizon %dx%d levels=%d el %.3f..%.3f raw %.2fMB" % (W, HH, len(mips), el_min, el_max, sum(len(m) for m in mips) / 1e6))
    return {'w': W, 'h': HH, 'levels': len(mips), 'elMin': el_min, 'elMax': el_max, 'mips': mips}

def city_cover(parts, boxes):
    """7.5 m cells shared by overview and detail. High nibble is canopy,
    low nibble is a stable proxy for street and occupied building lights."""
    from PIL import Image, ImageFilter
    n = 128
    canopy = np.zeros((n,n), dtype=np.float32)
    lights = np.zeros((n,n), dtype=np.uint8)
    def cells(x, z):
        return np.clip(((z+480)/7.5).astype(int),0,n-1), np.clip(((x+480)/7.5).astype(int),0,n-1)
    for kind, _, count, _, data, *_ in parts:
        if kind not in (2,3): continue
        x,z = np.frombuffer(data, '<u2', count=count*2).reshape(2,count) * (1280/65535) - 640
        if kind == 2:
            height = np.frombuffer(data, 'u1', offset=count*7) * .1
            np.add.at(canopy, cells(x,z), np.minimum(1.6,(height/9)**2))
        else:
            lamps = np.frombuffer(data, 'u1', offset=count*6, count=count) == 0
            lights[cells(x[lamps],z[lamps])] = 15
    for x0,x1,z0,z1,base,top,*_ in boxes:
        x,z = int(((x0+x1)*.5+480)/7.5),int(((z0+z1)*.5+480)/7.5)
        if 0 <= x < n and 0 <= z < n:
            # Thin low-rise districts deterministically, keep the taller sites.
            seed = ((x*73856093) ^ (z*19349663)) % 101
            if top-base > 14 or seed < 35:
                lights[z,x] = max(lights[z,x], min(15, 5 + int((top-base)/9) + seed%6))
    density = Image.fromarray(np.minimum(canopy*112,255).astype('uint8')).filter(ImageFilter.GaussianBlur(.85))
    cover = np.minimum(15,np.rint(np.asarray(density)*.14)).astype('uint8')
    # Supersample low-rise footprints. Store coverage, brightness and green roof tint.
    from PIL import ImageDraw
    roofs = Image.new("RGB", (n*4,n*4))
    pen = ImageDraw.Draw(roofs)
    for x0,x1,z0,z1,base,top,wall,roof,word,rings,_ in boxes:
        if word >> 8 == 3: continue
        r,g,b = [.8*a + .2*c for a,c in zip(roof,wall)]
        color = (255, min(255,round((.3*r+.5*g+.2*b)*510)), 255 if g-r>.025 else 0)
        pen.polygon([(round((x+480)*n*4/960), round((z+480)*n*4/960)) for x,z in rings[0]], fill=color)
    a,y,t = np.asarray(roofs.resize((n,n),Image.Resampling.BOX),dtype=float).transpose(2,0,1)
    bits = (np.rint(a/17).astype("uint8") << 4) | (np.rint(7*y/np.maximum(a,1)).astype("uint8") << 1) | (t>a*.5)
    return ((cover << 4) | lights).tobytes() + bits.tobytes()


def overview_tile(layers, terrain, parts, payload, tx, tz, boxes):
    """Resident scenery plus the detail directory, so buildings can stream independently."""
    grid = np.frombuffer(parts[0][4], dtype="<u2", count=81*81, offset=8).reshape(81, 81)[::4, ::4]
    coarse = [(0, 0, grid.size, 0, struct.pack("<II", 21, 21) + grid.tobytes() + ground_plan(layers, tx, tz, 128))]
    coarse.append((6, 0, 128, 0, city_cover(parts, boxes)))
    # Reuse the surveyed water levels and the bridges from the detailed mesh: a bridge is a landmark seen from across
    # the river, so its deck, girders, piers and arch stay; lane paint, rails, lamp posts and lamps (thinner than a
    # pixel out here) go.
    for part in parts:
        if part[0] != 5:
            continue
        _, _, n, count, data = part
        colors = np.frombuffer(data, dtype="u1", count=n*4, offset=n*8).reshape(-1,4)
        indices = np.frombuffer(data, dtype="<u2", count=count, offset=n*12).reshape(-1,3)
        keep = np.isin(colors[:,3], BRIDGE_MATS + (M_WATER, M_PAVED))
        selected = indices[keep[indices[:,0]]]
        if len(selected):
            vertices, remap = np.unique(selected.ravel(), return_inverse=True)
            positions = np.frombuffer(data, dtype="<u2", count=n*4).reshape(-1,4)
            packed = positions[vertices].tobytes() + colors[vertices].tobytes() + remap.astype("<u2").tobytes()
            coarse.append((5, 0, len(vertices), remap.size, packed))

    coarse.extend(part for part in parts if part[0] == 1 and len(part) > 5 and part[5] == 3)
    directory = payload[:32 + 20*len(parts)]
    result = bytearray(struct.pack("<II", len(directory), len(coarse)) + directory)
    for kind, _, n, count, data, *_ in coarse:
        result.extend(struct.pack("<IIII", kind, n, count, len(data)))
        result.extend(data)
        result.extend(bytes(-len(result) % 4))
    return result


def build_leaf_payload(d, terrain, boxes, tx, tz):
    parts = []
    carve_water_beds(d, terrain)
    # level-0 grid sampled from its own terrain
    cols = 81; spacing = 12.0
    ix = np.arange(cols) * spacing - 480.0
    gx, gz = np.meshgrid(ix, ix)
    hs = terrain.at(gx, gz)
    hq = np.clip(np.rint(hs * 10.0), 0, 65535).astype(np.uint16)
    parts.append((0, 0, hq.size, 0, struct.pack("<II", cols, cols) + hq.tobytes() + ground_plan(d, tx, tz, 1024)))
    # base parts form the first contiguous block run so one Range request loads the whole ground/base layer
    parts.extend(build_grounds(d, terrain, tx, tz))
    parts.extend(build_trees(d, terrain, tx, tz))
    parts.extend(build_points(d, terrain, tx, tz))
    b = (d.get("structures") or {}).get("buildings") or []
    parts.extend(building_mesh_near(b, terrain, tx, tz))
    # building detail scales (mip chain): 1 = most buildings, 2 = larger, 3 = skyline including mid-rise apartment rows
    for sc in (1, 2, 3):
        kept = [bx for bx in boxes if (bx[8] >> 8) >= sc]
        parts.extend(box_mesh(kept, 480.0, sc))
    if (tx, tz) == (-12, 0):
        parts.extend(build_namsan_tower(terrain, tx, tz))
    parts.extend(build_roads(d, terrain, tx, tz))       # last: fetched only from close by
    return parts


CACHE = Path(__file__).resolve().parent / ".lqm-cache"

@contextmanager
def atomic_output(path):
    with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            yield stream
            stream.close()
            try:
                os.replace(temp, path)
            except PermissionError:
                # Windows may allow writing an existing file but deny renaming over it.
                if os.name != "nt" or not path.is_file():
                    raise
                with path.open("r+b") as dest, tempfile.TemporaryFile() as backup:
                    shutil.copyfileobj(dest, backup)
                    dest.seek(0)
                    try:
                        with temp.open("rb") as source:
                            shutil.copyfileobj(source, dest)
                        dest.truncate()
                        dest.flush()
                    except BaseException:
                        backup.seek(0)
                        dest.seek(0)
                        shutil.copyfileobj(backup, dest)
                        dest.truncate()
                        raise
        finally:
            stream.close()
            temp.unlink(missing_ok=True)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def save_cache(path, meta, data):
    with atomic_output(path) as stream:
        stream.write(json.dumps([meta, digest([meta, hashlib.sha256(data).hexdigest()])]).encode() + b"\n")
        stream.write(data)


def load_cache(path):
    try:
        with path.open("rb") as stream:
            meta, checksum = json.loads(stream.readline())
            data = stream.read()
        if digest([meta, hashlib.sha256(data).hexdigest()]) == checksum:
            return meta, data
    except (FileNotFoundError, ValueError, UnicodeError):
        pass
    return None


def build_textures(dirs, key):
    path = CACHE / ("atlas-" + key)
    cached = load_cache(path)
    if cached:
        return cached
    stored, raw, meta = TX.build_atlas(build_horizon(dirs))
    result = (len(raw), meta)
    save_cache(path, result, stored)
    return result, stored


def bridge_data(dirs, key):
    path = CACHE / ("bridges-" + key)
    cached = load_cache(path)
    if cached:
        return cached[0]
    find_arch_sites(dirs)
    sites = {name: [x, z, axis.tolist()] for name, (x,z,axis) in ARCH_SITES.items()}
    save_cache(path, (sites, DECK_HEIGHTS), b"")
    return sites, DECK_HEIGHTS


def init_worker(meta, sites, heights):
    global WALL_AVG, ROOF_AVG
    WALL_AVG, ROOF_AVG = meta["wall_avg"], meta["roof_avg"]
    ARCH_SITES.update(sites)
    DECK_HEIGHTS.update(heights)


def bake_tile(job):
    td, path = job
    PARTY_STATS[:] = [0, 0]
    GROUND_STATS.clear()
    p = tile_dir(td)
    layers = {}
    for f in os.listdir(p):
        if f.endswith(".json.gz"): layers[f.split("-")[0]] = json.load(gzip.open(os.path.join(p, f)))["data"]
    terrain = Terrain(layers["elevation"])
    tx, tz = [int(x) for x in td.split("_")]
    layers = drop_landmark_buildings(filter_sensitive_layers(layers, tx, tz))
    CUR_ORIGIN[0], CUR_ORIGIN[1] = tx * 960 + 480.0, tz * 960 + 480.0
    buildings = (layers.get("structures") or {}).get("buildings") or []
    assign_zones(buildings)
    boxes = building_boxes(buildings, terrain, WALL_AVG, ROOF_AVG)
    parts = build_leaf_payload(layers, terrain, boxes, tx, tz)
    payload, pc, bb = pack_payload(parts, 0, tx, tz)

    blocks = []
    sizes = []
    padded = payload + bytes(-len(payload) % BLK)
    for start in range(0, len(padded), BLK):
        raw = padded[start:start + BLK]
        compressed = zlib.compress(raw, 6, wbits=31)
        block = compressed if len(compressed) < BLK else raw
        blocks.append(block)
        sizes.append(len(block))
    overview = overview_tile(layers, terrain, parts, payload, tx, tz, boxes)
    save_cache(path, [pc, bb, len(payload), sizes, PARTY_STATS, GROUND_STATS], b"".join(blocks) + overview)


def pack_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    t0 = time.time()
    CACHE.mkdir(exist_ok=True)
    all_dirs = sorted({p.name for root in (SRC, SRC_EXTRA) if os.path.isdir(root) for p in Path(root).iterdir() if p.is_dir()})
    only = os.environ.get("LQM_ONLY")
    dirs = [td for td in all_dirs if not only or td in only.split(",")]
    if not dirs:
        raise ValueError("No matching tiles")
    # Layer filenames include the upstream content hash. Also track local edits.
    inputs = {}
    for td in all_dirs:
        inputs[td] = {}
        with os.scandir(tile_dir(td)) as files:
            for f in files:
                if f.name.endswith(".json.gz"):
                    info = f.stat()
                    inputs[td][f.name] = (info.st_size, info.st_mtime_ns)

    def layers(names, selected):
        return [(td, name, value) for td in selected for name, value in sorted(inputs[td].items())
                if name.split("-")[0] in names]

    version = [sys.version, np.__version__, earcut.__version__, zlib.ZLIB_RUNTIME_VERSION]
    texture_code = Path(TX.__file__).read_text(encoding="utf8")
    atlas_key = digest([version, texture_code, inspect.getsource(build_horizon), layers({"elevation"}, dirs)])
    code = Path(__file__).read_text(encoding="utf8")
    version += [RD.g.__version__, RD.g.geos_version_string, Path(RD.__file__).read_text(encoding="utf8")]
    output = Path(OUT).resolve()
    stamp = CACHE / ("output-" + digest(str(output)))
    signature = digest([version, code, texture_code, inputs, dirs, SENSITIVE_POLYS, sorted(LANDMARK_REPLACED), landmark_file_digest()])
    previous = load_cache(stamp)
    if previous and previous[0][0] == signature and output.is_file():
        if pack_hash(output) == previous[0][1]:
            print(f"PACK {OUT} up to date ({len(dirs)} tiles) in {time.time()-t0:.2f}s")
            return
    # Output and cache bookkeeping do not change any tile geometry.
    geometry = code.split("CACHE = Path(", 1)[0] + inspect.getsource(bake_tile)
    bridge_key = digest([version, geometry, layers({"mobility", "edge", "surface"}, all_dirs)])
    with ThreadPoolExecutor(2) as pool:
        atlas = pool.submit(build_textures, dirs, atlas_key)
        sites, heights = bridge_data(all_dirs, bridge_key)
        (atlas_size, meta), atlas_stored = atlas.result()
    shared = digest([version, geometry, texture_code, meta, sites, heights, SENSITIVE_POLYS, sorted(LANDMARK_REPLACED), landmark_file_digest()])
    def neighbours(td):
        x,z = map(int,td.split("_"))
        return layers({"structures","elevation"}, [k for k in all_dirs if max(abs(int(k.split("_")[0])-x),abs(int(k.split("_")[1])-z))<=1])
    jobs = [(td, CACHE / ("tile-" + digest([shared, td, inputs[td], neighbours(td)]))) for td in dirs]
    missing = [job for job in jobs if not job[1].exists()]
    workers = min(len(missing), int(os.environ.get("LQM_WORKERS", min(12, os.cpu_count() or 1))))
    print(f"cache {len(jobs)-len(missing)}/{len(jobs)}, workers {workers}, setup {time.time()-t0:.2f}s", flush=True)
    init_worker(meta, sites, heights)
    if workers > 1:
        with ProcessPoolExecutor(workers, initializer=init_worker, initargs=(meta, sites, heights)) as pool:
            for i, _ in enumerate(pool.map(bake_tile, missing), 1):
                if i % 20 == 0:
                    print(f"baked {i}/{len(missing)} in {time.time()-t0:.1f}s", flush=True)
    else:
        for job in missing:
            bake_tile(job)

    entries, data_blocks, block_meta = [], [], []
    total_party = [0, 0]
    ground_stats = []
    panorama = zlib.compressobj(4, wbits=31)
    overview = bytearray()
    for td, path in jobs:
        result = load_cache(path)
        if result is None:
            bake_tile((td, path))
            result = load_cache(path)
        (pc, bb, size, sizes, party, ground), data = result
        tx, tz = map(int, td.split("_"))
        total_party = [a+b for a,b in zip(total_party, party)]
        ground_stats.extend(ground)
        entries.append((0, tx, tz, pc, int((tx,tz)==(-12,0)), len(block_meta), len(sizes), size, bb))
        block_meta.extend((BLK, length, int(length < BLK)) for length in sizes)
        split = sum(sizes)
        data_blocks.append(data[:split])
        overview.extend(panorama.compress(data[split:]))
    overview.extend(panorama.flush())
    print(f"overview {len(overview)/1e6:.2f} MB")

    dir_buf = bytearray(struct.pack("<I", len(entries)))
    for level, tx, tz, partCount, fl, fb, nb, pb, bb in entries:
        dir_buf += struct.pack("<BxhhHHIIII6x", level, tx, tz, partCount, fl, fb, nb, pb, bb)
    table_buf = bytearray()
    for rawLen, storedLen, codec in block_meta:
        table_buf += struct.pack("<IIBB2x", rawLen, storedLen, codec, 0)

    dir_off = PAGE
    table_off = dir_off + len(dir_buf); table_off += (-table_off) % 16
    data_start = table_off + len(table_buf); data_start += (-data_start) % PAGE
    blocks_end = data_start + sum(m[1] for m in block_meta)
    atlas_off = blocks_end + (-blocks_end) % PAGE
    atlas_stored_len = len(atlas_stored)
    overview_off = atlas_off + atlas_stored_len
    file_bytes = overview_off + len(overview)
    header = struct.pack("<8sIIIIIIIIQQII", b"LQM1\0\0\0\0", 1, PAGE, BLK, len(entries), dir_off, len(dir_buf), table_off, len(table_buf), data_start, file_bytes, 960, 0)
    header += struct.pack("<QQQB7x", atlas_off, atlas_stored_len, atlas_size, 1)
    header += struct.pack("<QQ", overview_off, len(overview))
    header = header.ljust(PAGE, b"\0")
    with atomic_output(Path(OUT)) as f:
        f.write(header); f.write(dir_buf)
        f.write(b"\0" * (table_off - (dir_off + len(dir_buf))))
        f.write(table_buf)
        f.write(b"\0" * (data_start - (table_off + len(table_buf))))
        pos = data_start
        for b in data_blocks:
            f.write(b)
        pos = data_start + sum(m[1] for m in block_meta)
        f.write(b"\0" * (atlas_off - pos))
        f.write(atlas_stored)
        f.write(overview)
    save_cache(stamp, [signature, pack_hash(output)], b"")
    if dirs == all_dirs:        # what earlier versions of the code or the tiles left
        keep = {path.name for _, path in jobs} | {"atlas-" + atlas_key, "bridges-" + bridge_key}
        for old in CACHE.iterdir():
            if old.name.startswith(("tile-", "atlas-", "bridges-")) and old.name not in keep: old.unlink(missing_ok=True)
    raw_total = sum(m[0] for m in block_meta) + atlas_size
    comp_total = sum(m[1] for m in block_meta) + atlas_stored_len + len(overview)
    if ground_stats:
        print("ground verts max %d mean %d" % (max(ground_stats), sum(ground_stats) // len(ground_stats)))
    print(f"party walls {total_party[1]}/{total_party[0]} edges ({100.0*total_party[1]/max(1,total_party[0]):.1f}%)")
    print(f"PACK {OUT} {file_bytes/1e6:.2f} MB entries={len(entries)} (L0={len(entries)}) blocks={len(block_meta)} raw {raw_total/1e6:.2f}MB stored {comp_total/1e6:.2f}MB (atlas raw {atlas_size/1e6:.2f}MB stored {atlas_stored_len/1e6:.2f}MB) build {time.time()-t0:.1f}s")


if __name__ == "__main__":
    main()
