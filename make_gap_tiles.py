"""Fill the notch in the surveyed tiles between Yongsan and Seocho (x -16..-12, z 4..6), and Yeouido with the bank
south of it (x -20..-17, z 3..5), from open data.

The LocationQuest survey stops at the river there, which cut Banpo bridge in mid-river and left Dongjak and Hangang
bridges out altogether. This writes tiles of the same layer format into tiles_extra/, which make_lqm.py and
make_basemap.py read beside the surveyed ones:

  OpenStreetMap (ODbL)        roads, buildings, bridge outlines, parks, water, crossings, stops
  AWS terrain tiles z14       ground, cleaned of buildings and fitted to the surveyed heights along every shared edge
  ESA WorldCover 2021 (CC BY) tree cover

Not surveyed, so estimated: building heights OSM does not give, deck heights, pavements, lamps and street trees.

  uv run --with scipy --with rasterio make_gap_tiles.py [hangang | yeouido]      (network on the first run only)
"""
import gzip, hashlib, json, math, os, sys
from collections import defaultdict
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage
from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import polygonize, unary_union
import make_basemap_data as DATA
from make_lqm import SRC

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "tiles_extra"
# region: the tiles it fills, x and z from and to
REGIONS = {"hangang": (-16, -11, 4, 7), "yeouido": (-20, -16, 3, 6)}
REGION = sys.argv[1] if len(sys.argv) > 1 else "hangang"
X0, X1, Z0, Z1 = REGIONS[REGION]
TILES = [(x, z) for z in range(Z0, Z1) for x in range(X0, X1)]
AREA = box(X0 * 960, Z0 * 960, X1 * 960, Z1 * 960)
RIVER = 5.0             # the surveyed ground height under the Han
PITCH = 12.0

CARS = {"trunk": 3, "primary": 3, "secondary": 2, "tertiary": 2, "trunk_link": 2, "primary_link": 2, "secondary_link": 2,
        "tertiary_link": 2, "residential": 2, "unclassified": 2, "living_street": 1, "service": 1, "busway": 2}
WIDTHS = {"trunk": 17, "primary": 14, "secondary": 12, "tertiary": 9, "trunk_link": 7, "primary_link": 7, "secondary_link": 6,
          "tertiary_link": 6, "residential": 6, "unclassified": 6, "living_street": 4.2, "service": 4, "busway": 7,
          "footway": 2.2, "path": 1.7, "steps": 1.8, "cycleway": 2.8, "pedestrian": 4, "track": 3}
AVENUES = ("primary", "secondary", "tertiary")
# One deck height per bridge. Banpo is raised over the surveyed estimate so Jamsu bridge clears the water under it.
DECKS = {"반포대교": 19.5, "동작대교": 18.5, "한강대교": 18.0, "한강철교": 16.5, "노량대교": 13.4,
         "마포대교": 15.08, "서강대교": 15.5, "원효대교": 15.5, "서울교": 14.6, "여의교": 14.6, "여의2교": 14.6}
# drawn by hand instead (yeouido.py), with everything recorded inside them
MODELLED = json.loads((ROOT / "yeouido_osm.json").read_text("utf8"))["replaces"] if (ROOT / "yeouido_osm.json").exists() else []


