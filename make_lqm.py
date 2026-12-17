import sys, os, gzip, json, struct, math, time, zlib, hashlib, re
sys.stdout.reconfigure(encoding="utf-8")
import numpy as np
import mapbox_earcut as earcut
import textures as TX

SRC = r"C:/workspace\LocationQuest\game-map\public\cities\seoul\tiles"
OUT = r"C:/workspace\lqm-viewer\seoul.lqm"
PAGE = 4096
BLK = 65536
YMAX = 1024.0
CHUNK_V = 60000
MARGIN = 160.0
MAXLEVEL = 3
PCOLS = {1: 41, 2: 21, 3: 11}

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

def quant_lin(v):
    return np.clip(np.rint(np.asarray(v, dtype=np.float64) / 0.05), 0, 65535).astype(np.uint16)

class FacadeBuilder:
    """Near-building mesh: 16B interleaved vertex (pos unorm16x4 + facade unorm16x4).
    facade = (u m / 0.05, v m / 0.05, matId | seed<<6, kind: 0 wall / 1 roof / 2 box LOD rgb)."""
    def __init__(self, half=480.0):
        self.half = half; self.chunks = []; self._new()
    def _new(self):
        self.x = []; self.y = []; self.z = []; self.u = []; self.v = []; self.attr = []; self.kind = []; self.idx = []; self.n = 0
    def add(self, xs, ys, zs, us, vs, tris, mat_id, seed, kind):
        xs = np.asarray(xs); ys = np.asarray(ys); zs = np.asarray(zs); us = np.asarray(us); vs = np.asarray(vs)
        tris = np.asarray(tris, dtype=np.int64).reshape(-1, 3)
        if len(xs) == 0 or len(tris) == 0: return
        if self.n + len(xs) > CHUNK_V:
            self.flush(); base = 0
        else: base = self.n
        self.x.append(xs); self.y.append(ys); self.z.append(zs); self.u.append(us); self.v.append(vs)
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
        pos = np.stack([quant(x, self.half), qy(y), quant(z, self.half), np.zeros(n, dtype=np.uint16)], axis=1).astype("<u2")
        fac = np.stack([quant_lin(u), quant_lin(v), attr, kind], axis=1).astype("<u2")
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
        self.x = []; self.y = []; self.z = []; self.rgb = []; self.idx = []; self.n = 0
    def add(self, xs, ys, zs, rgbs, tris):
        xs = np.asarray(xs); ys = np.asarray(ys); zs = np.asarray(zs); rgbs = np.asarray(rgbs, dtype=np.float64)
        tris = np.asarray(tris, dtype=np.int64).reshape(-1, 3)
        if len(xs) == 0 or len(tris) == 0: return
        if self.n + len(xs) > CHUNK_V:
            self.flush(); base = 0
        else: base = self.n
        self.x.append(xs); self.y.append(ys); self.z.append(zs); self.rgb.append(rgbs)
        self.idx.append((tris + base).astype(np.uint16).ravel())
        self.n += len(xs)
    def flush(self):
        if not self.x: self._new(); return
        x = np.concatenate(self.x); y = np.concatenate(self.y); z = np.concatenate(self.z); rgb = np.concatenate(self.rgb)
        idx = np.concatenate(self.idx); n = len(x)
        pos = np.stack([quant(x, self.half), qy(y), quant(z, self.half), np.zeros(n, dtype=np.uint16)], axis=1).astype("<u2")
        c16 = np.clip(np.rint(rgb * 65535.0), 0, 65535).astype(np.uint16)
        fac = np.stack([c16[:, 0], c16[:, 1], c16[:, 2], np.full(n, 2, dtype=np.uint16)], axis=1).astype("<u2")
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
    wall_layer = TX.WALL_HANOK if roof == "hanok" else style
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
    return {"outer": outer, "holes": holes, "style": style, "wall_layer": wall_layer, "roof_mid": roof_mid,
            "seed": seed, "shape": shape, "rise": rise, "frame": fr}

