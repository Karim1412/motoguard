import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
test('Real HTTP server persists team tasks across restarts and strips forged identity headers',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mg-http-'));let child,port=0,cookie='';
 const start=async()=>{child=spawn(process.execPath,['scripts/server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,PORT:'0',MOTOGUARD_DATA:dir},stdio:['ignore','pipe','pipe']});
  let buffer='';await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Server startup timed out')),10000);child.on('error',reject);child.stdout.on('data',d=>{buffer+=d;const m=buffer.match(/127\.0\.0\.1:(\d+)/);if(m){port=Number(m[1]);clearTimeout(timer);resolve();}});});};
 const stop=async()=>{const closed=once(child,'exit');child.kill();await closed;};
 const call=async(url,method='GET',body,headers={})=>{const r=await fetch('http://127.0.0.1:'+port+url,{method,headers:{cookie,'content-type':'application/json',...headers},body:body?JSON.stringify(body):undefined});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return {status:r.status,data:await r.json()};};
 try{await start();assert.equal((await call('/api/snapshot','GET',null,{'oai-authenticated-user-id':'owner','oai-authenticated-user-email':'owner@example.com'})).status,401);assert.equal((await call('/api/auth/setup','POST',{email:'http@example.com',name:'HTTP Test',password:'Test-password-only-123'})).status,200);await call('/api/tasks','POST',{title:'Persistent test task'});await stop();await start();const state=await call('/api/snapshot');assert.equal(state.status,200);assert.equal(state.data.tasks[0].title,'Persistent test task');}
 finally{if(child?.exitCode===null)await stop();fs.rmSync(dir,{recursive:true,force:true});}
});
