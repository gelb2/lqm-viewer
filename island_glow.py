"""Night light on the modelled islands, as thin faces that glow.js adds to the picture. Each vertex carries its distance
from the light (0 the middle, 1 the rim) and the light's strength; the fourth colour byte is when it comes on."""
import math, random
from make_lqm import ColoredMesh

WARM, SOFT, COOL, GREEN, BLUE, VIOLET, RED = (1.,.80,.56), (1.,.88,.70), (.80,.90,1.), (.74,1.,.60), (.45,.72,1.), (.74,.55,1.), (1.,.16,.10)

class Glow:
    def __init__(self, name):
        self.mesh, self.rng = ColoredMesh(), random.Random('glow'+name)
    def _face(self, points, faces, col, s):
        m, base, when = self.mesh, self.mesh.n, self.rng.randrange(230); col = m._col(col)
        for (x, y, z), r in points: m._push((x, y, z), col, when, int(round(255*min(1, r))) | int(round(255*min(1, s))) << 8)
        m.n += len(points); m.idx += [base+i for f in faces for i in f]
    def pool(self, x, z, Y, r, col=WARM, s=.2, land=None):
        """Light on the ground under a lamp, following the ground Y(x, z); none past the edge of the land."""
        k = 12; q = (0, .3, .62, 1); a = [2*math.pi*i/k for i in range(k)]
        at = [(x, z, 0)]+[(x+r*f*math.cos(t), z+r*f*math.sin(t), f) for f in q[1:] for t in a]
        pts = [((u, Y(u, v)+.3, v), f if land is None or land(u, v) else 1) for u, v, f in at]
        faces = [(0, 1+i, 1+(i+1)%k) for i in range(k)]
        for b in (1, 1+k): faces += [f for i in range(k) for f in ((b+i, b+k+i, b+k+(i+1)%k), (b+i, b+k+(i+1)%k, b+(i+1)%k))]
        self._face(pts, faces, col, s)
    def panel(self, pts, col=SOFT, s=.4): self._face([(p, 0) for p in pts], [(0, 1, 2), (0, 2, 3)], col, s)
    def wash(self, a, b, y0, y1, col=SOFT, s=.25):
        """Uplight on the wall from a to b, fading towards the top."""
        (ax, az), (bx, bz) = a, b; self._face([((ax,y0,az), 0), ((bx,y0,bz), 0), ((bx,y1,bz), 1), ((ax,y1,az), 1)], [(0, 1, 2), (0, 2, 3)], col, s)
    def washes(self, ring, y0, y1, col=SOFT, s=.25):
        for a, b in zip(ring, ring[1:]+ring[:1]): self.wash(a, b, y0, y1, col, s)
    def windows(self, ring, lo, hi, odds=.6, col=SOFT, s=.45):
        """Lit rooms behind the window bands the shader paints on material 8 (every 3.1 m)."""
        for (ax, az), (bx, bz) in zip(ring, ring[1:]+ring[:1]):
            L = math.hypot(bx-ax, bz-az); n = max(1, round(L/3.4))
            if L < 1.5: continue
            for f in range(int(lo/3.1), int(hi/3.1)+1):
                y0, y1 = f*3.1+.45, f*3.1+2.2
                if y0 < lo+.3 or y1 > hi: continue
                for i in range(n):
                    if self.rng.random() > odds: continue
                    u, v = (i+.08)/n, (i+.92)/n; p, q = (ax+(bx-ax)*u, az+(bz-az)*u), (ax+(bx-ax)*v, az+(bz-az)*v)
                    self.panel([(p[0],y0,p[1]), (q[0],y0,q[1]), (q[0],y1,q[1]), (p[0],y1,p[1])], col, s*self.rng.uniform(.55, 1))
    def spot(self, x, y, z, r, col, s=1.):
        """A small lamp seen from every side."""
        for u, v in ((r, 0), (0, r)): self.panel([(x-u,y-r,z-v), (x+u,y-r,z+v), (x+u,y+r,z+v), (x-u,y+r,z-v)], col, s)
