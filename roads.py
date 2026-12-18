"""The streets of a tile as seen from close by: pack part kind 7, read by roads.js.

The ground is cut along the edges of its carriageways, car parks and pavements, every triangle staying within one
triangle of the terrain grid, so the result replaces the grid without a second surface over it. What is painted on the
streets comes as strokes, straight pieces with a width at each end: the city's surveyed lane lines, stop lines, arrows
and words, and the crossings, humps and kerbstones made from their outlines.
"""
import math, struct
import numpy as np
import shapely as g

SCALE = 64                          # 15.625 mm steps, on which the 12 m grid falls exactly
HALF, SIDE = 480, 960 * SCALE
BARE, GREEN, ROAD, FLAGS, LOT, WALK = 255, 0, 92, 96, 112, 144          # grey levels, as in make_lqm.ground_plan
WHITE, YELLOW, BLUE, STONE, GLYPH = 0, 1, 2, 3, 16                      # a stroke's paint; from 16 on, a letter
GOES_ON = 0x4000, 0x8000           # added to the paint: the line goes on before its start, after its end
# Width and dash (paint, period) of the surveyed lines. Korean lane dashes are 3 m of paint and 5 m apart.
LINES = {"median": (YELLOW, .13), "yellow": (YELLOW, .15), "yellow-dashed": (YELLOW, .15, 3, 8), "solid": (WHITE, .15),
         "dashed": (WHITE, .15, 3, 8), "stop": (WHITE, .45), "bus": (BLUE, .20)}
GUIDE = WHITE, .13, 1, 2            # the dashes that lead across a junction
FOOTPATHS = {"footway", "path", "steps", "pedestrian", "cycleway", "track"}


def area(items, role=None):
    shapes = [g.Polygon(it["ring"], [h for h in it.get("holes") or [] if len(h) >= 3])
              for it in items or [] if len(it.get("ring") or []) >= 3 and (role is None or role(it.get("role")))]
    if not shapes: return g.Polygon()
    parts = g.get_parts(g.make_valid(np.array(shapes, dtype=object), method="structure", keep_collapsed=False))
    return g.intersection(g.union_all(parts), g.box(-HALF, -HALF, HALF, HALF))


def squares(cells):
    return g.union_all([g.box(x - r, z - r, x + r, z + r) for x, z, r in cells], grid_size=.01)


def cut_ground(areas):
    """Triangles of the whole tile and the material of each; `areas` in the order they are laid."""
    covered, lines = g.Polygon(), []
    for _, shape in reversed(areas):                 # only the edges that show
        lines.append(g.boundary(g.difference(shape, covered)))
        covered = g.union(covered, shape)
    edges = g.line_merge(g.union_all(lines, grid_size=1 / SCALE))
    lines = [g.simplify(edges, .06)]
    for n in range(-HALF, HALF + 1, 12):
        lines += [g.LineString([(n, -HALF), (n, HALF)]), g.LineString([(-HALF, n), (HALF, n)])]
    for n in range(12 - 2 * HALF, 2 * HALF, 12):
        lo, hi = max(-HALF, n - HALF), min(HALF, n + HALF)
        lines.append(g.LineString([(lo, hi), (hi, lo)]))
    faces = g.get_parts(g.polygonize(g.get_parts(g.union_all(lines, grid_size=1 / SCALE))))
    spot = g.point_on_surface(faces)
    kind = np.full(len(faces), BARE)
    for value, shape in areas:
        g.prepare(shape)
        kind[g.contains(shape, spot)] = value
    tris, parent = g.get_parts(g.constrained_delaunay_triangles(faces), return_index=True)
    at = np.rint((g.get_coordinates(tris).reshape(-1, 4, 2)[:, :3] + HALF) * SCALE).astype(np.int64)
    u, v = at[:, 1] - at[:, 0], at[:, 2] - at[:, 0]
    cross = u[:, 0] * v[:, 1] - u[:, 1] * v[:, 0]
    if not cross.all() or abs(cross).sum() != 2 * SIDE ** 2: raise ValueError("the ground has a gap or an overlap")
    at[cross > 0] = at[cross > 0, ::-1]
    key = at[:, :, 0] | at[:, :, 1] << 16 | kind[parent, None] << 32
    corners, first, index = np.unique(key, return_index=True, return_inverse=True)
    order = first.argsort()                          # in the order of their use: small steps, which pack well
    return corners[order], order.argsort()[index.ravel()]


