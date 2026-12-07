import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import express from 'express';
import { chromium } from 'playwright';

test('tutorial login visibility, responsive layout, real playback, cleanup and retry', async t => {
  const hasMedia = await access('public/player/media/guardian-tutorial-v4-1080p.mp4').then(()=>true,()=>false);
  if (process.env.WQT_REQUIRE_TUTORIAL_MEDIA === '1') assert.ok(hasMedia, 'release must include prepared tutorial media');
  if (!hasMedia) t.diagnostic('Source-only checkout: layout/error/cleanup checks run; actual media playback and recovery require prepare-tutorial-media and WQT_REQUIRE_TUTORIAL_MEDIA=1.');
  const app = express();
  const source = await readFile('public/player/player.js', 'utf8');
  app.get('/player/player.js', (_req, res) => res.type('js').send(source.replace(/safe\(resumeLogin\);\s*$/, `
    window.tutorialFixture = authenticated => {
      user = authenticated ? {identityId:1,guardianName:'测试守望者'} : null;
      account = authenticated ? {id:1,name:'测试账号'} : null;
      show('test', '<section class="flow-surface"><h1>原来的页面</h1><input id="preserved-input" value="未提交内容"></section>');
    };
    tutorialFixture(false);
  `)));
  app.use('/shared/browser', express.static(resolve('shared/browser')));
  app.use(express.static(resolve('public')));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (hasMedia) {
  const range = await fetch(origin + '/player/media/guardian-tutorial-v4-1080p.mp4', {headers:{Range:'bytes=0-1023'}});
  assert.equal(range.status, 206, 'release must include the video; run prepare-tutorial-media first');
  assert.equal(range.headers.get('content-type'), 'video/mp4');
  assert.equal((await range.arrayBuffer()).byteLength, 1024);
  }
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [320,390,768,1024,1163,1440]) for (const theme of ['dark','light']) {
    const page = await browser.newPage({viewport:{width,height:900}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin + '/player/?theme=' + theme);
    const guide = page.locator('#tutorial-guide');
    await page.waitForFunction(() => !!window.tutorialFixture);
    assert.equal(await guide.isVisible(), false);
    await page.evaluate(() => tutorialFixture(true));
    const a = await page.locator('#theme-toggle').boundingBox(), b = await guide.boundingBox();
    assert.ok(b.x >= a.x + a.width && Math.abs(a.y-b.y)<3, `guide right of theme at ${width} ${theme}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no page overflow at ${width}`);
    const items = await page.locator('header > *').evaluateAll(nodes => nodes.filter(e=>!e.hidden).map(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom};}));
    for (let i=0;i<items.length;i++) for(let j=i+1;j<items.length;j++) {
      const x=items[i],y=items[j];
      assert.ok(x.right<=y.x+1 || y.right<=x.x+1 || x.bottom<=y.y+1 || y.bottom<=x.y+1, `header overlap ${width} ${theme}`);
    }
    await guide.click();
    const video = page.locator('.tutorial-dialog video');
    if (hasMedia) {
    await page.waitForFunction(() => document.querySelector('.tutorial-dialog video')?.readyState>=1);
    assert.equal(await video.evaluate(v=>v.videoWidth),1920);
    await video.evaluate(v=>v.play());
    await page.waitForFunction(() => document.querySelector('.tutorial-dialog video').currentTime>.2);
    await video.evaluate(v=>{v.currentTime=200;});
    await page.waitForFunction(() => {const v=document.querySelector('.tutorial-dialog video');return v.currentTime>=200&&!v.seeking;});
    }
    if (theme === 'light') assert.equal(await page.locator('.tutorial-dialog').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(246, 251, 255)');
    assert.ok(await page.locator('.tutorial-dialog').evaluate(e=>e.scrollWidth<=e.clientWidth));
    if (process.env.WQT_LAYOUT_SCREENSHOT_DIR) {
      await mkdir(process.env.WQT_LAYOUT_SCREENSHOT_DIR,{recursive:true});
      await page.screenshot({path:resolve(process.env.WQT_LAYOUT_SCREENSHOT_DIR,`tutorial-${width}-${theme}.png`)});
    }
    await page.evaluate(()=>window.previousVideo=document.querySelector('.tutorial-dialog video'));
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.tutorial-dialog').count(),0);
    assert.ok(await page.evaluate(()=>previousVideo.paused&&!previousVideo.hasAttribute('src')));
    assert.equal(await page.locator(':focus').getAttribute('id'),'tutorial-guide');
    assert.equal(await page.locator('#preserved-input').inputValue(),'未提交内容');
    await guide.click();
    await page.getByRole('button',{name:'关闭操作指南'}).click();
    await guide.click();
    await page.evaluate(()=>tutorialFixture(false));
    assert.equal(await guide.isVisible(),false);
    assert.equal(await page.locator('.tutorial-dialog').count(),0);
    await page.evaluate(()=>tutorialFixture(true));
    await page.route('**/media/*.mp4',route=>route.fulfill({status:503}));
    await guide.click();
    await page.waitForSelector('.tutorial-error:not([hidden])');
    await page.unroute('**/media/*.mp4');
    await page.getByRole('button',{name:'重新加载'}).click();
    if (hasMedia) {
    await page.waitForFunction(()=>document.querySelector('.tutorial-dialog video').readyState>=1);
    assert.equal(await page.locator('.tutorial-error').isVisible(),false);
    } else await page.waitForSelector('.tutorial-error:not([hidden])');
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
