import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {chromium} from 'playwright';

const fixture=`
user={identityId:1,accountId:11,guardianName:'测试守望者',validityValid:true};
account={id:11,name:'测试账号',role:'watcher'};
localStorage.setItem('WQT_AUTH_TOKEN','synthetic');
window.fixture={me,sessionSummary,sessionDocument,sessionFeedback,createdActivities};
me('feedback');`;
async function harness(t,width=1163,theme='dark') {
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width,height:850}}), errors=[];
 page.on('pageerror',error=>errors.push(error.message));t.after(()=>assert.deepEqual(errors,[]));
 const responses={
  '/api/me':{user:{identityId:1,accountId:11,guardianName:'测试守望者',validityValid:true}},
  '/api/me/sessions':{sessions:[{id:9,activity_name:'乌镇 · 2026-11-02',started_at:1793600000000,ended_at:1793600001000}]},
  '/api/me/activities/created':{activities:[{name:'乌镇 · 2026-11-02',activity_code:'TEST9',status:'active'},{name:'学校主题活动 · 2026-10-28',activity_code:'TEST8',status:'pending'}]},
  '/api/me/files':{files:[{sessionId:9,type:'report_html',name:'report-1793162433172.html',url:'/api/session-files/report'}]},
  '/api/me/feedback':{surveys:[]},
  '/api/player/feedback':{pending:[{id:9,location:'乌镇',questionnaire:{questions:[{id:'q',label:'现场观察',type:'text'}]}}]},
  '/api/player/session/9':{session:{id:9,started_at:1793600000000,game_settings_json:'{}'},state:{values:[3,3,3,3,3]},events:[]},
 };
 const hooks=new Map(), calls=[];
 await page.route('**/*',async route=>{
  const url=new URL(route.request().url()),path=url.pathname;
  if(url.origin!=='http://localhost')return route.abort();
  if(path.startsWith('/api/')){
   calls.push(path);
   if(hooks.has(path))return hooks.get(path)(route);
   return route.fulfill({json:responses[path]||{}});
  }
  try{
   const target=path.startsWith('/shared/browser/')?resolve('.'+path):resolve('public','.'+path);
   let body=await readFile(target);
   if(path==='/player/player.js')body=body.toString().replace(/safe\(resumeLogin\);\s*$/,fixture);
   await route.fulfill({body,contentType:({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png'})[extname(target)]||'application/octet-stream'});
  }catch{await route.fulfill({status:404})}
 });
 await page.goto('http://localhost/player/index.html?theme='+theme);
 await page.waitForSelector('#account-content[data-ready=true]');
 return {page,hooks,calls,responses};
}

test('review entries show loading before any response, retry errors, and discard closed responses',async t=>{
 const {page,hooks,responses}=await harness(t);
 for(const [action,path] of [['summary','/api/player/session/9'],['document','/api/me/files'],['feedback','/api/me/feedback']]){
  let release,arrived;
  const gate=new Promise(r=>release=r),started=new Promise(r=>arrived=r);
  hooks.set(path,async route=>{arrived();await gate;await route.fulfill({json:responses[path]}).catch(()=>{})});
  await page.locator(`[data-session-${action}="9"]`).click();await started;
  assert.equal(await page.locator('dialog[open][aria-busy=true] .content-loading').count(),1);
  const cancelled=page.waitForEvent('requestfailed',request=>new URL(request.url()).pathname===path);
  if(action==='document')await page.keyboard.press('Escape');
  else await page.locator('#dialog-close').click();
  await cancelled;release();
  hooks.delete(path);
  // A new panel must remain intact when the old response completes.
  await page.evaluate(()=>fixture.me('study'));
  await page.waitForSelector('#learning-coming-soon');
  await page.evaluate(()=>new Promise(requestAnimationFrame));
  assert.equal(await page.locator('dialog[open]').count(),0);
  await page.evaluate(()=>fixture.me('feedback'));await page.waitForSelector('#account-content[data-ready=true]');
 }
 hooks.set('/api/me/files',route=>route.fulfill({status:503,json:{error:'暂时不可用'}}));
 await page.locator('[data-session-document="9"]').click();await page.waitForSelector('#retry-dialog');
 assert.equal(await page.locator('dialog[aria-busy=true]').count(),0);
 hooks.delete('/api/me/files');await page.locator('#retry-dialog').click();
 await page.waitForSelector('[data-report-download]');
 assert.equal(await page.locator('dialog[open]').count(),1);
});

for(const width of [1163,390])for(const theme of ['dark','light'])test(`walkthrough layout and notices ${width} ${theme}`,async t=>{
 const {page,calls}=await harness(t,width,theme);
 const capture=async name=>{
  if(!process.env.WQT_LAYOUT_SCREENSHOT_DIR)return;
  await mkdir(process.env.WQT_LAYOUT_SCREENSHOT_DIR,{recursive:true});
  await page.screenshot({path:resolve(process.env.WQT_LAYOUT_SCREENSHOT_DIR,`walkthrough-${name}-${width}-${theme}.png`),fullPage:true});
 };
 const checkRow=async()=>{
  const row=page.locator('.detail-row').first(),title=row.locator('h3'),button=row.locator('.button');
  const a=await title.boundingBox(),b=await button.boundingBox();
  assert.ok(a.width>150,'title has a readable track instead of the 44px icon slot');
  assert.ok(b.x>=a.x+a.width-1||b.y>=a.y+a.height,'text and action do not overlap');
  assert.ok(await row.evaluate(e=>e.scrollWidth<=e.clientWidth),'record does not overflow');
 };
 await page.locator('[data-session-document="9"]').click();await page.waitForSelector('[data-report-download]');
 await checkRow();await capture('document');await page.locator('#dialog-close').click();
 await page.evaluate(()=>fixture.me('activities'));await page.waitForSelector('#account-content[data-ready=true]');
 const heading=await page.locator('.account-section-head').boundingBox(),list=await page.locator('.created-activity-list').boundingBox();
 assert.ok(list.y>=heading.y+heading.height+24,'toolbar is separated from list');
 await capture('activities');await page.locator('#created-activities').click();await page.waitForSelector('[data-activity-detail]');
 await checkRow();await capture('created');await page.locator('#dialog-close').click();
 await page.evaluate(()=>fixture.me('study'));await page.waitForSelector('#learning-coming-soon');
 assert.equal(await page.locator('#study-materials,.legacy-study,a[href*="learning.ai5000days.com"]').count(),0);
 const before=calls.length;await page.locator('#learning-coming-soon').click();
 assert.match(await page.locator('#learning-notice').innerText(),/尽快上线/);assert.equal(calls.length,before);
 await capture('study');
 for(const details of await page.locator('.footer-links details').all()){
  await details.locator('summary').click();assert.match(await details.locator('p').innerText(),/尽快更新/);
 }
 assert.doesNotMatch(await page.locator('.footer-info').innerText(),/原型|待公司提供|合规审核/);
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no horizontal viewport overflow');
 await capture('footer');
});

for(const width of [1163,390])for(const theme of ['dark','light'])test(`stable page and dialog transitions ${width} ${theme}`,async t=>{
 const {page,hooks,responses}=await harness(t,width,theme);
 const geometry=()=>page.evaluate(()=>{
  const box=s=>{const r=document.querySelector(s).getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
  return {frame:box('#account-content'),title:box('#account-title').slice(0,2),footer:box('.site-footer'),background:getComputedStyle(document.querySelector('.stage'),'::before').height};
 });
 const equalGeometry=(a,b)=>{
  for(const key of ['frame','title','footer'])a[key].forEach((n,i)=>assert.ok(Math.abs(n-b[key][i])<1,`${key}[${i}] moved from ${n} to ${b[key][i]}`));
  assert.equal(a.background,b.background);
 };
 const hold=path=>{
  let release;const gate=new Promise(r=>release=r);
  hooks.set(path,async route=>{await gate;await route.fulfill({json:responses[path]}).catch(()=>{})});
  return ()=>{hooks.delete(path);release()};
 };
 await page.evaluate(()=>window.savedLayout={nav:document.querySelector('.account-tabs'),frame:document.querySelector('#account-content'),title:document.querySelector('#account-title')});
 const original=await geometry();
 for(const [tab,path] of [['profile','/api/me'],['activities','/api/me/activities/created'],['feedback','/api/me/sessions']]){
  const release=hold(path);await page.locator(`[data-tab=${tab}]`).click();
  await page.waitForSelector('#account-body[aria-busy=true]');equalGeometry(original,await geometry());
  release();await page.waitForSelector('#account-content[data-ready=true]');equalGeometry(original,await geometry());
  assert.ok(await page.evaluate(()=>savedLayout.nav===document.querySelector('.account-tabs')&&savedLayout.frame===document.querySelector('#account-content')&&savedLayout.title===document.querySelector('#account-title')));
 }
 await page.locator('[data-tab=study]').click();equalGeometry(original,await geometry());
 hooks.set('/api/me/sessions',route=>route.fulfill({status:503,json:{error:'暂时不可用'}}));
 await page.locator('[data-tab=feedback]').click();await page.waitForSelector('#retry-content');equalGeometry(original,await geometry());
 assert.ok(await page.locator('#account-body .content-error').count(),'error state belongs to the scrolling content');
 hooks.delete('/api/me/sessions');await page.locator('#retry-content').click();await page.waitForSelector('[data-session-summary]');equalGeometry(original,await geometry());
 await page.locator('[data-tab=feedback]').click();await page.waitForSelector('#account-content[data-ready=true]');
 const dialogGeometry=()=>page.evaluate(()=>{
  const rect=e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
  return {frame:rect(document.querySelector('dialog[open]')),title:rect(document.querySelector('dialog[open] h2')),close:rect(document.querySelector('#dialog-close'))};
 });
 const assertDialog=async before=>{
  const after=await dialogGeometry();for(const key of ['frame','title','close'])before[key].forEach((n,i)=>assert.ok(Math.abs(n-after[key][i])<1,`${key} moves during dialog transition`));
  assert.ok(await page.evaluate(()=>savedDialog.panel===document.querySelector('dialog[open]')&&savedDialog.close===document.querySelector('#dialog-close')&&savedDialog.title===document.querySelector('dialog[open] h2')));
 };
 responses['/api/player/feedback'].pending[0].questionnaire.questions=Array.from({length:20},(_,i)=>({id:'q'+i,label:'现场观察 '+i,type:'text'}));
 for(const [action,path] of [['summary','/api/player/session/9'],['document','/api/me/files'],['feedback','/api/me/feedback']]){
  const release=hold(path);await page.locator(`[data-session-${action}]`).click();await page.waitForSelector('dialog[aria-busy=true]');
  await page.evaluate(()=>window.savedDialog={panel:document.querySelector('dialog[open]'),close:document.querySelector('#dialog-close'),title:document.querySelector('dialog[open] h2')});
  const before=await dialogGeometry();
  if(width>700)assert.equal(before.frame[2],action==='summary'?1040:720,'modal uses its declared width from the first frame');
  release();await page.waitForSelector('dialog[open]:not([aria-busy=true])');await assertDialog(before);
  if(action==='feedback'){
   const scrolled=await page.locator('.dialog-body').evaluate(e=>{e.scrollTop=e.scrollHeight;return e.scrollTop});assert.ok(scrolled>0);
   await assertDialog(before);assert.ok(await page.locator('#session-feedback-form button').isVisible());
  }
  await page.locator('#dialog-close').click();
 }
 hooks.set('/api/me/files',route=>route.fulfill({status:503,json:{error:'暂时不可用'}}));
 await page.locator('[data-session-document]').click();await page.waitForSelector('#retry-dialog');
 await page.evaluate(()=>window.savedDialog={panel:document.querySelector('dialog[open]'),close:document.querySelector('#dialog-close'),title:document.querySelector('dialog[open] h2')});
 const before=await dialogGeometry(),release=hold('/api/me/files');await page.locator('#retry-dialog').click();await page.waitForSelector('dialog[aria-busy=true]');await assertDialog(before);
 release();await page.waitForSelector('[data-report-download]');await assertDialog(before);await page.locator('#dialog-close').click();
 // Late tab responses cannot replace a newer tab or its identity data.
 const releaseProfile=hold('/api/me');await page.locator('[data-tab=profile]').click();await page.locator('[data-tab=study]').click();
 const lateResponse=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/me');releaseProfile();await lateResponse;
 await page.evaluate(()=>new Promise(requestAnimationFrame));
 await page.waitForSelector('#learning-coming-soon');assert.equal(await page.locator('#account-title').innerText(),'守望学习');
 equalGeometry(original,await geometry());
 // Long content scrolls inside the stable frame, and same-tab refresh restores its position.
 await page.evaluate(()=>fixture.me('profile'));await page.waitForSelector('#account-content[data-ready=true]');
 const scroll=await page.locator('#account-body').evaluate(e=>{e.scrollTop=e.scrollHeight;return e.scrollTop});assert.ok(scroll>0);
 await page.evaluate(()=>fixture.me('profile'));assert.equal(await page.locator('#account-body').evaluate(e=>e.scrollTop),scroll);equalGeometry(original,await geometry());
});
