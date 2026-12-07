import { readFile, realpath, stat } from 'node:fs/promises';
import { createReadStream, openAsBlob } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DOWNLOAD_CATEGORIES, DOWNLOAD_MAX_FILE_BYTES } from '../shared/browser/download-categories.js';

export async function verifyCatalog(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
  const root = await realpath(path.dirname(path.resolve(manifestPath)));
  if (!/^[\w. -]{1,80}$/.test(manifest.version || '') || !Array.isArray(manifest.items) || !manifest.items.length) throw new Error('Invalid catalog version/items');
  const keys=new Set(), items=[];
  for(const item of manifest.items) {
    if(!/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(item.materialKey || '') || item.materialKey==='legacy' || keys.has(item.materialKey))throw new Error('Invalid/duplicate material key');
    keys.add(item.materialKey);
    if(!DOWNLOAD_CATEGORIES.some(c=>c.id===item.category))throw new Error('Invalid category for '+item.materialKey);
    if(typeof item.relativePath!=='string' || path.isAbsolute(item.relativePath))throw new Error('Expected relative file path');
    const file=await realpath(path.resolve(root,item.relativePath));
    const relative=path.relative(root,file);
    if(relative.startsWith('..'+path.sep) || relative==='..' || path.isAbsolute(relative))throw new Error('File outside catalog directory');
    if(typeof item.title!=='string' || !item.title.trim() || item.title.length>120 || typeof item.filename!=='string' || !item.filename || item.filename.length>180 || /[\\/\x00-\x1f]/.test(item.filename))throw new Error('Invalid title or filename');
    const info=await stat(file);
    if(!info.isFile() || !info.size || info.size>DOWNLOAD_MAX_FILE_BYTES || info.size!==item.size)throw new Error('File size mismatch/limit: '+item.filename);
    const hash=createHash('sha256');for await(const chunk of createReadStream(file))hash.update(chunk);
    if(hash.digest('hex')!==item.sha256)throw new Error('File checksum mismatch: '+item.filename);
    items.push({...item,file});
  }
  return {...manifest,items};
}

export async function publishCatalog(catalog,{base,token,onProgress=console.log}={}) {
  const url=new URL(base);
  if(url.username || url.password || url.search || url.hash || url.pathname!=='/' || (url.protocol!=='https:' && !(url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))))throw new Error('Expected HTTPS origin (or local test origin)');
  if(!token)throw new Error('WQT_DOWNLOAD_PUBLISH_TOKEN must contain a normally authenticated platform administrator token');
  const headers={Authorization:'Bearer '+token};
  const list=await fetch(new URL('/api/admin/downloads',url),{headers,redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!list.ok)throw new Error('Administrator preflight failed: HTTP '+list.status);
  const metadata=await list.json();
  if(metadata.categories?.length!==6 || !Array.isArray(metadata.materials))throw new Error('Target does not support the six-category catalog');
  const results=[];
  for(const item of catalog.items) {
    const form=new FormData();
    for(const [key,value] of Object.entries({material_key:item.materialKey,category:item.category,title:item.title,version:catalog.version}))form.append(key,value);
    form.append('file',await openAsBlob(item.file),item.filename);
    const response=await fetch(new URL('/api/admin/downloads',url),{method:'POST',headers,body:form,redirect:'error',signal:AbortSignal.timeout(600000)});
    if(!response.ok){const body=await response.json().catch(()=>({}));throw new Error(`Stopped at ${item.filename}: HTTP ${response.status} ${body.error || ''}. Keep the same manifest/version when resuming.`)}
    const result=await response.json();results.push({materialKey:item.materialKey,id:result.id,duplicate:!!result.duplicate});
    onProgress(JSON.stringify({filename:item.filename,...results.at(-1)}));
    // The publisher releases its disk slot after response completion/cleanup.
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  const finalResponse=await fetch(new URL('/api/admin/downloads',url),{headers,redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!finalResponse.ok)throw new Error('Uploads returned success but final catalog verification failed: HTTP '+finalResponse.status);
  const current=(await finalResponse.json()).materials;
  for(const item of catalog.items) {
    const row=current.find(r=>r.material_key===item.materialKey),result=results.find(r=>r.materialKey===item.materialKey);
    if(!row || row.id!==result.id || row.sha256!==item.sha256 || Number(row.size)!==item.size || row.category!==item.category || row.title!==item.title || row.filename!==item.filename || row.version!==catalog.version)throw new Error('Current published version differs from the requested catalog: '+item.filename);
  }
  return results;
}

if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args=process.argv.slice(2),manifestPath=args[0];
    if(!manifestPath)throw new Error('Usage: node scripts/publish-download-catalog.mjs <manifest.json> [--publish --base https://host]');
    const catalog=await verifyCatalog(manifestPath);
    console.log(JSON.stringify({verified:catalog.items.length,bytes:catalog.items.reduce((n,i)=>n+i.size,0),categories:DOWNLOAD_CATEGORIES.map(c=>({name:c.name,count:catalog.items.filter(i=>i.category===c.id).length}))}));
    if(args.includes('--publish'))await publishCatalog(catalog,{base:args[args.indexOf('--base')+1],token:process.env.WQT_DOWNLOAD_PUBLISH_TOKEN});
    else console.log('Preflight only; no website or storage changes.');
  }catch(error){console.error(error.message);process.exitCode=1}
}