def building_boxes(items, terrain, wall_avg, roof_avg):
    """leaf-local boxes relative to tile centre: (x0,x1,z0,z1,base,top, wall_linear_rgb, roof_linear_rgb)."""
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
        wrgb = wall_avg[info["wall_layer"]]
        rrgb = roof_avg[info["roof_mid"] - 12]
        out.append((x0, x1, z0, z1, baseY - 0.3, baseY + h, wrgb, rrgb))
    return out

def box_mesh(boxes, half, scale=0):
    bb = ColorBoxBuilder(half, scale)
    for (x0, x1, z0, z1, base, top, wrgb, rrgb) in boxes:
        xs = np.array([x0, x1, x1, x0, x0, x1, x1, x0, x0, x1, x1, x0], dtype=np.float64)
        zs = np.array([z0, z0, z1, z1, z0, z0, z1, z1, z0, z0, z1, z1], dtype=np.float64)
        ys = np.array([base, base, base, base, top, top, top, top, top, top, top, top], dtype=np.float64)
        rgbs = np.array([wrgb] * 8 + [rrgb] * 4, dtype=np.float64)
        tris = np.array([[0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7], [8, 9, 10], [8, 10, 11]], dtype=np.int64)
        bb.add(xs, ys, zs, rgbs, tris)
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
    def vm(y): return ((y - baseY) / storey_h) * 3.2 + 8.0
    xs = []; ys = []; zs = []; us = []; vs = []; tris = []
    def emit(verts, itris):
        o = len(xs)
        for (t, n, y, uu, vv) in verts:
            x, z = world(t, n)
            xs.append(x); zs.append(z); ys.append(y); us.append(uu); vs.append(vv)
        for tr in itris: tris.append((o + tr[0], o + tr[1], o + tr[2]))

    if shape == "gable":
        ov = min(0.42, 0.12 * d + 0.18); ot = 0.16
        te0, te1 = t0 - ot, t1 + ot
        nlo, nhi = n0 - ov, n1 + ov
        uL = w + 2 * ot
        vL = math.hypot(nc - nlo, rise)
        emit([(te0, nlo, roof_y, 0.0, 0.0), (te1, nlo, roof_y, uL, 0.0), (te1, nc, top_y, uL, vL), (te0, nc, top_y, 0.0, vL)], [(0, 1, 2), (0, 2, 3)])
        emit([(te1, nhi, roof_y, 0.0, 0.0), (te0, nhi, roof_y, uL, 0.0), (te0, nc, top_y, uL, vL), (te1, nc, top_y, 0.0, vL)], [(0, 1, 2), (0, 2, 3)])
        fb.add(xs, ys, zs, us, vs, np.array(tris, dtype=np.int64), roof_mat, seed, 1)
        # gable end walls continue the facade texture above the eave
        for t_end in (t0, t1):
            gx = []; gy = []; gz = []; gu = []; gv = []
            for (t, n, y, uu) in ((t_end, n0, roof_y, 0.0), (t_end, n1, roof_y, d), (t_end, nc, top_y, d * 0.5)):
                x, z = world(t, n)
                gx.append(x); gz.append(z); gy.append(y); gu.append(uu); gv.append(vm(y))
            fb.add(gx, gy, gz, gu, gv, np.array([(0, 1, 2)], dtype=np.int64), wall_mat, seed, 0)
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
    fb.add(xs, ys, zs, us, vs, np.array(tris, dtype=np.int64), roof_mat, seed, 1)
    return True