def fetch():
    x0, z0, x1, z1 = AREA.bounds
    x0, x1, z0, z1 = x0 - 1100, x1 + 1300, z0 - 900, z1 + 700
    b = "%.6f,%.6f,%.6f,%.6f" % (DATA.wzlat(z1), DATA.wxlon(x0), DATA.wzlat(z0), DATA.wxlon(x1))
    q = f"""[out:json][timeout:240][bbox:{b}];
(way[highway];way[railway];way[building];relation[building];way["building:part"];way[man_made=bridge];relation[man_made=bridge];
way[leisure];relation[leisure];way[landuse];relation[landuse];way[natural];relation[natural][natural!=water];way[waterway];way[amenity=parking];way[barrier];
node[highway];node[natural=tree];node[amenity=bench];node[railway=subway_entrance];);out body geom;"""
    osm = os.path.join(DATA.CACHE, f"osm_{REGION}.json")
    if not DATA.overpass(q, osm): raise SystemExit("OpenStreetMap download failed")
    a = DATA.tile_float(DATA.wxlon(x0), DATA.wzlat(z0), 14); b = DATA.tile_float(DATA.wxlon(x1), DATA.wzlat(z1), 14)
    for x in range(int(a[0]), int(b[0]) + 1):
        for y in range(int(a[1]), int(b[1]) + 1):
            DATA.fetch(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/14/{x}/{y}.png", os.path.join(DATA.CACHE, "dem", "14", str(x), f"{y}.png"))
    cover = os.path.join(DATA.CACHE, f"cover_{REGION}.npz")
    if not os.path.exists(cover):
        import rasterio
        from rasterio.windows import from_bounds
        url = "/vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N36E126_Map.tif"
        with rasterio.open(url) as f:
            w = from_bounds(DATA.wxlon(x0), DATA.wzlat(z1), DATA.wxlon(x1), DATA.wzlat(z0), f.transform).round_offsets().round_lengths()
            t = f.window_transform(w)
            np.savez_compressed(cover, cells=f.read(1, window=w), t=[t.a, t.c, t.e, t.f])
    return json.load(open(osm, encoding="utf8"))["elements"], np.load(cover)


def world(geometry): return [((p["lon"] - DATA.LON0) / DATA.KX, (DATA.LAT0 - p["lat"]) / DATA.KZ) for p in geometry]

def polygon(e):
    """A way or multipolygon relation as a valid shape, or None."""
    if e["type"] == "way":
        g = world(e.get("geometry") or [])
        if len(g) < 4 or g[0] != g[-1]: return None
        s = Polygon(g)
    else:
        rings = {"outer": [], "inner": []}
        for m in e.get("members") or []:
            if m.get("geometry") and len(m["geometry"]) > 1: rings["inner" if m.get("role") == "inner" else "outer"].append(LineString(world(m["geometry"])))
        s = unary_union(list(polygonize(unary_union(rings["outer"])))) if rings["outer"] else None
        if s is None or s.is_empty: return None
        if rings["inner"]: s = s.difference(unary_union(list(polygonize(unary_union(rings["inner"])))))
    s = s if s.is_valid else s.buffer(0)
    return None if s.is_empty else s

def parts(shape):
    if shape.is_empty: return []
    if shape.geom_type == "Polygon": return [shape]
    return [g for g in getattr(shape, "geoms", []) if g.geom_type == "Polygon"]

def lines(shape):
    if shape.is_empty: return []
    if shape.geom_type == "LineString": return [shape]
    return [g for g in getattr(shape, "geoms", []) if g.geom_type == "LineString"]

def number(text):
    try: return float(str(text).split(";")[0].replace("m", "").strip())
    except (TypeError, ValueError): return None

def seed(text): return int(hashlib.md5(str(text).encode()).hexdigest()[:8], 16)


class Tile:
    """Collects world-space items and writes them in tile-local metres."""
    def __init__(self, tx, tz):
        self.tx, self.tz = tx, tz; self.ox, self.oz = tx * 960 + 480, tz * 960 + 480
        self.square = box(tx * 960, tz * 960, tx * 960 + 960, tz * 960 + 960)
        self.padded = box(self.ox - 640, self.oz - 640, self.ox + 640, self.oz + 640)
        self.layers = {"mobility": defaultdict(list), "surface": defaultdict(list), "street": defaultdict(list), "structures": defaultdict(list), "vegetation": defaultdict(list)}
    def p(self, q): return [round(q[0] - self.ox, 2), round(q[1] - self.oz, 2)]
    def area(self, shape, limit, **item):
        rows = []
        for k, g in enumerate(parts(shape.intersection(limit)) if limit is not None else parts(shape)):
            if g.area < 1: continue
            c = g.representative_point()
            rows.append({**item, "id": f"{item['sourceId']}:{k}", "ring": [self.p(q) for q in g.exterior.coords],
                         "holes": [[self.p(q) for q in h.coords] for h in g.interiors if Polygon(h).area > 4], "point": self.p((c.x, c.y))})
        return rows
    def write(self):
        folder = OUT / f"{self.tx}_{self.tz}"; folder.mkdir(parents=True, exist_ok=True)
        for old in folder.glob("*.json.gz"): old.unlink()
        for layer, data in self.layers.items():
            raw = json.dumps({"schemaVersion": 1, "layer": layer, "tile": f"{self.tx}_{self.tz}", "data": data}, ensure_ascii=False, separators=(",", ":")).encode()
            (folder / f"{layer}-{hashlib.sha256(raw).hexdigest()[:12]}.json.gz").write_bytes(gzip.compress(raw, 9, mtime=0))


# ------------------------------------------------------------------------------------------------ ground
def surveyed_heights(x0, z0, cols, rows):
    """Heights the tiles round the region have, on the 12 m world lattice starting at node (x0, z0); nan where no tile reaches."""
    H = np.full((rows, cols), np.nan)
    for f in [*Path(SRC).glob("*_*/elevation-*.json.gz"), *OUT.glob("*_*/elevation-*.json.gz")]:
        tx, tz = map(int, f.parent.name.split("_"))
        if not (X0 - 2 <= tx <= X1 + 1 and Z0 - 2 <= tz <= Z1 + 1) or (tx, tz) in TILES: continue
        e = json.load(gzip.open(f))["data"]; h = np.array(e["heights"], dtype=float).reshape(e["rows"], e["cols"])[4:85, 4:85]
        i, j = round((tx * 960 - x0) / PITCH), round((tz * 960 - z0) / PITCH)
        a, b = max(0, i), max(0, j); c, d = min(cols, i + 81), min(rows, j + 81)
        if a < c and b < d: H[b:d, a:c] = h[b - j:d - j, a - i:c - i]
    return H

def low_land(elements):
    """Yeouido stands behind a dyke: the riverside parks, the Saetgang stream round its south and the expressway along
    that stream lie well below it. (shape, height) from the widest to the narrowest, then
    the banks on which its bridges come ashore."""
    if REGION != "yeouido": return [], Polygon()
    tags = lambda e: e.get("tags") or {}
    def named(*names): return unary_union([p for e in elements if tags(e).get("name") in names and tags(e).get("leisure") == "park" for p in [polygon(e)] if p is not None])
    road = unary_union([LineString(world(e["geometry"])).buffer(22) for e in elements if e["type"] == "way" and tags(e).get("name") == "올림픽대로" and not tags(e).get("bridge")])
    shore, brook = named("여의도한강공원"), named("여의도샛강생태공원")
    around = box(-18300, 2500, -15000, 4830).difference(unary_union([shore, brook, road]).buffer(1))
    town = next(p for p in parts(around) if p.contains(Point(-16800, 3900)))
    # the bridges come ashore on banks as high as the town
    ways = [(e, LineString(world(e["geometry"]))) for e in elements if e["type"] == "way" and tags(e).get("highway") in CARS and len(e["geometry"]) > 1 and not tags(e).get("tunnel")]
    ways = [(e, l) for e, l in ways if tags(e)["highway"] not in ("trunk", "trunk_link", "motorway", "motorway_link") and "노들로" not in tags(e).get("name", "")]
    wet = unary_union([p for e in elements if tags(e).get("natural") == "water" for p in [polygon(e)] if p is not None]); banks, under = [], []
    for e in elements:
        s = polygon(e) if tags(e).get("man_made") == "bridge" and tags(e).get("name") in DECKS else None
        if s is None: continue
        leaving = [l for w, l in ways if l.intersects(s.boundary) and not tags(w)["highway"].endswith("_link")]
        ends = [q for l in leaving for q in (lambda c: getattr(c, "geoms", [c]))(l.intersection(s.boundary)) if q.geom_type == "Point"]
        # the streets that duck under it, down to their lowest between the last 60 m on either side
        under += [(d, unary_union([l.intersection(s.buffer(d)) for e2, l in ways if not tags(e2).get("bridge") and l.intersection(s).length > 12 and l.intersection(s.buffer(-4)).length > 8]).buffer(13)) for d in (60, 40, 20)]
        for q in ends:
            near = [l.intersection(q.buffer(100)) for e2, l in ways if l.distance(q) < 60 and not tags(e2).get("bridge")]
            banks.append(unary_union([q.buffer(30)] + [l.buffer(17) for l in near]))
    banks = unary_union(banks + [Polygon()]).difference(road.buffer(-13)); road = road.difference(banks)
    dips = [(unary_union([g for k, g in under if k == d]), y) for d, y in ((60, 11.8), (40, 10.2), (20, 8.7))]; banks = banks.difference(dips[-1][0])
    return [(town, 13.3), (shore.buffer(-6).difference(banks), 7.0), (road, 8.4), (brook.buffer(-4).difference(banks), 7.2), *dips], banks

def ground(river, islands, low=(), banks=Polygon(), streams=Polygon()):
    x0, z0, x1, z1 = AREA.bounds
    x0, z0, x1, z1 = x0 - 480, z0 - 480, x1 + 480, z1 + 480
    cols, rows = round((x1 - x0) / PITCH) + 1, round((z1 - z0) / PITCH) + 1
    X, Z = np.meshgrid(x0 + np.arange(cols) * PITCH, z0 + np.arange(rows) * PITCH)
    lon, lat = DATA.LON0 + X * DATA.KX, DATA.LAT0 - Z * DATA.KZ; n = 1 << 14
    px = (lon + 180) / 360 * n * 256 - .5; py = (1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) / 2 * n * 256 - .5
    tx0, ty0 = int(px.min() // 256), int(py.min() // 256); tx1, ty1 = int(px.max() // 256), int(py.max() // 256)
    mosaic = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256))
    for x in range(tx0, tx1 + 1):
        for y in range(ty0, ty1 + 1):
            im = np.asarray(Image.open(os.path.join(DATA.CACHE, "dem", "14", str(x), f"{y}.png")).convert("RGB"), dtype=float)
            mosaic[(y - ty0) * 256:(y - ty0 + 1) * 256, (x - tx0) * 256:(x - tx0 + 1) * 256] = im[:, :, 0] * 256 + im[:, :, 1] + im[:, :, 2] / 256 - 32768
    H = ndimage.map_coordinates(mosaic, [py - ty0 * 256, px - tx0 * 256], order=1)
    # the radar model stands on roofs and crowns: open it over a city block, then smooth
    H = ndimage.gaussian_filter(ndimage.grey_opening(H, size=(29, 29)), 6) if low else ndimage.gaussian_filter(ndimage.grey_opening(H, size=(9, 9)), 3)
    import shapely
    wet = shapely.contains_xy(unary_union([river, islands]), X, Z)
    off = ndimage.distance_transform_edt(~wet) * PITCH
    H = np.maximum(H, RIVER + np.minimum(8.5, off / 7))
    for shape, y in low: H = np.where(shapely.contains_xy(shape, X, Z), np.minimum(H, np.minimum(y, RIVER + .6 + off / 14)), H)
    if not banks.is_empty: H = np.where(shapely.contains_xy(banks, X, Z), np.maximum(H, 13.3), H)
    if low: H = ndimage.gaussian_filter(H, .7)
    brook = shapely.contains_xy(streams.buffer(3), X, Z) if not streams.is_empty else np.zeros_like(wet)
    H[brook] = RIVER + .2
    known = surveyed_heights(x0, z0, cols, rows); fixed = ~np.isnan(known)
    # carry the difference along the shared edges into the gap, fading out over a few hundred metres
    D = np.where(fixed, np.nan_to_num(known) - H, 0.0)
    for _ in range(3000):
        P = np.pad(D, 1, mode="edge")
        D = np.where(fixed, D, (P[:-2, 1:-1] + P[2:, 1:-1] + P[1:-1, :-2] + P[1:-1, 2:]) / 4.004)
    H = np.where(fixed, np.nan_to_num(known), np.maximum(H + D, RIVER))
    H[wet & ~fixed] = RIVER; H[brook & ~fixed] = RIVER + .2
    def at(x, z):
        return float(ndimage.map_coordinates(H, [[(z - z0) / PITCH], [(x - x0) / PITCH]], order=1, mode="nearest")[0])
    def grid(tile):
        i, j = round((tile.ox - 528 - x0) / PITCH), round((tile.oz - 528 - z0) / PITCH)
        return H[j:j + 89, i:i + 89]
    return at, grid


