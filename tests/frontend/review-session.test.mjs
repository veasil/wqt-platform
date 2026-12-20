import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../public/game-review.js', import.meta.url), 'utf8');

async function run(initial, mode) {
  const calls = [];
  const cache = new Map(initial ? [['WQT_SESSION_ID', String(initial)]] : []);
  const target = { innerHTML: '', querySelector: () => null };
  const window = {};
  window.parent = window;
  const response = (json, status = 200) => ({ ok: status === 200, status, json: async () => json });
  const settings = { ok: true, settings: [{ key: 'REVIEW_MIN_CARDS', value: '1' }] };
  vm.runInNewContext(source, {
    window, console, document: { getElementById: () => target },
    localStorage: { getItem: () => 'test-only' },
    sessionStorage: { getItem: k => cache.get(k), setItem: (k, v) => cache.set(k, v), removeItem: k => cache.delete(k) },
    fetch: async (path, opts) => {
      calls.push(path);
      if (path === 'api/game/last-session') return response({ session: { id: 42 } });
      if (path === 'api/game/session/41' && mode === 'error') return response({ error: 'temporary read error' }, 503);
      if (path.startsWith('api/game/session/')) {
        const id = mode === 'wrong' ? 42 : Number(path.split('/').pop());
        return response({ session: { id, location: 'fixture-' + id },
          events: [{ type: 'card_choice', payload: { choice: 'A' } }] });
      }
      if (path === 'api/settings') return response(settings);
      if (path === 'api/llm/story') {
        assert.match(JSON.parse(opts.body).prompt, new RegExp('fixture-' + (initial || 42)));
        return response({ error: 'fixture stops before external generation' }, 400);
      }
      throw new Error('Unexpected request: ' + path);
    }
  });
  await window.GameReview.openReview();
  return { calls, target };
}

test('selected-session read failure never switches to latest', async () => {
  const { calls, target } = await run(41, 'error');
  assert.deepEqual(calls, ['api/game/session/41']);
  assert.match(target.innerHTML, /temporary read error/);
});
test('mismatched payload is not sent to the report generator', async () => {
  const { calls, target } = await run(41, 'wrong');
  assert.deepEqual(calls, ['api/game/session/41']);
  assert.match(target.innerHTML, /未生成复盘报告/);
});
test('matching selected session reaches generation', async () => {
  const { calls } = await run(41);
  assert.deepEqual(calls, ['api/game/session/41', 'api/settings', 'api/llm/story']);
});
test('unbound history entry still discovers latest session', async () => {
  const { calls } = await run(null);
  assert.deepEqual(calls, ['api/game/last-session', 'api/game/session/42', 'api/settings', 'api/llm/story']);
});
