"""Always-loaded coarse basemap for wide views.

The 156 surveyed world tiles only cover an irregular 18x15 block of 960 m tiles; outside (and in the missing
corner tiles) the earlier basemap was a synthetic skirt, so the detailed terrain, city and rivers ended along
jagged stair-step lines.  This build fills a much wider rectangle around the city with real data:

  * elevation: AWS/Mapzen terrarium DEM tiles (z11, ~60 m) for the whole extension, bias-corrected against the
    surveyed 12 m DEM and cross-faded into it over ~1 km at the surveyed area's (jagged) edge, so hills and
    valleys continue past the data boundary;
  * water: OSM water polygons (natural=water / riverbank / reservoir, relations assembled incl. holes) over the
    wide area, at the same level rule as the tile grounds, drawn before the surveyed water so the tiles' own
    water wins where both exist;
  * land cover: OSM landuse/natural/leisure polygons rasterised to a coarse class map and sampled per vertex as
    (forest, urban, fields/green) weights so the basemap shader paints real woods, town and farmland patches
    instead of only procedural noise;
  * beyond the real-data rectangle a widening skirt with the old azimuth mountain-ring profile closes the horizon.

Output is gzip('LQB3', nv, ni, wvn, wi, terrain vertices (28 bytes: float32 xyz + normal, unorm8x4 cover),
uint32 terrain indices, float32 xyz water vertices, uint32 water indices) in basemap.bin.gz. (make_basemap_data.py fetches/caches the
terrarium and Overpass inputs under .lqm-cache/basemap).
"""
import os, sys, gzip, json, math
from pathlib import Path
import numpy as np
import mapbox_earcut as earcut
from PIL import Image, ImageDraw
import make_basemap_data as DATA
from skyline import skyline

SRC = os.environ.get("LQM_SRC") or str(Path(__file__).resolve().parent.parent / "LocationQuest" / "game-map" / "public" / "cities" / "seoul" / "tiles")
SRC_EXTRA = str(Path(__file__).resolve().parent / "tiles_extra")    # make_gap_tiles.py
def tile_dirs():
    return sorted((dd, os.path.join(root, dd)) for root in (SRC, SRC_EXTRA) if os.path.isdir(root) for dd in os.listdir(root))
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "basemap.bin.gz")
CACHE = DATA.CACHE
EXT = DATA.EXT                      # x0, x1, z0, z1 of the real far-field data rectangle
STEP = 480.0                        # basemap terrain grid spacing (source 12 m DEM is sampled to this)
CELL = 64.0                         # land-cover raster cell
SIMPLIFY_M = 24.0                   # OSM water ring decimation distance
MIN_WATER_AREA = 4000.0             # m^2; smaller ponds vanish at basemap scale


def pts_in_ring(ring, xs, zs):
    hit = np.zeros(xs.shape, dtype=bool)
    n = len(ring); j = n - 1
    with np.errstate(divide="ignore", invalid="ignore"):
        for i in range(n):
            xi, zi = ring[i]; xj, zj = ring[j]
            hit ^= ((zi > zs) != (zj > zs)) & (xs < (xj - xi) * (zs - zi) / (zj - zi) + xi)
            j = i
    return hit


def ring_area(ring):
    x = np.asarray([p[0] for p in ring]); z = np.asarray([p[1] for p in ring])
    return 0.5 * abs(float(np.dot(x, np.roll(z, -1)) - np.dot(z, np.roll(x, -1))))


def simplify_ring(ring, tol):
    """Drop points closer than tol to the last kept point; always keeps a closed-enough outline."""
    if len(ring) < 8: return ring
    out = [ring[0]]; tol2 = tol * tol
    for p in ring[1:]:
        dx = p[0] - out[-1][0]; dz = p[1] - out[-1][1]
        if dx * dx + dz * dz >= tol2: out.append(p)
    if len(out) > 3 and (out[-1][0] - out[0][0]) ** 2 + (out[-1][1] - out[0][1]) ** 2 < tol2: out.pop()
    return out if len(out) >= 3 else ring


