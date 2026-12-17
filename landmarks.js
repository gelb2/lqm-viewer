// Landmarks ported from LocationQuest (landmarks.lqb, built by tools/landmarks/pack-landmarks.mjs from the meshes the
// original game builds): N Seoul Tower and its plaza, the Namsan summit, the city gates and the fortress wall, DDP,
// Bongeunsa, the civic and named buildings of Jongno, Gangnam, Hongdae and Samseong, statues and fixtures.
//
// File: 'LQLM' u32 2, u32 dirBytes, u32 farBytes | JSON directory (padded to 4) | gzip(far section) | near segments.
// Each chunk (a ~160 m cell of one kind) has a centre c, half-extent h and radius r, a far level in the far section
// ({ until, v, nv, i, ni, i32 }: byte offsets into the unpacked section) and its full and middle levels in a gzip
// segment of its own ({ off, len, nv, i32, lv: [{ until, i, ni }, { until, i, ni }] }), fetched by range when the
// camera comes near. Vertex, 16 bytes: position snorm16 x3 (+pad) relative to c in units of h, normal snorm8 x3
// (+pad), colour sRGB u8 x3 + flags (1 metal, 2 glossy, 4 glows at dusk, 8 lamp). Indices u16, or u32 if i32.

const gunzip = async bytes => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
// Every byte range gets its own query key so R2's custom-domain cache does not serialize concurrent ranges of one URL.
const rangeUrl = (url, from, to) => `${url}${url.includes('?') ? '&' : '?'}r=${from}-${to}`;
async function range(url, from, to, onBytes) {
  const res = await fetch(rangeUrl(url, from, to), { headers: { Range: `bytes=${from}-${to}` } });
  if (res.status !== 206 || !res.headers.get('Content-Range')?.startsWith(`bytes ${from}-${to}/`)) {
    await res.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  onBytes?.(bytes.byteLength);
  return bytes;
}
const indexView = (bytes, at, n, i32) => i32 ? new Uint32Array(bytes.buffer, bytes.byteOffset + at, n) : new Uint16Array(bytes.buffer, bytes.byteOffset + at, n);

/** Opens the landmark file: its directory and every chunk's far level. Null when there is no such file. */
export async function openLandmarks(url, onBytes) {
  const head = await range(url, 0, 15, onBytes);
  if (!head || head.byteLength < 16 || String.fromCharCode(...head.subarray(0, 4)) !== 'LQLM') return null;
  const dv = new DataView(head.buffer, head.byteOffset, 16);
  if (dv.getUint32(4, true) !== 2) throw new Error('landmarks: unknown version');
  const dirBytes = dv.getUint32(8, true), farBytes = dv.getUint32(12, true), farAt = 16 + dirBytes + ((4 - ((16 + dirBytes) & 3)) & 3);
  const rest = await range(url, 16, farAt + farBytes - 1, onBytes);
  const dir = JSON.parse(new TextDecoder().decode(rest.subarray(0, dirBytes)));
  const far = await gunzip(rest.subarray(farAt - 16, farAt - 16 + farBytes));
  for (const ch of dir.chunks) if (ch.far) {
    ch.far.vdata = far.subarray(ch.far.v, ch.far.v + ch.far.nv * 16);
    ch.far.idata = indexView(far, ch.far.i, ch.far.ni, ch.far.i32);
  }
  return {
    chunks: dir.chunks,
    /** A chunk's full and middle levels: { vdata, levels: [{ idata, ni, until }] }. */
    async fetchNear(ch) {
      const seg = await range(url, ch.near.off, ch.near.off + ch.near.len - 1, onBytes);
      const raw = await gunzip(seg);
      return { vdata: raw.subarray(0, ch.near.nv * 16), levels: ch.near.lv.map(l => ({ until: l.until, ni: l.ni, idata: indexView(raw, l.i, l.ni, ch.near.i32) })) };
    },
  };
}

/** Keeps the full and middle levels of the chunks near the eye on the GPU: fetches the nearest missing ones a few at a
 * time and lets go of those the eye has left well behind. `res` is the backend's landmark set. */
export function landmarkStreamer(file, res, { concurrent = 3, onError, onChange } = {}) {
  let busy = 0;
  const state = file.chunks.map(() => 'none');   // none | loading | ready
  let lastEye;
  return function update(eye) {
    lastEye = eye;
    const want = [];
    file.chunks.forEach((ch, i) => {
      const d = Math.max(0, Math.hypot(eye[0] - ch.c[0], eye[1] - ch.c[1], eye[2] - ch.c[2]) - ch.r), reach = ch.near.lv[1].until;
      if (d < reach && state[i] === 'none') want.push([d, i]);
      else if (d > reach * 1.4 + 200 && state[i] === 'ready') { res.dropNear(i); state[i] = 'none'; }
    });
    want.sort((a, b) => a[0] - b[0]);
    for (const [, i] of want) {
      if (busy >= concurrent) break;
      busy++; state[i] = 'loading';
      file.fetchNear(file.chunks[i]).then(data => { res.setNear(i, data); state[i] = 'ready'; onChange?.(); }, err => { state[i] = 'failed'; onError?.(err); }).finally(() => { busy--; if (state[i] === 'ready') update(lastEye); });
    }
    return { loading: busy, ready: state.filter(s => s === 'ready').length };
  };
}