def building_mesh_near(items, terrain):
    fb = FacadeBuilder(480.0)
    for it in items:
        info = resolve_building(it)
        if not info: continue
        outer = info["outer"]; holes = info["holes"]
        wall_mat = info["wall_layer"]; roof_mat = info["roof_mid"]; seed = info["seed"]
        pt = it.get("point") or outer[0]
        ground = float(terrain.at(pt[0], pt[1]))
        bY = it.get("baseY")
        baseY = float(bY) if bY is not None else ground
        h = float(it.get("heightM") or 0)
        if not (h > 0): h = 6.0
        h = min(h, 300.0)
        rise = info["rise"]
        h_wall = max(1.0, h - rise)
        floors = it.get("floors") or 0
        count = floors if (floors > 0 and (2.4 < h_wall / floors < 5.2)) else max(1, round(h_wall / 3.2))
        storey_h = h_wall / count
        roof_y = baseY + h_wall
        top_y = baseY + h
        bottom = min(baseY - TX.FACADE_SKIRT, ground - 0.3)
        vb = ((bottom - baseY) / storey_h) * 3.2 + 8.0
        vt = ((roof_y - baseY) / storey_h) * 3.2 + 8.0
        rings = [outer] + holes
        vx = []; vy = []; vz = []; vu = []; vv = []; tris = []
        def flush_walls():
            nonlocal vx, vy, vz, vu, vv, tris
            if vx:
                fb.add(vx, vy, vz, vu, vv, np.array(tris, dtype=np.int64), wall_mat, seed, 0)
            vx = []; vy = []; vz = []; vu = []; vv = []; tris = []
        for rg in rings:
            n = len(rg)
            for i in range(n):
                ax, az = rg[i]; bx2, bz = rg[(i + 1) % n]
                span = math.hypot(bx2 - ax, bz - az)
                if span < 0.08: continue
                if len(vx) + 4 > CHUNK_V - 8: flush_walls()
                o = len(vx)
                vx += [ax, bx2, bx2, ax]; vz += [az, bz, bz, az]
                vy += [bottom, bottom, roof_y, roof_y]
                vu += [0.0, span, span, 0.0]; vv += [vb, vb, vt, vt]
                tris += [(o, o + 1, o + 2), (o, o + 2, o + 3)]
        flush_walls()
        if info["shape"] == "flat":
            flat, cap = triangulate(rings)
            if len(cap):
                cx = [p[0] for p in flat]; cz = [p[1] for p in flat]; cy = [roof_y] * len(flat)
                ct = [(int(t[0]), int(t[1]), int(t[2])) for t in cap.reshape(-1, 3)]
                fb.add(cx, cy, cz, list(cx), list(cz), np.array(ct, dtype=np.int64), roof_mat, seed, 1)
        else:
            if not add_roof(fb, info, outer, baseY, storey_h, roof_y, top_y):
                flat, cap = triangulate(rings)
                if len(cap):
                    cx = [p[0] for p in flat]; cz = [p[1] for p in flat]; cy = [roof_y] * len(flat)
                    ct = [(int(t[0]), int(t[1]), int(t[2])) for t in cap.reshape(-1, 3)]
                    fb.add(cx, cy, cz, list(cx), list(cz), np.array(ct, dtype=np.int64), roof_mat, seed, 1)
    return fb.finish()

def build_grounds(d, terrain):
    cm = ColoredMesh()
    def poly(items, off, col, mat):
        for it in items:
            r = it.get("ring")
            if r:
                rings = [clean_ring(r)] + [clean_ring(h) for h in (it.get("holes") or []) if h and len(h) >= 4]
                cm.poly(rings, off, terrain, col, mat)
    surf = d.get("surface") or {}
    poly(surf.get("green") or [], 0.35, (0.16, 0.40, 0.20), 1)        # grass / park
    poly(surf.get("water") or [], 0.45, (0.10, 0.33, 0.62), 2)       # water
    poly(surf.get("riverZone") or [], 0.32, (0.09, 0.28, 0.50), 2)
    mob = d.get("mobility") or {}
    for k in ("roads", "bikePaths", "bridges"): poly(mob.get(k) or [], 0.62, (0.30, 0.32, 0.36), 3)   # asphalt
    st = d.get("street") or {}
    poly(st.get("roadSurfaces") or [], 0.85, (0.24, 0.26, 0.30), 4)   # paved area
    poly(st.get("crosswalks") or [], 1.05, (0.88, 0.90, 0.92), 5)     # paint
    poly(st.get("humps") or [], 1.20, (0.88, 0.66, 0.22), 5)
    poly(st.get("parkingLots") or [], 0.85, (0.26, 0.28, 0.32), 4)
    if cm.n == 0: return []
    # chunk if > 65535 verts (rare)
    return [pack_colored(cm, 5)]