def require_cache():
    need = [os.path.join(CACHE, "dem", "11"), os.path.join(CACHE, "osm_water.json"), os.path.join(CACHE, "osm_landcover.json")]
    if not all(os.path.exists(p) for p in need):
        raise SystemExit("basemap source cache missing under %s -- run `python make_basemap_data.py` once (needs network)" % CACHE)


# ------------------------------------------------------------------ source tiles
def load_source():
    tiles = []; tile_set = set()
    for dd, p in tile_dirs():
        if not os.path.isdir(p) or "_" not in dd: continue
        try: tx, tz = [int(x) for x in dd.split("_")]
        except ValueError: continue
        f = next((x for x in os.listdir(p) if x.startswith("elevation")), None)
        if not f: continue
        tiles.append((tx, tz, json.load(gzip.open(os.path.join(p, f)))["data"])); tile_set.add((tx, tz))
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
    X1 = X0 + (nx - 1) * 12.0; Z1 = Z0 + (nz - 1) * 12.0
    return H, X0, Z0, X1, Z1, tile_set


# ------------------------------------------------------------------ terrarium DEM sampler
def load_terr():
    root = os.path.join(CACHE, "dem", "11")
    tex = {}
    for tx in os.listdir(root):
        for fn in os.listdir(os.path.join(root, tx)):
            im = np.asarray(Image.open(os.path.join(root, tx, fn)).convert("RGB"), dtype=np.float64)
            tex[(int(tx), int(fn[:-4]))] = im[:, :, 0] * 256.0 + im[:, :, 1] + im[:, :, 2] / 256.0 - 32768.0
    def terr(wx, wz):
        wx = np.asarray(wx, dtype=np.float64); wz = np.asarray(wz, dtype=np.float64)
        lon = DATA.LON0 + wx * DATA.KX; lat = DATA.LAT0 - wz * DATA.KZ
        n = 2048.0
        x = (lon + 180.0) / 360.0 * n
        y = (1.0 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) / 2.0 * n
        tx = np.floor(x).astype(int); ty = np.floor(y).astype(int)
        px = (x - tx) * 256.0 - 0.5; py = (y - ty) * 256.0 - 0.5
        out = np.zeros(wx.shape, dtype=np.float64)
        for txx, tyy in np.unique(np.stack([tx.ravel(), ty.ravel()], axis=1), axis=0):
            m = (tx == txx) & (ty == tyy); h = tex.get((int(txx), int(tyy)))
            if h is None: continue
            ix = np.clip(np.floor(px[m]).astype(int), 0, 254); iy = np.clip(np.floor(py[m]).astype(int), 0, 254)
            fx = np.clip(px[m] - ix, 0.0, 1.0); fy = np.clip(py[m] - iy, 0.0, 1.0)
            out[m] = (h[iy, ix] * (1 - fx) + h[iy, ix + 1] * fx) * (1 - fy) + (h[iy + 1, ix] * (1 - fx) + h[iy + 1, ix + 1] * fx) * fy
        return out
    return terr


