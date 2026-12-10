import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHandler} from '../app/service.js';
const read=n=>JSON.parse(fs.readFileSync(new URL('../models/'+n+'.json',import.meta.url)));
function fixture(local=true){const db=new DatabaseSync(':memory:');db.exec(fs.readFileSync(new URL('../drizzle/0000_motoguard.sql',import.meta.url),'utf8'));db.exec(fs.readFileSync(new URL('../drizzle/0002_security.sql',import.meta.url),'utf8').replaceAll('--> statement-breakpoint',''));
 function q(sql,args=[]){return {bind(...a){return q(sql,a);},async first(){return db.prepare(sql).get(...args)||null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};}
 const handle=createHandler({html:'<html>MotoGuard</html>',models:{temperature:read('temperature'),forecast:read('forecast'),anomaly:read('anomaly')},bench:read('evidence'),hostedMembers:[{id:'owner',email:'owner@example.com',name:'Owner',role:'admin'},{id:'team',email:'team@example.com',name:'Team',role:'engineer'}]});
 let cookie='';return {db,async call(url,method='GET',data,headers={}){const r=await handle(new Request('https://mg.test'+url,{method,headers:{cookie,'content-type':'application/json',...headers},body:data===undefined?undefined:JSON.stringify(data)}),{DB:{prepare:q},LOCAL_MODE:local});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];const content=await r.text();return {status:r.status,data:content.startsWith('{')?JSON.parse(content):content};},clear(){cookie='';}};
}
async function setup(f){assert.equal((await f.call('/api/auth/setup','POST',{email:'admin@example.com',name:'Admin',password:'Local-Password-123'})).status,200);}
test('Local setup, roles, CSRF protection and server-side identity enforcement',async()=>{
 const f=fixture();assert.equal((await f.call('/api/snapshot')).status,401);await setup(f);assert.equal((await f.call('/api/auth/setup','POST',{email:'x@example.com',password:'Second-Password'})).status,409);
 assert.equal((await f.call('/api/simulation','POST',{action:'advance'},{origin:'https://evil.example'})).status,403);
 assert.equal((await f.call('/api/team','POST',{email:'view@example.com',name:'Viewer',role:'viewer',password:'Viewer-Password'})).status,200);
 f.clear();assert.equal((await f.call('/api/auth/login','POST',{email:'view@example.com',password:'Viewer-Password'})).status,200);assert.equal((await f.call('/api/snapshot')).status,200);assert.equal((await f.call('/api/simulation','POST',{action:'advance'})).status,403);assert.equal((await f.call('/api/tasks','POST',{title:'Unauthorized edit'})).status,403);f.db.close();
});
test('Hosted owner and engineer roles are deterministic regardless of first visitor',async()=>{
 const f=fixture(false),h=e=>({'oai-authenticated-user-id':'platform-'+e,'oai-authenticated-user-email':e});assert.equal((await f.call('/api/auth/status','GET',undefined,h('team@example.com'))).data.user.role,'engineer');assert.equal((await f.call('/api/auth/status','GET',undefined,h('owner@example.com'))).data.user.role,'admin');assert.equal((await f.call('/api/auth/status','GET',undefined,h('new@example.com'))).data.user.role,'viewer');assert.equal((await f.call('/api/snapshot')).status,401);f.db.close();
});
test('Team tasks persist, accept comments and reject stale revisions',async()=>{
 const f=fixture();await setup(f);const t=await f.call('/api/tasks','POST',{title:'Inspect cooling fan',motor_id:'MG-02',priority:'high'});assert.equal(t.status,201);assert.equal((await f.call('/api/tasks/'+t.data.id,'PATCH',{revision:0,status:'in_progress',comment:'Inspection scheduled.'})).status,200);assert.equal((await f.call('/api/tasks/'+t.data.id,'PATCH',{revision:0,status:'done'})).status,409);const s=(await f.call('/api/snapshot')).data;assert.equal(s.tasks[0].comments[0].text,'Inspection scheduled.');assert.equal(s.tasks[0].status,'in_progress');assert.equal((await f.call('/api/team','POST',{email:'admin@example.com',role:'viewer'})).status,400);f.db.close();
});
test('Saved twin forecast is immutable, rejects stale plans and measures later simulated recovery',async()=>{
 const f=fixture();await setup(f);await f.call('/api/snapshot');const plan=await f.call('/api/twin','POST',{motor_id:'MG-02',load:.4,airflow:1,save:true});assert.equal(plan.status,200);assert.equal((await f.call('/api/twin/apply','POST',{id:plan.data.id})).status,200);await f.call('/api/simulation','POST',{action:'advance'});const twin=(await f.call('/api/snapshot')).data.fleet.twins[0];assert.deepEqual(twin.points,plan.data.points);assert.equal(twin.observed.length,12);assert.ok(twin.recovery.mae<1);assert.equal((await f.call('/api/twin/apply','POST',{id:plan.data.id})).status,409);
 const stale=await f.call('/api/twin','POST',{motor_id:'MG-01',load:.6,airflow:1,save:true});await f.call('/api/simulation','POST',{action:'advance'});assert.equal((await f.call('/api/twin/apply','POST',{id:stale.data.id})).status,409);assert.equal((await f.call('/api/twin','POST',{motor_id:'MG-04',load:.6,airflow:1})).status,400);f.db.close();
});
test('Inference endpoints reject wrong profiles and expose real model scores',async()=>{
 const f=fixture();await setup(f);assert.equal((await f.call('/api/ai/pmsm','POST',{windows:[{inputs:{temperature:20}}]})).status,400);const p=read('parity').slice(0,10);const pred=await f.call('/api/ai/pmsm','POST',{windows:p});assert.equal(pred.status,200);assert.ok(Math.abs(pred.data.results[9].expected-p[9].temperature)<1e-8);assert.equal((await f.call('/api/ai/anomaly','POST',{features:[1,2]})).status,400);const a=read('anomaly_parity')[0],v=await f.call('/api/ai/anomaly','POST',{features:a.features});assert.ok(Math.abs(v.data.score-a.score)<1e-8);f.db.close();
});
