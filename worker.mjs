const maps = new Set(['/seoul.lqm', '/landmarks.lqb', '/basemap.bin.gz']);

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!maps.has(path)) return env.ASSETS.fetch(request);
    const key = path.slice(1), head = request.method === 'HEAD';
    if (!head && request.method !== 'GET')
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    const raw = head ? null : request.headers.get('Range');
    const match = raw && /^bytes=(\d+)-(\d+)$/.exec(raw);
    const offset = Number(match?.[1]), end = Number(match?.[2]);
    const invalid = size => new Response(null, {
      status: 416, headers: { 'Content-Range': 'bytes */' + size }
    });
    const missing = () => new Response(null, { status: 404 });
    if (raw !== null && (!Number.isSafeInteger(offset) || !Number.isSafeInteger(end) || end < offset)) {
      const meta = await env.MAPS.head(key);
      return meta ? invalid(meta.size) : missing();
    }
    let obj;
    try {
      obj = head ? await env.MAPS.head(key) : await env.MAPS.get(key,
        match ? { range: { offset, length: end-offset+1 } } : {});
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
    const last = Math.min(end, obj.size-1);
    const headers = new Headers({
      'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream',
      'Content-Length': String(match ? last-offset+1 : obj.size),
      'Cache-Control': 'public, max-age=300, no-transform', ETag: obj.httpEtag,
    });
    if (match) headers.set('Content-Range', `bytes ${offset}-${last}/${obj.size}`);
    return new Response(head ? null : obj.body, { status: match ? 206 : 200, headers });
  }
};
