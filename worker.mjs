// Static assets worker: the five map binaries are served directly from the dedicated public R2 bucket.
export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' } });
    }
    return env.ASSETS.fetch(request);
  }
};