def build_trees(d, terrain):
    xs = []; ys = []; zs = []; sp = []; sc = []
    for it in (d.get("vegetation") or {}).get("trees", []):
        pt = it.get("point")
        if not pt: continue
        name = it.get("speciesCode") or ""
        hsh = int(hashlib.md5((name + "|" + str(it.get("id", ""))).encode()).hexdigest()[:8], 16)
        xs.append(pt[0]); zs.append(pt[1]); ys.append(float(terrain.at(pt[0], pt[1])))
        sp.append(int(hashlib.md5(name.encode()).hexdigest()[:2], 16) % 6); sc.append(2 + hsh % 4)
    if not xs: return []
    data = quant(xs, 480.0).tobytes() + quant(zs, 480.0).tobytes() + qy(ys).tobytes() + np.array(sp, dtype=np.uint8).tobytes() + np.array(sc, dtype=np.uint8).tobytes()
    return [(2, 0, len(xs), 0, data)]

def build_points(d, terrain):
    xs = []; ys = []; zs = []; kd = []
    st = d.get("street") or {}
    for k, code in (("lamps", 0), ("stops", 1), ("signals", 2)):
        for it in (st.get(k) or []):
            pt = it.get("point")
            if not pt: continue
            xs.append(pt[0]); zs.append(pt[1]); ys.append(float(terrain.at(pt[0], pt[1]))); kd.append(code)
    if not xs: return []
    data = quant(xs, 480.0).tobytes() + quant(zs, 480.0).tobytes() + qy(ys).tobytes() + np.array(kd, dtype=np.uint8).tobytes() + b"\0" * len(xs)
    return [(3, 0, len(xs), 0, data)]

def grid_part(level, px, pz, leaf_terrain):
    tileM = 960.0 * (1 << level); half = tileM / 2.0
    cols = 81 if level == 0 else PCOLS[level]; rows = cols
    spacing = tileM / (cols - 1)
    children = leaf_terrain
    hs = np.empty((rows, cols), dtype=np.float64)
    for iz in range(rows):
        for ix in range(cols):
            lx = -half + ix * spacing; lz = -half + iz * spacing
            wx = px * tileM + half + lx; wz = pz * tileM + half + lz
            if level == 0:
                t = children[(px, pz)]
                hs[iz, ix] = t.at(lx, lz)
            else:
                ctx = math.floor(wx / 960.0); ctz = math.floor(wz / 960.0)
                if (ctx, ctz) not in children:
                    # nearest existing child of this parent
                    best = None; bd = 1e18
                    for (kx, kz) in children:
                        if (kx >> level) == px and (kz >> level) == pz:
                            cx = kx * 960 + 480; cz = kz * 960 + 480
                            d = (cx - wx) ** 2 + (cz - wz) ** 2
                            if d < bd: bd = d; best = (kx, kz)
                    ctx, ctz = best
                t = children[(ctx, ctz)]
                hs[iz, ix] = t.at(wx - (ctx * 960 + 480), wz - (ctz * 960 + 480))
    hq = np.clip(np.rint(hs * 10.0), 0, 65535).astype(np.uint16)
    data = struct.pack("<II", cols, rows) + hq.tobytes()
    return [(0, 0, hq.size, 0, data)]


# ---------------- landmark: Namsan Seoul Tower (colored mesh, kind 4) ----------------
def rgb(h): return (int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16))

class ColoredMesh:
    def __init__(self):
        self.x = []; self.y = []; self.z = []; self.c = []; self.m = []; self.idx = []; self.n = 0
    def _push(self, v, col, mat=0):
        self.x.append(v[0]); self.y.append(v[1]); self.z.append(v[2]); self.c.extend(col[:3]); self.m.append(mat)
    def lathe(self, cx, cz, profile, sides, col, mat=0):
        col = rgb(col) if isinstance(col, str) else tuple(col)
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
    def poly(self, rings, yoff, terrain, col, mat=0):
        flat, tris = triangulate(rings)
        if len(tris) == 0: return
        col = rgb(col) if isinstance(col, str) else tuple(int(round(v * 255.0)) for v in col[:3])
        pts = np.asarray(flat); ys = terrain.at(pts[:, 0], pts[:, 1]) + yoff
        base = self.n
        for i in range(len(pts)):
            self._push((float(pts[i, 0]), float(ys[i]), float(pts[i, 1])), col, mat)
        self.idx.extend([int(v) for v in (tris + base).ravel()])
        self.n += len(pts)
    def beam(self, a, b, r, col, sides=4, mat=0):
        col = rgb(col) if isinstance(col, str) else tuple(col)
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
    pos = np.stack([xs, ys, zs, np.zeros(n, dtype=np.uint16)], axis=1).astype("<u2")
    colarr = np.asarray(m.c, dtype=np.uint8).reshape(-1, 3)
    mats = np.asarray(m.m, dtype=np.uint8).reshape(-1, 1)
    rgba = np.concatenate([colarr, mats], axis=1).tobytes()
    data = pos.tobytes() + rgba + idx.astype("<u2").tobytes()
    return (kind, pal, n, len(idx), data)


