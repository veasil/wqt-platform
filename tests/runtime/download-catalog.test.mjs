import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import multer from 'multer';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { registerDownloadRoutes } from '../../src/platform/downloads/routes.js';
import { migrateDownloads } from '../../src/db/migrations/downloads.js';
import { makePgApi } from '../../src/sql-pg.js';
import { createOwnedDatabase, dropOwnedDatabase, getTestPgAdminUrl } from '../helpers/runtime-test-env.mjs';
import pg from 'pg';

async function fixture(t, { realPg = false } = {}) {
  let rows = [], events = [], auditFailure = false, loseCommitResponse = false, unlock = Promise.resolve();
  const objects = new Map();
  const sort = (a,b) => b.created_at-a.created_at || b.id.localeCompare(a.id);
  const latest = () => [...new Set(rows.map(r=>r.material_key))].map(key=>rows.filter(r=>r.material_key===key).sort(sort)[0]);
  const get = async (sql,args=[]) => {
    if(sql.includes('pg_advisory'))return {};
    if(sql.includes('SELECT id FROM download_releases WHERE id=?'))return rows.find(r=>r.id===args[0]);
    if(sql.includes('r.id=?'))return latest().find(r=>r.id===args[0]);
    if(sql.includes('version=?'))return rows.find(r=>r.material_key===args[0] && r.version===args[1]);
    if(sql.includes('material_key=?'))return rows.filter(r=>r.material_key===args[0]).sort(sort)[0];
    if(sql.includes('FROM users'))return {id:1,enterprise_id:4};
    throw new Error('Unexpected SQL '+sql);
  };
  const run = async (sql,args=[]) => {
    if(sql.includes('download_events')) {
      if(auditFailure)throw new Error('audit unavailable');
      events.push(args); return;
    }
    if(sql.includes('INSERT INTO download_releases')) {
      const keys=['id','title','version','filename','object_key','size','sha256','created_at','material_key','category'];
      rows.push(Object.fromEntries(keys.map((key,i)=>[key,args[i]]))); return;
    }
    throw new Error('Unexpected SQL '+sql);
  };
  let store={get,run,all:async sql=>sql.includes('download_events')?events:sql.includes('DISTINCT ON')?latest():rows};
  store.transaction=async work=>{
    const previous=unlock;let release;unlock=new Promise(r=>release=r);await previous;
    const savedRows=[...rows],savedEvents=[...events];
    try {
      const result=await work(store);
      if(loseCommitResponse){loseCommitResponse=false;throw Object.assign(new Error('Connection lost after commit'),{committed:true})}
      return result;
    } catch(error){if(!error.committed){rows=savedRows;events=savedEvents}throw error} finally {release()}
  };
  if(realPg) {
    const owned=await createOwnedDatabase();
    const pool=new pg.Pool({connectionString:owned.connectionString});
    t.after(async()=>{await pool.end();await dropOwnedDatabase(owned)});
    store=makePgApi(pool);
    // Seed the pre-catalog schema and repeated historical version labels.
    await pool.query(`CREATE TABLE download_releases(id TEXT PRIMARY KEY,title TEXT NOT NULL,version TEXT NOT NULL,filename TEXT NOT NULL,object_key TEXT NOT NULL UNIQUE,size BIGINT NOT NULL,sha256 TEXT NOT NULL,created_at BIGINT NOT NULL);
      INSERT INTO download_releases VALUES('legacy1','旧资料','v1','旧.zip','old/1',3,'hash',1),('legacy2','旧资料','v1','旧.zip','old/2',3,'hash',2);`);
    await migrateDownloads(store.run);await migrateDownloads(store.run);
    assert.equal((await pool.query('SELECT COUNT(*) FROM download_releases WHERE material_key=\'legacy\' AND category=\'legacy\'')).rows[0].count,2);
    const originalGet=store.get;
    store.get=(sql,args)=>sql.includes('FROM users')?Promise.resolve({id:1,enterprise_id:4}):originalGet(sql,args);
    store.transaction=async work=>{
      const client=await pool.connect();
      try{await client.query('BEGIN');const result=await work(makePgApi(client,{retryReads:false}));await client.query('COMMIT');return result}
      catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    };
  }
  const app=express();
  const authenticate=(req,res,next)=>{
    if(!req.headers.authorization)return res.status(401).json({error:'未登录'});
    req.user={uid:1,role:req.headers.authorization};
    req.accountValidity={valid:req.user.role!=='expired',until:Date.now()+60000};next();
  };
  registerDownloadRoutes(app,{store,authenticate,boss:(req,res,next)=>req.user.role==='boss'?next():res.status(403).json({error:'禁止发布'}),upload:multer({storage:multer.memoryStorage(),limits:{fileSize:50*1024*1024}}),ossClient:{
    put:async(key,buffer,options)=>{assert.equal(options.headers['x-oss-object-acl'],'private');objects.set(key,buffer)},
    delete:async key=>objects.delete(key),
    getStream:async key=>({stream:Readable.from([objects.get(key)||Buffer.from('old')])}),
  }});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}));
  const request=(path,role='boss',init={})=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{...init,headers:{...(role?{Authorization:role}:{})}});
  const publish=(key,category='training',version='1',content='abc',extra={})=>{
    const form=new FormData();
    for(const [k,v] of Object.entries({material_key:key,category,version,title:'资料 '+key,...extra}))form.append(k,v);
    form.append('file',new Blob([content]),'资料.pdf');return request('/api/admin/downloads','boss',{method:'POST',body:form});
  };
  return {request,publish,objects,failAudit:()=>{auditFailure=true},loseCommitResponse:()=>{loseCommitResponse=true}};
}

