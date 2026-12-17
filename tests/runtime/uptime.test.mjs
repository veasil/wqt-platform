import assert from 'node:assert/strict';
import test from 'node:test';
import { check, probe } from '../../scripts/ops/uptime.mjs';

function additional(url) {
  if (url.endsWith('.mp4')) return new Response('0000ftyp' + '0'.repeat(24), {
    status: 206, headers: {'content-type':'video/mp4','content-range':'bytes 0-31/17570179'},
  });
  if (url === 'https://www.ai5000days.com/') return new Response('<title>伍仟天官网｜AI5000天数智免疫力计划 · 儿童数字素养与 AI 教育</title>数智风险应对 数智守望者培训 assets/video/immunity-plan-bg.mp4');
  if (url.endsWith('/admin/')) return new Response('<script src="/admin/assets/app.js"></script>');
  if (url.endsWith('/api/cards')) return Response.json({cards:[{}]});
}

test('all public sites, module, card data and health responses', async () => {
  const results = await probe(async url => {
    const response = additional(url);
    if (response) return response;
    if (url.endsWith('/player/')) return new Response('<script type="module" src="player.js"></script>');
    if (url.endsWith('.js')) return new Response('import "./api.js"', {headers:{'content-type':'text/javascript'}});
    return Response.json({ok:true});
  });
  assert.deepEqual(results.map(r => r.result), Array(8).fill('OK'));
});

test('rejects fallback HTML, redirect and unhealthy API', async () => {
  const responses = [new Response('Login'), new Response('<html>import error'), Response.redirect('https://example.org'), Response.json({ok:false})];
  assert.deepEqual((await probe(async url => additional(url) || responses.shift())).map(r => r.result),
    ['OK','OK','OK','Invalid body', 'Invalid body', 'HTTP 302', 'Invalid body','OK']);
});

test('reports network failures without echoing payload', async () => {
  const results = await probe(async url => {
    if (url.endsWith('health')) return new Response('private');
    throw new DOMException('private', 'TimeoutError');
  });
  assert.deepEqual(results.map(r => r.result), [...Array(5).fill('TimeoutError'),'Invalid JSON','Invalid JSON','TimeoutError']);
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

test('reject enabled forms, admin fallback and empty card data', async () => {
  const responses = [new Response('<title>AI5000天</title><form>'), new Response('wrong page'), Response.json({cards:[]})];
  const results = await probe(async () => responses.shift() || Response.json({ok:true}));
  assert.deepEqual(results.slice(0,3).map(r => r.result),Array(3).fill('Invalid body'));
});

test('old homepage and an HTML video fallback must fail even with HTTP 200', async () => {
  const results = await probe(async (url, opts) => {
    if (url.endsWith('.mp4')) assert.equal(opts.headers.Range, 'bytes=0-31');
    return new Response('<title>品牌故事｜AI5000天</title>');
  });
  assert.equal(results[0].result, 'Invalid body');
  assert.equal(results.at(-1).result, 'Invalid video range');
});

test('reject the previous plan, missing sections, missing film and data collection', async () => {
  const home = await additional('https://www.ai5000days.com/').text();
  for (const html of [
    '<title>数智免疫力计划｜AI5000天 · 数智免疫力计划</title>给孩子数智免疫力 assets/video/immunity-plan-bg.mp4',
    home.replace('伍仟天官网', '旧官网'),
    home.replace('数智风险应对', ''),
    home.replace('数智守望者培训', ''),
    home.replace('assets/video/immunity-plan-bg.mp4', ''),
    home + '<form></form>',
    home + '<input />',
    home + '<textarea></textarea>',
  ]) {
    const results = await probe(async () => new Response(html));
    assert.equal(results[0].result, 'Invalid body');
  }
});
