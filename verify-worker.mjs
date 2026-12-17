import assert from 'node:assert/strict';
import worker from './worker.mjs';
const bytes = new Uint8Array([1,2,3,4,5]);
const meta = {size:bytes.length,httpEtag:'"abc"'};
let gets=0, heads=0;
const MAPS = {
  head() { heads++; return meta; },
  get(key,{range}) {
    gets++;
    const data = range ? bytes.slice(range.offset,range.offset+range.length) : bytes;
    return {...meta,body:new Response(data).body};
  }
};
const read = (Range,method='GET') => worker.fetch(new Request('https://example.org/seoul.lqm',
  {method,headers:Range ? {Range} : {}}),{MAPS});
const r = await read('bytes=1-3');
assert.equal(r.status,206);
assert.equal(r.headers.get('content-range'),'bytes 1-3/5');
assert.deepEqual([...new Uint8Array(await r.arrayBuffer())],[2,3,4]);
assert.equal(gets,1);
assert.equal(heads,0);
assert.equal((await read('bytes=2-99')).headers.get('content-length'),'3');
assert.equal((await read('bytes=6-9')).status,416);
assert.equal((await read('bytes=3-1')).status,416);
assert.equal((await read(null,'HEAD')).body,null);
assert.equal((await read(null,'POST')).status,405);
assert.equal((await read()).status,200);
console.log('Worker range tests passed');
