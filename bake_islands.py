"""Bake OSM Han River inner rings as independent scenic meshes, never navigable tiles."""
from pathlib import Path
import gzip, json, math, random, struct
import numpy as np
from make_lqm import ColoredMesh, pack_colored, tag_bridge, MPath, SRC, tile_decks, clean_ring, yanghwa_section
from make_basemap_data import LON0, LAT0, KX, KZ, CACHE

# OSM relation 152336. The two eastern platform halves share a diagonal.
groups = {
    'bam-west': [270302160], 'bam-east': [270302161],
    'seonyu': [270316591], 'nodeul': [270343281], 'seorae': [25979109],
    'sebit': [34798165,414371702,414371703,824132488,305692221],
}
data = json.loads((Path(CACHE)/'osm_water.json').read_text('utf8'))
han = next(e for e in data['elements'] if e['id']==152336)
rings = {r['ref']:np.array([((p['lon']-LON0)/KX,(LAT0-p['lat'])/KZ) for p in r['geometry']])
         for r in han['members'] if r['role']=='inner' and r.get('geometry')}
banks = []
for member in han['members']:
    if member['role'] != 'outer': continue
    pts = [((p['lon']-LON0)/KX,(LAT0-p['lat'])/KZ) for p in member.get('geometry',[])]
    banks.extend(zip(pts,pts[1:]))

def shore_distance(x,z,dx,dz):
    hits = []
    for (a,b),(u,v) in banks:
        ex,ez=u-a,v-b
        det=dx*ez-dz*ex
        if abs(det)<1e-8: continue
        t=((a-x)*ez-(b-z)*ex)/det
        f=((a-x)*dz-(b-z)*dx)/det
        if t>0 and 0<=f<=1: hits.append(t)
    return min(hits)

def bridge_footprints(tiles):
    for tx,tz in tiles:
        folder = Path(SRC)/f'{tx}_{tz}'
        layers = {f.name.split('-')[0]:json.load(gzip.open(f))['data']
                  for f in folder.glob('*.json.gz') if f.name.split('-')[0] in ('mobility','edge')}
        for item in tile_decks(layers):
            if item.get('ring') and item.get('deckY') is not None:
                ring=np.asarray(clean_ring(item['ring']))+[960*tx+480,960*tz+480]
                if len(ring)>=3: yield item,ring

def clearance(rings):
    if not rings: return lambda x,z,r: True
    paths=[MPath(poly) for poly in rings]
    starts=np.vstack(rings)
    vec=np.vstack([np.roll(poly,-1,axis=0)-poly for poly in rings])
    den=np.maximum((vec*vec).sum(axis=1),1e-10)
    def clear(x,z,r):
        if any(path.contains_point((x,z)) for path in paths): return False
        delta=(x,z)-starts
        t=np.clip((delta*vec).sum(axis=1)/den,0,1)
        return np.min(((delta-t[:,None]*vec)**2).sum(axis=1))>(r+1.5)**2
    return clear

