// Opt-in real-file rehearsal. Loopback only; owned PG and local OSS substitute.
// Never loads .env, starts the business runtime, or connects to cloud storage.
import express from 'express';
import pg from 'pg';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, copyFile, readFile, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { makePgApi } from '../../src/sql-pg.js';
import { migrateDownloads } from '../../src/db/migrations/downloads.js';
import { registerDownloadRoutes } from '../../src/platform/downloads/routes.js';
import { createDownloadUpload } from '../../src/platform/downloads/upload.js';
import { verifyCatalog, publishCatalog } from '../../scripts/publish-download-catalog.mjs';
import { createOwnedDatabase, dropOwnedDatabase } from '../helpers/runtime-test-env.mjs';

const manifest=process.argv[2];
if(!manifest)throw new Error('Pass the local catalog manifest; requires an explicitly isolated WQT_TEST_PG_ADMIN_URL');
const catalog=await verifyCatalog(manifest);
const owned=await createOwnedDatabase(), local=await mkdtemp(path.join(tmpdir(),'wqt-catalog-uat-'));
const pool=new pg.Pool({connectionString:owned.connectionString});
let server;
try {
  const store=makePgApi(pool);await migrateDownloads(store.run);
  const get=store.get;store.get=(sql,args)=>sql.includes('FROM users')?Promise.resolve({id:1,enterprise_id:1}):get(sql,args);
  store.transaction=async work=>{
    const client=await pool.connect();
    try{await client.query('BEGIN');const result=await work(makePgApi(client,{retryReads:false}));await client.query('COMMIT');return result}
    catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
  };
  const adminToken=randomUUID(),playerToken=randomUUID(),app=express();
  const authenticate=(req,res,next)=>{
    const token=req.headers.authorization?.replace(/^Bearer /,'');
    if(![adminToken,playerToken].includes(token))return res.status(401).json({error:'本地验收身份无效'});
    req.user={uid:1,role:token===adminToken?'boss':'watcher'};
    req.accountValidity={valid:true,until:Date.now()+60000};next();
  };
  const objectPath=key=>{assert.match(key,/^download-center\/[a-f0-9-]+$/);return path.join(local,path.basename(key))};
  registerDownloadRoutes(app,{store,authenticate,boss:(req,res,next)=>req.user.role==='boss'?next():res.status(403).json({error:'禁止发布'}),upload:createDownloadUpload(),ossClient:{
    put:async(key,file,options)=>{assert.equal(options.headers['x-oss-object-acl'],'private');assert.equal(typeof file,'string');await copyFile(file,objectPath(key))},
    delete:async key=>rm(objectPath(key),{force:true}),
    getStream:async key=>({stream:createReadStream(objectPath(key))}),
  }});
  app.get('/player/player.js',async(_req,res)=>{
    const source=await readFile('public/player/player.js','utf8');
    const fixture=`user={identityId:1,accountId:1,guardianName:'本地资料验收',validityValid:true};account={id:1,name:'本地资料验收',role:'watcher'};localStorage.setItem('WQT_AUTH_TOKEN',${JSON.stringify(playerToken)});safe(downloads);`;
    res.type('js').send(source.replace(/safe\(resumeLogin\);\s*$/,fixture));
  });
  app.use('/shared/browser',express.static('shared/browser'));
  app.use(express.static('public'));
  server=app.listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`;
  const first=await publishCatalog(catalog,{base,token:adminToken,onProgress:()=>{}});
  assert.equal(first.length,33);assert.ok(first.every(r=>!r.duplicate));
  console.log('REAL_FILE_IMPORT_PASS: 33');
  const second=await publishCatalog(catalog,{base,token:adminToken,onProgress:()=>{}});
  assert.ok(second.every(r=>r.duplicate));
  assert.deepEqual(second.map(r=>r.id),first.map(r=>r.id));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM download_releases')).rows[0].n,33);
  assert.equal((await readdir(local)).length,33);
  console.log('IDEMPOTENT_REIMPORT_PASS: 33');
  const response=await fetch(base+'/api/downloads',{headers:{Authorization:'Bearer '+playerToken}});
  assert.equal(response.status,200);const {releases}=await response.json();
  for(const item of catalog.items) {
    const release=releases.find(r=>r.material_key===item.materialKey);assert.ok(release);assert.equal(release.category,item.category);
    const download=await fetch(base+'/api/downloads/'+release.id+'/file',{headers:{Authorization:'Bearer '+playerToken}});
    assert.equal(download.status,200);assert.match(download.headers.get('content-disposition'),/attachment/);
    let bytes=0;const hash=createHash('sha256');for await(const chunk of download.body){hash.update(chunk);bytes+=chunk.length}
    assert.equal(bytes,item.size);assert.equal(hash.digest('hex'),item.sha256);
  }
  for(let i=0;i<100;i++){if((await pool.query("SELECT count(*)::int AS n FROM download_events WHERE event='server_sent'")).rows[0].n===33)break;await new Promise(r=>setTimeout(r,20))}
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM download_events WHERE event='published'")).rows[0].n,33);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM download_events WHERE event='server_sent'")).rows[0].n,33);
  console.log('REAL_FILE_DOWNLOAD_SHA256_PASS: 33');
  console.log('LOCAL_PREVIEW '+base+'/player/');
  if(process.argv.includes('--serve'))await new Promise(resolve=>{process.once('SIGINT',resolve);process.once('SIGTERM',resolve)});
} finally {
  if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()});
  await pool.end();await dropOwnedDatabase(owned);await rm(local,{recursive:true,force:true});
}
