const maps = new Set(['/seoul.lqm', '/landmarks.lqb', '/basemap.bin.gz', '/tree_atlas.lqa', '/leaf_atlas.lqa']);
const MAX_RANGE = 16 * 1024 * 1024;   // the viewer's largest single range is the ~6 MB landmark far section
const commonHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), camera=(), microphone=()',
};

export default {
  async fetch(request, env) {
    const head = request.method === 'HEAD';
    if (!head && request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { ...commonHeaders, Allow: 'GET, HEAD' } });
    }
    const path = new URL(request.url).pathname;
    if (!maps.has(path)) return env.ASSETS.fetch(request);
    const key = path.slice(1);
    const raw = head ? null : request.headers.get('Range');
    const match = raw && /^bytes=(\d+)-(\d+)$/.exec(raw);
    const offset = Number(match?.[1]), end = Number(match?.[2]);
    const width = end - offset + 1;
    const invalid = size => new Response(null, {
      status: 416, headers: { ...commonHeaders, 'Content-Range': 'bytes */' + size }
    });
    const missing = () => new Response(null, { status: 404, headers: commonHeaders });
    if (raw !== null && (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || end < offset || width > MAX_RANGE)) {
      const meta = await env.MAPS.head(key);
      return meta ? invalid(meta.size) : missing();
    }
    let obj;
    try {
      obj = head ? await env.MAPS.head(key) : await env.MAPS.get(key,
        match ? { range: { offset, length: width } } : {});
    } catch (err) {
      if (match) {
        const meta = await env.MAPS.head(key);
        if (meta && offset >= meta.size) return invalid(meta.size);
      }
      throw err;
    }
    if (!obj) return missing();
    if (match && offset >= obj.size) {
      await obj.body.cancel();
      return invalid(obj.size);
    }
    const last = Math.min(end, obj.size - 1);
    const headers = new Headers({
      ...commonHeaders,
      'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream',
      'Content-Length': String(match ? last - offset + 1 : obj.size),
      'Cache-Control': 'public, max-age=300, no-transform', ETag: obj.httpEtag,
    });
    if (match) headers.set('Content-Range', `bytes ${offset}-${last}/${obj.size}`);
    return new Response(head ? null : obj.body, { status: match ? 206 : 200, headers });
  }
};
