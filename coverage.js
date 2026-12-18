// The pack directory is the single source for navigation and distance fog.
export function coverage(leaves) {
  const pad = 2400;
  const left = Math.min(...leaves.map(e => e.originX)) - pad;
  const top = Math.min(...leaves.map(e => e.originZ)) - pad;
  const right = Math.max(...leaves.map(e => e.originX + e.tileMeters)) + pad;
  const bottom = Math.max(...leaves.map(e => e.originZ + e.tileMeters)) + pad;
  const size = 256;
  const step = Math.max(right - left, bottom - top) / size;
  const field = new Uint8Array(size * size).fill(255);
  const keys = new Set(leaves.map(e => e.tx + ',' + e.tz));
  const m = leaves[0].tileMeters;
  const mask = new Uint8Array(field.length);
  for (let j=0; j<size; j++) for (let i=0; i<size; i++) {
    const tx = Math.floor((left+(i+.5)*step)/m), tz = Math.floor((top+(j+.5)*step)/m);
    mask[j*size+i] = keys.has(tx + ',' + tz) ? 0 : 255;
  }
  // Blur the footprint once. Padding keeps both row ends fully fogged.
  const radius = Math.max(1, Math.round(480 / step));
  const tmp = new Uint8Array(mask.length);
  function blur(src, dst, stride) {
    for (let i=0; i<src.length; i++) {
      let sum = 0;
      for (let k=-radius; k<=radius; k++) sum += src[i+k*stride] ?? 255;
      dst[i] = Math.round(sum / (2*radius+1));
    }
  }
  for (let pass=0; pass<2; pass++) {
    blur(mask, tmp, 1);
    blur(tmp, mask, size);
  }
  for (let i=0; i<field.length; i++) field[i] = Math.min(255, mask[i]*1.55);
  // Open the fog over the completed island that reaches past the tiles, along the water: the banks there are bare
  // ground. Each path is clear within `clear` metres and fogged again `fade` metres further out.
  const paths = [
    {clear:130, fade:330, at:[[-19400,1540],[-18820,1800]]},                 // Seonyudo
    {clear:45, fade:240, at:[[-19310,1650],[-19405,1778]]},                  // its footbridge to the south bank
  ];
  for (const {clear,fade,at} of paths) for (let k=1;k<at.length;k++) {
    const [ax,az] = at[k-1], ux = at[k][0]-ax, uz = at[k][1]-az, far = clear+fade;
    const cell = (v,from) => Math.max(0,Math.min(size,Math.floor((v-from)/step)));
    const i0 = cell(Math.min(ax,ax+ux)-far,left), i1 = cell(Math.max(ax,ax+ux)+far+step,left);
    const j0 = cell(Math.min(az,az+uz)-far,top), j1 = cell(Math.max(az,az+uz)+far+step,top);
    for (let j=j0;j<j1;j++) for (let i=i0;i<i1;i++) {
      const x = left+(i+.5)*step-ax, z = top+(j+.5)*step-az;
      const t = Math.max(0,Math.min(1,(x*ux+z*uz)/(ux*ux+uz*uz)));
      const d = Math.hypot(x-t*ux,z-t*uz);
      field[j*size+i] = Math.min(field[j*size+i],Math.max(0,(d-clear)/fade*255));
    }
  }
  function hidden(x,z) {
    const i = Math.floor((x-left)/step), j = Math.floor((z-top)/step);
    return i<0 || j<0 || i>=size || j>=size || field[j*size+i] === 255;
  }
  return {size, field, transform:[left,top,1/(size*step),0], hidden};
}

const bounds = new WeakMap();
function navigationBounds(leaves) {
  if (!bounds.has(leaves)) {
    const keys = new Set(leaves.map(e => e.tx + ',' + e.tz));
    const areas = leaves.map(({tx,tz,originX:x,originZ:z,tileMeters:m}) => {
      const inset = (a,b) => keys.has(a + ',' + b) ? 0 : m * .3;
      return [x+inset(tx-1,tz), x+m-inset(tx+1,tz), z+inset(tx,tz-1), z+m-inset(tx,tz+1)];
    });
    // Seonyudo reaches past the last tile; the view may follow it to its western end.
    if (keys.has('-20,1')) areas.push([-19420,-18900,1530,1830]);
    bounds.set(leaves, areas);
  }
  return bounds.get(leaves);
}

export function constrainTarget(target, leaves) {
  const [x,y,z] = target;
  let closest = target, best = Infinity;
  for (const [left,right,top,bottom] of navigationBounds(leaves)) {
    const px = Math.max(left, Math.min(x, right));
    const pz = Math.max(top, Math.min(z, bottom));
    const distance = (px-x)**2 + (pz-z)**2;
    if (!distance) return target;
    if (distance < best) {
      best = distance;
      closest = [px, y, pz];
    }
  }
  return closest;
}
