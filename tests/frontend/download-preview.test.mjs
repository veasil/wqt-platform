import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium } from 'playwright';
import { once } from 'node:events';
import { createApp } from '../../src/app.js';

// Real application policy; no runtime startup, credentials or database.
const server = createApp({ runtimeConfig: { JWT_SECRET: 'synthetic-test-only' }, ossClient: null }).listen(0, '127.0.0.1');
await once(server, 'listening');
const csp = (await fetch(`http://127.0.0.1:${server.address().port}/player/`)).headers.get('content-security-policy');
await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
assert.match(csp, /img-src[^;]*blob:/);
assert.match(csp, /media-src[^;]*blob:/);
assert.match(csp, /object-src 'none'/);

const modulePath = resolve('public/player/download-preview.js');
const cssPath = resolve('public/player/player.css');
const categoriesPath = resolve('shared/browser/download-categories.js');

// Synthetic, decodable media: verify rendered pixels and progressing playback.
const fixture = name => resolve('tests/fixtures/download-preview', name);
const png = await readFile(fixture('sample.png'));
const pdf = await readFile(fixture('two-page.pdf'));
const mp4 = await readFile(fixture('sample.mp4'));
const twoPagePdf = await readFile(fixture('two-page.pdf'));
const renamedHtml = await readFile(fixture('renamed-html.png'));

async function harness(t, { response = png, responseType = 'image/png', statuses = [200], width = 390, theme = 'dark', delay = 0 } = {}) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 760 }, colorScheme: theme });
  const requests = [];
  const failed = [];
  page.on('requestfailed', request => failed.push(request.url()));
  let attempt = 0;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://localhost') return route.abort();
    if (url.pathname === '/player/download-preview.js') {
      return route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(modulePath), contentType: 'text/javascript' });
    }
    if (url.pathname === '/player/download-pdf-preview.js') {
      return route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(resolve('public/player/download-pdf-preview.js')), contentType: 'text/javascript' });
    }
    if (url.pathname === '/shared/browser/download-categories.js') {
      return route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(categoriesPath), contentType: 'text/javascript' });
    }
    if (url.pathname.startsWith('/vendor/pdfjs/')) {
      const target = resolve('public' + url.pathname);
      try { return route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(target), contentType: extname(target) === '.mjs' ? 'text/javascript' : 'application/octet-stream' }); } catch { return route.fulfill({ headers: { 'Content-Security-Policy': csp }, status: 404 }); }
    }
    if (url.pathname === '/player/player.css') {
      return route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(cssPath), contentType: 'text/css' });
    }
    if (url.pathname === '/api/downloads/preview-1/file') {
      requests.push({ headers: route.request().headers(), signal: route.request().postData() });
      const status = statuses[Math.min(attempt++, statuses.length - 1)];
      if (status !== 200) return route.fulfill({ headers: { 'Content-Security-Policy': csp }, status, json: { error: `错误 ${status}` } });
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      return route.fulfill({ headers: { 'Content-Security-Policy': csp }, status: 200, headers: { 'Content-Type': responseType, 'Content-Length': String(response.length) }, body: response });
    }
    return route.fulfill({ headers: { 'Content-Security-Policy': csp }, status: 404, body: 'not found' });
  });
  await page.goto('http://localhost/preview-test.html');
  await page.setContent(`<!doctype html><html data-theme="${theme}"><head><link rel="stylesheet" href="/player/player.css"></head><body><main id="catalog"><div style="height:320px;overflow:auto" id="list"><div style="height:1200px"><button data-preview="preview-1">预览</button><button id="outside">目录外</button></div></div></main><script type="module">import { openDownloadPreview } from '/player/download-preview.js'; window.openPreview = (row, trigger) => openDownloadPreview(row, trigger, () => { window.downloaded = true; });</script></body></html>`);
  await page.waitForFunction(() => typeof window.openPreview === 'function');
  await page.evaluate(() => localStorage.setItem('WQT_AUTH_TOKEN', 'synthetic'));
  return { page, requests, failed };
}