def pack_payload(parts, level, tx, tz):
    head_len = 32; table_len = 20 * len(parts)
    body = bytearray(); table = bytearray()
    for p in parts:
        kind, pal, cnt, idxc, data = p[:5]
        scale = p[5] if len(p) > 5 else 0
        if kind == 1:
            cur = head_len + table_len + len(body)
            body += b"\0" * ((-cur) % BLK)
        rel = head_len + table_len + len(body)
        pad = (-len(body)) % 8; body += b"\0" * pad; rel += pad
        table += struct.pack("<BBHIIII", kind, pal, scale, cnt, idxc, rel, len(data))
        body += data
        if kind == 1:
            body += b"\0" * ((-(head_len + table_len + len(body))) % BLK)
    head = struct.pack("<2shhHHII", b"TL", tx, tz, len(parts), level, 0, 0).ljust(32, b"\0")
    return head + bytes(table) + bytes(body), len(parts)

def build_leaf_payload(d, terrain, boxes, tx, tz):
    parts = []
    parts.extend(grid_part(0, 0, 0, None) if False else [])
    # level-0 grid sampled from its own terrain
    cols = 81; spacing = 12.0
    ix = np.arange(cols) * spacing - 480.0
    gx, gz = np.meshgrid(ix, ix)
    hs = terrain.at(gx, gz)
    hq = np.clip(np.rint(hs * 10.0), 0, 65535).astype(np.uint16)
    parts.append((0, 0, hq.size, 0, struct.pack("<II", cols, cols) + hq.tobytes()))
    b = (d.get("structures") or {}).get("buildings") or []
    parts.extend(building_mesh_near(b, terrain))
    # building detail scales (mip chain): 1 = most buildings, 2 = larger, 3 = landmark-scale boxes only
    for (sc, minA, minH) in ((1, 50.0, 12.0), (2, 200.0, 24.0), (3, 700.0, 40.0)):
        kept = [bx for bx in boxes if (bx[1] - bx[0]) * (bx[3] - bx[2]) >= minA or (bx[5] - bx[4]) >= minH]
        parts.extend(box_mesh(kept, 480.0, sc))
    parts.extend(build_grounds(d, terrain))
    parts.extend(build_trees(d, terrain))
    parts.extend(build_points(d, terrain))
    if (tx, tz) == (-12, 0):
        parts.extend(build_namsan_tower(terrain, tx, tz))
    return parts

t0 = time.time()
atlas_stored, atlas_raw, atlas_meta = TX.build_atlas()
WALL_AVG = atlas_meta['wall_avg']; ROOF_AVG = atlas_meta['roof_avg']
print('atlas raw %.2fMB stored %.2fMB' % (len(atlas_raw)/1e6, len(atlas_stored)/1e6))
dirs = sorted(dd for dd in os.listdir(SRC) if os.path.isdir(os.path.join(SRC, dd)))
leaf_entries = []   # (level, tx, tz, payload, partCount)
leaf_terrain = {}   # (tx,tz) -> Terrain
leaf_boxes_world = {}
for ti, td in enumerate(dirs):
    p = os.path.join(SRC, td)
    layers = {}
    for f in os.listdir(p):
        if f.endswith(".json.gz"): layers[f.split("-")[0]] = json.load(gzip.open(os.path.join(p, f)))["data"]
    terrain = Terrain(layers["elevation"])
    tx, tz = [int(x) for x in td.split("_")]
    boxes = building_boxes((layers.get("structures") or {}).get("buildings") or [], terrain, WALL_AVG, ROOF_AVG)
    leaf_terrain[(tx, tz)] = terrain
    leaf_boxes_world[(tx, tz)] = [(tx * 960 + 480 + x0, tx * 960 + 480 + x1, tz * 960 + 480 + z0, tz * 960 + 480 + z1, base, top) for (x0, x1, z0, z1, base, top, _wr, _rr) in boxes]
    parts = build_leaf_payload(layers, terrain, boxes, tx, tz)
    payload, pc = pack_payload(parts, 0, tx, tz)
    leaf_entries.append((0, tx, tz, payload, pc))
    if ti % 30 == 0: print("  leaf", ti, td, f"{len(payload)/1e6:.2f}MB", round(time.time() - t0, 1), "s")

