import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const scoring = 'https://scoring.ai5000days.com';
const health = (body) => JSON.parse(body)?.ok === true;
const checks = [
  ['https://www.ai5000days.com/', body => /<title>[^<]*AI5000天/.test(body) && !/<form\b/i.test(body)],
  ['https://admin.ai5000days.com/admin/', body => /<script\b[^>]*src=["'][^"']+\.js["']/i.test(body)],
  [scoring + '/api/cards', body => {
    const cards = JSON.parse(body)?.cards;
    return Array.isArray(cards) && cards.length > 0;
  }],
  [scoring + '/player/', body => /<script\b[^>]*\bsrc=["'](?:\.\/|\/player\/)?player\.js(?:\?[^"']*)?["']/i.test(body)],
  [scoring + '/player/player.js', (body, type) => /javascript|ecmascript/i.test(type) && /\bimport\s/.test(body)],
  [scoring + '/api/health', health],
  ['https://admin.ai5000days.com/api/health', health],
];

export async function probe(request = fetch, timeout = 10000) {
  return Promise.all(checks.map(async ([url, valid]) => {
    const start = Date.now();
    let result;
    try {
      const response = await request(url, { redirect: 'manual', signal: AbortSignal.timeout(timeout), cache: 'no-store' });
      if (response.status !== 200) {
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