test('previewKind accepts only image/PDF/MP4 and rejects renamed HTML/unsupported files', async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route('**/player/download-preview.js', async route => route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(modulePath), contentType: 'text/javascript' }));
  await page.route('**/player/download-pdf-preview.js', async route => route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(resolve('public/player/download-pdf-preview.js')), contentType: 'text/javascript' }));
  await page.route('**/shared/browser/download-categories.js', async route => route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(categoriesPath), contentType: 'text/javascript' }));
  await page.route('**/vendor/pdfjs/**', async route => { const target = resolve('public' + new URL(route.request().url()).pathname); try { return route.fulfill({ headers: { 'Content-Security-Policy': csp }, body: await readFile(target), contentType: extname(target) === '.mjs' ? 'text/javascript' : 'application/octet-stream' }); } catch { return route.fulfill({ headers: { 'Content-Security-Policy': csp }, status: 404 }); } });
  await page.goto('about:blank');
  const result = await page.evaluate(async () => {
    const { previewKind } = await import('http://localhost/player/download-preview.js');
    return ['a.jpg', 'a.jpeg', 'a.png', 'a.pdf', 'a.mp4', 'a.html', 'a.svg', 'a.xlsx'].map(name => [name, previewKind(name)]);
  });
  assert.deepEqual(result, [['a.jpg', 'image'], ['a.jpeg', 'image'], ['a.png', 'image'], ['a.pdf', 'pdf'], ['a.mp4', 'video'], ['a.html', null], ['a.svg', null], ['a.xlsx', null]]);
  await browser.close();
});

test('PNG/PDF/MP4 preview uses bearer fetch, fixed dialog, and download fallback', async t => {
  for (const [filename, body, type] of [['样例.png', png, 'image/png'], ['样例.pdf', pdf, 'application/pdf'], ['样例.mp4', mp4, 'video/mp4']]) {
    for (const [width, theme] of [[390, 'dark'], [1163, 'light']]) {
      const { page, requests } = await harness(t, { response: body, responseType: type, width, theme });
      const trigger = page.locator('[data-preview="preview-1"]');
      await trigger.focus();
      await page.evaluate(({ filename }) => window.openPreview({ id: 'preview-1', filename, title: '样例资料' }, document.activeElement), { filename });
      await page.waitForSelector('dialog.download-preview[open]');
      assert.equal(await page.locator('.download-preview-body').count(), 1);
      if (type === 'image/png') await page.waitForFunction(() => document.querySelector('.download-preview-body img')?.naturalWidth > 0);
      if (type === 'video/mp4') await page.waitForFunction(() => document.querySelector('.download-preview-body video')?.readyState >= 2);
      assert.ok(await page.locator('.download-preview-status').textContent());
      assert.equal(requests[0].headers.authorization, 'Bearer synthetic');
      const dialogBox = await page.locator('dialog.download-preview').boundingBox();
      assert.ok(dialogBox.width <= width && dialogBox.width > 260);
      await page.locator('[data-preview-download]').click();
      assert.equal(await page.evaluate(() => window.downloaded), true);
      await page.locator('.download-preview-close').click();
      assert.equal(await page.locator('dialog.download-preview[open]').count(), 0);
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.preview), 'preview-1');
    }
  }
});

test('PDF preview renders real pages to canvas and supports page and zoom controls', async t => {
  for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1163, 'dark'], [1163, 'light']]) {
  const { page } = await harness(t, { response: twoPagePdf, responseType: 'application/pdf', width, theme });
  await page.evaluate(() => window.openPreview({ id: 'preview-1', filename: 'two-page.pdf', title: '两页资料' }, document.querySelector('[data-preview]')));
  await page.waitForSelector('dialog.download-preview[open] canvas[data-rendered="true"]');
  const before = await page.locator('.download-preview-body canvas').evaluate(canvas => ({ width: canvas.width, pixels: [...canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data].some((value,index) => index % 4 !== 3 && value < 240) }));
  assert.ok(before.width > 0 && before.pixels, 'PDF canvas contains rendered pixels');
  assert.equal(await page.locator('[data-pdf-page]').textContent(), '1 / 2');
  await page.locator('[data-pdf-next]').click();
  await page.waitForFunction(() => document.querySelector('[data-pdf-page]')?.textContent === '2 / 2' && document.querySelector('canvas[data-rendered="true"]')?.getAttribute('aria-label') === 'PDF 第 2 页');
  const zoomBefore = await page.locator('.download-preview-body canvas').evaluate(canvas => canvas.width);
  await page.locator('[data-pdf-zoom-in]').click();
  await page.waitForFunction(width => document.querySelector('.download-preview-body canvas')?.width > width, zoomBefore);
  await page.locator('[data-pdf-prev]').click();
  assert.equal(await page.locator('[data-pdf-page]').textContent(), '1 / 2');
  await page.locator('.download-preview-close').click();
  assert.equal(await page.locator('dialog.download-preview[open]').count(), 0);
  }
});

