import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const scoring = 'https://scoring.ai5000days.com';
const health = (body) => JSON.parse(body)?.ok === true;
const film = 'https://www.ai5000days.com/assets/video/immunity-plan-bg.mp4';
const checks = [
  ['https://www.ai5000days.com/', body =>
    body.includes('<title>伍仟天官网｜AI5000天数智免疫力计划 · 儿童数字素养与 AI 教育</title>') &&
    body.includes('数智风险应对') && body.includes('数智守望者培训') &&
    body.includes('assets/video/immunity-plan-bg.mp4') &&
    !/<(?:form|input|textarea)\b/i.test(body)],
  ['https://admin.ai5000days.com/admin/', body => /<script\b[^>]*src=["'][^"']+\.js["']/i.test(body)],
  [scoring + '/api/cards', body => {
    const cards = JSON.parse(body)?.cards;
    return Array.isArray(cards) && cards.length > 0;
  }],
  [scoring + '/player/', body => /<script\b[^>]*\bsrc=["'](?:\.\/|\/player\/)?player\.js(?:\?[^"']*)?["']/i.test(body)],
  [scoring + '/player/player.js', (body, type) => /javascript|ecmascript/i.test(type) && /\bimport\s/.test(body)],
  [scoring + '/api/health', health],
  ['https://admin.ai5000days.com/api/health', health],
  [film],
];

export async function probe(request = fetch, timeout = 10000) {
  return Promise.all(checks.map(async ([url, valid]) => {
    const start = Date.now();
    let result;
    try {
      const response = await request(url, { redirect: 'manual', signal: AbortSignal.timeout(timeout), cache: 'no-store',
        headers: url === film ? { Range: 'bytes=0-31' } : {} });
      if (url === film) {
        const range = response.headers.get('content-range') || '';
        if (response.status !== 206 || !/^bytes 0-31\/\d+$/.test(range) ||
            !response.headers.get('content-type')?.startsWith('video/mp4')) {
          await response.body?.cancel();
          result = 'Invalid video range';
        } else {
          const bytes = new Uint8Array(await response.arrayBuffer());
          result = bytes.length === 32 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp' ? 'OK' : 'Invalid MP4';
        }
      } else if (response.status !== 200) {
        result = 'HTTP ' + response.status;
        await response.body?.cancel();
      } else {
        const body = await response.text();
        result = valid(body, response.headers.get('content-type') || '') ? 'OK' : 'Invalid body';
      }
    } catch (error) {
      result = error instanceof SyntaxError ? 'Invalid JSON' : error.cause?.code || error.name;
    }
    return { url, result, ms: Date.now() - start };
  }));
}

export async function check(run = probe, pause = delay, log = console.log) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const results = await run();
    log(JSON.stringify({ time: new Date().toISOString(), attempt, results }));
    if (results.every(item => item.result === 'OK')) return true;
    if (attempt === 1) await pause(15000);
  }
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await check() ? 0 : 1;
}
