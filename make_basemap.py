"""Always-loaded coarse basemap for wide views.

Builds one low-resolution world-space terrain mesh from the surveyed elevation tiles (12 m source grid sampled at
120 m) plus a widening skirt beyond the tiles whose heights rise into a far mountain ring (the same azimuth profile the
horizon band used). Written as gzip('LQB1', vertexCount, indexCount, float32 xyz+nor vertices, uint16 indices) to
basemap.bin.gz, which the viewer loads once at boot and draws with the normal terrain shader/fog. So unloaded or
out-of-range tiles show real ground, hills and mountains at their world positions instead of sky colour.
"""
import os, sys, gzip, json, math
import numpy as np

SRC = os.environ.get("LQM_SRC") or r"C:/workspace\LocationQuest\game-map\public\cities\seoul\tiles"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "basemap.bin.gz")


def main():
    tiles = []
    for dd in sorted(os.listdir(SRC)):
        p = os.path.join(SRC, dd)
        if not os.path.isdir(p) or "_" not in dd: continue
        try: tx, tz = [int(x) for x in dd.split("_")]
        except ValueError: continue
        f = next((x for x in os.listdir(p) if x.startswith("elevation")), None)
        if not f: continue
        el = json.load(gzip.open(os.path.join(p, f)))["data"]
        tiles.append((tx, tz, el))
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
    # far ridge elevation per azimuth (same profile as the baked horizon band)
    W = 2048
    az = (np.arange(W, dtype=np.float64) + 0.5) / W * 2.0 * np.pi - np.pi
    north = 0.5 - 0.5 * np.cos(az)
    ridge = 0.5 + 0.25 * np.sin(az * 5.0 + 0.4) + 0.17 * np.sin(az * 11.0 + 1.7) + 0.12 * np.sin(az * 23.0 + 0.3) + 0.10 * np.sin(az * 47.0 + 2.1)
    ridge = np.clip(ridge, 0.0, 1.0)
    far_el = 0.006 + (0.010 + 0.018 * north) * ridge + 0.004 * north
    tan_far = np.tan(far_el)
    bx0 = X0; bx1 = X0 + (nx - 1) * 12.0; bz0 = Z0; bz1 = Z0 + (nz - 1) * 12.0
    def expand_axis(lo, hi, center):
        left = []; sv = 240.0
        while abs((lo - sv) - center) <= 60000.0: left.append(lo - sv); sv *= 1.55
        right = []; sv = 240.0
        while abs((hi + sv) - center) <= 60000.0: right.append(hi + sv); sv *= 1.55
        return sorted(left) + list(np.arange(lo, hi + 0.01, 120.0)) + sorted(right)
    gx_ = np.asarray(expand_axis(bx0, bx1, ex)); gz_ = np.asarray(expand_axis(bz0, bz1, ez))
    NX, NZ = len(gx_), len(gz_)
    GY = np.zeros((NZ, NX), dtype=np.float64)
    hxf0 = (gx_ - X0) / 12.0; hzf0 = (gz_ - Z0) / 12.0
    hxi0 = np.clip(np.floor(hxf0).astype(int), 0, nx - 2); hxf = np.clip(hxf0 - hxi0, 0.0, 1.0)
    hzi0 = np.clip(np.floor(hzf0).astype(int), 0, nz - 2); hzf = np.clip(hzf0 - hzi0, 0.0, 1.0)
    for j in range(NZ):
        wz = float(gz_[j]); iz = int(hzi0[j]); tz_ = float(hzf[j])
        for i in range(NX):
            wx = float(gx_[i])
            if bx0 <= wx <= bx1 and bz0 <= wz <= bz1:
                ix = int(hxi0[i]); tx_ = float(hxf[i])
                GY[j, i] = (H[iz, ix] * (1 - tx_) + H[iz, ix + 1] * tx_) * (1 - tz_) + (H[iz + 1, ix] * (1 - tx_) + H[iz + 1, ix + 1] * tx_) * tz_
            else:
                cnx = min(max(wx, bx0), bx1); cnz = min(max(wz, bz0), bz1)
                cfx = (cnx - X0) / 12.0; cfz = (cnz - Z0) / 12.0
                cix = min(nx - 2, max(0, int(math.floor(cfx)))); ciz = min(nz - 2, max(0, int(math.floor(cfz))))
                ctx = min(1.0, max(0.0, cfx - cix)); ctz = min(1.0, max(0.0, cfz - ciz))
                hn = (H[ciz, cix] * (1 - ctx) + H[ciz, cix + 1] * ctx) * (1 - ctz) + (H[ciz + 1, cix] * (1 - ctx) + H[ciz + 1, cix + 1] * ctx) * ctz
                dxo = max(bx0 - wx, 0.0, wx - bx1); dzo = max(bz0 - wz, 0.0, wz - bz1)
                dout = math.hypot(dxo, dzo)
                dxc = wx - ex; dzc = wz - ez; d = math.hypot(dxc, dzc)
                a = math.atan2(dxc, dzc)
                k = int(math.floor((a + math.pi) / (2 * math.pi) * W)) % W
                rise = min(1.0, max(0.0, (d - 7500.0) / 22000.0))
                ys = 6.0 + d * float(tan_far[k]) * (rise ** 0.85)
                w = min(1.0, max(0.0, dout / 2500.0)); w = w * w * (3.0 - 2.0 * w)
                GY[j, i] = hn * (1.0 - w) + ys * w
    dGz, dGx = np.gradient(GY, gz_, gx_)
    ln = np.sqrt(dGx * dGx + 1.0 + dGz * dGz)
    Xg, Zg = np.meshgrid(gx_, gz_)
    verts = np.stack([Xg, GY, Zg, -dGx / ln, 1.0 / ln, -dGz / ln], axis=2).astype("<f4").reshape(-1)
    nv = NX * NZ
    if nv > 65535: raise SystemExit("basemap has too many vertices for u16 indices: %d" % nv)
    itri = np.empty(((NZ - 1) * (NX - 1) * 6,), dtype="<u2")
    o = 0
    for j in range(NZ - 1):
        row = j * NX
        for i in range(NX - 1):
            a = row + i; b = a + 1; c = a + NX; d = c + 1
            itri[o] = a; itri[o + 1] = c; itri[o + 2] = b
            itri[o + 3] = b; itri[o + 4] = c; itri[o + 5] = d; o += 6
    raw = b"LQB1" + int(nv).to_bytes(4, "little") + int(len(itri)).to_bytes(4, "little") + verts.tobytes() + itri.tobytes()
    stored = gzip.compress(raw, 9)
    with open(OUT, "wb") as f: f.write(stored)
    print("basemap %dx%d verts=%d tris=%d x %.0f..%.0f z %.0f..%.0f raw %.2fMB stored %.2fMB -> %s" % (
        NX, NZ, nv, len(itri) // 3, gx_[0], gx_[-1], gz_[0], gz_[-1], len(raw) / 1e6, len(stored) / 1e6, OUT))


if __name__ == "__main__":
    main()
