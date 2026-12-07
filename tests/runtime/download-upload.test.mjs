import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDownloadUpload } from '../../src/platform/downloads/upload.js';

test('disk upload bounds capacity, removes success/rejection/aborted files, and frees the slot', async t => {
  const directory=await mkdtemp(path.join(tmpdir(),'wqt-upload-test-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const app=express(), upload=createDownloadUpload({limit:64*1024,directory});
  let holding,entered,releaseHold;
  const start=new Promise(resolve=>entered=resolve);
  app.post('/',upload.single('file'),async(req,res)=>{
    try {
      assert.equal(req.file.buffer,undefined);
      assert.equal((await readFile(req.file.path)).length,req.file.size);
      if(req.body.hold){entered();await new Promise(resolve=>releaseHold=resolve)}
      res.json({size:req.file.size});
    } finally {req.downloadUploadDone?.()}
  });
  app.use((error,_req,res,_next)=>res.status(error.code==='LIMIT_FILE_SIZE'?413:400).json({error:error.message}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}));
  const url=`http://127.0.0.1:${server.address().port}/`;
  const post=(size,hold=false)=>{const body=new FormData();if(hold)body.append('hold','yes');body.append('file',new Blob([Buffer.alloc(size,65)]),'测试.txt');return fetch(url,{method:'POST',body})};
  const clean=async()=>{for(let i=0;i<100;i++){if(!(await readdir(directory)).length)return;await new Promise(r=>setTimeout(r,20))}assert.deepEqual(await readdir(directory),[])};
  assert.equal((await post(1024)).status,200);await clean();
  holding=post(1024,true);await start;
  assert.equal((await post(1024)).status,429);releaseHold();assert.equal((await holding).status,200);await clean();
  assert.equal((await post(64*1024+1)).status,413);await clean();
  const req=http.request(url,{method:'POST',headers:{'Content-Type':'multipart/form-data; boundary=wqt-test'}});
  req.on('error',()=>{});
  req.write('--wqt-test\r\nContent-Disposition: form-data; name="file"; filename="partial.txt"\r\nContent-Type: text/plain\r\n\r\npartial');
  for(let i=0;i<100 && !(await readdir(directory)).length;i++)await new Promise(r=>setTimeout(r,10));
  req.destroy();await clean();
  assert.equal((await post(1024)).status,200);await clean();
});
