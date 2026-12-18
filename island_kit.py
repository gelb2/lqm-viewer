"""What the modelled park islands share (seonyudo.py, nodeul.py): the ground with its bank, areas laid on it, simple
blocks and lamps. Coordinates are metres local to the island's mesh; `H(x, z)` gives the ground's height."""
import math
import numpy as np, shapely
from shapely.geometry import Polygon, Point, box
from shapely.ops import unary_union
from make_lqm import triangulate

RIVER = 5.35
STONE, CONC = (.47,.46,.42), (.56,.55,.51)
sm = lambda a, b, x: (lambda t: t*t*(3-2*t))(np.clip((x-a)/(b-a), 0, 1))

class Kit:
    def __init__(self, mesh, isle, H, cover, rng, TERRACE, glow):
        Y = lambda x, z: float(H(x, z))
        # The bank is one sloping band, so the waterline is as smooth as its outline; a 5 m grid carries everything inside.
        inland = isle.buffer(-6)
        if inland.geom_type != 'Polygon': inland = max(inland.geoms, key=lambda g: g.area)
        G = 5.0; x0, z0, x1, z1 = inland.bounds; nodes = {}
        prep = shapely.prepared.prep(inland)
        crest = list(inland.exterior.coords)[:-1]; high = {(round(x,3), round(z,3)) for x, z in crest}
        mesh.surface([list(isle.exterior.coords)[:-1], crest], lambda x, z: TERRACE if (round(float(x),3), round(float(z),3)) in high else RIVER, (.35,.37,.25), 1)
        def node(x, z):
            k = (round(x, 2), round(z, 2))
            if k not in nodes:
                col = cover(Point(x, z)); f = .92+.16*rng.random()
                mesh._push((x, Y(x, z), z), tuple(int(255*min(1, c*f)) for c in col), 1); nodes[k] = mesh.n; mesh.n += 1
            return nodes[k]
        def polygons(g): return [q for q in getattr(g, 'geoms', [g]) if q.geom_type == 'Polygon' and q.area > .05]
        level, slopes = [], []       # level cells; and the triangles of the others
        for i in range(int((x1-x0)/G)+2):
            for j in range(int((z1-z0)/G)+2):
                a, b = x0+i*G, z0+j*G; cell = box(a, b, a+G, b+G)
                if not prep.intersects(cell): continue
                halves = [((a,b),(a+G,b),(a+G,b+G)), ((a,b),(a+G,b+G),(a,b+G))]
                ys = [Y(*q) for q in halves[0]]+[Y(a, b+G)]
                if max(ys)-min(ys) < 1e-3 or not prep.contains(cell): level.append(cell)
                else: slopes += halves
                if prep.contains(cell): tris = halves
                else:
                    cut = cell.intersection(inland); tris = []
                    for g in getattr(cut, 'geoms', [cut]):
                        if g.geom_type != 'Polygon' or g.area < .02: continue
                        flat, t = triangulate([list(g.exterior.coords)[:-1]]); tris += [[tuple(flat[v]) for v in f] for f in np.asarray(t).reshape(-1, 3)]
                for t in tris: mesh.idx += [node(*map(float, v)) for v in t]
        level = unary_union(level)
        edge = list(isle.exterior.coords)
        for a, b in zip(edge, edge[1:]): mesh.quad3((a[0],RIVER-.1,a[1]), (b[0],RIVER-.1,b[1]), (b[0],RIVER,b[1]), (a[0],RIVER,a[1]), STONE, 6)
        # A skirt under water closes what the tiles' outline of the island leaves open.
        rows = lambda g: [list(g.exterior.coords)[:-1]]+[list(h.coords)[:-1] for h in g.interiors]
        foot = isle.buffer(2.5); at_edge = lambda x, z: RIVER-(.6 if isle.distance(Point(x, z)) > 1 else 0)
        for g in polygons(foot.difference(isle)): mesh.surface(rows(g), at_edge, (.35,.37,.25), 1)
        self.mesh, self.isle, self.Y, self.inland, self.level, self.slopes, self.rows, self.polygons = mesh, isle, Y, inland, level, slopes, rows, polygons
        self.glow, shore = glow, isle.buffer(-.8); self.land = lambda x, z: shore.contains(Point(x, z))
        self.paved, self.sheets, self.solid = [], [], []       # ways and areas; footprints: no trees, no lamps

    # ---- laid on the ground. Kept until all is known: nothing overlaps, and slopes are cut along the ground's own
    # triangles, so a path lies parallel to what is under it and can never sink in or flicker.
    def lay(self, shape, col, mat=4, over=False, keep=True):
        if keep: self.paved.append(shape)
        self.sheets.append((shape, col, mat, over))
    def lay_all(self, cutout):
        mesh, Y, inland, level, slopes, polygons, rings = self.mesh, self.Y, self.inland, self.level, self.slopes, self.polygons, self.rows
        done = Polygon()
        for shape, col, mat, over in sorted(self.sheets[::-1], key=lambda q: not q[3]):
            part = shape.buffer(0).intersection(inland).difference(done)
            if not over: part = part.difference(cutout)
            done = done.union(shape.buffer(0))
            for g in polygons(part.intersection(level).simplify(.03)): mesh.surface(rings(g), lambda x, z: Y(x, z)+.2, col, mat)
            near = shapely.prepared.prep(part)
            for t in slopes:
                t_ = Polygon(t)
                if not near.intersects(t_): continue
                (a, b), (c, d), (e, f) = t; h = [Y(*q) for q in t]; den = (c-a)*(f-b)-(e-a)*(d-b)
                def plane(x, z):
                    u, v = ((x-a)*(f-b)-(e-a)*(z-b))/den, ((c-a)*(z-b)-(x-a)*(d-b))/den
                    return h[0]+(h[1]-h[0])*u+(h[2]-h[0])*v+.2
                for g in polygons(part.intersection(t_)): mesh.surface(rings(g), plane, col, mat)

    # ---- building blocks
    def block(self, q, lo, hi, col, mat=6, roof=None, keep=True):
        s = Polygon(q).buffer(0); q = list(s.exterior.coords)[:-1]
        if keep: self.solid.append(s)
        mesh = self.mesh; mesh.prism(q, lo, hi, col, mat, True)
        if mat == 8: self.glow.windows(q, lo, hi)
        if roof:
            r = list(s.buffer(.5, join_style=2).exterior.coords)[:-1]; mesh.prism(r, hi, hi+.45, roof, 6, True, True)
    @staticmethod
    def lerp(q, u, v):
        (a, b, c, d) = [np.array(p) for p in q[:4]]; return tuple((a*(1-u)+b*u)*(1-v)+(d*(1-u)+c*u)*v)
    def cells(self, q, nu, nv, gap=.06):
        for i in range(nu):
            for j in range(nv): yield [self.lerp(q, (i+a)/nu, (j+b)/nv) for a, b in ((gap,gap),(1-gap,gap),(1-gap,1-gap),(gap,1-gap))]
    def walls(self, a, b, w, lo, hi, col):
        d = math.hypot(b[0]-a[0], b[1]-a[1]); self.mesh.box((a[0]+b[0])/2, (a[1]+b[1])/2, (b[0]-a[0])/d, (b[1]-a[1])/d, d+w, w, lo, hi, col, 6)
    def grid(self, q, nu, nv, w, lo, hi, col=CONC):
        for i in range(nu+1): self.walls(self.lerp(q, i/nu, 0), self.lerp(q, i/nu, 1), w, lo, hi, col)
        for j in range(nv+1): self.walls(self.lerp(q, 0, j/nv), self.lerp(q, 1, j/nv), w, lo, hi, col)

    def lamps(self, lines, free, inset=-5, every=27):
        """Short park lamps beside the given ways, where free(x, z, r)."""
        mesh, within, taken, stood = self.mesh, self.isle.buffer(inset), unary_union(self.solid), []
        for ln in lines:
            for s in np.arange(8, ln.length, every):
                a, b = ln.interpolate(s), ln.interpolate(min(ln.length, s+1)); d = math.hypot(b.x-a.x, b.y-a.y) or 1
                x, z = a.x-(b.y-a.y)/d*2.6, a.y+(b.x-a.x)/d*2.6; q = Point(x, z)
                if not within.contains(q) or taken.contains(q) or not free(x, z, 1) or any(math.hypot(x-u, z-v) < 18 for u, v in stood): continue
                stood.append((x, z)); y = self.Y(x, z); mesh.beam((x,y,z), (x,y+3.6,z), .07, (.30,.31,.32), 4, 7); mesh.column(x, z, .24, y+3.6, y+4.0, (.92,.88,.78), 9, 6)
                self.glow.pool(x, z, self.Y, 14, s=.13, land=self.land)
        return stood
    def bollards(self, points, r=5, y=None):
        """Knee-high lights standing on the ground, or at the height y."""
        for x, z in points:
            h = self.Y(x, z)+.2 if y is None else y
            self.mesh.column(x, z, .11, h, h+.7, (.30,.31,.32), 7, 5); self.mesh.column(x, z, .13, h+.7, h+.9, (.92,.88,.78), 9, 5)
            self.glow.pool(x, z, (lambda a, b: h) if y is not None else self.Y, r*1.4, s=.12, land=self.land if y is None else None)
