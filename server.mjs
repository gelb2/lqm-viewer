import { createServer } from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { join, normalize, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT) || 43970;
const PACK_FILE = process.env.LQM_PACK ? resolve(process.env.LQM_PACK) : null;   // serve another pack as /seoul.lqm
const log = [];
let logSeq = 0;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.lqm': 'application/octet-stream', '.lqb': 'application/octet-stream' };

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname === '/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ requests: log, totalBytes: log.reduce((a, r) => a + r.bytes, 0) }));
  }
  if (pathname === '/log/reset') { log.length = 0; logSeq = 0; res.writeHead(200); return res.end('ok'); }
  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  const rel = pathname === '/' ? 'index.html' : normalize(pathname).replace(/^([\\/])+/, '');
  const file = PACK_FILE && rel === 'seoul.lqm' ? PACK_FILE : join(ROOT, rel);
  if (!(file === PACK_FILE || file.startsWith(ROOT)) || !statSync(file, { throwIfNoEntry: false })?.isFile()) { res.writeHead(404); return res.end('not found'); }
  const type = MIME[extname(file)] || 'application/octet-stream';
  if (rel === 'mapfiles.js' && !process.env.LQM_REMOTE) {
    // local testing: the map files from this folder instead of the map host (which refuses other origins), the content
    // hash in a file name dropped (seoul.<hash>.lqm is seoul.lqm here). LQM_REMOTE=1 serves the remote addresses as
    // they are.
    const src = readFileSync(file, 'utf8'), base = /MAP_BASE = '([^']+)'/.exec(src)?.[1];
    const body = Buffer.from((base ? src.split(base).join('') : src)
      .replace(/\/([\w-]+)\.[0-9a-f]{12}(\.[\w.]+)(?=["'?])/g, '/$1$2'));
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : body);
  }
  const size = statSync(file).size;
  if (pathname.endsWith('.lqm') || pathname.endsWith('.lqb')) {
    const range = req.headers.range;
    let start = 0, end = size - 1, status = 200;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      status = 206;
    }
    const len = end - start + 1;
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': len, 'Cache-Control': 'no-store' };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    log.push({ n: ++logSeq, start, end, bytes: len });
    if (log.length > 400) log.shift();
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
});
server.listen(PORT, '127.0.0.1', () => console.log(`LQM viewer: http://127.0.0.1:${PORT}/`));