for(const realPg of [false,true])test(`catalog independent versions, retries, conflicts and migration (${realPg?'PostgreSQL':'HTTP fixture'})`,{skip:realPg&&!getTestPgAdminUrl()},async t=>{
  const f=await fixture(t,{realPg});
  const a=await f.publish('manual'),b=await f.publish('timer','live');
  assert.equal(a.status,201);assert.equal(b.status,201);
  const oldId=(await a.json()).id,bId=(await b.json()).id;
  const a2=await f.publish('manual','training','2','updated');assert.equal(a2.status,201);const newId=(await a2.json()).id;
  const catalog=await (await f.request('/api/downloads','paid')).json();
  assert.equal(catalog.categories.length,6);
  assert.equal(catalog.releases.filter(r=>r.material_key!=='legacy').length,2);
  assert.equal(catalog.releases.find(r=>r.material_key==='manual').id,newId);
  assert.ok(catalog.releases.every(r=>!('object_key'in r)));
  if(realPg){assert.equal(catalog.releases.find(r=>r.material_key==='legacy').id,'legacy2');assert.equal((await f.request('/api/downloads/legacy1/file','paid')).status,404)}
  assert.equal((await f.request(`/api/downloads/${oldId}/file`,'paid')).status,404);
  assert.equal(await (await f.request(`/api/downloads/${bId}/file`,'paid')).text(),'abc');
  assert.equal(await (await f.request(`/api/downloads/${newId}/file`,'paid')).text(),'updated');
  const duplicates=await Promise.all([f.publish('manual','training','2','updated'),f.publish('manual','training','2','updated')]);
  for(const duplicate of duplicates){assert.equal(duplicate.status,200);assert.equal((await duplicate.json()).id,newId)}
  assert.equal(f.objects.size,3);
  const concurrent=await Promise.all([f.publish('poster','brand'),f.publish('poster','brand')]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,201]);assert.equal(f.objects.size,4);
  const conflict=await f.publish('manual','training','2','different');assert.equal(conflict.status,409);assert.equal(f.objects.size,4);
  assert.equal((await f.publish('manual','brand','2','updated')).status,409);
  assert.equal((await f.publish('bad/key')).status,400);
  assert.equal((await f.publish('test','unknown')).status,400);
  assert.equal((await f.publish('legacy','brand')).status,400);
  assert.equal(f.objects.size,4);
  for(const role of [null,'expired'])for(const path of ['/api/downloads',`/api/downloads/${newId}/file`])assert.equal((await f.request(path,role)).status,role?403:401);
  const admin=await (await f.request('/api/admin/downloads')).json();
  assert.equal(admin.materials.filter(r=>r.material_key!=='legacy').length,3);
  assert.equal(admin.releases.filter(r=>r.material_key==='manual').length,2);
});

test('catalog publication rolls metadata back and removes new private object on audit failure',async t=>{
  const f=await fixture(t);f.failAudit();
  assert.equal((await f.publish('manual')).status,500);
  assert.equal(f.objects.size,0);
  assert.deepEqual((await (await f.request('/api/downloads','paid')).json()).releases,[]);
});

test('lost commit response preserves the referenced file and a retry returns the committed release',async t=>{
  const f=await fixture(t);f.loseCommitResponse();
  assert.equal((await f.publish('manual')).status,500);
  assert.equal(f.objects.size,1);
  const retry=await f.publish('manual');assert.equal(retry.status,200);
  const {id,duplicate}=await retry.json();assert.equal(duplicate,true);
  assert.equal(await (await f.request(`/api/downloads/${id}/file`,'paid')).text(),'abc');
  assert.equal(f.objects.size,1);
});
