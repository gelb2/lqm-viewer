"""Fetch/cache external far-field data used by make_basemap.py.

Run once with network access (re-runs are no-ops where cached):
  python make_basemap_data.py            # all: dem, water, landcover
  .lqm-cache/basemap/dem/11/x/y.png     AWS/Mapzen terrarium elevation tiles (z11, ~60 m/px, 25 tiles)
  .lqm-cache/basemap/osm_water.json     Overpass water polygons (natural=water / riverbank / reservoir) + coastline
  .lqm-cache/basemap/osm_landcover.json Overpass landuse/natural/leisure polygons (forest, urban, fields/green)

The rectangle EXT is the world-metre area filled with real data; the surveyed 156 tiles cover an irregular part
of it (x -19200..-1920, z -5760..8640).
"""
import os, sys, json, time, math, urllib.request, urllib.parse, concurrent.futures

ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(ROOT, ".lqm-cache", "basemap")

# world-coordinate rectangle to fill with real far-field data (beyond the 156 surveyed tiles)
# source tiles cover x -14160..39120, z -11040..39120 (world metres); extend to Incheon .. Hanam / Uijeongbu .. Suwon
EXT = (-48000.0, 18000.0, -30000.0, 40000.0)   # x0, x1, z0, z1

LON0, KX = 127.115856032, 1.131498262144e-05
LAT0, KZ = 37.558879749, 9.010523463290e-06


def wxlon(wx): return LON0 + wx * KX
def wzlat(wz): return LAT0 - wz * KZ


def tile_float(lon, lat, z):
    n = 1 << z
    x = (lon + 180.0) / 360.0 * n
    y = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n
    return x, y


def fetch(url, dest, timeout=60, tries=4):
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return True
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "lqm-viewer-basemap/1.0"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                data = r.read()
            tmp = dest + ".part"
            with open(tmp, "wb") as f: f.write(data)
            os.replace(tmp, dest)
            return True
        except Exception as e:
            print("retry", k + 1, url[:90], repr(e)[:120], flush=True)
            time.sleep(1.5 * (k + 1))
    return False


def get_dem(z=11):
    x0, y0 = tile_float(wxlon(EXT[0]), wzlat(EXT[2]), z)
    x1, y1 = tile_float(wxlon(EXT[1]), wzlat(EXT[3]), z)
    jobs = []
    for tx in range(int(x0), int(x1) + 1):
        for ty in range(int(y0), int(y1) + 1):
            url = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/%d/%d/%d.png" % (z, tx, ty)
            jobs.append((url, os.path.join(CACHE, "dem", str(z), str(tx), "%d.png" % ty)))
    ok = 0
    with concurrent.futures.ThreadPoolExecutor(8) as ex:
        for r in ex.map(lambda j: fetch(*j), jobs): ok += bool(r)
    print("dem z%d tiles %d/%d" % (z, ok, len(jobs)), flush=True)


def overpass(query, dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return True
    hosts = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://lz4.overpass-api.de/api/interpreter", "https://z.overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    for k in range(10):
        host = hosts[k % len(hosts)]
        try:
            print("overpass", os.path.basename(dest), host, flush=True)
            data = urllib.parse.urlencode({"data": query}).encode()
            req = urllib.request.Request(host, data=data, headers={"User-Agent": "lqm-viewer-basemap/1.0"})
            with urllib.request.urlopen(req, timeout=300) as r: body = r.read()
            if not body.lstrip().startswith(b"{"):
                print("  bad response:", body[:160], flush=True)
                time.sleep(3)
                continue
            json.loads(body)   # make sure it is valid OSM JSON (no error page cached)
            tmp = dest + ".part"
            with open(tmp, "wb") as f: f.write(body)
            os.replace(tmp, dest)
            print("  ->", len(body), "bytes", flush=True)
            return True
        except Exception as e:
            print("  retry", k + 1, repr(e)[:160], flush=True)
            time.sleep(4 * (k + 1))
    return False


def bbox():
    # Overpass bbox for the extension rect: S,W,N,E
    return "%.7f,%.7f,%.7f,%.7f" % (wzlat(EXT[3]), wxlon(EXT[0]), wzlat(EXT[2]), wxlon(EXT[1]))


def get_water():
    b = bbox()
    q = """[out:json][timeout:240];
(
  way["natural"="water"](%s);
  relation["natural"="water"](%s);
  way["waterway"="riverbank"](%s);
  relation["waterway"="riverbank"](%s);
  way["landuse"="reservoir"](%s);
  relation["landuse"="reservoir"](%s);
  way["natural"="coastline"](%s);
);
out geom;""" % ((b,) * 7)
    overpass(q, os.path.join(CACHE, "osm_water.json"))


def get_landcover():
    b = bbox()
    q = """[out:json][timeout:300];
(
  way["landuse"~"^(forest|residential|commercial|retail|industrial|farmland|farmyard|orchard|meadow|grass|construction|quarry|landfill|cemetery|recreation_ground|village|railway|military)$"](%s);
  relation["landuse"~"^(forest|residential|commercial|retail|industrial|farmland|farmyard|orchard|meadow|grass|construction|quarry|landfill|cemetery|recreation_ground|village|railway|military)$"](%s);
  way["natural"~"^(wood|scrub|grassland|wetland|heath|bare_rock|sand|beach)$"](%s);
  relation["natural"~"^(wood|scrub|grassland|wetland|heath|bare_rock|sand|beach)$"](%s);
  way["leisure"~"^(park|golf_course|pitch|garden|nature_reserve)$"](%s);
  relation["leisure"~"^(park|golf_course|pitch|garden|nature_reserve)$"](%s);
);
out geom;""" % ((b,) * 6)
    overpass(q, os.path.join(CACHE, "osm_landcover.json"))


if __name__ == "__main__":
    what = sys.argv[1:] or ["dem", "water", "landcover"]
    if "all" in what: what = ["dem", "water", "landcover"]
    if "dem" in what: get_dem(11)
    if "water" in what: get_water()
    if "landcover" in what: get_landcover()
