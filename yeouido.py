"""Yeouido's landmarks, modelled on their OpenStreetMap plans (yeouido_osm.json): the National Assembly, the 63 Building,
Parc1 with The Hyundai Seoul, the three IFC towers, LG Twin Towers, the FKI Tower, KBS and the Full Gospel Church.
What the plans do not say (facades, crowns, cranes, colours) is drawn after photographs, so it is an approximation.

  uv run yeouido.py <folder>        writes <folder>/yeouido.json and .bin, the mesh format of tools/landmarks/pack.mjs
  (cd tools/landmarks; node pack.mjs <folder> <elsewhere>/yeouido.lqb <elsewhere>/replaced.json; node join.mjs <elsewhere>/yeouido.lqb)
"""
import json, math, sys
from pathlib import Path
import numpy as np
from make_lqm import triangulate

D = json.loads((Path(__file__).parent / "yeouido_osm.json").read_text("utf8"))["sites"]
# finishes: roughness, metalness, glow. Glowing glass is a window: its rooms light up after dark (backend.js WGSL_LANDMARK).
WINDOW, GLOSS, METAL, MATT, LAMP = (.2, 0, .1), (.2, 0, 0), (.4, .8, 0), (.8, 0, 0), (.8, 0, -1)
GROUND = 13.3


