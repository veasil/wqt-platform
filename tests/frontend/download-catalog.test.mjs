import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium } from 'playwright';

const ids = ['training', 'live', 'brand', 'print', 'purchase', 'certificates'];
const counts = [3, 2, 14, 2, 2, 10];
const releases = ids.flatMap((category, group) => Array.from({ length: counts[group] }, (_, i) => ({
  id: `${category}-${i + 1}`, title: `资料 ${category}-${i + 1}`, version: '1.0', filename: `资料-${category}-${i + 1}.pdf`, size: 1024, created_at: new Date().toISOString(), category,
})));
releases.push({ id: 'legacy-1', title: '历史 <img src=x onerror="alert(1)">', version: '0.9', filename: 'legacy.pdf', size: 10, category: 'unknown' });
const payload = { releases, categories: ids.map(id => ({ id, name: id })) };

async function harness(t, { status = 200, body = payload, width = 390, theme = 'dark', fileBody = 'download-content', fileType = 'application/pdf' } = {}) {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 850 } }); let apiStatus = status;
  const errors = []; page.on('pageerror', e => errors.push(e.message)); t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (url.origin !== 'http://localhost') return route.abort();
    if (path === '/api/me') return route.fulfill({ json: { user: { identityId: 1, accountId: 11, guardianName: '测试守望者', validityValid: true }, account: { id: 11, name: '测试账号', role: 'watcher' } } });
    if (path === '/api/downloads') return apiStatus === 200 ? route.fulfill({ json: body }) : route.fulfill({ status: apiStatus, json: { error: `错误 ${apiStatus}` } });
    if (path.startsWith('/api/downloads/')) return route.fulfill({ status: 200, headers: { 'Content-Type': fileType }, body: fileBody });
    try {
      const target = path.startsWith('/shared/browser/') ? resolve('.' + path) : resolve('public', '.' + path); let source = await readFile(target);
      if (path === '/player/player.js') source = Buffer.from(source.toString().replace(/safe\(resumeLogin\);\s*$/, "user={identityId:1,accountId:11,guardianName:'测试守望者',validityValid:true};account={id:11,name:'测试账号',role:'watcher'};localStorage.setItem('WQT_AUTH_TOKEN','synthetic');window.fixture={downloads};safe(downloads);"));
      await route.fulfill({ body: source, contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' })[extname(target)] || 'application/octet-stream' });
    } catch { await route.fulfill({ status: 404 }); }
  });
  await page.goto(`http://localhost/player/index.html?theme=${theme}`); return { page, setStatus: value => { apiStatus = value; } };
}