def main():
    elements, cover = fetch()
    tags = lambda e: e.get("tags") or {}
    tiles = [Tile(*t) for t in TILES]
    water = json.load(open(os.path.join(DATA.CACHE, "osm_water.json"), encoding="utf8"))["elements"]
    han = next(e for e in water if e["id"] == 152336)
    reach = AREA.buffer(700)
    outer = {"type": "relation", "members": [dict(m, role="outer") for m in han["members"] if m.get("role") != "inner"]}
    river = polygon(outer).intersection(reach)
    islands = unary_union([p for m in han["members"] if m.get("role") == "inner" and m.get("geometry")
                           for p in [polygon({"type": "way", "geometry": m["geometry"]})] if p is not None and p.intersects(reach)])
    streams = unary_union([p for e in water if e["id"] != 152336 and e["type"] in ("way", "relation") and (tags(e).get("water") == "river") for p in [polygon(e)] if p is not None and p.intersects(reach)] or [Polygon()])
    if REGION == "hangang": streams = Polygon()
    height, heights = ground(river, islands, *low_land(elements), streams)
    print("ground ready", flush=True)

    # ---------------- bridges: OSM deck outlines with the carriageways on them
    ways = [(e, LineString(world(e["geometry"]))) for e in elements if e["type"] == "way" and tags(e).get("highway") in WIDTHS
            and len(e.get("geometry") or []) > 1 and not tags(e).get("area") == "yes"]
    def width(e):
        t = tags(e); w, n = number(t.get("width")), number(t.get("lanes"))
        if w: return w
        if n and t["highway"] in CARS: return max(WIDTHS[t["highway"]] * .5, n * 3.3 + 1)
        return WIDTHS[t["highway"]]
    spans = [(e, l) for e, l in ways if tags(e).get("bridge") and tags(e)["highway"] in CARS]
    outlines = defaultdict(list); loose = []
    for e in elements:
        if tags(e).get("man_made") != "bridge": continue
        s = polygon(e)
        if s is None or not s.intersects(AREA): continue
        name = (tags(e).get("name") or "").split(" ")[0]
        if name == "잠수교": continue                 # the lower deck is drawn with Banpo bridge
        (outlines[name] if name in DECKS else loose).append((e, s))
    for e, l in spans:
        # Hangang bridge is mapped without an outline of its own over part of its length
        if (tags(e).get("bridge:name") or tags(e).get("name")) in ("한강대교", "양녕로") and l.intersects(AREA):
            outlines["한강대교"].append((e, l.buffer(width(e) / 2 + 1.2, cap_style="flat", join_style="mitre")))
    joined = {}
    for name, rows in outlines.items():
        s = unary_union([r[1] for r in rows])
        if name == "한강대교":       # close the gap between the two carriageways; take in the ramps that leave it
            s = s.buffer(3.5, join_style="mitre").buffer(-3.5, join_style="mitre")
            near = [r for r in loose if r[1].distance(s) < 3 and "노들" in (tags(r[0]).get("name") or "")]
            loose = [r for r in loose if r not in near]
            s = unary_union([s] + [r[1].buffer(1.5) for r in near])
        if name == "동작대교":       # the outline takes in every ramp at both ends, at several levels: keep the through road and the railway
            main = [l.buffer((width(e) if tags(e).get("highway") else 5) / 2 + 1.3, cap_style="flat", join_style="mitre") for e in elements
                    if e["type"] == "way" and tags(e).get("bridge") and (tags(e).get("highway") == "primary" or tags(e).get("railway") == "subway")
                    for l in [LineString(world(e["geometry"]))] if l.intersection(s).length > .6 * l.length]
            s = unary_union(main).buffer(2.5, join_style="mitre").buffer(-2.5, join_style="mitre")
        joined[name] = s
    decks = []      # name, shape, height, id
    for name, s in joined.items():
        for k, g in enumerate(parts(s)): decks.append((name, g, DECKS[name], f"osm/bridge/{name}/{k}"))
    for e, s in sorted(loose, key=lambda r: -r[1].area):
        if any(s.intersection(d[1]).area > .6 * s.area for d in decks): continue
        # Gangbyeon expressway runs partly outside the outline recorded for it here: widen the outline to carry it
        if tags(e).get("name") == "반포대교통과교": s = max(parts(unary_union([s] + [l.intersection(s.buffer(40)).buffer(width(w) / 2 + .8, cap_style="flat") for w, l in spans
                                         if tags(w)["highway"] == "trunk" and l.length > 300 and l.intersection(s).length > 60])), key=lambda g: g.area)
        c = [height(*q) for q in s.exterior.coords]
        # an overpass clears the street under it; a bridge over a stream carries its road on at street level
        crossing = not (tags(e).get("name") or "").startswith(("동작", "신동작", "반포천")) and any(tags(w)["highway"] in CARS and tags(w)["highway"] != "service" and not tags(w).get("bridge") and not tags(w).get("tunnel")
                       and l.intersects(s) and not s.intersects(Point(l.coords[0])) and not s.intersects(Point(l.coords[-1])) for w, l in ways)
        y = max(np.percentile(c, 80) + (5.6 if crossing else .6), RIVER + 5 if s.intersects(river) else 0)
        above = [d[2] for d in decks if d[0] in DECKS and s.intersection(d[1]).area > 60]
        if above: y = min(above) - 4.9       # passes under a river bridge, whose girders are 2.6 m deep
        decks.append((tags(e).get("name") or f"고가 {e['id']}", s, round(float(y), 2), f"osm/way/{e['id']}"))
    for name, s, y, _ in decks: print("deck", name, round(s.area), "m2 at", y)
    given = {b["sourceId"]: b["deckY"] for f in OUT.glob("*_*/mobility-*.json.gz") if tuple(map(int, f.parent.name.split("_"))) not in TILES
             for b in json.load(gzip.open(f))["data"].get("bridges", [])}
    decks = [(name, s, given.get(sid, y), sid) for name, s, y, sid in decks]
    over = unary_union([d[1] for d in decks])
    for t in tiles:
        for name, s, y, sid in decks:
            mids = []
            for e, l in spans:
                if name == "한강철교" or name == "반포대교통과교" and not (tags(e)["highway"] == "trunk" and l.length > 300) or l.intersection(s).length < .6 * l.length and (l.intersection(s).length < 60 or tags(e)["highway"].endswith("_link")): continue
                for part in lines(l.intersection(s).intersection(t.padded)):
                    if part.length > 4: mids.append({"widthM": round(width(e), 1), "stops": [0, 0], "path": [t.p(q) for q in part.simplify(.2).coords]})
            length = max(1, s.minimum_rotated_rectangle.length / 2)
            w = max([width(e) for e, l in spans if l.intersection(s).length > .5 * l.length] + [min(24, s.area / length)])
            t.layers["mobility"]["bridges"] += [{**b, "middles": mids} for b in t.area(s.simplify(.15), t.padded, source="bridges", sourceId=sid, name=name,
                role="official_deck_outline", widthM=round(max(w, 8.2), 1), deckY=y, deckQuality="display_estimate", crossesWater=bool(s.intersects(river)))]

    # ---------------- roads, pavements, crossings, lamps
    skip = unary_union([islands.buffer(4), river.difference(over.buffer(1))]) if not islands.is_empty else river
    roads = []
    for e, l in ways:
        t = tags(e)
        if t.get("tunnel") and t["tunnel"] != "building_passage" or not l.intersects(AREA): continue
        if t.get("bridge") and (l.intersection(over).length > .5 * l.length or l.intersection(river).length > 20): continue
        s = l.buffer(width(e) / 2, cap_style="flat" if width(e) > 5 else "round", join_style="round", quad_segs=3)
        s = s.difference(skip) if s.intersects(skip) else s
        if not s.is_empty: roads.append((e, l, s))
    cars = [r for r in roads if tags(r[0])["highway"] in CARS]
    car_area = unary_union([r[2] for r in cars])
    for e, l, s in roads:
        for t in tiles:
            if not s.intersects(t.square): continue
            mid = [[t.p(q) for q in g.coords] for g in lines(l.intersection(t.square))]
            extra = {"name": tags(e)["name"]} if tags(e).get("name") else {}
            t.layers["mobility"]["roads"] += t.area(s, t.square, source="osm", sourceId=f"osm/way/{e['id']}", role=tags(e)["highway"], widthM=round(width(e), 1), centerlines=mid, **extra)

    modelled = unary_union([Polygon(r).buffer(1) for r in MODELLED] or [Polygon()])
    shapes = []
    for e in elements:
        if "building" not in tags(e) or e["type"] == "node" or tags(e)["building"] in ("no", "roof", "construction"): continue
        s = polygon(e)
        if s is None or s.area < 12 or not AREA.contains(s.representative_point()) or s.representative_point().within(skip): continue
        if s.representative_point().within(modelled): continue
        if tags(e).get("location") == "underground" or (number(tags(e).get("layer")) or 0) < 0: continue
        if 0 < s.intersection(over).area < .1 * s.area: s = max(parts(s.difference(over.buffer(1.5))), key=lambda g: g.area)          # a viaduct brushing past a corner
        shapes.append((e, s))
    blocks = unary_union([s for _, s in shapes])
    military = unary_union([p for e in elements if tags(e).get("landuse") == "military" for p in [polygon(e)] if p is not None] or [Polygon()])

    kerbs = unary_union([l.buffer(width(e) / 2 + (3 if tags(e)["highway"] != "residential" else 0), cap_style="flat") for e, l, _ in cars if tags(e)["highway"] in AVENUES] or [Polygon()])
    pavement = kerbs.difference(car_area).difference(blocks).difference(skip).difference(over)
    for t in tiles:
        t.layers["street"]["roadSurfaces"] += [g for g in t.area(pavement.simplify(.15), t.square, source="street_objects", sourceId="osm/sidewalk", role="sidewalk")]
    tree = STRtree([l for _, l, _ in cars])
    def beside(p, limit=30):
        """(way, unit vector along it, nearest point) of the carriageway nearest to p."""
        k = tree.nearest(Point(p)); e, l, _ = cars[k]
        if l.distance(Point(p)) > limit: return None
        d = l.project(Point(p)); a, b = l.interpolate(max(0, d - 1)), l.interpolate(min(l.length, d + 1)); n = math.hypot(b.x - a.x, b.y - a.y) or 1
        return e, ((b.x - a.x) / n, (b.y - a.y) / n), l.interpolate(d)
    def tile_of(p): return next((t for t in tiles if t.square.contains(Point(p))), None)
    def free(p, r=.8): return not Point(p).buffer(r).intersects(car_area) and not Point(p).within(skip) and not Point(p).within(over) and Point(p).distance(blocks) > r
    def post(kind, p, q, sid, **extra):
        t = tile_of(p)
        if t is None: return
        d = math.hypot(q[0] - p[0], q[1] - p[1]) or 1
        t.layers["street"][kind].append({"id": f"street_objects/{sid}", "source": "street_objects", "point": t.p(p), "baseY": round(height(*p), 2), "toRoad": [round((q[0] - p[0]) / d, 4), round((q[1] - p[1]) / d, 4)], **extra})
    def grow(p, sid, species):
        t = tile_of(p)
        if t is not None: t.layers["vegetation"]["trees"].append({"id": f"street_trees/{sid}", "source": "street_trees", "sourceId": sid, "point": t.p(p), "baseY": round(height(*p), 2), "speciesCode": species, "sizeQuality": "display_estimate"})
    for e in elements:
        if e["type"] != "node": continue
        p = world([e])[0]; t = tags(e)
        if t.get("natural") == "tree" and free(p, .3): grow(p, f"osm/{e['id']}", "느티나무")
        if t.get("highway") in ("crossing", "traffic_signals"):
            hit = beside(p, 2)
            if hit is None or Point(p).within(over): continue
            w, (ux, uz), q = hit; half = width(w) / 2
            if t["highway"] == "crossing" and half >= 2.9:
                ring = [(q.x + ux * a - uz * b, q.y + uz * a + ux * b) for a, b in ((-2.2, -half), (2.2, -half), (2.2, half), (-2.2, half), (-2.2, -half))]
                tile = tile_of(p)
                if tile: tile.layers["street"]["crosswalks"] += [{**c, "center": tile.p(p), "axis": [round(-uz, 4), round(ux, 4)], "lengthM": round(half * 2, 2), "widthM": 4.4}
                                                                 for c in tile.area(Polygon(ring), None, source="street_objects", sourceId=f"osm/node/{e['id']}", role="crosswalk")]
            if t["highway"] == "traffic_signals":
                for sd in (-1, 1): 
                    a = (q.x - uz * sd * (half + 1.2), q.y + ux * sd * (half + 1.2))
                    if free(a, .4): post("signals", a, (q.x, q.y), f"signal/{e['id']}/{sd}")
        if t.get("highway") == "bus_stop":
            hit = beside(p)
            if hit: post("stops", p, (hit[2].x, hit[2].y), f"stop/{e['id']}", name="", number=0)
        if t.get("railway") == "subway_entrance":
            hit = beside(p)
            if hit: post("signals", p, (hit[2].x, hit[2].y), f"entrance/{e['id']}", role="subway_entrance")
    for e, l, _ in cars:
        kind = tags(e)["highway"]; half = width(e) / 2
        if kind in ("service", "living_street") or l.length < 20: continue
        big = kind not in ("residential", "unclassified")
        rows = [("lamp", 34 if big else 42, half + .9)] + ([("tree", 9.5, half + 1.5)] if kind in AVENUES else [])
        species = ("은행나무", "양버즘나무", "느티나무")[seed(tags(e).get("name") or e["id"]) % 3]
        for what, step, offset in rows:
            for k in range(int(l.length // step)):
                d = (k + .5) * step; a, b = l.interpolate(max(0, d - 1)), l.interpolate(min(l.length, d + 1)); n = math.hypot(b.x - a.x, b.y - a.y) or 1
                q = l.interpolate(d); nx, nz = -(b.y - a.y) / n, (b.x - a.x) / n
                for sd in ((-1, 1) if what == "tree" or big else (1 if k % 2 else -1,)):
                    p = (q.x + nx * offset * sd, q.y + nz * offset * sd)
                    if not AREA.contains(Point(p)) or not free(p, .5 if what == "lamp" else 1.0): continue
                    if what == "lamp": post("lamps", p, (q.x, q.y), f"lamp/{e['id']}/{k}/{sd}")
                    else: grow(p, f"{e['id']}/{k}/{sd}", species)
    for e in elements:
        if tags(e).get("natural") == "tree_row":
            l = LineString(world(e["geometry"]))
            for k in range(int(l.length // 8) + 1):
                q = l.interpolate(k * 8)
                if AREA.contains(q) and free((q.x, q.y)): grow((q.x, q.y), f"row/{e['id']}/{k}", "은행나무")

    # ---------------- buildings
    use = {"house": "단독주택", "residential": "공동주택", "apartments": "공동주택", "terrace": "공동주택", "dormitory": "공동주택", "school": "교육연구시설", "university": "교육연구시설",
           "kindergarten": "교육연구시설", "church": "종교시설", "hospital": "의료시설", "hotel": "숙박시설", "office": "업무시설", "public": "업무시설", "officetel": "업무시설"}
    floors = {"house": 2, "residential": 4, "apartments": 15, "terrace": 3, "dormitory": 5, "school": 4, "university": 5, "kindergarten": 2, "church": 3, "hospital": 6,
              "hotel": 8, "office": 9, "public": 4, "officetel": 12, "commercial": 4, "retail": 2, "industrial": 2}
    known = [(s.representative_point(), number(tags(e).get("building:levels")) or (number(tags(e).get("height")) or 0) / 2.9) for e, s in shapes if tags(e)["building"] == "apartments"]
    known = [(p, n) for p, n in known if n >= 5]
    def storeys(e, s):
        t = tags(e); n = number(t.get("building:levels")); h = number(t.get("height"))
        if n: return n
        if h: return max(1, round(h / 2.95))
        kind = t["building"]; s0 = s.representative_point()
        if kind == "apartments":
            if s.area < 300: return 4
            near = sorted((s0.distance(p), n) for p, n in known)[:3]      # an estate is built to one height
            return float(np.median([n for d, n in near if d < 350] or [floors[kind]]))
        n = floors.get(kind)
        if n is None: n = 2 if s.area < 110 else 3 if s.area < 260 else 4
        return max(1, n + (seed(e["id"]) % 3 - 1 if n > 1 else 0))
    def built(e):
        year = number((tags(e).get("start_date") or "")[:4])
        return int(year) if year and 1900 < year < 2030 else 1990 + seed(e["id"]) % 22
    # a tower recorded in blocks of different heights is built of them; one block is enough to say it is not a plain prism
    blocks_of = defaultdict(list); recorded = [(e, polygon(e)) for e in elements if e["type"] != "node" and tags(e).get("building:part") not in (None, "no") and "building" not in tags(e) and number(tags(e).get("height"))]
    recorded = [(e, p) for e, p in recorded if p is not None and p.area > 25]
    found = STRtree([p for _, p in recorded]) if recorded else None
    for e, s in shapes:
        if found is None or not number(tags(e).get("height")): continue
        for i in found.query(s):
            if recorded[i][1].intersection(s).area > .8 * recorded[i][1].area: blocks_of[e["id"]].append(recorded[i])
    tall = 0
    for e, s in shapes:
        c = s.representative_point(); t = tile_of((c.x, c.y))
        if t is None or (not military.is_empty and c.within(military)): continue
        n = storeys(e, s); h = number(tags(e).get("height")) or round(n * 2.95 + .6, 1); tall += h > 30
        kind = tags(e)["building"]
        base = min(height(*q) for g in parts(s) for q in g.exterior.coords)
        glass = tags(e).get("building:material") == "glass" or (kind in ("office", "commercial", "officetel", "hotel", "yes") and h > 60 and built(e) >= 2000)
        common = dict(source="osm", role=kind, heightQuality="source_height" if tags(e).get("height") else "display_estimate", baseY=round(base, 2), roof="flat",
                      use=use.get(kind, "근린생활시설"), year=built(e), **({"facade": (5, 7)[seed(e["id"]) % 2]} if glass else {}))
        pieces = [(q, p) for q, p in blocks_of[e["id"]] if (number(tags(q).get("min_height")) or 0) < 9]
        covered = unary_union([p for _, p in pieces]) if pieces else Polygon()
        if covered.area > .55 * s.area:
            for q, p in pieces:
                top = number(tags(q)["height"])
                t.layers["structures"]["buildings"] += t.area(p.simplify(.1), None, sourceId=f"osm/{q['type']}/{q['id']}", heightM=top, floors=max(1, round(top * n / h)), **common)
            continue
        t.layers["structures"]["buildings"] += t.area(s.simplify(.1), None, sourceId=f"osm/{e['type']}/{e['id']}", heightM=h, floors=int(round(n)), **common)

    # OpenStreetMap has the streets of Heukseok, Sangdo and Dongbinggo but hardly a house on them. Line those streets
    # with low houses of the size and spacing of the mapped blocks next door, wherever nothing else is recorded.
    taken = [car_area.buffer(1), blocks.buffer(2.5), river, islands.buffer(5), over.buffer(6), pavement, military]
    for e in elements:
        t0 = tags(e)
        if e["type"] == "node" or not (t0.get("leisure") or t0.get("landuse") or t0.get("natural") or t0.get("amenity")): continue
        p = polygon(e)
        if p is not None and p.intersects(AREA) and p.area < 4e6: taken.append(p)
    taken += [l.buffer(width(e) / 2 + .5) for e, l, _ in roads if tags(e)["highway"] not in CARS] + [l.buffer(3) for e in elements
              if e["type"] == "way" and tags(e).get("railway") in ("rail", "subway") and not tags(e).get("tunnel") for l in [LineString(world(e["geometry"]))]]
    from PIL import ImageDraw
    x0, z0, x1, z1 = AREA.bounds; used = Image.new("1", (int(x1 - x0), int(z1 - z0)))
    for shape in taken:
        for g in parts(shape if shape.geom_type != "GeometryCollection" else shape.buffer(0)):
            bx = g.bounds
            if bx[2] < x0 or bx[0] > x1 or bx[3] < z0 or bx[1] > z1: continue
            a, b = max(0, int(bx[0] - x0)), max(0, int(bx[1] - z0)); c, d = min(used.width, int(bx[2] - x0) + 2), min(used.height, int(bx[3] - z0) + 2)
            m = Image.new("1", (c - a, d - b)); pen = ImageDraw.Draw(m)
            pen.polygon([(x - x0 - a, z - z0 - b) for x, z in g.exterior.coords], fill=1)
            for h in g.interiors: pen.polygon([(x - x0 - a, z - z0 - b) for x, z in h.coords], fill=0)
            used.paste(1, (a, b), m)
    used = np.array(used); a, c, f, g0 = cover["t"]; houses = 0
    def lot(ring):
        q = np.array(ring) - (x0, z0); lo = np.floor(q.min(0)).astype(int); hi = np.ceil(q.max(0)).astype(int) + 1
        if (lo < 0).any() or hi[0] > used.shape[1] or hi[1] > used.shape[0]: return False
        m = Image.new("1", tuple(int(v) for v in hi - lo)); ImageDraw.Draw(m).polygon([tuple(v) for v in q - lo], fill=1)
        m = np.array(m); view = used[lo[1]:hi[1], lo[0]:hi[0]]
        if (view & m).any(): return False
        view |= ndimage.binary_dilation(np.pad(m, 1))[1:-1, 1:-1]
        return True
    streets = [(e, l) for e, l, _ in cars if tags(e)["highway"] in ("residential", "living_street", "unclassified", "tertiary", "service")]
    for row in (0, 1):
        for e, l in streets:
            half = width(e) / 2 + (3.5 if tags(e)["highway"] == "tertiary" else 1.2)
            for sd in (-1, 1):
                d = 5.0; k = 0
                while d < l.length - 4:
                    h = seed(f"{e['id']}/{sd}/{row}/{k}"); k += 1
                    w, deep = 8.5 + h % 5, 9 + (h >> 4) % 4; d += w / 2
                    q = l.interpolate(d); u = l.interpolate(max(0, d - 2)); v = l.interpolate(min(l.length, d + 2)); n = math.hypot(v.x - u.x, v.y - u.y) or 1
                    ux, uz = (v.x - u.x) / n, (v.y - u.y) / n; off = (half + deep / 2 + row * 13.5) * sd
                    cx, cz = q.x - uz * off, q.y + ux * off; d += w / 2 + 1.6
                    i, j = int((DATA.LON0 + cx * DATA.KX - c) / a), int((DATA.LAT0 - cz * DATA.KZ - g0) / f)
                    if not (0 <= j < cover["cells"].shape[0] and 0 <= i < cover["cells"].shape[1]) or cover["cells"][j, i] not in (50, 60): continue
                    ring = [(cx + ux * x - uz * z, cz + uz * x + ux * z) for x, z in ((-w / 2, -deep / 2), (w / 2, -deep / 2), (w / 2, deep / 2), (-w / 2, deep / 2), (-w / 2, -deep / 2))]
                    t = tile_of((cx, cz))
                    if t is None or not lot(ring): continue
                    n = 2 + (h >> 8) % 3; sid = f"infill/{e['id']}/{sd}/{row}/{k}"; houses += 1
                    t.layers["structures"]["buildings"] += t.area(Polygon(ring), None, source="infill", sourceId=sid, role="house", heightM=round(n * 2.95 + .6, 1),
                        heightQuality="display_estimate", baseY=round(min(height(*p) for p in ring), 2), roof="flat", floors=n, use="단독주택", year=1978 + (h >> 12) % 30)
    print("houses filled in:", houses)

    # ---------------- parks, woods, water, parking, tree cover
    for e in elements:
        t0 = tags(e); kind = None
        if e["type"] == "node": continue
        if t0.get("natural") in ("wood",) or t0.get("landuse") in ("forest", "military"): kind = "wood"
        elif t0.get("natural") in ("scrub", "grassland"): kind = "scrub"
        elif t0.get("leisure") in ("pitch", "track"): kind = "pitch"
        elif t0.get("leisure") in ("park", "garden"): kind = t0["leisure"]
        elif t0.get("landuse") in ("grass", "cemetery", "village_green", "recreation_ground", "meadow"): kind = "green"
        lot = t0.get("amenity") == "parking" and t0.get("parking") not in ("underground", "multi-storey")
        if not kind and not lot: continue
        s = polygon(e)
        if s is None or not s.intersects(AREA): continue
        s = s.difference(unary_union([river, islands]))
        for t in tiles:
            if not s.intersects(t.square): continue
            if lot: t.layers["street"]["parkingLots"] += t.area(s, t.square, source="street_objects", sourceId=f"osm/parking/{e['id']}", role="parking")
            else: t.layers["surface"]["green"] += t.area(s, t.square, source="osm", sourceId=f"osm/{e['type']}/{e['id']}", role=kind)
    for t in tiles:
        # larger grounds first, so a pitch paints over the park it lies in
        t.layers["surface"]["green"].sort(key=lambda g: -Polygon(g["ring"]).area)
        t.layers["surface"]["riverZone"] += t.area(over, t.square, source="bridges", sourceId="osm/under-bridges", role="under_bridge")     # keeps trees from growing through the decks
        t.layers["surface"]["water"] += t.area(river.simplify(.3), t.square, source="streams", sourceId="streams/water/434", role="stream", flows=[], weirs=[])
        for e in water:
            s = polygon(e) if e["id"] != 152336 and e["type"] in ("way", "relation") else None
            if s is not None and s.intersects(t.square) and s.area > 300 and s.intersection(river).area < .2 * s.area:
                t.layers["surface"]["water"] += t.area(s, t.square, source="osm", sourceId=f"osm/{e['type']}/{e['id']}", role="stream")
        a, c, f, g = cover["t"]; axis = -520 + np.arange(105) * 10.0
        X, Z = np.meshgrid(t.ox + axis, t.oz + axis)
        i = np.floor((DATA.LON0 + X * DATA.KX - c) / a).astype(int); j = np.floor((DATA.LAT0 - Z * DATA.KZ - g) / f).astype(int)
        cells = "".join(str(int(v) // 10 - 1) for v in cover["cells"][j, i].ravel())
        hs = heights(t)
        t.layers["elevation"] = {"source": "terrarium", "kind": "dtm", "verticalReference": "fitted to the surveyed edges", "datumM": 0, "origin": [-528, -528], "pitch": 12, "cols": 89, "rows": 89,
            "waterY": 4, "rawRangeM": [round(float(hs.min()), 1), round(float(hs.max()), 1)], "heights": [round(float(v), 2) for v in hs.ravel()],
            "cover": {"origin": [-520, -520], "pitch": 10, "cols": 105, "rows": 105, "cells": cells}}
        t.write()
        print(f"{t.tx}_{t.tz}", {k: len(v) for l in t.layers.values() for k, v in l.items() if isinstance(v, list) and k != "heights"}, flush=True)
    print("towers over 30 m:", tall)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