# detail scales are stored inside each leaf tile as separate parts (mip chain)
all_entries = leaf_entries

# pack
entries = []; data_blocks = []; block_meta = []; first_block = 0
for level, tx, tz, payload, partCount in all_entries:
    padlen = (-len(payload)) % BLK
    padded = payload + b"\0" * padlen
    nblocks = len(padded) // BLK
    for bi in range(nblocks):
        raw = padded[bi * BLK:(bi + 1) * BLK]
        gz = zlib.compress(raw, 6, wbits=31)
        if len(gz) < len(raw): data_blocks.append(gz); block_meta.append((len(raw), len(gz), 1))
        else: data_blocks.append(raw); block_meta.append((len(raw), len(raw), 0))
    flags_lm = 1 if (level == 0 and (tx, tz) == (-12, 0)) else 0
    entries.append((level, tx, tz, partCount, flags_lm, first_block, nblocks, len(payload)))
    first_block += nblocks

dir_buf = bytearray(struct.pack("<I", len(entries)))
for level, tx, tz, partCount, fl, fb, nb, pb in entries:
    dir_buf += struct.pack("<BxhhHHIIII6x", level, tx, tz, partCount, fl, fb, nb, pb, 0)
table_buf = bytearray()
for rawLen, storedLen, codec in block_meta:
    table_buf += struct.pack("<IIBB2x", rawLen, storedLen, codec, 0)

dir_off = PAGE
table_off = dir_off + len(dir_buf); table_off += (-table_off) % 16
data_start = table_off + len(table_buf); data_start += (-data_start) % BLK   # block aligned!
blocks_end = data_start + len(block_meta) * BLK
atlas_off = blocks_end + (-blocks_end) % PAGE
atlas_stored_len = len(atlas_stored)
file_bytes = atlas_off + atlas_stored_len
header = struct.pack("<8sIIIIIIIIQQII", b"LQM1\0\0\0\0", 1, PAGE, BLK, len(entries), dir_off, len(dir_buf), table_off, len(table_buf), data_start, file_bytes, 960, 0)
header += struct.pack("<QQQB7x", atlas_off, atlas_stored_len, len(atlas_raw), 1)
header = header.ljust(PAGE, b"\0")
with open(OUT, "wb") as f:
    f.write(header); f.write(dir_buf)
    f.write(b"\0" * (table_off - (dir_off + len(dir_buf))))
    f.write(table_buf)
    f.write(b"\0" * (data_start - (table_off + len(table_buf))))
    pos = data_start
    for i, (b, (rawLen, storedLen, codec)) in enumerate(zip(data_blocks, block_meta)):
        f.write(b); pos += storedLen
        nxt = data_start + (i + 1) * BLK
        if nxt > pos: f.write(b"\0" * (nxt - pos)); pos = nxt
    f.write(b"\0" * (atlas_off - pos))
    f.write(atlas_stored)
raw_total = sum(m[0] for m in block_meta) + len(atlas_raw); comp_total = sum(m[1] for m in block_meta) + atlas_stored_len
print(f"PACK {OUT} {file_bytes/1e6:.2f} MB entries={len(entries)} (L0=156 L1..={len(entries)-156}) blocks={len(block_meta)} raw {raw_total/1e6:.2f}MB stored {comp_total/1e6:.2f}MB (atlas raw {len(atlas_raw)/1e6:.2f}MB stored {atlas_stored_len/1e6:.2f}MB) build {time.time()-t0:.1f}s")
