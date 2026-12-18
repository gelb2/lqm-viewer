"""Nodeul island: a park and a live-music venue west of Hangang bridge, a wood and helipads east of it, and the road
that joins the bridge's two halves. Outlines, woods, paths and car parks come from OpenStreetMap (nodeul_osm.json); the
rest was placed from sight of an aerial photograph, written here in that photograph's pixels: P() takes them to world
metres. Heights are estimates."""
import json, math, random
from pathlib import Path
import numpy as np, shapely
from shapely.geometry import Polygon, LineString, Point
from shapely.ops import unary_union
from island_glow import WARM, SOFT, COOL, GREEN, BLUE, VIOLET
from island_kit import Kit, sm, RIVER, CONC
from make_lqm import paint_middles

ROAD, TOP, TERRACE, PARK = 18.0, 17.8, 8.3, 9.2     # the bridge's deck, the upper level beside it, the shore walk, the low park
PALETTE = 2                                          # Hangang bridge's night colours (make_lqm.BRIDGE_PALETTE)
GRASS, DRY, WOOD, EARTH = (.33,.40,.20), (.45,.42,.27), (.19,.26,.12), (.46,.40,.30)
SAND, CLAY, PAVE, SLAB = (.57,.52,.43), (.48,.40,.32), (.50,.49,.46), (.60,.59,.55)
TAR, WHITE, GREY, DARK, STEEL = (.30,.32,.33), (.80,.80,.77), (.58,.58,.56), (.25,.24,.24), (.78,.79,.79)
D = json.loads((Path(__file__).parent/'nodeul_osm.json').read_text('utf8'))
P = lambda *px: [((x-30121.2377)/2.1147387, (y+9367.3677)/2.1440730) for x, y in px]
# where the two decks end on the island, west to east, as the bridge's outline has them
NORTH = [(-13859.3,4511.0),(-13817.9,4527.0),(-13816.0,4527.6)]
SOUTH = [(-13939.4,4649.2),(-13936.4,4651.0),(-13934.8,4648.3),(-13920.4,4656.6),(-13922.0,4659.3),(-13913.4,4664.4),(-13911.9,4661.8),(-13897.5,4670.1),(-13899.0,4672.7),(-13896.0,4674.5)]
LANES = [((-13851.0,4512.4),(-13927.6,4652.4)), ((-13825.5,4523.5),(-13904.7,4666.0))]          # carriageway middles
SPANS = [((-13927.6,4652.4),(-14119.4,4987.3)), ((-13904.7,4666.0),(-14093.6,4997.4))]          # and over the south channel

