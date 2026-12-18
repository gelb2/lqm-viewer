"""Seonyudo: the old waterworks turned park. Outlines, paths, woods and most buildings come from OpenStreetMap
(seonyudo_osm.json); what it lacks (tanks, pylon, glasshouses, plazas, the green columns) was placed from sight of an
aerial photograph, written here in that photograph's pixels: P() takes them to world metres."""
import json, math, random
from pathlib import Path
import numpy as np, shapely
from island_glow import WARM, SOFT, COOL, GREEN, BLUE, RED
from island_kit import Kit, sm, RIVER, STONE, CONC
from shapely.geometry import Polygon, LineString, Point, box
from shapely.ops import unary_union

TOP, TERRACE, WEST = 14.2, 8.0, 9.4      # the park, the waterside walk round it, the low meadow west of the deck
GRASS, MEADOW, WOOD, SAND, PATH = (.33,.40,.20), (.36,.40,.22), (.21,.27,.13), (.57,.52,.43), (.54,.49,.41)
PLAZA, TIMBER = (.50,.41,.34), (.40,.32,.26)
POOL, GLASS, WHITE, ROOF = (.19,.26,.24), (.42,.53,.58), (.80,.80,.77), (.33,.34,.36)
D = json.loads((Path(__file__).parent/'seonyudo_osm.json').read_text('utf8'))
P = lambda *px: [((x-44959.0)/2.312, (y+3397.0)/2.316) for x, y in px]

