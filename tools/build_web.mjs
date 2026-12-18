// Builds the Workers static assets directory: one content-hashed, minified viewer bundle plus index.html and headers.
// Usage: node tools/build_web.mjs
import { rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';
import { MAP_BASE, MAP_URLS } from '../mapfiles.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

const islands = readFileSync(join(root,'islands.bin'));
const islandName = 'islands.' + createHash('sha256').update(islands).digest('hex').slice(0,12) + '.bin';
const result = await build({
  define: { ISLAND_ASSET: JSON.stringify('/' + islandName) },
  entryPoints: [join(root, 'viewer.js')],
  bundle: true, format: 'esm', target: ['es2022'], minify: true,
  legalComments: 'none', charset: 'utf8', write: false,
});
const js = result.outputFiles[0].text;
const hash = createHash('sha256').update(js).digest('hex').slice(0, 12);
const name = `app.${hash}.js`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, name), js);
writeFileSync(join(dist, islandName), islands);

const html = readFileSync(join(root, 'index.html'), 'utf8');
const tag = /<script\s+type="module"\s+src="\/viewer\.js"><\/script>/;
if (!tag.test(html)) throw new Error('index.html: module script tag not found');
const hints = `<link rel="preconnect" href="${MAP_BASE}" crossorigin>\n<link rel="preload" href="${MAP_URLS.basemap}" as="fetch" crossorigin>\n`;
writeFileSync(join(dist, 'index.html'), html
  .replace('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n' + hints.trimEnd())
  .replace(tag, `<script type="module" src="/${name}"></script>`));

const headers = `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Permissions-Policy: geolocation=(), camera=(), microphone=()
  Cross-Origin-Resource-Policy: same-origin
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Content-Security-Policy: default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; connect-src 'self' ${MAP_BASE} https://cloudflareinsights.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'

/${name}
  Cache-Control: public, max-age=31536000, immutable
`;
writeFileSync(join(dist, '_headers'), headers);

console.log(`dist/index.html + ${name} (${js.length} bytes raw, gzip ${(await import('node:zlib')).gzipSync(js).length} bytes)`);
