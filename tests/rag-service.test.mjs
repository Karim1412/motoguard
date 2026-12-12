import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHandler} from '../app/service.js';
import {loadKnowledge} from '../scripts/knowledge.mjs';
const read=n=>JSON.parse(fs.readFileSync(new URL('../models/'+n+'.json',import.meta.url),'utf8'));
const knowledge=await loadKnowledge();
test('Migration journal includes every schema file in increasing order',()=>{
 const dir=new URL('../drizzle/',import.meta.url);
 const journal=JSON.parse(fs.readFileSync(new URL('meta/_journal.json',dir),'utf8'));
 assert.deepEqual(journal.entries.map(e=>e.tag+'.sql').sort(),fs.readdirSync(dir).filter(f=>f.endsWith('.sql')).sort());
 assert.ok(journal.entries.every((e,i)=>e.idx===i&&(i===0||e.when>journal.entries[i-1].when)));
});
async function fixture(){
 const db=new DatabaseSync(':memory:');for(const name of fs.readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())db.exec(fs.readFileSync(new URL('../drizzle/'+name,import.meta.url),'utf8'));
 function q(sql,args=[]){return {bind(...a){return q(sql,a);},async first(){return db.prepare(sql).get(...args)||null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};}
 const handle=createHandler({html:'<html>MotoGuard</html>',models:{temperature:read('temperature'),forecast:read('forecast'),anomaly:read('anomaly')},bench:read('evidence'),knowledge});
 const cookies={};const raw=async(url,method,data,headers={})=>handle(new Request('https://mg.test'+url,{method,headers:{'content-type':'application/json',...headers},body:data===undefined?undefined:JSON.stringify(data)}),{DB:{prepare:q},LOCAL_MODE:true});
 const grab=r=>r.headers.get('set-cookie').split(';')[0];
 cookies.owner=grab(await raw('/api/auth/setup','POST',{email:'owner@example.com',name:'Owner',password:'Owner-test-password-1'}));
 for(const [id,role] of [['engineer','engineer'],['viewer','viewer']]){await raw('/api/team','POST',{email:id+'@example.com',name:id,role,password:id+'-test-password-1'},{cookie:cookies.owner});cookies[id]=grab(await raw('/api/auth/login','POST',{email:id+'@example.com',password:id+'-test-password-1'}));}
 return {db,async call(url,method='GET',data,user='owner',headers={}){const r=await raw(url,method,data,{...(user?{cookie:cookies[user]}:{}),...headers});return {status:r.status,data:await r.json()};}};
}
test('Assistant authenticates every route; only engineers/admins can change shared knowledge',async()=>{
 const f=await fixture();try{
  assert.equal((await f.call('/api/assistant/status','GET',undefined,null)).status,401);
  const status=await f.call('/api/assistant/status');assert.equal(status.status,200);assert.equal(status.data.mode,'retrieval_only');assert.equal(status.data.documents,24);assert.ok(!JSON.stringify(status.data).includes('apiKey'));
  const doc={title:'Conveyor inspection note',content:'The prototype conveyor must be inspected before a trial. Record the belt alignment and operating conditions. This is a team test note, not a manufacturer limit.',category:'industry'};
  assert.equal((await f.call('/api/assistant/documents','POST',doc,'viewer')).status,403);
  assert.equal((await f.call('/api/assistant/documents','POST',{...doc,url:'javascript:alert(1)'})).status,400);
  assert.equal((await f.call('/api/assistant/documents','POST',doc,'engineer',{origin:'https://evil.example'})).status,403);
  const added=await f.call('/api/assistant/documents','POST',doc,'engineer');assert.equal(added.status,201);
  assert.ok((await f.call('/api/assistant/documents','GET',undefined,'viewer')).data.documents.some(d=>d.id===added.data.id));
  assert.equal((await f.call('/api/assistant/documents/'+added.data.id,'DELETE',undefined,'viewer')).status,403);
  assert.equal((await f.call('/api/assistant/documents/mg-validation','DELETE')).status,403);
  assert.equal((await f.call('/api/assistant/documents/'+added.data.id,'DELETE')).status,200);
  assert.equal((await f.call('/api/assistant/documents/'+added.data.id)).status,404);
 }finally{f.db.close();}
});
test('Chat ownership blocks reading, continuing and deleting another account conversation',async()=>{
 const f=await fixture();try{
  const reply=await f.call('/api/assistant/chat','POST',{question:'Why is MG-02 currently in alert?',include_workspace:true,motor_id:'MG-02'});assert.equal(reply.status,200);assert.equal(reply.data.mode,'retrieval_only');assert.ok(reply.data.sources.some(s=>s.kind==='workspace'));assert.match(reply.data.answer,/simulated/);
  const id=reply.data.conversation_id;
  assert.equal((await f.call('/api/assistant/conversations/'+id,'GET',undefined,'viewer')).status,404);
  assert.equal((await f.call('/api/assistant/conversations/'+id,'DELETE',undefined,'viewer')).status,404);
  assert.equal((await f.call('/api/assistant/chat','POST',{question:'Tell me more.',conversation_id:id},'viewer')).status,404);
  assert.equal((await f.call('/api/assistant/conversations','GET',undefined,'viewer')).data.conversations.length,0);
  assert.equal((await f.call('/api/assistant/conversations/'+id)).data.messages.length,2);
  assert.equal((await f.call('/api/assistant/chat','POST',{question:'Tell me more.',conversation_id:id,revision:0})).status,409);
  assert.equal((await f.call('/api/assistant/conversations/'+id,'DELETE')).status,200);
  assert.equal((await f.call('/api/assistant/conversations/'+id)).status,404);
 }finally{f.db.close();}
});
test('Assistant rejects oversized questions, limits requests and leaves fleet state unchanged',async()=>{
 const f=await fixture();try{
  assert.equal((await f.call('/api/assistant/chat','POST',{question:'x'.repeat(1501)})).status,400);
  const initial=(await f.call('/api/snapshot')).data.fleet;
  for(let i=0;i<20;i++)assert.equal((await f.call('/api/assistant/chat','POST',{question:'What causes motor overheating?',scope:'industry'})).status,200);
  assert.equal((await f.call('/api/assistant/chat','POST',{question:'What causes motor overheating?'})).status,429);
  const after=(await f.call('/api/snapshot')).data.fleet;assert.deepEqual(after,initial);
 }finally{f.db.close();}
});

test('Two-character greetings work and conversation settings survive reopening',async()=>{
 const f=await fixture();try{
  const greeting=await f.call('/api/assistant/chat','POST',{question:'Hi',motor_id:'MG-02',detail:'detailed',include_workspace:true});
  assert.equal(greeting.status,200);assert.equal(greeting.data.mode,'conversation');assert.match(greeting.data.answer,/AI assistant/);
  const stored=await f.call('/api/assistant/conversations/'+greeting.data.conversation_id);
  assert.deepEqual(stored.data.context,{scope:'all',detail:'detailed',motor_id:'MG-02',include_workspace:true});
  assert.equal(stored.data.messages[1].basis,'conversation');
  assert.equal((await f.call('/api/assistant/chat','POST',{question:'Hi',detail:'unsupported'})).status,400);
 }finally{f.db.close();}
});

test('Explicit motor selection in a question wins, and workspace opt-out is respected',async()=>{
 const f=await fixture();try{
  const reply=await f.call('/api/assistant/chat','POST',{question:'What is MG-04 current status?',motor_id:'MG-02',include_workspace:true});
  assert.equal(reply.status,200);assert.equal(reply.data.context.motor_id,'MG-04');
  const snapshot=reply.data.sources.find(s=>s.kind==='workspace');assert.ok(snapshot);assert.match(snapshot.title,/MG-04/);assert.ok(!snapshot.excerpt.includes('MG-02'));
  const noState=await f.call('/api/assistant/chat','POST',{question:'What is MG-04 current status?',motor_id:'MG-04',include_workspace:false});
  assert.ok(noState.data.sources.every(s=>s.kind!=='workspace'));
 }finally{f.db.close();}
});