def main():
    require_cache()
    H, SX0, SZ0, SX1, SZ1, tile_set = load_source()
    nx = H.shape[1]; nz = H.shape[0]
    terr = load_terr()

    def sample_src(wx, wz):
        fx = np.clip((np.asarray(wx, dtype=np.float64) - SX0) / 12.0, 0.0, nx - 1.001)
        fz = np.clip((np.asarray(wz, dtype=np.float64) - SZ0) / 12.0, 0.0, nz - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int)
        tx_ = fx - ix; tz_ = fz - iz
        return (H[iz, ix] * (1 - tx_) + H[iz, ix + 1] * tx_) * (1 - tz_) + (H[iz + 1, ix] * (1 - tx_) + H[iz + 1, ix + 1] * tx_) * tz_

    def covered(wx, wz):
        tx = np.floor(np.asarray(wx, dtype=np.float64) / 960.0).astype(int)
        tz = np.floor(np.asarray(wz, dtype=np.float64) / 960.0).astype(int)
        return np.array([(int(a), int(b)) in tile_set for a, b in zip(tx.ravel(), tz.ravel())], dtype=bool).reshape(tx.shape)

    # ---- terrarium bias correction vs the surveyed DEM: coarse median difference field, constant outside
    xs_b = np.linspace(SX0, SX1, 25); zs_b = np.linspace(SZ0, SZ1, 23)
    bx = np.arange(SX0 + 120, SX1 - 120, 240.0); bz = np.arange(SZ0 + 120, SZ1 - 120, 240.0)
    BGX, BGZ = np.meshgrid(bx, bz)
    b_cov = covered(BGX, BGZ); b_hs = sample_src(BGX, BGZ); b_d = terr(BGX, BGZ) - b_hs
    b_ok = b_cov & (b_hs > 3.0) & (np.abs(b_d) < 120.0)
    ix_b = np.clip(np.digitize(BGX[b_ok], xs_b) - 1, 0, len(xs_b) - 2)
    iz_b = np.clip(np.digitize(BGZ[b_ok], zs_b) - 1, 0, len(zs_b) - 2)
    field = np.full((len(zs_b) - 1, len(xs_b) - 1), np.nan)
    for j in range(len(zs_b) - 1):
        for i in range(len(xs_b) - 1):
            m = (ix_b == i) & (iz_b == j)
            if m.sum() >= 6: field[j, i] = float(np.median(b_d[b_ok][m]))
    glob = float(np.nanmedian(field))
    field = np.where(np.isnan(field), glob, field)
    ker = np.exp(-0.5 * (np.arange(-2, 3) / 1.2) ** 2); ker /= ker.sum()
    field = np.apply_along_axis(lambda r: np.convolve(np.pad(r, 2, mode="edge"), ker, mode="valid"), 1, field)
    field = np.apply_along_axis(lambda r: np.convolve(np.pad(r, 2, mode="edge"), ker, mode="valid"), 0, field)
    b_xc = (xs_b[:-1] + xs_b[1:]) / 2.0; b_zc = (zs_b[:-1] + zs_b[1:]) / 2.0
    b_dx = b_xc[1] - b_xc[0]; b_dz = b_zc[1] - b_zc[0]
    def bias(wx, wz):
        fx = np.clip((np.asarray(wx, dtype=np.float64) - b_xc[0]) / b_dx, 0.0, len(b_xc) - 1.001)
        fz = np.clip((np.asarray(wz, dtype=np.float64) - b_zc[0]) / b_dz, 0.0, len(b_zc) - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int)
        tx_ = fx - ix; tz_ = fz - iz
        return (field[iz, ix] * (1 - tx_) + field[iz, ix + 1] * tx_) * (1 - tz_) + (field[iz + 1, ix] * (1 - tx_) + field[iz + 1, ix + 1] * tx_) * tz_

    def h_terr(wx, wz):
        return terr(wx, wz) - bias(wx, wz)

    def h_ground(wx, wz):
        """Combined heightfield: surveyed 12 m DEM where tiles exist, bias-corrected terrarium elsewhere."""
        h = h_terr(wx, wz)
        cov = covered(wx, wz)
        if np.any(cov): h = np.where(cov, sample_src(wx, wz), h)
        return h

    # ---- terrain grid: uniform 240 m over EXT, widening skirt outside up to 60 km
    gx_ext = np.arange(EXT[0], EXT[1] + 1.0, STEP)
    gz_ext = np.arange(EXT[2], EXT[3] + 1.0, STEP)
    cx = (SX0 + SX1) / 2.0; cz = (SZ0 + SZ1) / 2.0
    def skirt(lo, hi, center):
        left = []; sv = 360.0
        while abs((lo - sv) - center) <= 60000.0: left.append(lo - sv); sv *= 1.55
        right = []; sv = 360.0
        while abs((hi + sv) - center) <= 60000.0: right.append(hi + sv); sv *= 1.55
        return sorted(left), sorted(right)
    lx, rx = skirt(EXT[0], EXT[1], cx); lz, rz = skirt(EXT[2], EXT[3], cz)
    gx_ = np.asarray(lx + list(gx_ext) + rx); gz_ = np.asarray(lz + list(gz_ext) + rz)
    NX, NZ = len(gx_), len(gz_)

    # smooth cross-fade weight from the surveyed DEM to the terrarium DEM around the jagged tile coverage
    pad = 6
    sx = np.arange(SX0 - pad * STEP, SX1 + pad * STEP + 1.0, STEP)
    sz = np.arange(SZ0 - pad * STEP, SZ1 + pad * STEP + 1.0, STEP)
    SGX, SGZ = np.meshgrid(sx, sz)
    sw = covered(SGX, SGZ).astype(np.float64)
    k1 = np.exp(-0.5 * (np.arange(-3, 4) / 1.8) ** 2); k1 /= k1.sum()
    sw = np.apply_along_axis(lambda r: np.convolve(np.pad(r, 3, mode="constant"), k1, mode="valid"), 1, sw)
    sw = np.apply_along_axis(lambda r: np.convolve(np.pad(r, 3, mode="constant"), k1, mode="valid"), 0, sw)
    def src_weight(wx, wz):
        fx = np.clip((wx - sx[0]) / STEP, 0.0, len(sx) - 1.001); fz = np.clip((wz - sz[0]) / STEP, 0.0, len(sz) - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int); ax = fx - ix; az = fz - iz
        return (sw[iz, ix] * (1 - ax) + sw[iz, ix + 1] * ax) * (1 - az) + (sw[iz + 1, ix] * (1 - ax) + sw[iz + 1, ix + 1] * ax) * az

    W = 2048
    az = (np.arange(W, dtype=np.float64) + 0.5) / W * 2.0 * np.pi - np.pi
    north = 0.5 - 0.5 * np.cos(az)
    ridge = 0.5 + 0.25 * np.sin(az * 5.0 + 0.4) + 0.17 * np.sin(az * 11.0 + 1.7) + 0.12 * np.sin(az * 23.0 + 0.3) + 0.10 * np.sin(az * 47.0 + 2.1)
    ridge = np.clip(ridge, 0.0, 1.0)
    tan_far = np.tan(0.006 + (0.010 + 0.018 * north) * ridge + 0.004 * north)

    GX_, GZ_ = np.meshgrid(gx_, gz_)
    in_ext = (GX_ >= EXT[0] - 1e-6) & (GX_ <= EXT[1] + 1e-6) & (GZ_ >= EXT[2] - 1e-6) & (GZ_ <= EXT[3] + 1e-6)
    EGX, EGZ = np.meshgrid(gx_ext, gz_ext)
    h_ext_t = h_terr(EGX, EGZ)
    w_src = src_weight(EGX, EGZ)
    h_src = np.where(covered(EGX, EGZ), sample_src(EGX, EGZ), h_ext_t)
    GY_ext = w_src * h_src + (1.0 - w_src) * h_ext_t

    GY = np.zeros((NZ, NX), dtype=np.float64)
    # inside EXT: bilinear lookup into GY_ext (grid points align exactly, use nearest for safety)
    ii = np.clip(np.round((GX_ - EXT[0]) / STEP).astype(int), 0, EGX.shape[1] - 1)
    jj = np.clip(np.round((GZ_ - EXT[2]) / STEP).astype(int), 0, EGX.shape[0] - 1)
    GY[in_ext] = GY_ext[jj[in_ext], ii[in_ext]]
    for j in range(NZ):
        for i in range(NX):
            if in_ext[j, i]: continue
            wx = float(gx_[i]); wz = float(gz_[j])
            cnx = min(max(wx, EXT[0]), EXT[1]); cnz = min(max(wz, EXT[2]), EXT[3])
            fi = (cnx - EXT[0]) / STEP; fj = (cnz - EXT[2]) / STEP
            i0 = min(int(math.floor(fi)), GY_ext.shape[1] - 2); j0 = min(int(math.floor(fj)), GY_ext.shape[0] - 2)
            ax = fi - i0; az_ = fj - j0
            hn = (GY_ext[j0, i0] * (1 - ax) + GY_ext[j0, i0 + 1] * ax) * (1 - az_) + (GY_ext[j0 + 1, i0] * (1 - ax) + GY_ext[j0 + 1, i0 + 1] * ax) * az_
            dxo = max(EXT[0] - wx, 0.0, wx - EXT[1]); dzo = max(EXT[2] - wz, 0.0, wz - EXT[3])
            dout = math.hypot(dxo, dzo); d = math.hypot(wx - cx, wz - cz)
            a = math.atan2(wx - cx, wz - cz)
            k = int(math.floor((a + math.pi) / (2.0 * math.pi) * W)) % W
            rise = min(1.0, max(0.0, (d - 7500.0) / 22000.0))
            ys = 6.0 + d * float(tan_far[k]) * (rise ** 0.85)
            w = min(1.0, max(0.0, dout / 2500.0)); w = w * w * (3.0 - 2.0 * w)
            GY[j, i] = hn * (1.0 - w) + ys * w

    # ---- OSM land cover raster (forest / urban / fields-green)
    COV_NAMES = {
        1: {("landuse", "forest"), ("natural", "wood"), ("natural", "scrub"), ("natural", "heath"), ("leisure", "nature_reserve"), ("landuse", "military")},
        2: {("landuse", "residential"), ("landuse", "commercial"), ("landuse", "retail"), ("landuse", "industrial"), ("landuse", "construction"),
            ("landuse", "railway"), ("landuse", "landfill"), ("landuse", "quarry"), ("landuse", "village")},
        3: {("landuse", "farmland"), ("landuse", "farmyard"), ("landuse", "orchard"), ("landuse", "meadow"), ("landuse", "grass"), ("landuse", "cemetery"),
            ("landuse", "recreation_ground"), ("natural", "grassland"), ("natural", "wetland"), ("natural", "sand"), ("natural", "beach"), ("natural", "bare_rock"),
            ("leisure", "park"), ("leisure", "golf_course"), ("leisure", "pitch"), ("leisure", "garden")},
    }
    def cov_class(tags):
        for k, v in [("landuse", None), ("natural", None), ("leisure", None)]:
            val = (tags or {}).get(k)
            if val:
                for c, keys in COV_NAMES.items():
                    if (k, val) in keys: return c
        return 0
    def w_of(pts):
        return [((p[1] - DATA.LON0) / DATA.KX, (DATA.LAT0 - p[0]) / DATA.KZ) for p in pts]  # pts = (lat, lon)
    def stitch(ways):
        segs = [list(w) for w in ways if len(w) >= 2]; rings = []
        def near(a, b): return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 <= 1e-10  # ~1 m in degrees
        while segs:
            cur = segs.pop(0)
            while not (len(cur) > 3 and near(cur[0], cur[-1])):
                found = False
                for k, s in enumerate(segs):
                    if near(cur[-1], s[0]): cur = cur + s[1:]; segs.pop(k); found = True; break
                    if near(cur[-1], s[-1]): cur = cur + s[::-1][1:]; segs.pop(k); found = True; break
                if not found:
                    for k, s in enumerate(segs):
                        if near(cur[0], s[-1]): cur = s[:-1] + cur; segs.pop(k); found = True; break
                        if near(cur[0], s[0]): cur = s[::-1][:-1] + cur; segs.pop(k); found = True; break
                if not found: break
            if len(cur) > 3 and near(cur[0], cur[-1]): rings.append(cur[:-1])
        return rings

    W_px = int(math.ceil((EXT[1] - EXT[0]) / CELL)); H_px = int(math.ceil((EXT[3] - EXT[2]) / CELL))
    lc_img = Image.new("L", (W_px, H_px), 0); draw = ImageDraw.Draw(lc_img)
    lc_polys = []
    parcels, exclusions = [], []
    lc_json = json.load(open(os.path.join(CACHE, "osm_landcover.json"), encoding="utf-8"))
    def to_px(ring):
        return [((wx - EXT[0]) / CELL, (wz - EXT[2]) / CELL) for wx, wz in ring]
    def add_poly(outer_ll, holes_ll, cls, tags, osm_id):
        if cls == 0: return
        outer = w_of(outer_ll)
        xs = [p[0] for p in outer]; zs = [p[1] for p in outer]
        if max(xs) < EXT[0] or min(xs) > EXT[1] or max(zs) < EXT[2] or min(zs) > EXT[3]: return
        area = (max(xs) - min(xs)) * (max(zs) - min(zs))
        holes = [w_of(h) for h in holes_ll]
        if tags.get("landuse") in ("residential", "commercial", "retail", "industrial"):
            parcels.append((area, outer, holes, tags, osm_id))
        elif cls in (1,3) or tags.get("landuse") == "railway":
            exclusions.append(outer)
        if area < 1600.0 and cls != 1: return
        lc_polys.append((area, outer, holes, cls))
    for e in lc_json["elements"]:
        tags = e.get("tags") or {}; cls = cov_class(tags)
        if cls == 0: continue
        if e["type"] == "way":
            g = e.get("geometry") or []
            if len(g) >= 4: add_poly([(p["lat"], p["lon"]) for p in g], [], cls, tags, e["id"])
        elif e["type"] == "relation" and tags.get("type") == "multipolygon":
            outer_w = [[(p["lat"], p["lon"]) for p in m["geometry"]] for m in e.get("members") or [] if m.get("role") == "outer" and m.get("geometry")]
            inner_w = [[(p["lat"], p["lon"]) for p in m["geometry"]] for m in e.get("members") or [] if m.get("role") == "inner" and m.get("geometry")]
            outers = stitch(outer_w); inners = stitch(inner_w)
            for o in outers:
                holes = []
                for h in inners:
                    hw = w_of(h)
                    if hw and pts_in_ring(w_of(o), np.array([hw[0][0]]), np.array([hw[0][1]]))[0]: holes.append(h)
                add_poly(o, holes, cls, tags, e["id"])
    lc_polys.sort(key=lambda p: -p[0])
    for area, outer, holes, cls in lc_polys:
        draw.polygon(to_px(outer), fill=cls)
        for h in holes: draw.polygon(to_px(h), fill=0)
    del lc_json
    lc = np.asarray(lc_img, dtype=np.uint8)
    lc_onehot = [(lc == c).astype(np.float64) for c in (1, 2, 3)]
    def sample_cover(wx, wz):
        fx = np.clip((wx - EXT[0]) / CELL - 0.5, 0.0, W_px - 1.001); fz = np.clip((wz - EXT[2]) / CELL - 0.5, 0.0, H_px - 1.001)
        ix = np.floor(fx).astype(int); iz = np.floor(fz).astype(int); ax = fx - ix; az_ = fz - iz
        out = []
        for ch in lc_onehot:
            out.append((ch[iz, ix] * (1 - ax) + ch[iz, ix + 1] * ax) * (1 - az_) + (ch[iz + 1, ix] * (1 - ax) + ch[iz + 1, ix + 1] * ax) * az_)
        return np.stack(out, axis=-1)
    cover = sample_cover(GX_, GZ_)
    cover[~in_ext] = 0.0

    # ---- terrain vertices: pos f32x3 + normal f32x3 + cover (forest, urban, green, 0) unorm8x4 = 28 bytes
    dGz, dGx = np.gradient(GY, gz_, gx_)
    ln = np.sqrt(dGx * dGx + 1.0 + dGz * dGz)
    nv = NX * NZ
    vdt = np.dtype([("p", "<f4", 3), ("n", "<f4", 3), ("c", "u1", 4)])
    assert vdt.itemsize == 28
    tb = np.zeros(nv, dtype=vdt)
    tb["p"] = np.stack([GX_, GY, GZ_], axis=2).reshape(-1, 3)
    tb["n"] = np.stack([-dGx / ln, 1.0 / ln, -dGz / ln], axis=2).reshape(-1, 3)
    tb["c"][:, :3] = np.clip(np.round(cover * 255.0), 0, 255).astype(np.uint8).reshape(-1, 3)
    verts = tb.tobytes()
    itri = np.empty(((NZ - 1) * (NX - 1) * 6,), dtype="<u4")
    o = 0
    for j in range(NZ - 1):
        row = j * NX
        for i in range(NX - 1):
            a = row + i; b = a + 1; c = a + NX; d = c + 1
            itri[o] = a; itri[o + 1] = c; itri[o + 2] = b
            itri[o + 3] = b; itri[o + 4] = c; itri[o + 5] = d; o += 6

    # ---- water mesh: OSM water polygons first, surveyed tile water last (wins inside the surveyed area)
    wverts = []; widx = []; wpoly = 0
    def emit_poly(rings, level):
        nonlocal wpoly
        flat = []; ends = []
        for rg in rings:
            for q in rg: flat.append((q[0], q[1]))
            ends.append(len(flat))
        if len(flat) < 3: return
        tris = earcut.triangulate_float64(np.asarray(flat, dtype=np.float64), np.asarray(ends, dtype=np.uint32))
        if len(tris) == 0: return
        base = len(wverts) // 3
        for wx_, wz_ in flat: wverts.extend((wx_, level, wz_))
        widx.extend(int(t) + base for t in tris)
        wpoly += 1

    def water_level(rings):
        ring = rings[0]; xs = [p[0] for p in ring]; zs = [p[1] for p in ring]
        x0, x1, z0, z1 = min(xs), max(xs), min(zs), max(zs)
        step = max(6.0, min(x1 - x0, z1 - z0) / 12.0)
        gxs, gzs = np.meshgrid(np.arange(x0, x1 + step, step), np.arange(z0, z1 + step, step))
        inside = pts_in_ring(ring, gxs, gzs)
        for h in rings[1:]: inside &= ~pts_in_ring(h, gxs, gzs)
        gwx = gxs[inside]; gwz = gzs[inside]
        samp = np.concatenate([h_ground(gwx, gwz) if len(gwx) else np.zeros(0), h_ground(np.asarray(xs), np.asarray(zs))])
        lo, hi = float(np.percentile(samp, 8)), float(np.percentile(samp, 60))
        return lo + 0.35 if hi - lo < 2.5 else float(np.median(samp)) + 0.35

    wj = json.load(open(os.path.join(CACHE, "osm_water.json"), encoding="utf-8"))
    osm_polys = []
    for e in wj["elements"]:
        tags = e.get("tags") or {}
        if tags.get("natural") == "coastline": continue
        if e["type"] == "way":
            g = e.get("geometry") or []
            if len(g) >= 4:
                r = w_of([(p["lat"], p["lon"]) for p in g[:-1]])
                osm_polys.append(([r], []))  # outer, holes
        elif e["type"] == "relation":
            outer_w = [[(p["lat"], p["lon"]) for p in m["geometry"]] for m in e.get("members") or [] if m.get("role") == "outer" and m.get("geometry")]
            inner_w = [[(p["lat"], p["lon"]) for p in m["geometry"]] for m in e.get("members") or [] if m.get("role") == "inner" and m.get("geometry")]
            outers = [w_of(r) for r in stitch(outer_w)]; inners = [w_of(r) for r in stitch(inner_w)]
            for o in outers:
                holes = []
                for h in inners:
                    if h and pts_in_ring(o, np.array([h[0][0]]), np.array([h[0][1]]))[0]: holes.append(h)
                osm_polys.append(([o], holes))
    del wj
    import collections
    # draw larger first so smaller ponds/streams stay on top where polygons overlap
    def parea(o):
        xs = [p[0] for p in o]; zs = [p[1] for p in o]
        return (max(xs) - min(xs)) * (max(zs) - min(zs))
    osm_polys.sort(key=lambda p: -parea(p[0][0]))
    for outers, holes in osm_polys:
        r = outers[0]
        xs = [p[0] for p in r]; zs = [p[1] for p in r]
        if max(xs) < EXT[0] - 50 or min(xs) > EXT[1] + 50 or max(zs) < EXT[2] - 50 or min(zs) > EXT[3] + 50: continue
        # OSM water wholly inside the surveyed tile coverage duplicates the tiles' own water polygons
        if covered(np.asarray(xs), np.asarray(zs)).all(): continue
        rings = []
        for g in [r] + holes:
            s = simplify_ring(g, SIMPLIFY_M)
            if len(s) >= 3: rings.append(s)
        if not rings: continue
        if ring_area(rings[0]) < MIN_WATER_AREA: continue
        emit_poly(rings, water_level(rings))

    # surveyed surface water from every tile (drawn after OSM water: it wins where the tile area has its own water)
    for dd, p in tile_dirs():
        if not os.path.isdir(p) or "_" not in dd: continue
        try: tx, tz = [int(x) for x in dd.split("_")]
        except ValueError: continue
        f = next((x for x in os.listdir(p) if x.startswith("surface")), None)
        if not f: continue
        for it in (json.load(gzip.open(os.path.join(p, f)))["data"].get("water") or []):
            r = it.get("ring") or []
            pts = [(float(q[0]), float(q[1])) for q in r]
            if len(pts) > 1 and abs(pts[0][0] - pts[-1][0]) < 1e-6 and abs(pts[0][1] - pts[-1][1]) < 1e-6: pts = pts[:-1]
            if len(pts) < 3: continue
            holes = []
            for h in it.get("holes") or []:
                hp = [(float(q[0]), float(q[1])) for q in h]
                if len(hp) > 1 and abs(hp[0][0] - hp[-1][0]) < 1e-6 and abs(hp[0][1] - hp[-1][1]) < 1e-6: hp = hp[:-1]
                if len(hp) >= 3: holes.append(hp)
            cx = tx * 960 + 480.0; cz = tz * 960 + 480.0
            rings = [[(q[0] + cx, q[1] + cz) for q in rg] for rg in [pts] + holes]
            emit_poly(rings, water_level(rings))

    wv = np.asarray(wverts, dtype="<f4"); wi = np.asarray(widx, dtype="<u4")
    # Keep the surveyed portion as a colour underlay. Outer hills occlude the skyline.
    cells = itri.reshape(-1,6)
    mid_x = (gx_[1:] + gx_[:-1]) / 2
    mid_z = (gz_[1:] + gz_[:-1]) / 2
    inside = covered(*np.meshgrid(mid_x, mid_z)).ravel()
    # Seonyudo (islands.bin) runs past the last tile: its cells must not hide it either.
    mx, mz = np.meshgrid(mid_x, mid_z)
    inside |= ((mx > -19460 - STEP/2) & (mx < -19200 + STEP/2) & (mz > 1480 - STEP/2) & (mz < 1870 + STEP/2)).ravel()
    itri = np.concatenate((cells[inside], cells[~inside])).ravel()
    underlay_count = int(inside.sum()) * 6
    raw = (b"LQB3" + int(nv).to_bytes(4, "little") + int(len(itri)).to_bytes(4, "little")
           + int(len(wv) // 3).to_bytes(4, "little") + int(len(wi)).to_bytes(4, "little")
           + verts + itri.tobytes() + wv.tobytes() + wi.tobytes())
    towers = skyline(parcels, exclusions, osm_polys, tile_set, EXT, GY_ext, STEP)
    raw += b"SKY1" + underlay_count.to_bytes(4, "little") + towers
    stored = gzip.compress(raw, 9)
    with open(OUT, "wb") as f: f.write(stored)
    print("basemap %dx%d verts=%d tris=%d x %.0f..%.0f z %.0f..%.0f | water polys=%d (tris=%d) verts=%d | "
          "cover cells f/u/g=%d/%d/%d | raw %.2fMB stored %.2fMB -> %s" % (
          NX, NZ, nv, len(itri) // 3, gx_[0], gx_[-1], gz_[0], gz_[-1], wpoly, len(wi) // 3, len(wv) // 3,
          int((lc == 1).sum()), int((lc == 2).sum()), int((lc == 3).sum()),
          len(raw) / 1e6, len(stored) / 1e6, OUT))


if __name__ == "__main__":
    main()
