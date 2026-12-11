import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {createHandler} from '../app/service.js';
import {loadKnowledge} from './knowledge.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const data=process.env.MOTOGUARD_DATA||path.join(root,'runtime');fs.mkdirSync(data,{recursive:true});
const DEMO=process.argv.includes('--demo');
const sqlite=new DatabaseSync(DEMO?':memory:':path.join(data,'motoguard.sqlite'));sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
for(const file of fs.readdirSync(path.join(root,'drizzle')).filter(f=>f.endsWith('.sql')).sort())sqlite.exec(fs.readFileSync(path.join(root,'drizzle',file),'utf8').replaceAll('--> statement-breakpoint',''));
function prepared(sql,args=[]){return {bind(...v){return prepared(sql,v);},async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){const r=sqlite.prepare(sql).run(...args);return {meta:{changes:Number(r.changes)}};}};}
const DB={prepare:prepared};
const read=name=>JSON.parse(fs.readFileSync(path.join(root,'models',name),'utf8'));
const models={temperature:read('temperature.json'),forecast:read('forecast.json'),anomaly:read('anomaly.json')};
const bench=read('evidence.json');
const ui=()=>fs.readFileSync(path.join(root,'ui/index.html'),'utf8').replace('/*__CSS__*/',fs.readFileSync(path.join(root,'ui/style.css'),'utf8')+'\n'+fs.readFileSync(path.join(root,'ui/assistant.css'),'utf8')+'\n'+fs.readFileSync(path.join(root,'ui/live.css'),'utf8')).replace('/*__JS__*/',()=>fs.readFileSync(path.join(root,'ui/app.js'),'utf8')+'\n'+fs.readFileSync(path.join(root,'ui/live.js'),'utf8')+'\n'+fs.readFileSync(path.join(root,'ui/admin.js'),'utf8')).replace('/*__RAG_JS__*/',fs.readFileSync(path.join(root,'ui/assistant.js'),'utf8'));
const handler=createHandler({html:ui,models,bench,knowledge:await loadKnowledge()});
const providerEnv=Object.fromEntries(['RAG_MODEL','GROQ_API_KEY','AUTH_MODE','OIDC_ISSUER','OIDC_CLIENT_ID','OIDC_CLIENT_SECRET','APP_URL'].map(k=>[k,process.env[k]]));
if(providerEnv.AUTH_MODE==='oidc')console.log(`Single sign-on: Keycloak ${providerEnv.OIDC_ISSUER}`);
// Live rig over MQTT: --hardware (ESP32 on USB) or --rig-sim (virtual rig, same messages)
let LIVE=null;
if(process.argv.includes('--hardware')||process.argv.includes('--rig-sim')){
 const {createLiveStore,RIG_CONFIG}=await import('../app/live.js');const {startRig}=await import('./rig.mjs');
 const config={...RIG_CONFIG,...(process.env.RIG_WARMUP_S?{WARMUP_S:Number(process.env.RIG_WARMUP_S)}:{}),...(process.env.RIG_K?{K_C_PER_A2:Number(process.env.RIG_K)}:{})};
 const simulate=process.argv.includes('--rig-sim');if(simulate){config.TREND_BUCKET_S=Number(process.env.RIG_TREND_BUCKET_S||10);config.DUTY_WINDOW_S=120;config.DUTY_BASELINE_S=180;} // demo: 10 s trend points
 const store=createLiveStore({mode:simulate?'simulated-rig':'hardware',config});
 const portArg=process.argv.includes('--serial')?process.argv[process.argv.indexOf('--serial')+1]:undefined;
 const rig=await startRig({simulate,serialPath:process.env.RIG_PORT||portArg,store,logDir:path.join(data,'rig')});
 LIVE={store,rig};
 // Learned behaviour model survives restarts.
 const modelFile=path.join(data,'rig-model.json');
 try{store.importModel(JSON.parse(fs.readFileSync(modelFile,'utf8')));console.log('Loaded learned rig behaviour model');}catch{}
 setInterval(()=>{try{fs.writeFileSync(modelFile,JSON.stringify(store.exportModel()));}catch{}},60000).unref();
}
await handler.init({...providerEnv,DB,LOCAL_MODE:true,DEMO,LIVE});
const attempts=new Map();
const server=http.createServer(async(req,res)=>{try{
 if(req.url.startsWith('/api/auth/login')||req.url.startsWith('/api/auth/setup')||req.url.startsWith('/auth/')){const key=req.socket.remoteAddress;let a=attempts.get(key)||{n:0,t:Date.now()};if(Date.now()-a.t>900000)a={n:0,t:Date.now()};a.n++;attempts.set(key,a);if(a.n>40){res.writeHead(429,{'content-type':'application/json'});res.end(JSON.stringify({error:'Too many login attempts. Try again in 15 minutes.'}));return;}}
 let chunks=[],size=0;for await(const chunk of req){size+=chunk.length;if(size>260000){res.writeHead(413);res.end();return;}chunks.push(chunk);}
 const headers=new Headers();for(const [k,v]of Object.entries(req.headers)){if(k.startsWith('oai-'))continue;if(v)headers.set(k,Array.isArray(v)?v.join(','):v);}
 const request=new Request('http://'+(req.headers.host||'localhost')+req.url,{method:req.method,headers,body:['GET','HEAD'].includes(req.method)?undefined:Buffer.concat(chunks)});
 const response=await handler(request,{...providerEnv,DB,LOCAL_MODE:true,DEMO,LIVE});
 const out={};for(const [k,v] of response.headers)if(k!=='set-cookie')out[k]=v;const cookies=response.headers.getSetCookie();if(cookies.length)out['set-cookie']=cookies;
 Object.assign(out,{'x-content-type-options':'nosniff','referrer-policy':'same-origin','permissions-policy':'camera=(), microphone=(), geolocation=()','x-frame-options':'SAMEORIGIN'});
 res.writeHead(response.status,out);res.end(Buffer.from(await response.arrayBuffer()));
 }catch(error){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:'Server error'}));console.error(error.message);}});
const arg=k=>process.argv.includes(k)?process.argv[process.argv.indexOf(k)+1]:undefined;
const port=Number(process.env.PORT||arg('--port')||3000),host=process.env.HOST||arg('--host')||(process.argv.includes('--dev')?'0.0.0.0':'127.0.0.1');server.listen(port,host,()=>console.log(`MotoGuard ready at http://${host}:${server.address().port}. ${DEMO?'Temporary demonstration; data resets on restart.':providerEnv.AUTH_MODE==='oidc'?'Sign in with Keycloak.':'Create the first administrator in the browser.'}`));
