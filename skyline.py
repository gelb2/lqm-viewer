"""Build distant, approximate city blocks within mapped OSM land-use polygons."""
import math
import random
import struct
import numpy as np
from matplotlib.path import Path
from PIL import Image, ImageDraw


def skyline(parcels, exclusions, waters, tiles, extent, heights, step):
    left, right, north, south = extent
    cell = 8
    mask = Image.new("L", (math.ceil((right-left)/cell), math.ceil((south-north)/cell)))
    draw = ImageDraw.Draw(mask)

    def paint(ring, value):
        if len(ring) >= 3:
            draw.polygon([((x-left)/cell, (z-north)/cell) for x,z in ring], fill=value)

    for outer, holes in waters:
        paint(outer[0], 1)
        for hole in holes:
            paint(hole, 0)
    for ring in exclusions:
        paint(ring, 1)
    for tx,tz in tiles:
        paint([(tx*960,tz*960), ((tx+1)*960,tz*960),
               ((tx+1)*960,(tz+1)*960), (tx*960,(tz+1)*960)], 1)

    def elevation(x,z):
        # Match the two triangles of the displayed DEM cell, including on slopes.
        fx, fz = (x-left)/step, (z-north)/step
        i = max(0, min(heights.shape[1] - 2, int(fx)))
        j = max(0, min(heights.shape[0] - 2, int(fz)))
        u,v = fx-i, fz-j
        a,b = heights[j,i:i+2]
        c,d = heights[j+1,i:i+2]
        if u+v <= 1:
            return a*(1-u-v) + b*u + c*v
        return d*(u+v-1) + c*(1-u) + b*(1-v)

    result = bytearray()
    counts = {}
    # Smaller complexes take precedence over enclosing residential neighbourhoods.
    for area, outer, holes, tags, osm_id in sorted(parcels, key=lambda item: item[0]):
        rng = random.Random(osm_id)
        use = tags["landuse"]
        apartments = tags.get("residential") == "apartments" or "\uc544\ud30c\ud2b8" in tags.get("name","")
        if apartments:
            use = "apartments"
        spacing, depth, width, typical = {
            "apartments": (74, 16, 41, rng.randint(12,26)*3),
            "residential": (82, 21, 32, rng.randint(10,21)),
            "commercial": (68, 26, 32, rng.randint(28,73)),
            "retail": (84, 29, 40, rng.randint(13,30)),
            "industrial": (128, 40, 67, rng.randint(9,17)),
        }[use]
        if area < 900: continue
        try:
            typical = float(tags.get("height") or float(tags.get("building:levels",0))*3 or typical)
        except ValueError:
            pass
        edge = max(zip(outer, outer[1:]+outer[:1]), key=lambda ab: math.dist(*ab))
        angle = math.atan2(edge[1][1]-edge[0][1],edge[1][0]-edge[0][0])
        cs,sn = math.cos(angle),math.sin(angle)
        axes = np.array([[cs,sn],[-sn,cs]])
        local = np.asarray(outer) @ axes.T
        lo,hi = local.min(axis=0),local.max(axis=0)
        cols,rows = np.maximum(1,np.rint((hi-lo)/[spacing,spacing*.83]).astype(int))
        if cols*rows > 100000: continue
        xx,zz = np.meshgrid(np.arange(cols)+.5,np.arange(rows)+.5)
        layout = np.random.default_rng(osm_id)
        addresses = np.column_stack((xx.ravel(),zz.ravel()))
        jitter = 0.035 if apartments else 0.15
        addresses += layout.uniform(-jitter, jitter, addresses.shape)
        centres = (lo + addresses*(hi-lo)/[cols,rows]) @ axes
        corners = np.array([[-1,-1],[1,-1],[1,1],[-1,1]]) * [width*.5,depth*.5] @ axes
        samples = centres[:,None,:] + np.vstack(([0,0],corners))
        points = samples.reshape(-1,2)
        valid = Path(outer).contains_points(points)
        for hole in holes:
            valid &= ~Path(hole).contains_points(points)
        for group in samples[valid.reshape(-1,5).all(axis=1)]:
            x,z = group[0]
            if not (left+60 < x < right-60 and north+60 < z < south-180): continue
            if any(mask.getpixel((int((px-left)/cell),int((pz-north)/cell))) for px,pz in group): continue
            floors = [elevation(px,pz) for px,pz in group]
            if max(floors)-min(floors) > 9 or min(floors) < 0: continue
            top = min(950, floors[0]+max(8,min(300,typical*rng.uniform(.8,1.15))))
            base = max(0,min(floors)-1)
            palette = {"apartments":0,"commercial":1,"industrial":2}.get(use,3)
            # Vary footprints inside the tested envelope, retaining shared apartment alignments.
            minimum = .86 if apartments else .56
            w = round(width*rng.uniform(minimum, 1))
            d = round(depth*rng.uniform(minimum, 1))
            result.extend(struct.pack("<iiHHBBBB",round(x),round(z),round(base*10),round(top*10),
                                      w,d,round(angle*128/math.pi)%256,palette*32+rng.randrange(32)))
            paint(group[1:],1)
            counts[use] = counts.get(use,0)+1
    print("skyline",counts,flush=True)
    return bytes(result)