class Strokes:
    def __init__(self): self.rows, self.letters = [], {}
    def add(self, a, b, w0, w1, paint, joined=(False, False)):
        """One stroke from a to b, broken where it passes from one triangle of the terrain to the next."""
        dx, dz = b[0] - a[0], b[1] - a[1]
        if math.hypot(dx, dz) < .04: return
        cuts = {0., 1.}
        if paint < GLYPH:
            for p, d in ((a[0], dx), (a[1], dz), (a[0] + a[1], dx + dz)):
                if abs(d) > 1e-9:
                    cuts.update(t for t in ((n * 12 - p) / d for n in range(math.ceil(min(p, p + d) / 12), math.floor(max(p, p + d) / 12) + 1)) if .02 < t < .98)
        cuts = sorted(cuts)
        for s, t in zip(cuts, cuts[1:]):
            flags = GOES_ON[0] * (s > 0 or joined[0]) + GOES_ON[1] * (t < 1 or joined[1])
            self.rows.append((a[0] + dx * s, a[1] + dz * s, a[0] + dx * t, a[1] + dz * t, w0 + (w1 - w0) * s, w0 + (w1 - w0) * t, paint + flags))
    def line(self, points, paint, width, on=0, period=0):
        done = 0.
        points = [p for p, q in zip(points, points[1:]) if math.dist(p, q) > .04] + [points[-1]]
        for i, (a, b) in enumerate(zip(points, points[1:])):
            before, after = i > 0, i + 2 < len(points)
            length = math.dist(a, b)
            at = lambda d: (a[0] + (b[0] - a[0]) * d / length, a[1] + (b[1] - a[1]) * d / length)
            if not period: self.add(a, b, width, width, paint, (before, after))
            else:
                start = -(done % period)
                while start < length:
                    if start + on > 0: self.add(at(max(0, start)), at(min(length, start + on)), width, width, paint, (before and start < 0, after and start + on > length))
                    start += period
            done += length
    def piece(self, p):
        """A convex piece of an arrow: a bar, or a head, which is a stroke narrowing to nothing."""
        if len(p) == 3:
            k = min(range(3), key=lambda i: math.dist(p[i], p[(i + 1) % 3])); a, b, tip = p[k], p[(k + 1) % 3], p[(k + 2) % 3]
            self.add(((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), tip, math.dist(a, b), 0, WHITE)
        elif len(p) == 4:
            if math.dist(p[0], p[1]) < math.dist(p[1], p[2]): p = p[1:] + p[:1]
            mid = lambda a, b: ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
            self.add(mid(p[0], p[3]), mid(p[1], p[2]), math.dist(p[0], p[3]), math.dist(p[1], p[2]), WHITE)
    def word(self, text, a, b):
        """A word across its lane, read by the drivers going from a to b; its letters are 2.6 m long for their low view."""
        length = math.dist(a, b)
        if length < .5: return
        fx, fz = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        step = min(1.05, 3 / len(text)); cx, cz = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
        for i, letter in enumerate(text):
            if letter.isspace(): continue
            off = (i - (len(text) - 1) / 2) * step; x, z = cx - fz * off, cz + fx * off
            self.add((x - fx * 1.3, z - fz * 1.3), (x + fx * 1.3, z + fz * 1.3), step * .9, step * .9, GLYPH + self.letters.setdefault(letter, len(self.letters)))
    def bars(self, shape, centre, along, reach, on, period, paints, slant=0.):
        """Bars across `shape`, one after another in the direction `along`."""
        ux, uz = along; vx, vz = -uz + slant * ux, ux + slant * uz; n = int(reach / period) + 2
        base = [g.LineString([(centre[0] + ux * k * period - vx * 40, centre[1] + uz * k * period - vz * 40), (centre[0] + ux * k * period + vx * 40, centre[1] + uz * k * period + vz * 40)]) for k in range(-n, n + 1)]
        for k, cut in enumerate(g.intersection(np.array(base, dtype=object), shape)):
            for part in g.get_parts(cut):
                if part.geom_type == "LineString" and part.length > .5: self.add(*part.coords, on, on, paints[k % len(paints)])


def assumed_lines(out, roads):
    """Lane lines for a tile nobody surveyed, by the width of its roads; none where roads meet."""
    roads = [r for r in roads if r.get("role") not in FOOTPATHS and (r.get("widthM") or 0) >= 5.4]
    shapes = [area([r]) for r in roads]; tree = g.STRtree(shapes)
    for i, item in enumerate(roads):
        near = [shapes[j] for j in tree.query(shapes[i], predicate="intersects") if roads[j].get("sourceId") != item.get("sourceId") and roads[j].get("name") != item.get("name")]
        free = g.difference(shapes[i], g.union_all(near).buffer(2)) if near else shapes[i]
        half, oneway = item["widthM"] / 2, item["role"].startswith(("trunk", "motorway")) or item["role"].endswith("_link")
        lanes = max(1, int((2 * half - .6) // 3)); lanes += 0 if oneway else lanes % 2
        step = (2 * half - .8) / lanes
        for line in item.get("centerlines") or []:
            if len(line) < 2: continue
            for k in range(lanes + 1):
                kind = "solid" if k in (0, lanes) else "yellow" if not oneway and 2 * k == lanes else "dashed"
                way = g.intersection(g.offset_curve(g.LineString(line), -half + .4 + step * k), free)
                for part in g.get_parts(g.line_merge(way) if way.geom_type == "MultiLineString" else way):
                    if part.geom_type == "LineString" and part.length > 6: out.line(list(part.coords), *LINES[kind])


def paint(layers, road, walk, water, closed):
    out, street = Strokes(), layers.get("street") or {}
    blocked = g.union(water, closed); g.prepare(blocked); seen = set()
    # lanes do not cross, the guides over a junction do
    dashed = [g.LineString(mark["points"]) for item in layers["mobility"]["roads"] for mark in item.get("markings") or [] if mark["type"] == "dashed" and len(mark["points"]) > 1]
    one, _ = g.STRtree(dashed).query(dashed, predicate="crosses") if dashed else ((), ())
    guides = {dashed[i].wkb for i in one}
    for item in layers["mobility"]["roads"]:
        for mark in item.get("markings") or []:
            points = [tuple(p) for p in mark["points"]]; key = (mark["type"], *points)
            if key in seen or len(points) < 2 or g.intersects(blocked, g.LineString(points)): continue
            seen.add(key)
            if mark["type"] == "text": out.word(mark["text"], *points[:2])
            elif mark["type"] == "fill": out.piece(points)
            elif mark["type"] == "dashed" and g.LineString(points).wkb in guides: out.line(points, *GUIDE)
            else: out.line(points, *LINES[mark["type"]])
    if not seen: assumed_lines(out, layers["mobility"]["roads"])
    ways = [(item, line) for item in layers["mobility"]["roads"] if item.get("role") not in FOOTPATHS for line in item.get("centerlines") or [] if len(line) > 1]
    paths = np.array([g.LineString(line) for _, line in ways], dtype=object); tree = g.STRtree(paths)
    for item in street.get("crosswalks") or []:
        shape = area([item])
        if g.difference(shape, walk).area <= .25 * shape.area: continue       # on the pavement: misplaced
        shape = g.difference(shape, walk)
        ux, uz = item["axis"]; centre = item["center"]
        # bars lie along the traffic: across the way over, unless a short wide crossing had its axis taken for the road's
        near = tree.query_nearest(g.Point(centre), max_distance=12)
        if len(near):
            line = paths[near[0]]; d = g.line_locate_point(line, g.Point(centre)); p, q = (g.line_interpolate_point(line, max(0, d + e)) for e in (-1, 1))
            if abs((q.x - p.x) * ux + (q.y - p.y) * uz) > .8 * math.hypot(q.x - p.x, q.y - p.y): ux, uz = -uz, ux
        out.bars(shape, centre, (ux, uz), max(item["lengthM"], item["widthM"]) / 2, .5, 1., (WHITE,))
    for item in street.get("humps") or []:
        shape = g.difference(area([item]), walk).buffer(-.15)
        if not shape.is_empty: out.bars(shape, item["center"], item["axis"], item["lengthM"] / 2 + 2, .45, .9, (YELLOW, WHITE), .5)
    crossings = area(street.get("crosswalks")).buffer(.3)
    kerb = g.difference(g.intersection(g.boundary(g.difference(road, walk)), walk.buffer(.1)), g.union(crossings, g.box(-HALF, -HALF, HALF, HALF).boundary.buffer(.1)))
    lines = [p for p in g.get_parts(kerb) if p.geom_type == "LineString"]
    for part in g.get_parts(g.simplify(g.line_merge(g.multilinestrings(lines)), .08)) if lines else []:
        if part.length > .6: out.line(list(part.coords), STONE, .20)
    return out


def planes(*columns):
    """Columns of numbers byte by byte, the highest bytes together: they pack better so."""
    return b"".join(np.ascontiguousarray(c).view("u1").reshape(len(c), c.itemsize).T.tobytes() for c in columns)


def build(layers, closed=(), flagstones=None, rise=None):
    """`closed`: rings kept blank. `rise`: how far the road stands above the terrain at points (bridge approaches)."""
    street, mobility = layers.get("street") or {}, layers["mobility"]
    roads, walk = area(mobility["roads"] + (mobility.get("bikePaths") or [])), area(street.get("roadSurfaces"))
    closed = area([{"ring": r} for r in closed]); lots = area(street.get("parkingLots"))
    areas = [(GREEN, area((layers.get("surface") or {}).get("green"))), (ROAD, roads), (LOT, lots), (WALK, walk)]
    if flagstones is not None: areas.append((FLAGS, flagstones))
    corners, index = cut_ground([(v, a) for v, a in areas + [(GREEN, closed)] if not a.is_empty])
    driven = area(mobility["roads"], lambda role: role not in FOOTPATHS)
    strokes = paint(layers, driven, walk, area((layers.get("surface") or {}).get("water")), closed)
    rows = np.array(strokes.rows or np.empty((0, 7)), dtype=float)
    ends = np.clip(np.rint((rows[:, :4] + HALF) * SCALE), 0, SIDE).astype("<u2")
    lift = np.zeros((len(rows), 2)) if rise is None else np.stack([rise(rows[:, 0:2]), rise(rows[:, 2:4])], axis=1)
    words = "".join(strokes.letters).encode()
    data = struct.pack("<IIII", len(corners), len(index), len(rows), len(words))
    step = lambda v: np.diff(v, prepend=v.dtype.type(0))
    data += planes(step((corners & 0xffff).astype("<u2")), step((corners >> 16 & 0xffff).astype("<u2")), (corners >> 32).astype("u1"), step(index.astype("<i4")))
    data += planes(*ends.T, *np.clip(np.rint(rows[:, 4:6] * 100), 0, 255).astype("u1").T, *np.clip(np.rint(lift * 20), 0, 255).astype("u1").T, rows[:, 6].astype("<u2"))
    return (7, 0, len(corners), len(index), data + words)