test('fixed catalog supports four themes/sizes, tabs, keyboard, scrolling, geometry, and Chinese download', async t => {
  await mkdir(resolve('tmp/download-catalog'), { recursive: true });
  for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1163, 'dark'], [1163, 'light']]) {
    const { page } = await harness(t, { width, theme }); await page.waitForSelector('[data-material]');
    const frame = await page.locator('.download-frame').boundingBox(), footer = await page.locator('.site-footer').boundingBox();
    assert.equal(await page.locator('.download-category-nav [data-category]').count(), 7);
    assert.equal(await page.locator('#download-items [data-material]').count(), 3);
    assert.equal(await page.locator('#download-count').textContent(), '34 份资料');
    assert.equal(await page.locator('#download-category-count').textContent(), '3 份资料');
    await page.evaluate(() => { window.catalogNodes = [document.querySelector('.download-frame'), document.querySelector('.download-category-nav'), document.querySelector('#download-category-title')]; });
    for (const [index,id] of ids.entries()) {
      await page.locator(`[data-category="${id}"]`).click();
      assert.equal(await page.locator('[data-material]').count(), counts[index]);
      const box = await page.locator('.download-frame').boundingBox();
      assert.ok(Math.abs(box.height-frame.height)<1 && Math.abs(box.y-frame.y)<1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    assert.ok(await page.evaluate(() => catalogNodes.every((node,index) => node === document.querySelector(['.download-frame','.download-category-nav','#download-category-title'][index]))));
    await page.screenshot({ path: resolve('tmp/download-catalog', `fixed-${width}-${theme}.png`), fullPage: true });
    const nav = page.locator('[data-category]'); await nav.nth(6).click(); assert.equal(await page.locator('h3').filter({ hasText: '历史 <img' }).count(), 1);assert.equal(await page.locator('#download-items img').count(),0); await nav.nth(2).click();
    assert.equal(await page.locator('#download-items [data-material]').count(), 14);
    assert.equal(await page.locator('#download-category-count').textContent(), '14 份资料');
    assert.ok(await page.locator('#download-items').evaluate(el => el.scrollHeight > el.clientHeight));
    await page.locator('#download-items').evaluate(el => { el.scrollTop = 100; });
    await nav.nth(0).click();await nav.nth(2).click();assert.equal(await page.locator('#download-items').evaluate(el=>el.scrollTop),100);
    const after = await page.locator('.download-frame').boundingBox(), footerAfter = await page.locator('.site-footer').boundingBox();
    assert.ok(Math.abs(after.height - frame.height) < 1); assert.ok(Math.abs(footerAfter.y - footer.y) < 1);
    await nav.nth(2).focus(); await page.keyboard.press('ArrowRight'); assert.equal(await nav.nth(3).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('ArrowLeft');assert.equal(await nav.nth(2).getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowDown');assert.equal(await nav.nth(3).getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowUp');assert.equal(await nav.nth(2).getAttribute('aria-selected'),'true');
    await page.keyboard.press('Home'); assert.equal(await nav.nth(0).getAttribute('aria-selected'), 'true'); await page.keyboard.press('End'); assert.equal(await nav.nth(6).getAttribute('aria-selected'), 'true');
    const download = page.waitForEvent('download'); await nav.nth(0).click(); await page.locator('[data-release="training-1"]').click(); const file = await download; assert.equal(file.suggestedFilename(), '资料-training-1.pdf');
    let content='';for await(const chunk of await file.createReadStream())content+=chunk;assert.equal(content,'download-content');
  }
});

test('401/403/503 errors retry in fixed frame and empty categories remain six tabs', async t => {
  for (const status of [401, 403, 503]) { const { page, setStatus } = await harness(t, { status }); await page.waitForSelector('#retry-downloads'); const before = await page.locator('.download-frame').boundingBox(); assert.equal(await page.locator('[data-material]').count(), 0); setStatus(200); await page.locator('#retry-downloads').click(); await page.waitForSelector('[data-category]'); const after = await page.locator('.download-frame').boundingBox(); assert.ok(Math.abs(after.height - before.height) < 1); }
  const { page } = await harness(t, { body: { releases: [], categories: payload.categories } }); await page.waitForSelector('[data-category]'); assert.equal(await page.locator('[data-category]').count(), 6); assert.match(await page.locator('#download-items').textContent(), /暂无资料/);
});


test('list preview opens actual image, retains selected tab and scroll, and omits unsupported formats', async t => {
  const rows = releases.map(row => ({ ...row, filename: row.id === 'brand-14' ? '购买清单.xlsx' : '图片.png' }));
  const { page } = await harness(t, { body: { ...payload, releases: rows }, width: 1163, fileBody: await readFile(resolve('tests/fixtures/download-preview/sample.png')), fileType: 'image/png' });
  await page.locator('[data-category="brand"]').click();
  assert.equal(await page.locator('[data-preview]').count(), 13);
  assert.equal(await page.locator('[data-material="brand-14"] [data-release]').count(), 1);
  await page.locator('#download-items').evaluate(el => { el.scrollTop = 100; });
  const trigger = page.locator('[data-preview="brand-3"]');
  await trigger.click();
  const scroll = await page.locator('#download-items').evaluate(el => el.scrollTop);
  const before = await page.locator('.download-frame').boundingBox();
  await page.waitForFunction(() => document.querySelector('.download-preview-body img')?.naturalWidth > 0);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-category="brand"]').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#download-items').evaluate(el => el.scrollTop), scroll);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.preview), 'brand-3');
  const after = await page.locator('.download-frame').boundingBox();
  assert.ok(Math.abs(after.height - before.height) < 1);
});
