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
  // Open the fog only over completed river scenery. Navigation still uses the surveyed tiles.
  const windows = [[-13890,4160,1030,1150],[-19090,1710,590,420],[-10900,5430,950,680]];
  for (const [cx,cz,rx,rz] of windows) {
    if (cx<left || cx>right || cz<top || cz>bottom) continue;
    for (let j=0;j<size;j++) {
      const z=(top+(j+.5)*step-cz)/rz;
      if (Math.abs(z)>2.0) continue;
      for (let i=0;i<size;i++) {
        const d=Math.hypot((left+(i+.5)*step-cx)/rx,z);
        field[j*size+i]=Math.min(field[j*size+i],Math.max(0,(d-.65)*196));
      }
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
    bounds.set(leaves, leaves.map(({tx,tz,originX:x,originZ:z,tileMeters:m}) => {
      const inset = (a,b) => keys.has(a + ',' + b) ? 0 : m * .3;
      return [x+inset(tx-1,tz), x+m-inset(tx+1,tz), z+inset(tx,tz-1), z+m-inset(tx,tz+1)];
    }));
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
