import assert from 'node:assert/strict';
import test from 'node:test';
import { check, probe } from '../../scripts/ops/uptime.mjs';

test('page, module and both API responses', async () => {
  const results = await probe(async url => {
    if (url.endsWith('/player/')) return new Response('<script type="module" src="player.js"></script>');
    if (url.endsWith('.js')) return new Response('import "./api.js"', {headers:{'content-type':'text/javascript'}});
    return Response.json({ok:true});
  });
  assert.deepEqual(results.map(r => r.result), Array(4).fill('OK'));
});

test('rejects fallback HTML, redirect and unhealthy API', async () => {
  const responses = [new Response('Login'), new Response('<html>import error'), Response.redirect('https://example.org'), Response.json({ok:false})];
  assert.deepEqual((await probe(async () => responses.shift())).map(r => r.result),
    ['Invalid body', 'Invalid body', 'HTTP 302', 'Invalid body']);
});

test('reports network failures without echoing payload', async () => {
  const results = await probe(async url => {
    if (url.endsWith('health')) return new Response('private');
    throw new DOMException('private', 'TimeoutError');
  });
  assert.deepEqual(results.map(r => r.result), ['TimeoutError','TimeoutError','Invalid JSON','Invalid JSON']);
  assert.ok(!JSON.stringify(results).includes('private'));
});

test('retry once and signal persistent failure', async () => {
  for (const recovered of [true, false]) {
    let calls = 0;
    const run = async () => [{result: ++calls === 2 && recovered ? 'OK' : 'Error'}];
    assert.equal(await check(run, async () => {}, () => {}), recovered);
    assert.equal(calls, 2);
  }
});