out = bytearray(b'ISL1')
for name,refs in groups.items():
    points = np.vstack([rings[i] for i in refs])
    origin = np.round((points.min(0)+points.max(0))/2)
    mesh = ColoredMesh()
    rng = random.Random(name)
    def strip(a,b,w,h,col,mat=0,depth=.18):
        x,z = a; u,v = b
        d = math.hypot(u-x,v-z)
        if d<.05: return
        mesh.box((x+u)/2,(z+v)/2,(u-x)/d,(v-z)/d,d+.12,w,h-depth,h,col,mat)
    def lit(a,b,y,r,pal):
        start = mesh.n
        mesh.beam((a[0],y,a[1]),(b[0],y,b[1]),r,(.85,.84,.76),4,13)
        tag_bridge(mesh,start,pal,y-r,y+r)
    def oval(x,z,a,b,angle,scale=1):
        c,s = math.cos(angle),math.sin(angle)
        return [(x+scale*(a*c*math.cos(t)-b*s*math.sin(t)),z+scale*(a*s*math.cos(t)+b*c*math.sin(t))) for t in np.arange(24)*math.pi/12]
    records=[]
    if name=='seonyu':
        records=list(bridge_footprints([(-20,1),(-20,2)]))
    elif name.startswith('bam'):
        records=list(bridge_footprints([(x,z) for x in (-18,-17) for z in (1,2)]))
    road_rings=[r for _,r in records]
    if name=='seonyu':
        sections=[yanghwa_section(i/40) for i in range(41)]
        road_rings.append(np.array([(l,z) for l,r,c,z in sections]+[(r,z) for l,r,c,z in reversed(sections)]))
        y=18.21
        # Project each roadside detail onto the same centreline as the deck.
        def lane(t,offset):
            if t<0:
                c=yanghwa_section(0)[2]-.972*140*t
                return np.array([c+offset*1.395,1780+140*t])-origin
            if t>1:
                c=yanghwa_section(1)[2]-.6355*140*(t-1)
                return np.array([c+offset*1.185,1780+140*t])-origin
            _,_,c,z=yanghwa_section(t)
            slope=(yanghwa_section(t+.001)[2]-yanghwa_section(t-.001)[2])/.28
            return np.array([c+offset*math.hypot(1,slope),z])-origin
        def ribbon(a,b,width,height,color,material):
            dx,dz=b-a
            n=np.array([-dz,dx])*width/(2*math.hypot(dx,dz))
            mesh.quad3(*[(x,height,z) for x,z in (a-n,a+n,b+n,b-n)],color,material)
        for i in range(-24,104):
            t=i/40; u=(i+1)/40
            for side in (-1,1):
                for off in (1.15,4.65,8.15,11.65,15.15):
                    if off not in (1.15,15.15) and i%2: continue
                    ribbon(lane(t,side*off),lane(u,side*off),.17,y+.075,(.98,.77,.2) if off==1.15 else (.86,.86,.81),5)
                if 0<=i<40:
                    l,r,_,z=sections[i]; L,R,_,Z=sections[i+1]
                    a=np.array([l if side<0 else r,z])-origin
                    b=np.array([L if side<0 else R,Z])-origin
                    ribbon(a,b,1.8,y+.14,(.69,.66,.59),6)
            strip(lane(t,0),lane(u,0),1.36,y+.67,(.49,.51,.46),6,.69)
        for side,t in [(-1,.51),(1,.59)]:
            a,b=lane(t-.043,side*18.6),lane(t+.043,side*18.6)
            strip(a,b,2.5,y+.25,(.68,.67,.6),6,.26)
            strip(a,b,2.3,y+3.1,(.24,.42,.47),7,.24)
            for k in (.06,.5,.94):
                x,z=a*(1-k)+b*k
                mesh.column(x,z,.12,y+.24,y+3,(.27,.32,.34),7,5)
            lit(a,b,y+2.85,.08,1)
    clear=clearance(road_rings)
    for ref in refs:
        raw = rings[ref]-origin
        if np.allclose(raw[0],raw[-1]): raw=raw[:-1]
        ring = raw.tolist()
        if name=='sebit':
            mesh.prism(ring,1,6.1,(.53,.5,.44),6)
            continue
        bam = name.startswith('bam')
        h = 6.2 if bam else dict(nodeul=12.9,seonyu=14.2,seorae=6.4)[name]
        # Low gravel shelf and sloped banks, kept inside the surveyed outline.
        bank = raw*(.96 if not bam else .99)
        mesh.prism(ring,0,3.1,(.42,.40,.33),6,False)
        for j in range(len(raw)):
            def corner(p,y): return (p[0],y,p[1])
            mesh.quad3(corner(raw[j-1],3.1),corner(raw[j],3.1),corner(bank[j],h),corner(bank[j-1],h),(.50,.48,.36),6)
        ring = bank.tolist()
        raw = bank
        mesh.flat([ring],h,(.28,.42,.22) if bam else (.37,.51,.24),1)
        path = MPath(raw)
        # Aligned island coordinates: longitudinal park axis and transverse axis.
        angle = {'nodeul':.41,'seonyu':.51,'seorae':-.48}.get(name,0)
        c,s=math.cos(angle),math.sin(angle)
        def at(u,v): return (c*u-s*v,s*u+c*v)
        def block(u,v,w,d,lo,hi,col,mat=0):
            mesh.box(*at(u,v),c,s,w,d,h+lo,h+hi,col,mat)
        if not bam:
            trail = raw*.91
            for a,b in zip(trail,np.roll(trail,-1,axis=0)):
                if path.contains_point((a+b)*.5):
                    strip(a,b,3.1,h+.23,(.74,.67,.53))
                    mesh.column(*a,.42,h,h+1.15,(.95,.82,.52),9,5)
        if name=='nodeul':
            block(-168,5,116,65,0,.15,(.58,.72,.36),1)
            for v in (-33,43): block(-151,v,191,5,0,.25,(.77,.70,.57))
            for u,v,w,d,y in [(-66,-20,61,42,16),(-75,23,47,26,9),(-122,-49,65,19,7),(48,-25,34,42,7)]:
                block(u,v,w,d,0,y,(.50,.34,.24),8)
                block(u,v,w+2,d+2,y,y+.9,(.76,.73,.64))
                lit(at(u-w/2,v-d/2),at(u+w/2,v-d/2),h+y,.32,2)
            block(0,-8,86,6,8,9,(.73,.68,.58))
            # Hangang Bridge and two approaches, clipped to the banks.
            for u in (-10,10):
                block(u,0,18,842,1.5,3.6,(.34,.35,.36),10)
                for side in (-8.6,8.6):
                    lit(at(u+side,-421),at(u+side,421),h+4,.38,2)
                for sign in (-1,1):
                    for side in (-9,9):
                        p=at(u+side,sign*421)
                        q=at(u+side,sign*497)
                        mesh.quad3((p[0],h+3.6,p[1]),(q[0],5,q[1]),(q[0],0,q[1]),(p[0],0,p[1]),(.51,.50,.48),6)
                    def ramp(v,side):
                        x,z=at(u+side,sign*v)
                        return x,h+3.6-(v-421)*(h-1.4)/76,z
                    mesh.quad3(ramp(421,-9),ramp(421,9),ramp(497,9),ramp(497,-9),(.34,.35,.36),10)
                for v in range(-400,401,50):
                    if abs(v)>100: mesh.column(*at(u,v),2.4,0,h+1.6,(.58,.55,.49),6,8,2,c,s)
                for v in (150,250,350):
                    for side in (-8,8):
                        pts=[(*at(u+side,v+50*t),h+4+14*(1-t*t)) for t in np.linspace(-1,1,17)]
                        for i,((x,z,y),(X,Z,Y)) in enumerate(zip(pts,pts[1:])):
                            mesh.beam((x,y,z),(X,Y,Z),.74,(.57,.69,.76),5,13)
                            if i%2: mesh.beam((x,y,z),(x,h+4,z),.16,(.77,.79,.8),4,7)
        if name=='seonyu':
            for u in (-157,-122,-87,105,140):
                if not path.contains_point(at(u,0)): continue
                block(u,0,32,47,0,.5,(.64,.62,.55))
                for v in (-11,11): block(u,v,28,18,.5,.65,(.24,.45,.42))
            block(-30,0,47,22,0,7,(.57,.53,.42),8)
            block(0,30,335,4,0,.3,(.73,.68,.56))
        if name=='seorae':
            for u in (-180,0,168):
                zs=[v for v in range(-100,105) if path.contains_point(at(u,v))]
                if zs:
                    a=at(u,max(zs)-4)
                    dist=shore_distance(*(origin+a),-s,c)
                    assert 0<dist<200
                    b=at(u,max(zs)+dist+3)
                    mesh.column(*b,2.6,0,h+.3,(.53,.51,.49),6)
                    strip(a,b,5,h+.4,(.59,.48,.37),6,1)
                    lit(a,b,h+1,.18,0)
        # Clustered, low-poly crown meshes with gaps for paths and bridge decks.
        step = 12 if bam else 15
        for xx in range(-365,366,step):
            for zz in range(-245,246,step):
                x,z=xx+rng.uniform(-5,5),zz+rng.uniform(-5,5)
                if not path.contains_point((x,z)): continue
                u,v=x*c+z*s,z*c-x*s
                X,Z=x+origin[0],z+origin[1]
                if bam and abs(X+16780+.52*(Z-2263))<26: continue
                if name=='nodeul' and (abs(u)<34 or (-240<u<82 and abs(v)<64)): continue
                if name=='seonyu' and ((abs(u)<175 and abs(v)<36) or abs(X+18697+.95*(Z-1749))<27): continue
                if name=='seorae' and (abs(v)<27 or min(abs(u-i) for i in (-180,0,168))<7): continue
                if not bam and rng.random()<.27: continue
                r=rng.uniform(4,10 if bam else 7)
                g=rng.uniform(.30,.47)
                if not clear(X,Z,r): continue
                mesh.lathe(x,z,[(r*.33,h-.2),(r,h+r*.65),(r*.72,h+r*1.36),(.3,h+r*1.58)],5,(g*.62,g,g*.51))
    if name=='sebit':
        def local(x,z): return x-origin[0],z-origin[1]
        for x,z,a,b,y,pal in [(-10691,5234,32,24,23,4),(-10698,5143,21,12,15,5),(-10599,5150,29,20,18,2)]:
            x,z=local(x,z)
            for j in range(3):
                rim=oval(x,z,a,b,-.58,.82+.08*j)
                low,high=6.1+j*y/3,6.1+(j+1)*y/3
                start=mesh.n
                mesh.prism(rim,low,high,(.24,.46,.59),15)
                tag_bridge(mesh,start,pal,low,high)
                for i,(p,q) in enumerate(zip(rim,rim[1:]+rim[:1])):
                    lit(p,q,high,.42,pal)
                    if i%2==0: mesh.beam((p[0],low,p[1]),(q[0],high,q[1]),.45,(.82,.84,.85),4,6)
            mesh.flat([oval(x,z,a,b,-.58,1)],high+.15,(.86,.83,.77))
        for a,b in [((-10691,5199),(-10696,5155)),((-10678,5140),(-10619,5140)),((-10695,5269),(-10719,5338)),((-10719,5340),(-10646,5402)),((-10580,5162),(-10514,5265))]:
            strip(local(*a),local(*b),6,6.3,(.69,.62,.55),6,1)
            lit(local(*a),local(*b),6.8,.24,1)
    assert max(map(abs,mesh.x+mesh.z))<639 and mesh.n<65536
    _,_,n,k,binary=pack_colored(mesh,5)
    out.extend(struct.pack('<iiII',*map(int,origin),n,k))
    out.extend(binary)
    print(name,origin,n,k//3)
Path('islands.bin').write_bytes(gzip.compress(out,compresslevel=7,mtime=0))
