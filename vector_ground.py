# /// script
# dependencies = ["shapely==2.2.0","numpy","matplotlib","mapbox-earcut","pillow"]
# ///
"""uv run vector_ground.py -- two-tile pilot. Open /?vectorGround=1 locally."""
import gzip, json, struct, time
from pathlib import Path
import numpy as np
import shapely as g
import make_lqm as m

OUT = Path(__file__).parent / ".lqm-cache" / "vector"
SCALE = 64  # exact 12 m grid vertices and 15.625 mm steps
SIDE = 960 * SCALE


def dissolve(items):
    shapes = []
    for item in items:
        ring = item.get("ring") or []
        if len(ring) >= 3:
            shapes.append(g.Polygon(ring, [h for h in item.get("holes") or [] if len(h) >= 3]))
    # Drop collapsed remnants from clipped source rings.
    parts = g.get_parts(g.make_valid(shapes, method="structure", keep_collapsed=False))
    return g.intersection(g.union_all(parts), g.box(-480,-480,480,480))


def fair_edges(lines):
    """Round gentle bends on shared chains only. Never move a junction or tile rim."""
    net = g.union_all(lines, grid_size=1/SCALE)
    paths = g.get_parts(g.line_merge(net))
    # Closed chains can also begin at a T junction, so leave their ends fixed.
    pts, ids = g.get_coordinates(paths,return_index=True)
    p = pts[1:-1]
    delta = np.diff(pts,axis=0)
    length = np.linalg.norm(delta,axis=1)
    unit = delta/np.maximum(length[:,None],1e-9)
    prev,nxt = unit[:-1],unit[1:]
    dot = (prev*nxt).sum(axis=1)
    bend = (ids[:-2]==ids[2:]) & (dot>0.70) & (dot<0.997)
    bend &= (np.abs(p).max(axis=1)<479.98)
    # Tangent quadratic. Midpoint deviation <= 12 cm; adjacent curves never overlap.
    extent = np.minimum(0.42*np.minimum(length[:-1],length[1:]),
                        0.48/np.sqrt(np.maximum(2-2*dot,1e-8)))
    bend &= extent*np.sqrt(np.maximum(2-2*dot,0))>0.095
    i = np.flatnonzero(bend)
    reps = np.ones(len(pts),int)
    reps[i+1] = 3
    out = np.repeat(pts,reps,axis=0)
    j = np.cumsum(reps)[i]
    start = prev[i]*extent[i,None]
    end = nxt[i]*extent[i,None]
    out[j] -= start
    out[j+1] += (end-start)*0.25
    out[j+2] += end
    curves = g.linestrings(out,indices=np.repeat(ids,reps))
    # Reject new intersections, including self-intersection of narrow necks.
    changed = np.unique(ids[i+1])
    for _ in range(8):
        if not len(changed):
            return net
        a,b = g.STRtree(curves).query(curves[changed],predicate="intersects")
        a = changed[a]
        # Interior contact is forbidden. A closed path's start counts as an
        # interior point in GEOS, so check the original contact geometry too.
        both = a != b
        a,b = a[both],b[both]
        bad = ~g.equals(g.intersection(curves[a],curves[b]),g.intersection(paths[a],paths[b]))
        reject = np.unique(np.r_[a[bad],b[bad],changed[~g.is_simple(curves[changed])]])
        if not len(reject):
            break
        curves[reject] = paths[reject]
        changed = np.setdiff1d(changed,reject)
    else:
        return net
    print(len(changed), "smoothed chains")
    return g.multilinestrings(curves)