class Mesh:
    def __init__(self): self.pos, self.nrm, self.col, self.fin = [], [], [], []
    def tri(self, a, b, c, n, col, fin):
        for p in (a, b, c): self.pos.append(p); self.nrm.append(n); self.col.append(col); self.fin.append(fin)
    def quad(self, a, b, c, d, col, fin, out=None):
        """a b c d round the face; `out` a point it faces away from."""
        n = np.cross(np.subtract(c, a), np.subtract(d, b)); l = float(np.linalg.norm(n))
        if l < 1e-6: return
        n = n / l
        if out is not None and np.dot(n, np.mean([a, b, c, d], axis=0) - np.asarray(out)) < 0: n = -n
        n = tuple(float(v) for v in n); self.tri(a, b, c, n, col, fin); self.tri(a, c, d, n, col, fin)
    def cap(self, ring, y, col, fin, up=True, holes=()):
        """A level face; y a height or a function of x, z."""
        at = y if callable(y) else lambda x, z: y
        flat, tris = triangulate([list(ring)] + [list(h) for h in holes]); P = [(x, at(x, z), z) for x, z in flat]
        for i, j, k in np.asarray(tris).reshape(-1, 3):
            n = np.cross(np.subtract(P[j], P[i]), np.subtract(P[k], P[i])); n = n / (np.linalg.norm(n) or 1)
            if (n[1] > 0) != up: n = -n
            self.tri(P[i], P[j], P[k], tuple(float(v) for v in n), col, fin)
    def wall(self, low, high, y0, y1, col, fin):
        """The band between two rings of as many corners, one above the other."""
        f0 = y0 if callable(y0) else lambda x, z: y0; f1 = y1 if callable(y1) else lambda x, z: y1
        s = 1 if area(low) > 0 else -1; n = len(low)
        for i in range(n):
            (ax, az), (bx, bz) = low[i], low[(i + 1) % n]; (cx, cz), (dx, dz) = high[(i + 1) % n], high[i]
            mx, mz = (ax + bx) / 2, (az + bz) / 2; ox, oz = (bz - az) * s, -(bx - ax) * s          # outwards
            self.quad((ax, f0(ax, az), az), (bx, f0(bx, bz), bz), (cx, f1(cx, cz), cz), (dx, f1(dx, dz), dz), col, fin, (mx - ox, (f0(ax, az) + f1(dx, dz)) / 2, mz - oz))
    def prism(self, ring, y0, y1, col, fin=MATT, top=True, bottom=False, roof=None):
        self.wall(ring, ring, y0, y1, col, fin)
        if top: self.cap(ring, y1, roof or col, MATT if roof else fin)
        if bottom: self.cap(ring, y0, col, fin, False)
    def beam(self, a, b, r, col, fin, sides=4):
        a, b = np.asarray(a, float), np.asarray(b, float); d = b - a; d = d / np.linalg.norm(d)
        u = np.cross(d, (0, 1, 0) if abs(d[1]) < .9 else (1, 0, 0)); u = u / np.linalg.norm(u); v = np.cross(d, u); turn = math.pi / 4
        ring = [(u * math.cos(turn + k * 2 * math.pi / sides) + v * math.sin(turn + k * 2 * math.pi / sides)) * r for k in range(sides)]
        for k in range(sides):
            p, q = ring[k], ring[(k + 1) % sides]; self.quad(tuple(a + p), tuple(a + q), tuple(b + q), tuple(b + p), col, fin, tuple((a + b) / 2))
        for end in (a, b): self.quad(*[tuple(end + p) for p in (ring if sides == 4 else ring[::max(1, sides // 4)][:4])], col, fin, tuple((a + b) / 2))
    def dome(self, c, r, y, rise, col, fin, n=48, m=9, rib=None):
        ring = lambda k: ([(c[0] + r * math.cos(k / m * math.pi / 2) * math.cos(i * 2 * math.pi / n), c[1] + r * math.cos(k / m * math.pi / 2) * math.sin(i * 2 * math.pi / n)) for i in range(n)], y + rise * math.sin(k / m * math.pi / 2))
        for k in range(m):
            (low, y0), (high, y1) = ring(k), ring(k + 1)
            for i in range(n):
                j = (i + 1) % n; a, b, p, q = low[i], low[j], high[j], high[i]
                self.quad((a[0], y0, a[1]), (b[0], y0, b[1]), (p[0], y1, p[1]), (q[0], y1, q[1]), rib if rib and i % 4 == 0 else col, fin, (c[0], y, c[1]))


def area(r): return sum(r[i][0] * r[(i + 1) % len(r)][1] - r[(i + 1) % len(r)][0] * r[i][1] for i in range(len(r)))
def middle(r): return tuple(float(v) for v in (np.min(r, axis=0) + np.max(r, axis=0)) / 2)
def grow(ring, d):
    """The ring moved out by d, corners mitred."""
    s = 1 if area(ring) > 0 else -1; n = len(ring); out = []
    for i in range(n):
        p, q, r = (np.asarray(ring[k % n], float) for k in (i - 1, i, i + 1)); a, b = q - p, r - q; a /= np.linalg.norm(a) or 1; b /= np.linalg.norm(b) or 1
        m = np.array([a[1] + b[1], -a[0] - b[0]]) * s; l = np.linalg.norm(m)
        m = np.array([a[1], -a[0]]) * s if l < .2 else m / l; c = max(.4, float(m @ (np.array([a[1], -a[0]]) * s)))
        out.append(tuple(q + m * d / c))
    return out
def along(ring, step, skip=1.5):
    """Points about `step` apart along every side, with the way out of the wall."""
    s = 1 if area(ring) > 0 else -1
    for i in range(len(ring)):
        a, b = np.asarray(ring[i], float), np.asarray(ring[(i + 1) % len(ring)], float); L = np.linalg.norm(b - a)
        if L < skip: continue
        d = (b - a) / L; n = max(1, round(L / step))
        for k in range(1, n): yield a + d * L * k / n, np.array([d[1], -d[0]]) * s, d

def curtain(m, ring, y0, y1, glass, band, storey=4.0, share=.22, top=None, fins=0, fin_col=None, fin=METAL):
    """A glass tower: at every storey a window band and the spandrel over it, level up to y1, then `top` cuts it off."""
    n = max(1, round((y1 - y0) / storey)); h = (y1 - y0) / n; out = grow(ring, .12)
    for k in range(n):
        y = y0 + k * h; m.wall(ring, ring, y, y + h * (1 - share), glass, WINDOW); m.wall(out, out, y + h * (1 - share), y + h, band, fin)
        m.wall(out, ring, y + h, y + h + .01, band, fin)
    if top: m.wall(ring, ring, y1, top, glass, WINDOW)
    if fins:
        for p, o, d in along(ring, fins):
            a, b = p - d * .12, p + d * .12; f = [tuple(a), tuple(b), tuple(b + o * .45), tuple(a + o * .45)]; m.wall(f, f, y0, (lambda x, z: top(x, z)) if top else y1, fin_col or band, fin)


def assembly(m):
    s = D["assembly"]; base = 15.2; stone, pale, dark, copper = (.36, .345, .31), (.46, .445, .405), (.30, .31, .31), (.25, .42, .37)
    parts = s["parts"]; cols = [p for p in parts if p.get("height") == "40" and len(p["ring"]) == 4 and abs(area(p["ring"])) < 60]
    body = next(p["ring"] for p in parts if p.get("height") == "40" and abs(area(p["ring"])) > 2000)
    slab = next(p["ring"] for p in parts if p.get("min_height") == "40"); round_ = next(p["ring"] for p in parts if p.get("min_height") == "43")
    m.prism(s["ring"], base - 3, base + 5, stone, roof=(.30, .29, .265)); rim = grow(s["ring"], -.5); m.wall(rim, rim, base + 5, base + 6, pale, MATT); m.wall(grow(rim, .5), rim, base + 5.95, base + 6, pale, MATT)
    for p in parts:          # the drives up to the terrace
        if p.get("height") == "5" and p["id"] % 100000 != 26347: m.prism(p["ring"], base - 3, base + 4.2, stone)
    door, over, out = np.array([-17788.0, 3043.5]), np.array([.785, -.615]), np.array([.615, .785])          # the great stair towards the avenue
    for k in range(20):
        far = 30 - 1.4 * k; m.prism([tuple(door + over * a + out * b) for a, b in ((-21, -.3), (21, -.3), (21, far), (-21, far))], base - 3 if k == 0 else base + .25 * k - .1, base + .25 * (k + 1), pale)
    for a in (-22.6, 22.6): m.prism([tuple(door + over * (a + i) + out * j) for i, j in ((-1.5, -.3), (1.5, -.3), (1.5, 31), (-1.5, 31))], base - 3, base + 5.6, stone)
    y0, y1 = base + 5, base + 40
    curtain(m, body, y0, y1, (.05, .07, .08), dark, 5.0, .18, fins=4.2, fin_col=(.36, .345, .31), fin=MATT)
    for p in cols:           # 24 octagonal pillars, flared under the roof
        c = np.mean(p["ring"], axis=0); r = math.sqrt(abs(area(p["ring"])) / 2) / 2 * 1.02; o = lambda k: [(c[0] + r * k * math.cos(math.radians(22.5 + 45 * i)), c[1] + r * k * math.sin(math.radians(22.5 + 45 * i))) for i in range(8)]
        m.wall(o(1.25), o(1.0), y0, y0 + 1.2, pale, MATT); m.wall(o(1.0), o(1.0), y0 + 1.2, y1 - 3, pale, MATT); m.wall(o(1.0), o(1.55), y1 - 3, y1, pale, MATT)
    m.wall(slab, grow(slab, .9), y1, y1 + 1.4, pale, MATT); m.wall(grow(slab, .9), grow(slab, .9), y1 + 1.4, y1 + 3.2, pale, MATT); m.cap(slab, y1, pale, MATT, False); m.cap(grow(slab, .9), y1 + 3.2, (.34, .34, .32), MATT)
    c = middle(round_); r = (max(x for x, _ in round_) - min(x for x, _ in round_)) / 2; o = lambda k: [(c[0] + k * math.cos(i * math.pi / 24), c[1] + k * math.sin(i * math.pi / 24)) for i in range(48)]
    m.prism(o(r + 1.2), y1 + 3.2, y1 + 5.6, pale); m.wall(o(r), o(r), y1 + 5.6, y1 + 7.4, dark, WINDOW); m.dome(c, r, y1 + 7.4, 15.5, copper, (.5, .5, 0), rib=(.19, .33, .29))
    for k in range(48):      # the light that bathes the pillars and the dome
        if k % 4 == 0: q = o(r + .7)[k]; m.prism([(q[0] + a, q[1] + b) for a, b in ((-.3, -.3), (.3, -.3), (.3, .3), (-.3, .3))], y1 + 5.6, y1 + 6.0, (.9, .88, .8), LAMP)

def sixtythree(m):
    s = D["sixtythree"]; base = 14.6; top = 249.0; gold, sheen = (.42, .25, .085), (.80, .52, .20)
    core = next(p["ring"] for p in s["parts"] if p["id"] % 100000 == 88395); wings = [p["ring"] for p in s["parts"] if p["height"] == "120"]
    # the tower's own frame: u along its long sides, v across them
    q = np.asarray(wings[0], float); e = [(np.linalg.norm(q[(i + 1) % len(q)] - q[i]), i) for i in range(len(q))]; i = max(e)[1]; u = q[(i + 1) % len(q)] - q[i]; u /= np.linalg.norm(u); v = np.array([-u[1], u[0]])
    P = np.vstack([core] + wings); K = np.asarray(core, float); a0, a1 = (K @ u).min(), (K @ u).max(); mid = ((P @ v).min() + (P @ v).max()) / 2; foot = ((P @ v).max() - (P @ v).min()) / 2; head = ((K @ v).max() - (K @ v).min()) / 2
    a0, a1 = np.percentile(np.hstack([np.asarray(w) @ u for w in wings]), [5, 95])
    half = lambda y: head + (foot - head) * max(0.0, 1 - y / 135.0) ** 2.1          # it leans in, steep at the foot
    def ring(y, d=0): h = half(y) + d; return [tuple(u * a + v * (mid + b)) for a, b in ((a0 - d, -h), (a1 + d, -h), (a1 + d, h), (a0 - d, h))]
    n = 62; h = top / n
    for k in range(n):
        y = k * h; w = y + h * .66
        m.wall(ring(y), ring(w), base + y, base + w, gold, WINDOW); m.wall(ring(w, .10), ring(y + h, .10), base + w, base + y + h, sheen, (.3, .9, 0))
    for d in (-1, 1):        # a dark seam down the middle of each narrow end
        a = a1 + .25 if d > 0 else a0 - .25
        for k in range(0, n, 2):
            y, z = k * h, min(top, (k + 2) * h); f = lambda b, yy: tuple(u * a + v * (mid + b)); p = [(*f(b, 0),) for b in (-2.2, 2.2)]
            m.quad((p[0][0], base + y, p[0][1]), (p[1][0], base + y, p[1][1]), (p[1][0], base + z, p[1][1]), (p[0][0], base + z, p[0][1]), (.10, .07, .04), GLOSS, tuple(np.insert(u * ((a0 + a1) / 2) + v * mid, 1, base + y)))
    r = ring(top); m.cap(r, base + top, (.25, .22, .18), MATT); m.wall(ring(top, .1), ring(top, .1), base + top, base + top + 2.2, sheen, (.3, .9, 0))
    crown = next(p["ring"] for p in s["parts"] if p.get("min_height") == "249"); m.prism(crown, base + top, base + top + 6, (.45, .33, .18), roof=(.3, .28, .25))
    c = middle(crown)
    for k in (-9, 9): m.beam((c[0] + u[0] * k, base + top + 6, c[1] + u[1] * k), (c[0] + u[0] * k, base + top + 22, c[1] + u[1] * k), .35, (.75, .75, .75), METAL)
    m.prism([tuple(u * a + v * (mid + b)) for a, b in ((a0 - 7, -foot - 2), (a1 + 7, -foot - 2), (a1 + 7, foot + 2), (a0 - 7, foot + 2))], base - 1, base + 5.5, (.42, .33, .25), roof=(.45, .43, .40))

def parc(m):
    red, glass, steel = (.50, .035, .03), (.045, .06, .075), (.42, .45, .47)
    for name, top in (("parc1", 318.0), ("parc2", 246.0)):
        ring = D[name]["ring"]; roof = GROUND + top - 11
        m.prism(grow(ring, .5), GROUND - 1, GROUND + 1, (.4, .4, .4)); curtain(m, ring, GROUND, roof, glass, steel, 4.4, .16, fins=3.0, fin_col=(.62, .64, .66))
        m.cap(ring, roof, (.35, .36, .37), MATT); core = grow(ring, -9); m.prism(core, roof, roof + 8, (.30, .31, .32))
        for x, z in grow(ring, .55):           # the red steel frame stands outside the glass at every corner and over the roof
            m.beam((x, GROUND - 1, z), (x, GROUND + top, z), 1.75, red, (.45, 0, 0))
        out = grow(ring, .55)
        for y in (GROUND + top - .9, roof + .4):
            for i in range(len(out)):
                a, b = out[i], out[(i + 1) % len(out)]; m.beam((a[0], y, a[1]), (b[0], y, b[1]), .95, red, (.45, 0, 0))
    # The Hyundai Seoul: a white hall hung from eight red cranes
    ring = D["hyundai"]["ring"]; R = np.asarray(ring, float); y1 = GROUND + 33
    curtain(m, ring, GROUND, GROUND + 9, glass, (.5, .5, .5), 4.5, .12, fins=6); band = grow(ring, 1.2); m.wall(band, band, GROUND + 9, y1, (.74, .74, .72), MATT); m.cap(band, GROUND + 9, (.6, .6, .6), MATT, False); m.cap(band, y1, (.66, .66, .65), MATT)
    for y in np.arange(GROUND + 12, y1 - 1, 3.0): g = grow(ring, 1.28); m.wall(g, g, y, y + .25, (.45, .46, .47), MATT)
    u = R[1] - R[0]; L = np.linalg.norm(u); u /= L; v = np.array([u[1], -u[0]]); W = max((p - R[0]) @ v for p in R); at = lambda a, b: R[0] + u * a + v * b
    for k in range(9):       # rows of skylights across the roof
        a = L * (.12 + .085 * k); q = [tuple(at(a + i, j)) for i, j in ((0, W * .24), (8, W * .24), (8, W * .76), (0, W * .76))]; m.prism(q, y1, y1 + 2.2, (.30, .36, .40), WINDOW)
    for k in range(4):
        a = L * (.14 + .24 * k)
        for b, d in ((4.0, 1), (W - 4.0, -1)):
            p = at(a, b); t = at(a, b - d * 1.0); head = (t[0], GROUND + 62, t[1])
            for e in (-1.6, 1.6): q = p + u * e; m.beam((q[0], y1, q[1]), head, .55, red, (.45, 0, 0))
            for reach, r in ((26, .22), (14, .18)): q = at(a, b + d * reach); m.beam(head, (q[0], y1 + 1, q[1]), r, (.75, .12, .10), METAL)
            q = at(a, b - d * 4.6); m.beam(head, (q[0], y1 + .5, q[1]), .25, red, (.45, 0, 0))

def ifc(m):
    glass, band = (.07, .14, .21), (.34, .46, .55)
    for name, top, lean, face in (("ifc1", 185.0, 17, (.5, -.85)), ("ifc2", 176.0, 15, (-.8, -.6)), ("ifc3", 283.0, 24, (.75, .65))):
        ring = D[name]["ring"]
        # corners closer than 3 m are one facet
        ring = [p for i, p in enumerate(ring) if math.dist(p, ring[i - 1]) > 3]; c = middle(ring); r = max(abs((x - c[0]) * face[0] + (z - c[1]) * face[1]) for x, z in ring)
        roof = lambda x, z: GROUND + top - lean * (.5 + .5 * ((x - c[0]) * face[0] + (z - c[1]) * face[1]) / r)          # cut off aslant, like a crystal
        curtain(m, ring, GROUND, GROUND + top - lean - .5, glass, band, 4.2, .15, top=roof, fins=3.2, fin_col=(.50, .60, .67)); m.cap(ring, lambda x, z: roof(x, z) - .3, (.16, .25, .33), GLOSS)
        for i in range(len(ring)): a, b = ring[i], ring[(i + 1) % len(ring)]; m.beam((a[0], roof(*a), a[1]), (b[0], roof(*b), b[1]), .3, (.85, .87, .88), LAMP)

def lg(m):
    stone, glass = (.47, .40, .33), (.05, .055, .06)
    for p in D["lg"]["parts"]:
        h = float(p["height"]); r = p["ring"]
        if h > 100:
            curtain(m, r, GROUND, GROUND + h - 6, glass, stone, 3.95, .48, fin=MATT); m.prism(r, GROUND + h - 6, GROUND + h - 3, stone, roof=(.36, .35, .33))
            if h > 143: m.prism(grow(r, -7), GROUND + h - 3, GROUND + h + 3, (.42, .37, .31))
        elif h >= 16: curtain(m, r, GROUND, GROUND + h, (.10, .13, .14), (.45, .42, .38), 4, .15); m.cap(r, GROUND + h, (.20, .25, .27), GLOSS)
        else: m.prism(r, GROUND - 1, GROUND + h, (.24, .30, .32), GLOSS)

def fki(m):
    ring = D["fki"]["ring"]; top = 240.0; n = 56; h = top / n; c = middle(ring)
    for k in range(n):       # every storey: windows leaning out at the head, solar cells leaning back over them
        y = GROUND + k * h; m.wall(ring, grow(ring, .62), y, y + h * .55, (.07, .11, .13), WINDOW); m.wall(grow(ring, .62), ring, y + h * .55, y + h, (.13, .20, .27) if k > 8 else (.55, .57, .58), GLOSS)
    m.cap(ring, GROUND + top, (.4, .41, .42), MATT); crown = grow(ring, -.4); m.wall(crown, crown, GROUND + top, GROUND + top + 8, (.55, .60, .63), GLOSS); m.prism(grow(ring, -8), GROUND + top, GROUND + top + 5, (.45, .46, .47))
    for a, b in zip(crown, crown[1:] + crown[:1]): m.beam((a[0], GROUND + top + 8, a[1]), (b[0], GROUND + top + 8, b[1]), .35, (.85, .87, .88), LAMP)

def kbs(m):
    s = D["kbs"]; parts = s["parts"]; pale, dark = (.72, .70, .65), (.06, .07, .08); hall = max((p for p in parts if p.get("height") == "15"), key=lambda p: abs(area(p["ring"])))["ring"]
    curtain(m, hall, GROUND, GROUND + 15, dark, (.55, .53, .49), 3.75, .34, fins=4.2, fin_col=pale, fin=MATT); over = next(p["ring"] for p in parts if p.get("height") == "18")
    over = s["ring"]; m.prism(over, GROUND + 15, GROUND + 18.6, pale, bottom=True, roof=(.30, .47, .38))
    for p in parts:
        if p.get("height") == "15" and abs(area(p["ring"])) < 40: c = np.mean(p["ring"], axis=0); m.beam((c[0], GROUND - 1, c[1]), (c[0], GROUND + 15, c[1]), .8, pale, MATT)
    r = next(p["ring"] for p in parts if p.get("height") == "40"); c = middle(r); m.prism(r, GROUND + 18, GROUND + 30, (.6, .6, .58))
    for k in range(5):       # the lattice mast, red and white
        a, b = 3.2 * (1 - k / 6), 3.2 * (1 - (k + 1) / 6); y = GROUND + 30 + k * 9; col = (.60, .06, .05) if k % 2 == 0 else (.80, .80, .78)
        for i in range(4):
            f = lambda q, w: (c[0] + (w if q in (0, 3) else -w), c[1] + (w if q in (0, 1) else -w)); p, q, p2, q2 = f(i, a), f((i + 1) % 4, a), f(i, b), f((i + 1) % 4, b)
            m.beam((p[0], y, p[1]), (p2[0], y + 9, p2[1]), .22, col, METAL); m.beam((p[0], y, p[1]), (q2[0], y + 9, q2[1]), .12, col, METAL); m.beam((p[0], y, p[1]), (q[0], y, q[1]), .12, col, METAL)
    for k in range(3): q = grow(hall, -12)[k]; o = [(q[0] + 4 * math.cos(i * math.pi / 6), q[1] + 4 * math.sin(i * math.pi / 6)) for i in range(12)]; m.wall([tuple(np.add(middle(o), np.subtract(p, middle(o)) * .25)) for p in o], o, GROUND + 19, GROUND + 22, (.82, .82, .80), MATT)

def church(m):
    ring = D["church"]["ring"]; P = np.asarray(ring, float); c = middle([p for p in ring]); r = float(np.median(np.hypot(*(P - c).T))); o = lambda k: [(c[0] + k * math.cos(i * math.pi / 24), c[1] + k * math.sin(i * math.pi / 24)) for i in range(48)]
    curtain(m, o(r), GROUND, GROUND + 15, (.06, .07, .08), (.52, .44, .36), 5, .45, fins=3.5, fin_col=(.62, .55, .46), fin=MATT); m.prism(o(r + 1), GROUND + 15, GROUND + 17, (.62, .57, .50)); m.dome(c, r, GROUND + 17, 9.5, (.42, .43, .43), (.5, .5, 0), m=7, rib=(.33, .34, .34))
    m.beam((c[0], GROUND + 26, c[1]), (c[0], GROUND + 38, c[1]), .45, (.85, .83, .76), LAMP); m.beam((c[0] - 2.6, GROUND + 34, c[1]), (c[0] + 2.6, GROUND + 34, c[1]), .45, (.85, .83, .76), LAMP)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8"); folder = Path(sys.argv[1]); folder.mkdir(parents=True, exist_ok=True); meshes = []; data = bytearray()
    for build in (assembly, sixtythree, parc, ifc, lg, fki, kbs, church):
        m = Mesh(); build(m); n = len(m.pos)
        meshes.append({"group": "yeouido", "name": build.__name__, "hasN": True, "side": 2, "nv": n, "ni": 0, "at": len(data)})
        for a in (m.pos, m.nrm, m.col, m.fin): data += np.asarray(a, "<f4").tobytes()
        print(build.__name__, n // 3, "triangles, up to", round(max(p[1] for p in m.pos), 1), "m")
    (folder / "yeouido.bin").write_bytes(data); (folder / "yeouido.json").write_text(json.dumps({"region": "yeouido", "meshes": meshes, "replaced": []}))