test('bad signature is rejected, retry handles 401/403/503, and cancellation revokes URL/stops video', async t => {
  const { page } = await harness(t, { response: renamedHtml, responseType: 'image/png' });
  await page.evaluate(() => { localStorage.setItem('WQT_AUTH_TOKEN', 'synthetic'); window.URL.createObjectURL = (() => { const original = URL.createObjectURL; return blob => { window.__created = (window.__created || 0) + 1; return original(blob); }; })(); window.URL.revokeObjectURL = url => { window.__revoked = (window.__revoked || 0) + 1; }; });
  await page.evaluate(() => window.openPreview({ id: 'preview-1', filename: 'bad.png', title: 'bad' }, document.querySelector('[data-preview]')));
  await page.waitForSelector('dialog.download-preview[open]');
  await page.waitForSelector('[data-preview-retry]');
  assert.match(await page.locator('.download-preview-body').textContent(), /格式|无法|错误/);
  await page.locator('.download-preview-close').click();
  assert.equal(await page.evaluate(() => window.__created || 0), 0);

  for (const status of [401, 403, 503]) {
    const { page: retryPage } = await harness(t, { statuses: [status, 200] });
    await retryPage.evaluate(() => window.openPreview({ id: 'preview-1', filename: 'retry.png', title: 'retry' }, document.querySelector('[data-preview]')));
    await retryPage.waitForSelector('[data-preview-retry]');
    await retryPage.locator('[data-preview-retry]').click();
    await retryPage.waitForSelector('.download-preview-body img');
    await retryPage.locator('.download-preview-close').click();
  }
});

test('Escape cancellation preserves directory scroll and geometry across both themes', async t => {
  for (const [width, theme] of [[390, 'dark'], [1163, 'light']]) {
    const { page } = await harness(t, { response: mp4, responseType: 'video', width, theme });
    await page.evaluate(() => { window.__created = 0; window.__revoked = 0; const create = URL.createObjectURL.bind(URL); URL.createObjectURL = blob => { window.__created++; return create(blob); }; const revoke = URL.revokeObjectURL.bind(URL); URL.revokeObjectURL = url => { window.__revoked++; return revoke(url); }; });
    await page.locator('#list').evaluate(el => { el.scrollTop = 240; });
    const before = await page.locator('#catalog').boundingBox();
    await page.evaluate(() => window.openPreview({ id: 'preview-1', filename: 'movie.mp4', title: 'movie' }, document.querySelector('[data-preview]')));
    await page.waitForSelector('dialog.download-preview[open]');
    await page.waitForFunction(() => document.querySelector('.download-preview-body video')?.readyState >= 2);
    await page.evaluate(async () => { const video = document.querySelector('.download-preview-body video'); window.__videoRef = video; video.muted = true; const pause = video.pause.bind(video); video.pause = () => { window.__pauseCalled = true; pause(); }; window.__playAttempted = true; await video.play(); });
    await page.waitForFunction(() => window.__videoRef.currentTime > 0 && !window.__videoRef.paused);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(25);
    assert.equal(await page.locator('dialog.download-preview[open]').count(), 0);
    assert.equal(await page.locator('#list').evaluate(el => el.scrollTop), 240);
    assert.equal(await page.evaluate(() => window.__revoked), await page.evaluate(() => window.__created));
    assert.equal(await page.evaluate(() => window.__pauseCalled && window.__videoRef.paused && !window.__videoRef.hasAttribute('src')), true);
    assert.ok(await page.evaluate(() => window.__created > 0));
    const after = await page.locator('#catalog').boundingBox();
    assert.ok(Math.abs(after.height - before.height) < 1);
  }
});

test('closing during delayed transfer aborts the fetch and ignores late completion', async t => {
  const { page, failed } = await harness(t, { response: png, delay: 500 });
  await page.evaluate(() => window.openPreview({ id: 'preview-1', filename: 'late.png', title: 'late' }, document.querySelector('[data-preview]')));
  await page.waitForSelector('dialog.download-preview[open]');
  await page.locator('.download-preview-close').click();
  await page.waitForTimeout(700);
  assert.equal(await page.locator('dialog.download-preview').count(), 0);
  assert.ok(failed.some(url => url.endsWith('/api/downloads/preview-1/file')), `delayed request failed after abort: ${failed.join(',')}`);
});