def build(mesh, origin, ring, road_rings, clear, beams, glow):
    """Fills `mesh` (local to origin) and returns the trees as (shape, x, z, y, code, dm)."""
    rng = random.Random('seonyudo')
    loc = lambda q: [(x-origin[0], z-origin[1]) for x, z in q]
    O = {k: [loc(q) for q in v] if isinstance(v[0][0], list) else loc(v) for k, v in D.items() if k not in ('source', 'units')}
    A = lambda *px: loc(P(*px))
    isle = Polygon(ring).buffer(0)
    dock = Polygon(A((1040,368),(1145,418),(1132,458),(1225,493),(1268,540),(1400,665),(1474,752),(1455,772),(1385,692),(1250,562),(1120,492),(1000,418),(1003,398),(1030,390)))
    deck = Polygon(O['deck']).buffer(0)
    (dx0, dz0), (dx1, dz1) = A((330,425), (480,205))
    dl = math.hypot(dx1-dx0, dz1-dz0); ex, ez = (dx1-dx0)/dl, (dz1-dz0)/dl     # along the deck, northwards

    # ---- ground: heights by the distance from the water, the park's plateau east of the deck
    shore = isle.exterior
    def H(x, z):
        x, z = np.asarray(x, float), np.asarray(z, float); pts = shapely.points(x, z)
        d = shapely.distance(shore, pts); dd = shapely.distance(dock, pts)
        east = sm(-7, 7, (x-dx0)*-ez + (z-dz0)*ex)
        up = sm(13, 23, d)*sm(2, 13, dd)
        return 3 + (TERRACE-3)*sm(0, 5, d) + up*((TOP-TERRACE)*east + (WEST-TERRACE)*(1-east))
    Y = lambda x, z: float(H(x, z))
    woods = unary_union([Polygon(w).buffer(0) for w in O['woods']])
    rim = isle.difference(isle.buffer(-21)).difference(dock.buffer(2))
    plot = Polygon(A((268,190),(352,264),(300,318),(212,250)))
    bare = unary_union([Polygon(A((75,95),(120,90),(125,130),(85,200),(60,160))), Polygon(A((240,130),(275,125),(285,150),(245,155)))])
    lawns = [Polygon(A(*q)) for q in [((520,335),(560,318),(600,350),(590,385),(540,395),(515,370)), ((1112,738),(1135,722),(1152,742),(1122,845),(1092,832)),
                                      ((700,600),(760,615),(745,640),(690,625))]]
    def cover(p):
        if plot.contains(p): return (.38,.36,.24)
        if bare.contains(p): return (.52,.50,.44)
        if any(l.contains(p) for l in lawns): return (.42,.46,.25)
        if woods.contains(p) or rim.contains(p): return WOOD
        return MEADOW if (p.x-dx0)*-ez + (p.y-dz0)*ex < 0 else GRASS
    kit = Kit(mesh, isle, H, cover, rng, TERRACE, glow)
    lay, lay_all, block, lerp, cells, grid = kit.lay, kit.lay_all, kit.block, kit.lerp, kit.cells, kit.grid
    inland, paved, solid, polygons = kit.inland, kit.paved, kit.solid, kit.polygons
    quad = lambda px: A(*px); x0, z0, x1, z1 = inland.bounds
    # West of the last tile the river is only the background's: a ring of water hides how roughly that one is cut out.
    # And the last tile ends (x -19200) in a stone revetment across the open river, 2.6 m wide and 0.6 m high: water
    # over that too.
    (u, v), (w, n) = loc([(-19207, 1076), (-19199, 1889)]); seam = u+4; far = isle.buffer(14)
    for strip, y in ((box(u, v, seam, n).difference(isle), .8), (box(seam, v, w, n).difference(isle), .8), (far.intersection(box(x0-60, z0-60, u, z1+60)).difference(isle), 0)):
        for g in polygons(strip): mesh.surface(kit.rows(g), lambda x, z: RIVER+.02+(y if abs(x-seam) < .01 else 0), (.42,.50,.44), 2)


    walk = inland.buffer(-3.2).exterior.difference(dock.buffer(1))
    lay(walk.buffer(1.9), SAND)
    mesh.prism(list(dock.exterior.coords)[:-1], RIVER-.1, TERRACE+.3, (.56,.54,.49), 4); paved.append(dock)
    lay(LineString(A((800,722),(870,757),(990,815))).buffer(5), (.52,.51,.48))
    for q in O['paths']: lay(LineString(q).buffer(1.6), PATH)
    for q in O['roads']: lay(LineString(q).buffer(3.2), (.36,.36,.36), 3)
    for q, c in [(((640,335),(685,343),(672,400),(642,457),(632,440),(612,380)), (.62,.58,.50)), (((1062,664),(1132,700),(1102,752),(1042,706)), PLAZA),
                 (((1142,640),(1172,654),(1150,697),(1124,680)), PLAZA), (((1262,788),(1296,810),(1284,832),(1250,812)), PLAZA),
                 (((540,425),(572,418),(560,455),(547,450)), SAND), (((700,318),(752,335),(748,360),(705,345)), PLAZA), (((940,535),(985,545),(960,590),(945,575)), PLAZA),
                 (((540,480),(640,462),(632,540),(585,545),(545,512)), (.56,.52,.45)), (((650,462),(800,558),(790,575),(640,476)), PLAZA)]:
        lay(Polygon(A(*q)), c)
    plants, ivy = [], []      # garden shrubs, and what climbs the green columns
    def glazed(q, lo, hi, ridge, n, frame=WHITE):
        """A glasshouse over the quad q, its ridge along the first side."""
        solid.append(Polygon(q)); p, r = [lerp(q, u, v) for u, v in ((0,0),(1,0),(1,1),(0,1))], [lerp(q, 0, .5), lerp(q, 1, .5)]
        mesh.prism(q[:4], lo, lo+.7, CONC, 6, False)
        for k in range(4): a, b = p[k], p[(k+1)%4]; mesh.quad3((a[0],lo+.7,a[1]), (b[0],lo+.7,b[1]), (b[0],hi,b[1]), (a[0],hi,a[1]), GLASS, 7)
        (a, b, c, d), (e, f) = p, r; t = lambda q, y: (q[0], y, q[1])
        mesh.quad3(t(a,hi), t(b,hi), t(f,ridge), t(e,ridge), GLASS, 7); mesh.quad3(t(d,hi), t(c,hi), t(f,ridge), t(e,ridge), (.36,.46,.51), 7)
        mesh.tri3(t(a,hi), t(d,hi), t(e,ridge), GLASS, 7); mesh.tri3(t(b,hi), t(c,hi), t(f,ridge), GLASS, 7)
        for i in range(n+1):
            u = i/n; s, m, g = lerp(q, u, 0), lerp(q, u, .5), lerp(q, u, 1)
            for x, y in ((s, g),): mesh.beam(t(s,lo), t(s,hi), .07, frame, 4, 7); mesh.beam(t(g,lo), t(g,hi), .07, frame, 4, 7)
            mesh.beam(t(s,hi+.04), t(m,ridge+.04), .07, frame, 4, 7); mesh.beam(t(g,hi+.04), t(m,ridge+.04), .07, frame, 4, 7)
        mesh.beam(t(e,ridge+.05), t(f,ridge+.05), .1, frame, 4, 7)
        for k in range(4): a, b = p[k], p[(k+1)%4]; glow.panel([t(a,lo+.7), t(b,lo+.7), t(b,hi), t(a,hi)], SOFT, .16)       # lit from within
        glow.panel([t(p[0],hi), t(p[1],hi), t(f,ridge), t(e,ridge)], SOFT, .08); glow.panel([t(p[3],hi), t(p[2],hi), t(f,ridge), t(e,ridge)], SOFT, .08)

    # ---- the purifying basins, now planted: the two large sets of pools
    for q, nu, nv in ((O['aquatic'], 2, 7), (O['purify'], 2, 6)):
        q = list(Polygon(q).minimum_rotated_rectangle.exterior.coords)[:4]
        if math.dist(q[0], q[1]) < math.dist(q[1], q[2]): q = q[1:4]+q[:1]
        # pools run across the long side in two rows
        q = [lerp(q, u, v) for u, v in ((0,0),(1,0),(1,1),(0,1))]
        solid.append(Polygon(q)); block(q, TOP-.2, TOP+.35, CONC, 6, keep=False)
        for c in cells(q, nv, nu, .07):
            mesh.prism(c, TOP+.35, TOP+.75, CONC, 6, False); mesh.flat([c], TOP+.55, POOL, 7)
            glow.panel([(*p[:1], TOP+.6, p[1]) for p in c], BLUE, .018)
            for _ in range(9):     # lilies and reeds
                u, v = rng.uniform(.1,.9), rng.uniform(.06,.94); x, z = lerp(c, u, v); r = rng.uniform(.35, 1.1)
                mesh.flat([[(x+r*math.cos(a), z+r*math.sin(a)) for a in np.arange(6)*math.pi/3]], TOP+.6, (.24,.36,.16) if rng.random() < .7 else (.36,.42,.20), 1)
    # ---- the Garden of Time: sunk basins between walls
    q = quad(((700,378),(880,480),(824,560),(646,458)))
    garden = Polygon(q); paved.append(garden); grid(q, 7, 3, .55, TOP-.2, TOP+2.1, (.50,.49,.44))
    for c in cells(q, 7, 3, .12):
        mesh.flat([c], TOP+.22, *((PATH, 4) if rng.random() < .22 else ((.25,.34,.15), 1)))
        for _ in range(5):
            x, z = lerp(c, rng.random(), rng.random()); r = rng.uniform(.6, 1.5); plants.append((x, z, 1.3+1.7*r))
    # ---- the green columns: the ivy-grown piers of a reservoir whose roof was taken off, and the hall beside it
    q = quad(((988,562),(1046,604),(1012,668),(946,630))); lay(Polygon(q), (.72,.68,.58), 4, True); solid.append(Polygon(q))
    for i in range(6):
        for j in range(6):
            x, z = lerp(q, (i+1)/7, (j+1)/7); mesh.column(x, z, .45, TOP, TOP+4.2, (.30,.36,.22), 6); ivy.append((x, z, 5.6))
    for x, z, h in ivy: glow.pool(x, z, lambda a, b: TOP+.1, 2.6, GREEN, .12)
    q = quad(((1020,540),(1074,574),(1056,604),(1004,566))); lay(Polygon(q), (.30,.40,.18), 1, True); solid.append(Polygon(q))
    for q in (((1010,534),(1020,540),(985,590),(976,584)), ((985,556),(992,548),(1054,596),(1048,606))): block(quad(q), TOP, TOP+4.4, WHITE); glow.washes(quad(q), TOP+.2, TOP+4.3, SOFT, .13)
    q = quad(((1083,576),(1111,591),(1043,703),(1013,686)))                              # the story hall, under a long sawtooth of glass
    block(q, TOP, TOP+6, (.55,.60,.62), 8); solid.append(Polygon(q).buffer(2)); n = 9
    for k in range(n):
        a, b, c, d = lerp(q,0,k/n), lerp(q,1,k/n), lerp(q,1,(k+1)/n), lerp(q,0,(k+1)/n); y, t = TOP+6, TOP+7.5
        m0, m1 = lerp(q,0,(k+.25)/n), lerp(q,1,(k+.25)/n)
        mesh.quad3((a[0],y,a[1]),(b[0],y,b[1]),(m1[0],t,m1[1]),(m0[0],t,m0[1]), WHITE, 6); mesh.quad3((m0[0],t,m0[1]),(m1[0],t,m1[1]),(c[0],y,c[1]),(d[0],y,d[1]), (.34,.42,.48), 7)
        mesh.tri3((a[0],y,a[1]),(m0[0],t,m0[1]),(d[0],y,d[1]), WHITE, 6); mesh.tri3((b[0],y,b[1]),(m1[0],t,m1[1]),(c[0],y,c[1]), WHITE, 6)
    # ---- glasshouses
    for q, n in ((O['glasshouse'][:4], 8), (quad(((1362,733),(1380,742),(1337,814),(1318,802))), 4)):
        if math.dist(q[0], q[1]) < math.dist(q[1], q[2]): q = q[1:4]+q[:1]
        glazed(q, TOP, TOP+3.4, TOP+5.6, n)
    # ---- visitors' centre: white halls about two courts of pergolas; the other small houses
    for q, h, c, r in ((((1212,780),(1237,794),(1222,826),(1197,812)), 5.2, WHITE, (.70,.70,.67)), (((1236,800),(1258,813),(1224,873),(1203,859)), 6.0, (.60,.64,.65), ROOF),
                       (((1240,790),(1262,804),(1256,814),(1236,802)), 4.4, WHITE, (.70,.70,.67)), (((1248,866),(1270,879),(1262,892),(1240,879)), 4.2, WHITE, (.62,.62,.60)),
                       (((740,522),(763,535),(749,561),(726,548)), 4.2, WHITE, (.38,.62,.46)), (((1396,748),(1440,772),(1422,796),(1384,776)), 4.5, (.68,.70,.66), (.56,.68,.60)),
                       (((1478,912),(1492,926),(1452,1002),(1436,990)), 5.0, WHITE, (.66,.68,.68)), (((765,548),(800,567),(794,578),(760,560)), 3.6, (.46,.44,.40), ROOF)):
        block(quad(q), Y(*Polygon(quad(q)).centroid.coords[0])-.3, TOP+h, c, 8 if r is ROOF else 6, r)
    for q in (((1184,812),(1212,828),(1196,856),(1166,840)), ((1258,822),(1292,842),(1272,876),(1238,858))):
        q = quad(q); solid.append(Polygon(q)); lay(Polygon(q), (.34,.33,.30), 4, True)
        for i in range(9):
            for a, b in ((lerp(q,i/8,0), lerp(q,i/8,1)),): mesh.beam((a[0],TOP+3.2,a[1]), (b[0],TOP+3.2,b[1]), .12, (.45,.36,.28), 4, 6)
            if i%2 == 0:
                for v in (0,.5,1): x, z = lerp(q, i/8, v); mesh.beam((x,TOP,z), (x,TOP+3.2,z), .12, CONC, 4, 6)
    c = O['cafe'][:4]; y = Y(*Polygon(c).centroid.coords[0]); block(c, 6, y+4.6, (.52,.55,.55), 8, (.40,.31,.27))
    # ---- the round tanks: an open-air theatre under a water main, a playground, the toilets, rows of small ones
    def tank(q, floor, hi, col=CONC, w=.5):
        s = Polygon(q); solid.append(s.buffer(1)); out, inn = list(s.exterior.coords), list(s.buffer(-w).exterior.coords)
        mesh.prism(out[:-1], TOP-.2, hi, col, 6, False); mesh.prism(inn[:-1], TOP-.2, hi, col, 6, False); mesh.flat([out[:-1], inn[:-1]], hi, col, 6); mesh.flat([inn[:-1]], TOP+.3, floor, 4)
        return s
    s = tank(O['theatre'], (.55,.48,.40), TOP+1.9); cx, cz = s.centroid.coords[0]
    for k in range(3):
        r0, r1 = 10.8-1.3*k, 9.5-1.3*k; arc = np.linspace(.2, math.pi+.6, 18)
        mesh.prism([(cx+r0*math.cos(a), cz+r0*math.sin(a)) for a in arc]+[(cx+r1*math.cos(a), cz+r1*math.sin(a)) for a in arc[::-1]], TOP+.3, TOP+1.6-.42*k, CONC, 6)
    glow.pool(cx, cz, lambda x, z: TOP+.3, 10, WARM, .16)
    a, b = A((607,418), (602,470)); mesh.beam((a[0],TOP+3.6,a[1]), (b[0],TOP+3.6,b[1]), .6, (.40,.55,.62), 8, 7)
    for u in (.06,.94): x, z = a[0]+(b[0]-a[0])*u, a[1]+(b[1]-a[1])*u; mesh.beam((x,TOP,z), (x,TOP+3.6,z), .3, STONE, 6, 6)
    s = tank(O['playground'], SAND, TOP+1.0); cx, cz = s.centroid.coords[0]
    for k, c in enumerate(((.70,.22,.16),(.20,.42,.62),(.80,.62,.18))):
        a = 2.1*k; x, z = cx+5*math.cos(a), cz+5*math.sin(a); mesh.beam((x,TOP+.3,z), (x+3*math.cos(a+1.5),TOP+2.6,z+3*math.sin(a+1.5)), .4, c, 8, 7); mesh.column(x, z, .5, TOP+.3, TOP+1.6, c, 7)
    for (px, r, h, col, roof) in ((((612,524),), 5.2, 4.2, (.45,.36,.29), (.31,.26,.23)), (((452,379),(467,389),(482,399)), 2.6, 3.4, CONC, (.50,.49,.46)), (((1307,639),(1322,648),(1337,656)), 2.6, 3.4, CONC, (.50,.49,.46))):
        for x, z in A(*px): solid.append(Point(x, z).buffer(r+1)); mesh.lathe(x, z, [(r,TOP-.3),(r,TOP+h)], 16, col, 6); mesh.lathe(x, z, [(r+.35,TOP+h),(r+.35,TOP+h+.3),(.05,TOP+h+.9)], 16, roof, 6)
    # ---- the pavilion over the landing: posts under a hipped tile roof
    s = Polygon(O['pavilion']); x, z = s.centroid.coords[0]; solid.append(s.buffer(2)); y = Y(x, z)
    mesh.column(x, z, 4.6, y-.6, y+.7, CONC, 6, 6)
    for k in range(6): a = math.pi/6+k*math.pi/3; mesh.beam((x+3.7*math.cos(a),y+.7,z+3.7*math.sin(a)), (x+3.7*math.cos(a),y+4,z+3.7*math.sin(a)), .2, (.42,.17,.12), 6, 6)
    mesh.lathe(x, z, [(5.4,y+4.1),(5.5,y+4.4),(3.4,y+5.5),(1.5,y+6.9),(.1,y+8)], 6, (.20,.21,.23), 6)
    glow.pool(x, z, lambda a, b: y+.6, 4.4, WARM, .35)
    # ---- the stream garden's pond
    ponds = []
    for q in (((1222,655),(1246,668),(1240,690),(1214,684)), ((1192,650),(1206,644),(1212,660),(1198,668))):
        s = Polygon(quad(q)).buffer(2.5); paved.append(s); ponds.append(s); mesh.flat([list(s.exterior.coords)[:-1]], TOP+.22, (.50,.49,.46), 4); mesh.flat([list(s.buffer(-1.6).exterior.coords)[:-1]], TOP+.28, POOL, 7)
    # ---- kitchen-garden rows of the meadow
    q = quad(((268,190),(352,264),(300,318),(212,250)))
    for i in range(13): walls_a, walls_b = lerp(q, .04, (i+.5)/13), lerp(q, .96, (i+.5)/13); lay(LineString([walls_a, walls_b]).buffer(.75), (.25,.36,.15), 1, False, False)

    # ---- the pylon of the line across the river, red and white
    (x, z), = A((143,212)); g = Y(x, z); levels = [(0,5.2),(12,4.0),(24,2.9),(35,2.0),(44,1.4),(52,1.0),(60,.25)]; solid.append(Point(x, z).buffer(8))
    for k, ((h0, r0), (h1, r1)) in enumerate(zip(levels, levels[1:])):
        col = (.72,.24,.14) if k%2 == 0 else (.82,.82,.80); c0 = [(x+sx*r0, g+h0, z+sz*r0) for sx, sz in ((1,1),(1,-1),(-1,-1),(-1,1))]; c1 = [(x+sx*r1, g+h1, z+sz*r1) for sx, sz in ((1,1),(1,-1),(-1,-1),(-1,1))]
        for i in range(4):
            mesh.beam(c0[i], c1[i], .17, col, 4, 7); mesh.beam(c0[i], c1[(i+1)%4], .09, col, 4, 7); mesh.beam(c0[(i+1)%4], c1[i], .09, col, 4, 7); mesh.beam(c1[i], c1[(i+1)%4], .09, col, 4, 7)
    for h, w in ((38,7.5),(45,6.5),(52,5.5)):
        for s in (-1,1): mesh.beam((x,g+h+1.3,z), (x+s*w*.5,g+h,z-s*w*.86), .13, (.72,.24,.14), 4, 7); mesh.beam((x,g+h-.6,z), (x+s*w*.5,g+h,z-s*w*.86), .11, (.72,.24,.14), 4, 7); mesh.beam((x+s*w*.5,g+h,z-s*w*.86), (x+s*w*.5,g+h-1.6,z-s*w*.86), .12, (.35,.35,.36), 4, 7)

    for h in (38, 60): glow.spot(x, g+h+.6, z, .7, RED)

    # ---- the timber deck on its posts, and the footbridge that leaves from it
    DY = 17.4; ring_ = list(deck.exterior.coords)[:-1]; solid.append(deck.buffer(1.5))
    mesh.prism(ring_, DY-.9, DY-.25, (.34,.33,.31), 6, False, True); mesh.prism(ring_, DY-.25, DY, TIMBER, 6)
    bb = deck.bounds; ux, uz = -ez, ex
    for i in range(0, int(dl)+1, 9):
        for s in (3, 11):
            x, z = dx0+ex*i+ux*s, dz0+ez*i+uz*s
            if deck.contains(Point(x, z)): mesh.beam((x,Y(x,z)-.5,z), (x,DY-.8,z), .35, CONC, 8, 6)
    def rail(a, b, ya, yb, gap=3.0):
        d = math.hypot(b[0]-a[0], b[1]-a[1]); n = max(1, int(d/gap))
        for h in (.45, .8, 1.15): mesh.beam((a[0],ya+h,a[1]), (b[0],yb+h,b[1]), .045, (.55,.56,.56), 4, 7)
        for i in range(n+1): u = i/n; x, z, y = a[0]+(b[0]-a[0])*u, a[1]+(b[1]-a[1])*u, ya+(yb-ya)*u; mesh.beam((x,y,z), (x,y+1.15,z), .05, (.55,.56,.56), 4, 7)
    f0, f1 = [np.array(p) for p in O['footbridge']]
    if deck.distance(Point(f0)) > deck.distance(Point(f1)): f0, f1 = f1, f0
    st = O['steps']
    for a, b in zip(ring_, ring_[1:]+ring_[:1]):
        s = LineString([a, b])
        if s.distance(Point(f0)) < 2 and s.length < 16 or s.distance(Point(st[0])) < 1 or s.distance(Point(st[-1])) < 1: continue
        rail(a, b, DY, DY)
    for x, z in A((478,224),(418,310),(358,395)):
        mesh.beam((x,DY,z), (x,DY+3.4,z), .16, WHITE, 8, 7); mesh.lathe(x, z, [(.3,DY+3.1),(2.3,DY+3.6),(2.3,DY+3.75),(.1,DY+3.9)], 14, WHITE, 7); mesh.column(x, z, 1.1, DY, DY+.45, TIMBER, 6, 10)
        glow.pool(x, z, lambda a, b: DY, 6.5, WARM, .34)
    kit.bollards([(dx0+ex*i+ux*s, dz0+ez*i+uz*s) for i in range(6, int(dl)-3, 12) for s in (1.2, 12.6) if deck.buffer(-.4).contains(Point(dx0+ex*i+ux*s, dz0+ez*i+uz*s))], 4.5, DY)
    # steps down into the park
    a, b = (np.array(p) for p in (st if deck.distance(Point(st[0])) < deck.distance(Point(st[-1])) else st[::-1])); d = b-a; n = 16; L = math.hypot(*d); d = d/L
    for i in range(n): c = a+d*L*(i+.5)/n; y = DY-(DY-TOP)*(i+1)/n; mesh.box(c[0], c[1], d[0], d[1], L/n+.02, 3.4, y-.35, y, TIMBER, 6)
    solid.append(LineString([a, b]).buffer(3))
    # the bridge: an arch over the channel that carries the way on its back, then low piers across the park beyond
    f0 = f0-(f1-f0)/math.dist(f0, f1)*4       # its end lies on the deck
    run = f1-f0; FL = math.hypot(*run); t = run/FL; m = np.array([-t[1], t[0]]); SPAN = 122.0
    def way(s): return DY + 7.6*math.sin(math.pi*min(s, SPAN+26)/(SPAN+26))**1.3 if s < SPAN+26 else DY
    def spot(s, o): return f0+t*s+m*o
    N = int(FL/4); S = [FL*i/N for i in range(N+1)]
    for s0, s1 in zip(S, S[1:]):
        y0, y1 = way(s0), way(s1); p = [spot(s0,-2.1), spot(s1,-2.1), spot(s1,2.1), spot(s0,2.1)]; y = [y0,y1,y1,y0]
        mesh.quad3(*[(q[0],h,q[1]) for q, h in zip(p, y)], TIMBER, 6); mesh.quad3(*[(q[0],h-.7,q[1]) for q, h in zip(p, y)], (.40,.41,.42), 7)
        for i, j in ((0,1),(3,2)):
            k = mesh.n; mesh.quad3((p[i][0],y[i]-.7,p[i][1]), (p[j][0],y[j]-.7,p[j][1]), (p[j][0],y[j],p[j][1]), (p[i][0],y[i],p[i][1]), (.60,.62,.63), 11); beams(mesh, k, 8, lambda x, z, b=y0: b-.7, lambda x, z, b=y0: b)
        for o in (-2, 2): rail(tuple(spot(s0,o)), tuple(spot(s1,o)), y0, y1, 4)
    for s in np.arange(6, FL-3, 11): glow.pool(*spot(s, 0), lambda x, z, y=way(s): y, 2.6, SOFT, .16)
    C = 14.0+SPAN/2
    def rib(s): u = (s-14)/SPAN; return 5.5+(way(C)-1.2-5.5)*4*u*(1-u)
    for o in (-1.5, 1.5):
        R = [14+SPAN*i/28 for i in range(29)]
        for s0, s1 in zip(R, R[1:]):
            a, b = spot(s0,o), spot(s1,o); k = mesh.n; mesh.beam((a[0],rib(s0),a[1]), (b[0],rib(s1),b[1]), .55, (.74,.75,.75), 6, 13); beams(mesh, k, 8, 5.5, way(C))
        for s in R[2:-2:2]:
            a = spot(s,o)
            if way(s)-.7-rib(s) > .9: mesh.beam((a[0],rib(s),a[1]), (a[0],way(s)-.6,a[1]), .2, (.74,.75,.75), 6, 7)
    for s in (14, 14+SPAN): x, z = spot(s, 0); mesh.box(x, z, t[0], t[1], 7, 8, RIVER-.1 if s < 50 else 4.5, 6.4, CONC, 6)
    for s in np.arange(SPAN+30, FL, 18): x, z = spot(s, 0); mesh.beam((x,6,z), (x,way(s)-.7,z), .5, CONC, 8, 6)

    lay_all(unary_union(solid+[garden]+[s for s in ponds]))

    x, z = spot(FL-2, 0); mesh.box(x, z, t[0], t[1], 5, 6, 6, DY-.7, CONC, 6)      # landing on the south bank

    # ---- lamps along the ways
    stood = kit.lamps([LineString(q) for q in O['paths']+O['roads']]+list(getattr(walk, 'geoms', [walk])), lambda x, z, r: clear(x+origin[0], z+origin[1], r))

    # ---- trees, the city's own kinds: thick in the mapped woods and on the banks, standing apart in the gardens
    keep = unary_union([p.buffer(1.6) for p in paved]+[s.buffer(2.6) for s in solid]+[l for l in lawns]+[plot.buffer(2), bare])
    keepers = shapely.prepared.prep(keep); inner = shapely.prepared.prep(isle.buffer(-3.5)); W = shapely.prepared.prep(woods); Rm = shapely.prepared.prep(rim)
    west = lambda x, z: (x-dx0)*-ez+(z-dz0)*ex < 0
    trees = [(0, x, z, TOP-.1, t, int(h*10)) for (x, z, h), t in zip(plants, rng.choices((0, 3, 4, 8), k=len(plants)))]
    trees += [(1, x, z, TOP-.6, 16+3, int(h*10)) for x, z, h in ivy]
    for i in range(int((x1-x0)/5.6)+1):
        for j in range(int((z1-z0)/5.6)+1):
            x, z = x0+(i+rng.uniform(.05,.95))*5.6, z0+(j+rng.uniform(.05,.95))*5.6; q = Point(x, z)
            if not inner.contains(q) or keepers.contains(q): continue
            odds = .86 if W.contains(q) else .62 if Rm.contains(q) else .07 if west(x, z) else .40
            if rng.random() > odds: continue
            shape, tint, h = rng.choices([(0,3,9.5),(0,0,8),(1,1,11),(0,5,6.5),(2,6,8.5),(3,7,12),(0,8,5.5)], [30,24,16,12,8,6,4])[0]
            if shore.distance(q) < 12: h *= .75
            h *= rng.uniform(.75, 1.2)
            if not clear(x+origin[0], z+origin[1], h*.45): continue
            trees.append((shape, x, z, Y(x, z), shape*16+tint, min(255, int(h*10))))
    print('seonyu trees', len(trees), 'lamps', len(stood))
    return trees