def mesh(tx, tz):
    layers = {}
    for file in sorted(Path(m.tile_dir(f"{tx}_{tz}")).glob("*.json.gz")):
        key = file.name.split("-")[0]
        if key in ("mobility","street","surface"):
            layers[key] = json.loads(gzip.decompress(file.read_bytes()))["data"]
    m.filter_sensitive_layers(layers,tx,tz)
    mob, st = layers["mobility"], layers["street"]
    # Same precedence and quantized palette as ground_plan. Only subdivide the
    # two pilot tiles, which have no special summit paving or sensitive mask.
    assert (tx,tz) in ((-12,-1),(-13,-1)) and not m.tile_sensitive_rings(tx,tz)
    paints = [(0,layers["surface"].get("green")), (92,mob["roads"]+mob.get("bikePaths",[])),
              (112,st.get("parkingLots")), (144,st.get("roadSurfaces")),
              (220,st.get("crosswalks")), (200,st.get("humps"))]
    areas = [(value,dissolve(items)) for value,items in paints if items]
    # Remove all buried edges before noding. One planar subdivision for every
    # material and the original terrain diagonals prevents independently rounded seams.
    covered = g.Polygon()
    lines = []
    for _,area in reversed(areas):
        lines.append(g.boundary(g.difference(area,covered)))
        covered = g.union(covered,area)
    network = fair_edges(lines)
    # Assign material BEFORE cutting curves with the grid: a small sliver
    # near the old line must inherit the material of its full face.
    regions = g.get_parts(g.polygonize(g.get_parts(g.node(g.GeometryCollection([network,g.box(-480,-480,480,480).boundary])))))
    sample = g.point_on_surface(regions)
    kinds = np.full(len(regions),255,np.uint8)
    for value,area in areas:
        g.prepare(area)
        kinds[g.contains(area,sample)] = value
    lines = [network]
    for n in range(-480,481,12):
        lines.extend([g.LineString([(n,-480),(n,480)]), g.LineString([(-480,n),(480,n)])])
    for n in range(-948,949,12):
        lo,hi = max(-480,n-480),min(480,n+480)
        lines.append(g.LineString([(lo,hi),(hi,lo)]))
    net = g.union_all(lines,grid_size=1/SCALE)
    faces = g.get_parts(g.polygonize(g.get_parts(net)))
    assert abs(g.area(faces).sum()-960**2)<1e-6
    pts = g.point_on_surface(faces)
    mat = np.full(len(faces),255,np.uint8)
    face,region = g.STRtree(regions).query(pts,predicate="within")
    mat[face] = kinds[region]
    missed = np.setdiff1d(np.arange(len(faces)),face)
    if len(missed):
        mat[missed] = kinds[g.STRtree(regions).nearest(pts[missed])]
    tris, parent = g.get_parts(g.constrained_delaunay_triangles(faces),return_index=True)
    assert abs(g.area(tris).sum()-960**2)<1e-6
    xy = g.get_coordinates(tris).reshape(-1,4,2)[:,:3]
    coords = np.rint((xy+480)*SCALE).astype(np.int64)
    u,v = coords[:,1]-coords[:,0],coords[:,2]-coords[:,0]
    cross = u[:,0]*v[:,1]-u[:,1]*v[:,0]
    assert np.all(cross!=0) and abs(cross).sum()==2*SIDE**2
    coords[cross>0] = coords[cross>0,::-1]
    # Reuse the exact same XZ on both sides. Only duplicate differing attributes.
    key = (coords[:,:,0] | (coords[:,:,1]<<16)) | (mat[parent,None].astype(np.int64)<<32)
    unique,first,index = np.unique(key,return_index=True,return_inverse=True)
    order = first.argsort()
    verts = unique[order]
    idx = order.argsort()[index.ravel()]
    # Delta-code for gzip. No floats, normals or elevations on the wire.
    raw = struct.pack("<4siiII",b"VGR1",tx,tz,len(verts),len(idx))
    for shift in (0,16):
        raw += np.diff((verts>>shift).astype("<u2"),prepend=np.uint16(0)).tobytes()
    raw += (verts>>32).astype("u1").tobytes()
    raw += np.diff(idx,prepend=0).astype("<i4").tobytes()
    data = gzip.compress(raw,compresslevel=5,mtime=0)
    print(tx,tz,len(verts),"vertices",len(tris),"triangles",len(data),"bytes")
    return data


if __name__ == "__main__":
    OUT.mkdir(parents=True,exist_ok=True)
    for x in (-12,-13):
        start = time.perf_counter()
        (OUT/f"{x}_-1.bin.gz").write_bytes(mesh(x,-1))
        print(round(time.perf_counter()-start,2),"seconds")