def build(mesh, origin, ring, beams, glow):
    """Fills `mesh` (local to origin) and returns the trees as (shape, x, z, y, code, dm)."""
    rng = random.Random('nodeulseom')
    loc = lambda q: [(x-origin[0], z-origin[1]) for x, z in q]
    O = {k: [loc(q) for q in v] if isinstance(v[0][0], list) else loc(v) for k, v in D.items() if k not in ('source', 'units')}
    A = lambda *px: loc(P(*px))
    isle = Polygon(ring).buffer(0); shore = isle.exterior
    road = Polygon(loc(NORTH+SOUTH[::-1]))
    forest = Polygon(O['forest']).buffer(0); woods = unary_union([Polygon(w).buffer(0) for w in O['woods']])
    hall = Polygon(O['hall']).buffer(0)
    west = Polygon(A((392,232),(500,226),(620,258),(700,290),(760,316),(775,345),(700,480),(650,595),(610,555),(530,520),(440,460),(412,415),(352,330),(370,258)))
    plateau = unary_union([west, road.buffer(3), forest.buffer(-13), hall.buffer(4)]+[LineString(q).buffer(5) for q in O['links']+O['service'][:3]]+[Polygon(q).buffer(3) for q in O['parking']])
    plateau = plateau.buffer(6).buffer(-6)
    heart = forest.buffer(-13)

    def H(x, z):
        x, z = np.asarray(x, float), np.asarray(z, float); pts = shapely.points(x, z)
        d = shapely.distance(shore, pts); up = sm(13, 0, shapely.distance(plateau, pts))*sm(8, 19, d)
        dome = 2.6*sm(0, 45, shapely.distance(heart.exterior, pts)*shapely.contains(heart, pts))
        return RIVER + (TERRACE-RIVER)*sm(0, 5, d) + (PARK-TERRACE)*sm(13, 26, d) + up*(TOP-PARK) + dome
    Y = lambda x, z: float(H(x, z))
    rim = isle.difference(isle.buffer(-19)); green = Polygon(O['lawn']).buffer(0)
    worn = Polygon(A((372,268),(415,248),(432,262),(405,320),(385,325),(366,300)))
    park = Polygon(A((60,200),(110,140),(200,108),(245,140),(262,215),(235,240),(225,290),(300,380),(335,430),(180,380),(75,310))).buffer(0)
    def cover(p):
        if worn.contains(p): return EARTH
        if forest.contains(p) or woods.contains(p): return WOOD
        if park.contains(p): return DRY
        return (.30,.36,.18) if rim.contains(p) else GRASS
    kit = Kit(mesh, isle, H, cover, rng, TERRACE, glow)
    lay, block, lerp, cells, solid, paved, rows = kit.lay, kit.block, kit.lerp, kit.cells, kit.solid, kit.paved, kit.rows
    quad = lambda *px: A(*px)

    # ---- the road between the decks, at their height, on its own embankment
    edge = list(road.exterior.coords)[:-1]; solid.append(road)
    mesh.flat([edge], ROAD, (76,79,82), 10); mesh.prism(edge, TERRACE-.5, ROAD, CONC, 6, False)
    to = lambda q: loc([q])[0]
    paint_middles(mesh, [dict(path=[to(a), to(b)], widthM=14.2, stops=[0, 0]) for a, b in LANES], lambda x, z: ROAD+.04)
    nw, ne, se, sw = np.array(to(NORTH[0])), np.array(to(NORTH[-1])), np.array(to(SOUTH[-1])), np.array(to(SOUTH[0]))
    across = (ne-nw)/math.dist(ne, nw)
    for a, b, s in ((nw, sw, 1), (ne, se, -1)):           # pavements, and lamps as the bridge has them
        a, b = a+(b-a)*.02, b-(b-a)*.02; q = [tuple(a), tuple(b), tuple(b+across*s*2.4), tuple(a+across*s*2.4)]
        mesh.prism(q, ROAD-.1, ROAD+.16, SLAB, 6)
        for i in range(6):
            p = a+(b-a)*(i+.5)/6+across*s*.5; e = p+across*s*2.2; f = p+across*s*2.6
            mesh.beam((p[0],ROAD,p[1]), (p[0],ROAD+10,p[1]), .12, (158,161,163), 4, 7); mesh.beam((p[0],ROAD+10,p[1]), (e[0],ROAD+10.4,e[1]), .07, (158,161,163), 4, 7)
            mesh.box(f[0], f[1], across[0], across[1], .9, .35, ROAD+10.15, ROAD+10.45, (158,161,163), 9)
    beds = [((803,386),(826,396),(806,430),(788,422)), ((772,444),(794,454),(764,512),(744,500)), ((734,508),(760,518),(736,566),(714,552)), ((838,326),(860,334),(846,362),(832,352)), ((698,578),(712,590),(698,618),(686,606))]
    for i, q in enumerate(beds):
        s = Polygon(A(*q)).buffer(-1).buffer(1); mesh.prism(list(s.exterior.coords)[:-1], ROAD-.1, ROAD+.22, SLAB, 6); mesh.flat([list(s.buffer(-.5).exterior.coords)[:-1]], ROAD+.26, (.40,.37,.22) if i in (0, 2) else (.27,.36,.16), 1)

    # ---- areas laid on the ground
    walk = kit.inland.buffer(-3.2).exterior
    lay(Polygon(O['apron']).buffer(0).difference(plateau.buffer(12)), (.50,.49,.45))
    lay(walk.buffer(2.2), SAND)
    lay(Polygon(A((1228,597),(1290,600),(1338,622),(1356,668),(1390,742),(1352,762),(1270,786),(1222,784),(1232,700))), SLAB)
    lay(Polygon(A((272,196),(330,166),(385,172),(392,184),(345,205),(318,228),(296,246),(270,232))), EARTH)
    lay(Polygon(A((495,240),(560,252),(640,275),(720,308),(772,345),(745,395),(690,482),(660,570),(600,540),(520,478),(440,452),(422,412),(490,252))), PAVE)
    for q in O['paths']: lay(LineString(q).buffer(1.8), CLAY)
    for q in O['service']: lay(LineString(q).buffer(2.4), SAND if q is not O['service'][1] else TAR, 4 if q is not O['service'][1] else 3)
    for q in O['links']: lay(LineString(q).buffer(2.8), TAR, 3)
    for q in O['parking']: lay(Polygon(q).buffer(0), (.34,.35,.36), 3)
    paved.append(green)
    for i in range(0, 9): lay(green.intersection(LineString(A((452+i*6-60,232),(452+i*6-130,410))).buffer(1.2)).buffer(0).difference(worn), (.36,.44,.21), 1)
    lay(Polygon(A((440,396),(470,398),(526,436),(512,462),(470,448),(428,430))), (.16,.38,.35))          # the playground's green floor
    for q in (((500,262),(548,262),(530,305),(486,290)), ((603,372),(632,384),(612,430),(580,416)), ((512,400),(545,414),(535,436),(502,420)), ((672,440),(706,456),(690,486),(660,470))):
        s = Polygon(A(*q)); lay(s, (.28,.37,.17), 1, True)

    # ---- the venue: dark and pale halls round a sunken court, terraces and steps towards the lawn
    def house(q, h, col, roof, mat=8, base=TOP): block(A(*q), base-.4, base+h, col, mat, roof)
    house(((570,262),(617,281),(590,341),(543,320)), 10.5, (.36,.35,.35), (.25,.23,.22), 6)
    house(((630,286),(706,320),(680,384),(606,350)), 8, GREY, SLAB, 6)
    house(((706,306),(736,320),(712,382),(686,370)), 5.2, GREY, (.52,.53,.52))
    house(((534,320),(606,352),(600,366),(528,334)), 4.2, DARK, (.33,.30,.27))
    house(((528,437),(572,456),(553,498),(514,480)), 7.2, (.44,.40,.37), (.31,.27,.24))
    house(((580,456),(612,470),(596,512),(560,496)), 6.4, GREY, SLAB)
    house(((612,476),(656,496),(640,536),(598,516)), 5.2, GREY, (.55,.55,.53))
    house(((572,426),(600,438),(594,450),(566,438)), 3.6, DARK, (.33,.30,.27))
    for q in (((640,402),(664,412),(650,440),(626,428)), ((488,352),(512,362),(500,388),(476,378))): house(q, 1.2, (.40,.36,.32), (.35,.30,.26), 6)
    for q, col in ((((617,281),(590,341)), VIOLET), (((543,320),(570,262)), VIOLET), (((606,350),(630,286)), BLUE), (((680,384),(606,350)), SOFT), (((630,286),(706,320)), SOFT), (((706,320),(680,384)), SOFT)):
        glow.wash(*A(*q), TOP+.2, TOP+8, col, .30)
    kit.bollards(A((500,310),(520,325),(505,345),(548,405),(575,405),(612,372),(622,398),(618,434),(645,446),(668,436),(678,410),(690,395),(700,440),(680,470),(664,492),(548,428),(600,424),(660,395)), 6)
    q = quad((536,344),(573,360),(554,397),(518,380)); solid.append(Polygon(q))
    for i in range(4): a, b = np.array(q[i]), np.array(q[(i+1)%4]); kit.walls(a, b, 1.4, TOP, TOP+1.1, SLAB)
    mesh.flat([q], TOP+.28, (.24,.33,.15), 1); mesh.flat([[lerp(q, u, v) for u, v in ((.3,.3),(.7,.3),(.7,.7),(.3,.7))]], TOP+.34, (.16,.24,.24), 7)
    q = quad((430,397),(468,322),(526,344),(488,422))
    for i in range(6):
        s = [lerp(q, u, v) for u, v in ((0,i/6),(1,i/6),(1,(i+1)/6),(0,(i+1)/6))]; block(s, TOP-.2, TOP+.35+.38*i, SLAB if i%2 else (.52,.50,.47))
        a, b = s[0], s[1]; y = TOP+.35+.38*i; glow.wash(a, b, y-.38, y+.02, WARM, .6); glow.panel([(a[0],y+.03,a[1]), (b[0],y+.03,b[1]), (b[0]+(s[2][0]-b[0])*.14,y+.03,b[1]+(s[2][1]-b[1])*.14), (a[0]+(s[3][0]-a[0])*.14,y+.03,a[1]+(s[3][1]-a[1])*.14)], WARM, .22)
    # the multi-purpose hall under the edge of the wood, and the bridge that crosses the road to it
    block(O['hall'], TOP-.4, TOP+5.4, GREY, 8, (.50,.46,.38))
    a, b = (np.array(p) for p in A((684,386),(862,473))); n = int(math.dist(a, b)/7); t = (b-a)/math.dist(a, b); m = np.array([-t[1], t[0]]); y = ROAD+6.2
    mesh.box(*((a+b)/2), t[0], t[1], math.dist(a, b), 5, y-.9, y, WHITE, 7)
    solid.append(LineString([a, b]).buffer(3))
    for s in (-2.45, 2.45):
        u, v = a+m*s, b+m*s; mesh.beam((u[0],y+1.15,u[1]), (v[0],y+1.15,v[1]), .06, STEEL, 4, 7); mesh.beam((u[0],y+.6,u[1]), (v[0],y+.6,v[1]), .04, STEEL, 4, 7)
        for i in range(n*2+1): p = u+(v-u)*i/(n*2); mesh.beam((p[0],y,p[1]), (p[0],y+1.15,p[1]), .05, STEEL, 4, 7)
        k = mesh.n; mesh.quad3((u[0],y-.9,u[1]), (v[0],y-.9,v[1]), (v[0],y-.05,v[1]), (u[0],y-.05,u[1]), WHITE, 11); beams(mesh, k, 0, y-.9, y-.05)
    for i in range(1, 11): glow.pool(*(a+(b-a)*i/11), lambda x, z, h=y: h, 3.4, SOFT, .22)
    for px in ((722,404),(783,434),(830,457)): (x, z), = A(px); mesh.box(x, z, t[0], t[1], 1.0, 2.6, ROAD-1, y-.9, CONC, 6)
    # bus shelters on both pavements
    for (px, py), side in (((716,448),1),((800,520),-1)):
        (x, z), = A((px, py)); u = (sw-nw)/math.dist(sw, nw); solid.append(Point(x, z).buffer(6))
        mesh.box(x, z, u[0], u[1], 11, 2.4, ROAD+2.9, ROAD+3.1, (.24,.42,.47), 7)
        for s in (-5, 0, 5): mesh.column(x+u[0]*s, z+u[1]*s, .1, ROAD-.2, ROAD+2.9, (.27,.32,.34), 7, 5)
        glow.pool(x, z, lambda a, b: ROAD, 6, COOL, .34)

    # ---- helipads
    for q, letter in zip(O['pads'], 'HHM'):
        q = list(Polygon(q).minimum_rotated_rectangle.exterior.coords)[:4]; s = Polygon(q); c = np.array(s.centroid.coords[0]); lay(s, (.48,.46,.41), 4, True); g = Y(*c)+.24
        for i in range(4): a, b = (c+(np.array(q[j%4])-c)*.94 for j in (i, i+1)); e, f = (c+(np.array(q[j%4])-c)*.90 for j in (i+1, i)); mesh.quad3(*[(p[0],g,p[1]) for p in (a, b, e, f)], (.80,.78,.68), 5)
        r = np.arange(24)*math.pi/12; mesh.flat([[(c[0]+w*math.cos(i), c[1]+w*math.sin(i)) for i in r] for w in (4.6, 3.9)], g+.02, (.86,.78,.42), 5)
        u = (np.array(q[1])-q[0])/math.dist(q[1], q[0]); w = np.array([-u[1], u[0]])
        for p, l, d in ((c-u*1.3, 4.4, .6), (c+u*1.3, 4.4, .6)): mesh.box(p[0], p[1], w[0], w[1], l, d, g-.05, g+.02, (.86,.86,.82), 5)
        mesh.box(c[0], c[1], u[0], u[1], 2.2, .6, g-.05, g+.02, (.86,.86,.82), 5)
        for j in range(4):
            for e in (0, .5): w = c+((np.array(q[j])*(1-e)+np.array(q[(j+1)%4])*e)-c)*.97; glow.spot(w[0], g+.25, w[1], .22, GREEN); glow.pool(w[0], w[1], Y, 2.2, GREEN, .25)
        glow.pool(c[0], c[1], Y, 9, SOFT, .12)
    (x, z), = A((1280,582)); solid.append(Point(x, z).buffer(4)); mesh.column(x, z, 2.6, Y(x, z), Y(x, z)+.5, SLAB, 6, 14)

    # ---- the river bus: its landing stage, two gangways and two boats
    q = quad((268,512),(346,546),(338,562),(260,526)); y = RIVER; mesh.prism(q, y-.4, y+1.0, (.42,.33,.27), 6)
    mesh.prism([lerp(q, u, v) for u, v in ((.35,.2),(.8,.2),(.8,.8),(.35,.8))], y+1, y+4, WHITE, 8); mesh.prism([lerp(q, u, v) for u, v in ((.32,.1),(.83,.1),(.83,.9),(.32,.9))], y+4, y+4.3, (.30,.40,.46), 6)
    cabin = [tuple(lerp(q, u, v)) for u, v in ((.35,.2),(.8,.2),(.8,.8),(.35,.8))]; glow.washes(cabin, y+1.6, y+6, SOFT, .4); glow.pool(*lerp(q, .5, .5), lambda a, b: RIVER+.8, 9, WARM, .2)
    for a, b in (((303,486),(290,522)), ((347,490),(328,532))):
        a, b = A(a, b); mesh.beam((a[0],TERRACE-1,a[1]), (b[0],y+1.2,b[1]), .9, STEEL, 4, 7)
    fore = np.array(A((336,566),(262,534))[0])-np.array(A((336,566),(262,534))[1]); fore = fore/np.hypot(*fore); beam = np.array([-fore[1], fore[0]])
    for px in ((290,552),(283,571)):
        c = np.array(A(px)[0]); hull = lambda l, w, nose: [tuple(c+fore*f+beam*s) for f, s in ((-l,-w),(l-nose,-w),(l,-w*.25),(l,w*.25),(l-nose,w),(-l,w))]
        mesh.prism(hull(16.5, 4, 6), y-.3, y+1.5, (.12,.28,.60), 7); mesh.prism(hull(16.2, 3.9, 6), y+1.5, y+2.1, WHITE, 7)
        mesh.prism(hull(13.5, 3.3, 5), y+2.1, y+4.1, (.22,.30,.36), 7, False); mesh.prism(hull(13.8, 3.5, 5), y+4.1, y+4.5, WHITE, 7)
        glow.washes(hull(13.5, 3.3, 5), y+2.4, y+6.2, SOFT, .42); glow.washes(hull(16.4, 4, 6), y+1.3, y+2.1, BLUE, .5)
        p = c+fore*5; mesh.box(p[0], p[1], fore[0], fore[1], 5, 4, y+4.5, y+6.2, WHITE, 7)

    # ---- the steel arches over the south channel, a pair of ribs to each carriageway
    for a, b in SPANS:
        a, b = np.array(to(a)), np.array(to(b)); t = (b-a)/math.dist(a, b); m = np.array([-t[1], t[0]]); L, N = 62.5, 12
        for j in range(5):
            s0 = 3+j*63.; crown = lambda i: ROAD+.5+10.8*4*(i/N)*(1-i/N)
            at = lambda i, o: a+t*(s0+L*i/N)+m*o
            for o in (-7.7, 7.7):
                for i in range(N):
                    p, q = at(i, o), at(i+1, o); k = mesh.n; mesh.beam((p[0],crown(i),p[1]), (q[0],crown(i+1),q[1]), .5, STEEL, 4, 13); beams(mesh, k, PALETTE, ROAD, ROAD+11.4)
                    if i:
                        mesh.beam((p[0],ROAD,p[1]), (p[0],crown(i),p[1]), .16, STEEL, 4, 7)
                        u = at(i+1 if i < N/2 else i-1, o); mesh.beam((p[0],crown(i),p[1]), (u[0],ROAD+.3,u[1]), .12, STEEL, 4, 7)
                p, q = at(0, o), at(N, o); mesh.beam((p[0],ROAD+.6,p[1]), (q[0],ROAD+.6,q[1]), .4, STEEL, 4, 7)
            for i in range(3, N-2):
                p, q, r = at(i, -7.7), at(i, 7.7), at(i+1, 7.7); mesh.beam((p[0],crown(i),p[1]), (q[0],crown(i),q[1]), .18, STEEL, 4, 7)
                if i < N-3: mesh.beam((p[0],crown(i),p[1]), (r[0],crown(i+1),r[1]), .12, STEEL, 4, 7)

    kit.lay_all(unary_union(solid))
    ways = [LineString(q) for q in O['paths']+O['service']+O['links']]+[walk]
    under = road.buffer(1); stood = kit.lamps(ways, lambda x, z, r: not under.contains(Point(x, z)))

    # ---- trees: the wood closed, the banks and slopes planted, a few in the park and round the venue
    decks = unary_union([LineString([to(a), to(b)]).buffer(15) for a, b in SPANS]+[LineString(loc([NORTH[1], (-13679.4,4238.9)])).buffer(34)])
    keep = shapely.prepared.prep(unary_union([p.buffer(1.5) for p in paved]+[s.buffer(2.4) for s in solid]+[decks, worn])); inner = shapely.prepared.prep(isle.buffer(-3.5))
    F, W, R, K = (shapely.prepared.prep(g) for g in (forest, woods, rim, park))
    x0, z0, x1, z1 = isle.bounds; step = 5.4; trees = []
    for i in range(int((x1-x0)/step)+1):
        for j in range(int((z1-z0)/step)+1):
            x, z = x0+(i+rng.uniform(.05,.95))*step, z0+(j+rng.uniform(.05,.95))*step; q = Point(x, z)
            if not inner.contains(q) or keep.contains(q): continue
            deep = F.contains(q); odds = .93 if deep else .78 if W.contains(q) else .42 if R.contains(q) else .07 if K.contains(q) else .30
            if rng.random() > odds: continue
            shape, tint, h = rng.choices([(0,3,10.5),(0,0,9),(1,1,10.5),(0,5,6.5),(2,6,8.5)], [40,26,12,8,4] if deep else [26,24,16,16,12])[0]
            h *= rng.uniform(.78, 1.2)*(.75 if shore.distance(q) < 12 else 1)
            trees.append((shape, x, z, Y(x, z), shape*16+tint, min(255, int(h*10))))
    for q in beds[1:2]+beds[3:]:
        for _ in range(4): x, z = lerp(A(*q), rng.uniform(.2,.8), rng.uniform(.15,.85)); trees.append((1, x, z, ROAD+.1, 16+3, int(10*rng.uniform(5, 8)))); glow.pool(x, z, lambda a, b: ROAD+.2, 3.6, GREEN, .11)
    print('nodeul trees', len(trees), 'lamps', len(stood))
    return trees
