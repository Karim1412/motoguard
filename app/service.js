import {newMotor,advanceMotor,simulateTwin,pmsmStep,scoreTree,SCENARIOS} from './engine.js';
import {createOidc,oidcConfig} from './oidc.js';
import {createThresholds} from './thresholds.js';
import {chunkDocument,answerQuestion,runtimeStatus,workspaceDocument,safeSourceUrl,conversationQuery} from './rag.js';
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});
const uuid=()=>crypto.randomUUID();
const now=()=>Date.now();
const text=(v,max=200)=>typeof v==='string'?v.trim().slice(0,max):'';
const roles=['admin','manager','engineer','technician','viewer'];
const emailValid=s=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
function problem(message,status=400){const e=Error(message);e.status=status;return e;}
async function hash(password,salt=crypto.randomUUID()){
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);
 const bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:new TextEncoder().encode(salt),iterations:100000},key,256);
 return salt+':'+Array.from(new Uint8Array(bits)).map(v=>v.toString(16).padStart(2,'0')).join('');
}
async function validPassword(password,stored){if(!stored)return false;const actual=await hash(password,stored.split(':')[0]);let diff=actual.length^stored.length;for(let i=0;i<actual.length;i++)diff|=actual.charCodeAt(i)^stored.charCodeAt(i);return diff===0;}
export function createHandler({html,models,bench,hostedMembers=[],knowledge=[],ragModel=null}){
 async function record(db,id){const row=await db.prepare('SELECT * FROM records WHERE id=?').bind(id).first();return row?{...JSON.parse(row.body),_revision:row.revision}:null;}
 async function put(db,id,kind,value,revision){const body=JSON.stringify(value);if(revision===undefined){await db.prepare('INSERT INTO records(id,kind,body,revision,updated_at) VALUES(?,?,?,0,?)').bind(id,kind,body,now()).run();return;}
  const r=await db.prepare('UPDATE records SET body=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?').bind(body,now(),id,revision).run();if(!r.meta?.changes)throw problem('Someone updated this record. Refresh and try again.',409);}
 async function list(db,kind){const r=await db.prepare('SELECT * FROM records WHERE kind=? ORDER BY updated_at DESC').bind(kind).all();return r.results.map(row=>({...JSON.parse(row.body),_revision:row.revision}));}
 async function sha256(s){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))).map(v=>v.toString(16).padStart(2,'0')).join('');}
 async function audit(db,user,action,target,detail=''){const t=now();await db.prepare('INSERT INTO audit(id,actor,action,target,created_at) VALUES(?,?,?,?,?)').bind(uuid(),user.name,action,target,t).run();
  const prev=(await db.prepare('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1').first())?.hash||'GENESIS';const d=typeof detail==='string'?detail:JSON.stringify(detail);
  await db.prepare('INSERT INTO audit_log(actor,role,action,target,detail,created_at,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?)').bind(user.name,user.role||'-',action,target,d,t,prev,await sha256([prev,user.name,user.role||'-',action,target,d,t].join('|'))).run();}
 async function verifyAudit(db){const rows=(await db.prepare('SELECT * FROM audit_log ORDER BY seq').all()).results;let prev='GENESIS';for(const r of rows){if(r.prev_hash!==prev||r.hash!==await sha256([prev,r.actor,r.role,r.action,r.target,r.detail,r.created_at].join('|')))return {valid:false,entries:rows.length,broken_at:r.seq};prev=r.hash;}return {valid:true,entries:rows.length,head:prev};}
 const oidc=createOidc({now,uuid,audit});
 const thresholds=createThresholds({record,put,audit,now,uuid,problem});
 async function getUser(request,env){const db=env.DB;
  if(env.LOCAL_MODE&&env.DEMO&&env.AUTH_MODE!=='oidc'){await db.prepare("INSERT OR IGNORE INTO members(id,email,name,role,created_at) VALUES('demo','demo@example.invalid','Demo engineer','admin',?)").bind(now()).run();return {id:'demo',email:'demo@example.invalid',name:'Demo engineer',role:'admin'};}
  if(env.LOCAL_MODE){const token=(request.headers.get('cookie')||'').match(/(?:^|;\s*)mg_session=([^;]+)/)?.[1];if(!token)return null;const m=await db.prepare('SELECT m.id,m.email,m.name,m.role FROM members m JOIN sessions s ON s.member_id=m.id WHERE s.token=? AND s.expires_at>?').bind(token,now()).first();if(!m||env.AUTH_MODE!=='oidc')return m;return oidc.revalidate(env,token,m);}
  const id=request.headers.get('oai-authenticated-user-id'),email=(request.headers.get('oai-authenticated-user-email')||'').toLowerCase();if(!id||!email)return null;
  let name=request.headers.get('oai-authenticated-user-full-name')||email.split('@')[0];if(request.headers.get('oai-authenticated-user-full-name-encoding')==='percent-encoded-utf-8'){try{name=decodeURIComponent(name);}catch{}}
  for(const m of hostedMembers)await db.prepare('INSERT OR IGNORE INTO members(id,email,name,role,created_at) VALUES(?,?,?,?,?)').bind(m.id,m.email,m.name,m.role,now()).run();
  let member=await db.prepare('SELECT id,email,name,role FROM members WHERE email=?').bind(email).first();
  if(!member){const role='viewer';await db.prepare('INSERT OR IGNORE INTO members(id,email,name,role,created_at) VALUES(?,?,?,?,?)').bind(id,email,name,role,now()).run();member=await db.prepare('SELECT id,email,name,role FROM members WHERE email=?').bind(email).first();}return member;
 }
 // Live rig (measured, over MQTT) shown next to the simulated fleet. Never persisted with it.
 function withLive(f,env){if(!env.LIVE)return f;const s=env.LIVE.store;return {...f,motors:[s.motor(),...f.motors],alerts:[...s.alerts(),...f.alerts],events:[...s.events().filter(e=>e.severity!=='info'||/link|restart|reset/.test(e.kind)).slice(0,40),...f.events]};}
 async function initialize(db){let f=await record(db,'fleet');if(f)return f;
  const motors=[newMotor('MG-01','Conveyor · drive A','normal'),newMotor('MG-02','Cooling test bench','cooling','critical'),newMotor('MG-03','Conveyor · drive B','normal','medium'),newMotor('MG-04','Sensor test bench','missing','medium')];
  for(const m of motors)advanceMotor(m,60);
  f={motors,events:[],alerts:[],twins:[],running:false,next_tick:0};refreshAlerts(f);
  await db.prepare("INSERT OR IGNORE INTO records(id,kind,body,revision,updated_at) VALUES('fleet','fleet',?,0,?)").bind(JSON.stringify(f),now()).run();return record(db,'fleet');
 }
 function refreshAlerts(f){for(const m of f.motors){const open=f.alerts.find(a=>a.motor_id===m.id&&a.status!=='resolved');if(['ALERT','LIMITED'].includes(m.analysis.status)){
   if(!open)f.alerts.unshift({id:uuid(),motor_id:m.id,motor:m.name,title:m.analysis.status==='LIMITED'?'Measurement confidence lost':'Operating deviation detected',severity:m.analysis.status==='LIMITED'?'limited':'high',status:'open',created_at:now(),source:'simulated',reason:m.recommendations?.[0]?.reason||m.analysis.reasons.map(r=>r.detail).join('; ')});
  }else if(open){open.status='resolved';open.resolved_at=now();}}
  f.alerts=f.alerts.slice(0,120);f.events=f.events.slice(0,200);
  for(const twin of f.twins){if(twin.status!=='applied')continue;const m=f.motors.find(m=>m.id===twin.motor_id);const elapsed=(m.clock-twin.start_sim_time)/1000;const seen=m.history.filter(p=>p.timestamp>twin.start_sim_time&&p.timestamp<=twin.start_sim_time+twin.horizon*1000&&Number.isFinite(p.temperature));twin.observed=seen.map(p=>({t:(p.timestamp-twin.start_sim_time)/1000,value:p.temperature}));const errs=twin.observed.map(p=>Math.abs(p.value-(twin.points.find(x=>x.t>=p.t)||twin.points.at(-1)).action));twin.recovery={elapsed,mae:errs.length?errs.reduce((s,v)=>s+v,0)/errs.length:null,complete:elapsed>=twin.horizon,scope:'simulated intervention only'};}
 }
 async function init(env){if(!env.LIVE)return;const s=await thresholds.state(env.DB);env.LIVE.store.applyThresholds(s.values,s.version);thresholds.onApplied((v,version)=>env.LIVE.store.applyThresholds(v,version));}
 const handle=async function handle(request,env){try{
  const url=new URL(request.url),path=url.pathname,db=env.DB,write=!['GET','HEAD'].includes(request.method);
  if(path==='/health')return json({status:'ready',version:'1.1.0',mode:env.LOCAL_MODE?'local':'hosted'});
  if(path==='/auth/login'&&env.AUTH_MODE==='oidc')return oidc.login(request,env);
  if(path==='/auth/callback'&&env.AUTH_MODE==='oidc')return oidc.callback(request,env);
  if(!path.startsWith('/api/'))return new Response(typeof html==='function'?html():html,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'self' https://chatgpt.com https://*.chatgpt.com"}});
  if(!db)throw problem('Database binding is unavailable',503);
  if(write){const origin=request.headers.get('origin');if(origin&&origin!==url.origin)throw problem('Cross-origin write rejected',403);if(request.headers.get('sec-fetch-site')==='cross-site')throw problem('Cross-site write rejected',403);}
  let body={};if(write&&request.method!=='DELETE'){if(Number(request.headers.get('content-length')||0)>250000)throw problem('Request too large',413);const raw=await request.text();if(raw.length>250000)throw problem('Request too large',413);try{body=raw?JSON.parse(raw):{};}catch{throw problem('Invalid JSON');}if(!body||typeof body!=='object'||Array.isArray(body))throw problem('A JSON object is required');}
  if(path==='/api/auth/status'){const user=await getUser(request,env);const count=await db.prepare('SELECT COUNT(*) AS n FROM members').first();const o=oidcConfig(env);return json({user,local:!!env.LOCAL_MODE,needs_setup:!o&&env.LOCAL_MODE&&count.n===0,oidc:o?{provider:'Keycloak',login_url:'/auth/login',account_url:o.accountConsole,admin_console:o.adminConsole}:null});}
  if(path==='/api/auth/login'||path==='/api/auth/setup'){
   if(!env.LOCAL_MODE||request.method!=='POST')throw problem('Use ChatGPT sign-in for this workspace',403);
   if(env.AUTH_MODE==='oidc')throw problem('Password sign-in is disabled: use Keycloak single sign-on',403);
   const email=text(body.email).toLowerCase(),password=text(body.password,200);if(!emailValid(email)||password.length<10)throw problem('Use a valid email and a password of at least 10 characters.');
   if(path.endsWith('setup')){const count=await db.prepare('SELECT COUNT(*) AS n FROM members').first();if(count.n)throw problem('Workspace is already configured',409);const id=uuid();const lock=await db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('setup',?)").bind(id).run();if(!lock.meta?.changes)throw problem('Workspace setup is already in progress',409);await db.prepare('INSERT INTO members(id,email,name,role,password,created_at) VALUES(?,?,?,?,?,?)').bind(id,email,text(body.name)||email.split('@')[0],'admin',await hash(password),now()).run();}
   const member=await db.prepare('SELECT * FROM members WHERE email=?').bind(email).first();if(!member||!await validPassword(password,member.password))throw problem('Email or password is incorrect',401);
   const token=uuid()+uuid();await db.prepare('INSERT INTO sessions(token,member_id,expires_at) VALUES(?,?,?)').bind(token,member.id,now()+86400000).run();const r=json({ok:true});r.headers.set('set-cookie',`mg_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${url.protocol==='https:'?'; Secure':''}`);return r;
  }
  const user=await getUser(request,env);if(!user)throw problem('Sign in to continue',401);
  const editor=()=>{if(!['admin','manager','engineer','technician'].includes(user.role))throw problem('Your role is read-only',403);};const manager=()=>{if(!['admin','manager'].includes(user.role))throw problem('A maintenance manager or administrator must do this',403);};const admin=()=>{if(user.role!=='admin')throw problem('Administrator role required',403);};
  if(path==='/api/auth/logout'){const token=(request.headers.get('cookie')||'').match(/mg_session=([^;]+)/)?.[1];const logout_url=env.AUTH_MODE==='oidc'?await oidc.logoutUrl(env,token):null;if(token)await db.prepare('DELETE FROM sessions WHERE token=?').bind(token).run();await audit(db,user,'Signed out',user.email);const r=json({ok:true,logout_url});r.headers.set('set-cookie','mg_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');return r;}
  if(path.startsWith('/api/assistant')){
   const librarian=()=>{if(!['admin','engineer'].includes(user.role))throw problem('An administrator or engineer must manage knowledge sources',403);};
   const custom=await list(db,'knowledge');
   const documents=[...knowledge,...custom];
   const summary=d=>({id:d.id,title:d.title,category:d.category,kind:d.kind||'team',source:d.source,url:d.url,sources:d.sources||[],reviewed_at:d.reviewed_at,updated_at:d.updated_at,chunks:d.chunks?.length||0,characters:d.content?.length||0});
   if(path==='/api/assistant/status'&&request.method==='GET')return json({...runtimeStatus(env),documents:documents.length,chunks:documents.reduce((n,d)=>n+(d.chunks?.length||0),0),can_manage:['admin','engineer'].includes(user.role),limitations:['Starter library; not exhaustive industrial knowledge.','No live web search.','All fleet telemetry is simulated.','Conversations are private to your account; uploaded knowledge is shared with this workspace.']});
   if(path==='/api/assistant/documents'&&request.method==='GET')return json({documents:documents.map(summary)});
   if(path==='/api/assistant/documents'&&request.method==='POST'){
    librarian();if(custom.length>=30)throw problem('The workspace supports 30 team documents. Remove an old document first.');
    const title=text(body.title,140),content=typeof body.content==='string'?body.content.trim():'';
    if(title.length<3||content.length<80||content.length>50000)throw problem('Use a title and 80–50,000 characters of plain document text.');
    const url=body.url?safeSourceUrl(body.url):'';if(body.url&&(!url||!url.startsWith('https:')))throw problem('Source links must be valid HTTPS URLs');
    const doc={id:'kb-'+uuid(),title,content,category:body.category==='platform'?'platform':'industry',source:text(body.source,180)||'Team-supplied document',url,kind:'team',reviewed_at:'',updated_at:now(),created_by:user.id,tags:[]};
    doc.chunks=await chunkDocument(doc);await put(db,doc.id,'knowledge',doc);await audit(db,user,'Added assistant knowledge',doc.title);return json(summary(doc),201);
   }
   if(path.match(/^\/api\/assistant\/documents\/[^/]+$/)){
    const id=path.split('/').at(-1),doc=documents.find(d=>d.id===id);if(!doc)throw problem('Document not found',404);
    if(request.method==='GET')return json({...summary(doc),content:doc.content});
    if(request.method==='DELETE'){librarian();if(!custom.some(d=>d.id===id))throw problem('Bundled reference documents are maintained in the project source',403);await db.prepare("DELETE FROM records WHERE id=? AND kind='knowledge'").bind(id).run();await audit(db,user,'Removed assistant knowledge',doc.title);return json({ok:true});}
   }
   if(path==='/api/assistant/conversations'&&request.method==='GET'){
    const chats=(await db.prepare("SELECT body FROM records WHERE kind='assistant_chat' AND json_extract(body,'$.owner_id')=? ORDER BY updated_at DESC LIMIT 25").bind(user.id).all()).results.map(r=>JSON.parse(r.body));
    return json({conversations:chats.map(c=>({id:c.id,title:c.title,updated_at:c.updated_at,messages:c.messages.length}))});
   }
   if(path.match(/^\/api\/assistant\/conversations\/[^/]+$/)){
    const id=path.split('/').at(-1),chat=await record(db,id);if(!chat||!id.startsWith('chat-')||chat.owner_id!==user.id)throw problem('Conversation not found',404);
    if(request.method==='GET')return json({id:chat.id,title:chat.title,messages:chat.messages,context:chat.context||null});
    if(request.method==='DELETE'){await db.prepare("DELETE FROM records WHERE id=? AND kind='assistant_chat'").bind(id).run();return json({ok:true});}
   }
   if(path==='/api/assistant/chat'&&request.method==='POST'){
    const question=typeof body.question==='string'?body.question.trim():'';
    if(question.length<2||question.length>1500)throw problem('Use a question between 2 and 1,500 characters.');
    if(!['all','platform','industry'].includes(body.scope||'all'))throw problem('Unknown knowledge scope');
    if(!['brief','detailed'].includes(body.detail||'brief'))throw problem('Unknown response style');
    let chat=body.conversation_id?await record(db,text(body.conversation_id)):null;
    if(body.conversation_id&&(!chat||!String(body.conversation_id).startsWith('chat-')||chat.owner_id!==user.id))throw problem('Conversation not found',404);
    if(chat&&body.revision!==undefined&&body.revision!==chat.messages.length)throw problem('This conversation changed. Reload it before sending.',409);
    const bucket=Math.floor(now()/900000);
    const limit=await db.prepare('INSERT INTO assistant_limits(member_id,bucket,hits) VALUES(?,?,1) ON CONFLICT(member_id,bucket) DO UPDATE SET hits=hits+1 WHERE hits<20').bind(user.id,bucket).run();
    if(!limit.meta?.changes)throw problem('Chat limit reached: 20 questions per 15 minutes. Please try again later.',429);
    await db.prepare('DELETE FROM assistant_limits WHERE bucket<?').bind(bucket-1).run();
    const fleet=withLive(await initialize(db),env),selectedMotor=text(body.motor_id,80);
    if(selectedMotor&&!fleet.motors.some(m=>m.id===selectedMotor))throw problem('Unknown motor');
    const history=(chat?.messages||[]).map(m=>({role:m.role,content:m.content}));
    const currentQuestion=conversationQuery(question,history);
    const mentioned=[...new Set(question.match(/\bMG-(?:\d+|RIG)\b/ig)||[])].map(id=>id.toUpperCase()).filter(id=>fleet.motors.some(m=>m.id===id));
    const motorId=mentioned.length===1?mentioned[0]:mentioned.length>1?'':selectedMotor;
    const wantsState=body.include_workspace===true&&body.scope!=='industry'&&(motorId||body.scope==='platform'||/\b(mg-\d+|currently|today|now|fleet|workspace|readings?|alerts?|tasks?|actuel|actuellement|mesures|alertes?|parc|taches|maintenant)\b/i.test(currentQuestion));
    const workspace=wantsState?workspaceDocument(fleet,await list(db,'task'),motorId):null;
    const answer=await answerQuestion({question,history,language:body.language==='fr'?'fr':'en',scope:body.scope||'all',detail:body.detail||'brief',documents:documents.flatMap(d=>d.chunks||[]),workspace,env,modelOverride:ragModel});
    if(!chat){chat={id:'chat-'+uuid(),owner_id:user.id,title:question.slice(0,70),messages:[],created_at:now()};}
    chat.context={scope:body.scope||'all',detail:body.detail||'brief',motor_id:motorId,include_workspace:body.include_workspace===true};
    chat.messages.push({role:'user',content:question,created_at:now()},{role:'assistant',content:answer.answer,...answer,created_at:now()});
    chat.messages=chat.messages.slice(-40);chat.updated_at=now();await put(db,chat.id,'assistant_chat',chat,chat._revision);
    await db.prepare("DELETE FROM records WHERE kind='assistant_chat' AND json_extract(body,'$.owner_id')=? AND id NOT IN (SELECT id FROM records WHERE kind='assistant_chat' AND json_extract(body,'$.owner_id')=? ORDER BY updated_at DESC LIMIT 25)").bind(user.id,user.id).run();
    return json({...answer,conversation_id:chat.id,message_count:chat.messages.length,context:chat.context});
   }
   throw problem('Assistant endpoint not found',404);
  }
  if(path==='/api/snapshot'){
   const fleet=await initialize(db),tasks=await list(db,'task'),members=(await db.prepare('SELECT id,email,name,role FROM members ORDER BY created_at').all()).results;
   const activity=(await db.prepare('SELECT actor,action,target,created_at FROM audit ORDER BY created_at DESC LIMIT 30').all()).results;
   return json({user,fleet:withLive(fleet,env),tasks,members,activity,scenarios:SCENARIOS,server_time:now(),local:!!env.LOCAL_MODE,demo:!!env.DEMO,live:env.LIVE?{enabled:true,mode:env.LIVE.rig.mode,motor_id:'MG-RIG'}:{enabled:false}});
  }
  if(path==='/api/live'&&request.method==='GET'){
   if(!env.LIVE)return json({enabled:false,hint:'Start the platform with --hardware (ESP32 on USB) or --rig-sim (virtual rig).'});
   return json({enabled:true,broker:env.LIVE.rig.url,network:env.LIVE.rig.network,...env.LIVE.store.state({since:Number(url.searchParams.get('since')||0),window:Math.min(3600,Math.max(60,Number(url.searchParams.get('window')||600)))})});
  }
  if(path==='/api/live/command'&&request.method==='POST'){
   editor();if(!env.LIVE)throw problem('Live rig is not enabled',503);
   if(!/^(PING|STOP|RESET|SIM [a-z]+)$/i.test(String(body.command||'').trim()))throw problem('Operators can send PING, STOP and RESET. Safety limits change only through approved thresholds.',403);
   const sent=env.LIVE.rig.command(body.command);
   env.LIVE.store.addEvent('command_sent','info',`${user.name} sent ${sent}`);await audit(db,user,'Rig command',sent);return json({ok:true,sent});
  }
  if(path==='/api/simulation'&&request.method==='POST'){
   editor();const f=await initialize(db);if(body.action==='run')f.running=true;else if(body.action==='pause')f.running=false;else if(body.action==='tick'){
    if(!f.running||now()<f.next_tick)return json({advanced:false});f.next_tick=now()+1800;
    for(const m of f.motors){for(const e of advanceMotor(m,12))f.events.unshift({...e,id:uuid(),motor_id:m.id,motor:m.name,source:'simulated'});}
   }else if(body.action==='advance'){for(const m of f.motors)for(const e of advanceMotor(m,12))f.events.unshift({...e,id:uuid(),motor_id:m.id,motor:m.name,source:'simulated'});}
   else if(body.action==='scenario'){const m=f.motors.find(m=>m.id===body.motor_id);if(!m||!SCENARIOS[body.scenario])throw problem('Unknown motor or scenario');m.scenario=body.scenario;if(m.scenario==='normal'){m.airflow=1;m.load=.6;}for(const e of advanceMotor(m,12))f.events.unshift({...e,id:uuid(),motor_id:m.id,motor:m.name,source:'simulated'});await audit(db,user,'Changed scenario',m.name+': '+SCENARIOS[m.scenario]);}
   else throw problem('Unknown simulation action');refreshAlerts(f);await put(db,'fleet','fleet',f,f._revision);return json({ok:true});
  }
  if(path==='/api/alerts/feedback'&&request.method==='POST'){editor();
   const verdict=body.verdict;if(!['real','false_alarm','unsure'].includes(verdict))throw problem('verdict must be real, false_alarm or unsure');
   const id=text(body.id,80);let alert;
   if(id.startsWith('live-')&&env.LIVE){alert=env.LIVE.store.alerts().find(a=>a.id===id);if(!alert)throw problem('Alert not found',404);if(alert.status==='open')env.LIVE.store.ack(id,user.name);}
   else{const f=await initialize(db);alert=f.alerts.find(a=>a.id===id);if(!alert)throw problem('Alert not found',404);if(alert.status==='open'){alert.status='acknowledged';alert.acknowledged_by=user.name;await put(db,'fleet','fleet',f,f._revision);}}
   if(alert.verdict)throw problem('Feedback was already given for this alert',409);
   alert.verdict=verdict;
   const fb={id:'fb-'+uuid(),alert_id:id,title:alert.title,motor_id:alert.motor_id,source:alert.source,verdict,note:text(body.note,500),by:user.name,role:user.role,at:now(),alert_at:alert.created_at};
   await put(db,fb.id,'alert_feedback',fb);
   let adapted=0;if(verdict==='false_alarm'&&id.startsWith('live-')&&/behaviour|deviation/i.test(alert.title))adapted=env.LIVE.store.absorbRecent(60);
   await audit(db,user,'Alert feedback: '+verdict.replace('_',' '),alert.motor_id+' · '+alert.title,{note:fb.note,adapted});
   return json({ok:true,adapted});}
  if(path==='/api/alert-quality'&&request.method==='GET'){
   const fbs=(await db.prepare("SELECT body FROM records WHERE kind='alert_feedback' ORDER BY updated_at DESC LIMIT 1000").all()).results.map(r=>JSON.parse(r.body));
   const th=await thresholds.state(db);
   const RULE={'Cooling loss suspected':['cooling_slope',1],'Abnormal behaviour detected':['anomaly_alert',1],'Trip predicted soon':['ttl_alert_min',-1],'Operating deviation detected':['residual_alert',1],'Measurement confidence lost':['stale_s',1]};
   const defs=Object.fromEntries((await thresholds.view(db)).defs.map(d=>[d.key,d]));
   const by={};for(const f of fbs){const k=f.title;by[k]??={title:k,real:0,false_alarm:0,unsure:0,last:0};by[k][f.verdict]++;by[k].last=Math.max(by[k].last,f.at);}
   const rows=Object.values(by).map(r=>{const judged=r.real+r.false_alarm;const precision=judged?r.real/judged:null;let suggestion=null;const rule=RULE[r.title];
    if(rule&&judged>=3&&precision<0.6){const [key,dir]=rule,d=defs[key],cur=th.values[key];let next=+(Math.round(Math.min(d.max,Math.max(d.min,cur*(1+0.25*dir)))/d.step)*d.step).toFixed(4);if(next!==cur)suggestion={key,label:d.label,unit:d.unit,from:cur,to:next,reason:`Feedback: ${r.false_alarm} of ${judged} "${r.title}" alerts were false alarms (precision ${Math.round(precision*100)} %) — make the rule less sensitive`};}
    return {...r,judged,precision,suggestion};}).sort((a,b)=>b.judged-a.judged);
   return json({rules:rows,total:fbs.length,recent:fbs.slice(0,20)});}
  if(path==='/api/alerts/ack'&&request.method==='POST'&&env.LIVE&&String(body.id||'').startsWith('live-')){editor();if(!env.LIVE.store.ack(body.id,user.name))throw problem('Alert not found',404);await audit(db,user,'Acknowledged alert','Live rig');return json({ok:true});}
  if(path==='/api/alerts/ack'&&request.method==='POST'){editor();const f=await initialize(db),a=f.alerts.find(a=>a.id===body.id);if(!a)throw problem('Alert not found',404);if(a.status==='resolved')throw problem('Alert is already resolved',409);a.status='acknowledged';a.acknowledged_by=user.name;await put(db,'fleet','fleet',f,f._revision);await audit(db,user,'Acknowledged alert',a.motor);return json({ok:true});}
  if(path==='/api/twin'&&request.method==='POST'){editor();const f=await initialize(db),m=f.motors.find(m=>m.id===body.motor_id);if(!m)throw problem('Motor not found',404);const load=Number(body.load),airflow=Number(body.airflow);if(!Number.isFinite(load)||load<.1||load>1.4||!Number.isFinite(airflow)||airflow<.1||airflow>1)throw problem('Load or airflow is outside the allowed range');if(m.analysis.quality.status!=='VALID')throw problem('Restore sensor confidence first');const twin={id:uuid(),...simulateTwin(m,{load,airflow}),created_by:user.name};if(body.save){f.twins.unshift(twin);f.twins=f.twins.slice(0,30);await put(db,'fleet','fleet',f,f._revision);await audit(db,user,'Saved intervention forecast',m.name);}return json(twin);}
  if(path==='/api/twin/apply'&&request.method==='POST'){editor();const f=await initialize(db),t=f.twins.find(t=>t.id===body.id);if(!t||t.status!=='planned')throw problem('Saved plan is unavailable',409);const m=f.motors.find(m=>m.id===t.motor_id);if(m.sequence!==t.start_sequence)throw problem('Telemetry changed since this forecast. Save a fresh plan before applying.',409);if(m.analysis.quality.status!=='VALID')throw problem('Restore sensor confidence first');m.load=t.load;m.airflow=t.airflow;m.scenario='normal';t.status='applied';t.applied_at=now();t.applied_by=user.name;await put(db,'fleet','fleet',f,f._revision);await audit(db,user,'Applied simulated intervention',m.name);return json({ok:true});}
  if(path==='/api/tasks'&&request.method==='POST'){editor();const title=text(body.title,160);if(title.length<3)throw problem('Enter a task title');const f=withLive(await initialize(db),env);if(body.motor_id&&!f.motors.some(m=>m.id===body.motor_id))throw problem('Unknown motor');const id=uuid();let assignee=text(body.assignee);if(assignee&&!await db.prepare('SELECT id FROM members WHERE id=?').bind(assignee).first())throw problem('Unknown assignee');const t={id,title,motor_id:text(body.motor_id),priority:['high','medium','low'].includes(body.priority)?body.priority:'medium',assignee,status:'todo',description:text(body.description,2000),comments:[],created_by:user.name,created_at:now()};await put(db,id,'task',t);await audit(db,user,'Created maintenance task',title);return json(t,201);}
  if(path.match(/^\/api\/tasks\/[^/]+$/)&&request.method==='PATCH'){editor();const id=path.split('/').at(-1),t=await record(db,id);if(!t||!t.title)throw problem('Task not found',404);if(body.revision!==t._revision)throw problem('Task changed. Refresh before editing.',409);if(body.status){if(!['todo','in_progress','done'].includes(body.status))throw problem('Invalid task status');t.status=body.status;}if(body.assignee!==undefined){if(body.assignee&&!await db.prepare('SELECT id FROM members WHERE id=?').bind(body.assignee).first())throw problem('Unknown assignee');t.assignee=body.assignee;}if(body.comment){if(t.comments.length>=200)throw problem('This task has reached its comment limit');t.comments.push({id:uuid(),author:user.name,text:text(body.comment,1500),created_at:now()});}await put(db,id,'task',t,t._revision);await audit(db,user,'Updated maintenance task',t.title);return json({ok:true});}
  if(path==='/api/team'&&request.method==='POST'){admin();if(env.AUTH_MODE==='oidc')throw problem('Accounts and roles are managed in Keycloak (realm motorguard → Users → Role mapping).',409);const email=text(body.email).toLowerCase(),role=body.role;if(!emailValid(email)||!roles.includes(role))throw problem('Valid email and role required');const member=await db.prepare('SELECT id FROM members WHERE email=?').bind(email).first();if(member&&member.id===user.id)throw problem('You cannot change your own role here');const name=text(body.name)||email.split('@')[0];const password=env.LOCAL_MODE?text(body.password,200):null;if(env.LOCAL_MODE&&!member&&password.length<10)throw problem('A local account needs a password of at least 10 characters');const id=member?.id||uuid();
   if(member)await db.prepare('UPDATE members SET role=?,name=? WHERE id=?').bind(role,name,id).run();else await db.prepare('INSERT INTO members(id,email,name,role,password,created_at) VALUES(?,?,?,?,?,?)').bind(id,email,name,role,password?await hash(password):null,now()).run();await audit(db,user,'Updated team access',email+' · '+role);return json({ok:true,note:env.LOCAL_MODE?'Local account ready':'Role saved. The person also needs access in the hosted Site sharing settings. No invitation email was sent.'});}
  if(path==='/api/thresholds'&&request.method==='GET'){const v=await thresholds.view(db);return json({...v,device:env.LIVE?env.LIVE.store.limitsStatus():null,can_edit:['admin','manager'].includes(user.role),me:user.id});}
  if(path==='/api/thresholds'&&request.method==='POST'){manager();const r=await thresholds.submit(db,user,body);return json(r);}
  if(path.match(/^\/api\/thresholds\/proposals\/[^/]+$/)&&request.method==='POST'){manager();return json(await thresholds.decide(db,user,path.split('/').at(-1),body));}
  if(path==='/api/audit'&&request.method==='GET'){if(!['admin','manager','viewer'].includes(user.role))throw problem('Audit trail: administrators, managers and auditors',403);const rows=(await db.prepare('SELECT seq,actor,role,action,target,detail,created_at,hash FROM audit_log ORDER BY seq DESC LIMIT 300').all()).results;return json({integrity:await verifyAudit(db),entries:rows});}
  if(path==='/api/live/baseline'&&request.method==='POST'){if(!['admin','manager','engineer'].includes(user.role))throw problem('Engineer, manager or administrator required',403);if(!env.LIVE)throw problem('Live rig is not enabled',503);env.LIVE.store.relearn();await audit(db,user,'Reset learned behaviour baseline','MG-RIG');return json({ok:true});}
  if(path==='/api/evidence')return json(bench);
  if(path==='/api/ai/pmsm'&&request.method==='POST'){editor();if(!Array.isArray(body.windows)||body.windows.length<1||body.windows.length>200)throw problem('Provide 1–200 contiguous 5-second windows');const state={};for(const w of body.windows)if(!w?.inputs||!['ambient','coolant','u_d','u_q','motor_speed','i_d','i_q'].every(k=>Number.isFinite(w.inputs[k]))||(w.observed!=null&&!Number.isFinite(w.observed)))throw problem('Each window needs finite PMSM inputs and an optional finite observed winding temperature');const results=body.windows.map(w=>pmsmStep(models.temperature,models.forecast,state,w.inputs,w.observed));return json({profile:'pmsm_public_winding_v1',results,source:'client_supplied'});}
  if(path==='/api/ai/anomaly'&&request.method==='POST'){editor();if(!Array.isArray(body.features)||body.features.length!==models.anomaly.feature_names.length||!body.features.every(Number.isFinite))throw problem('Supply the exact SKAB feature vector from the documented causal adapter');const raw=scoreTree(models.anomaly.regressor,body.features),score=1/(1+Math.exp(-raw));return json({profile:'skab_process_anomaly_v1',score,anomaly:score>=models.anomaly.threshold,threshold:models.anomaly.threshold,interpretation:'Classifier score, not failure probability; SKAB profile only.'});}
  if(path==='/api/export'){const fleet=await initialize(db);let csv='motor_id,source,timestamp,temperature_c,expected_c,current_a,voltage_v,vibration_g,status\n';if(env.LIVE)for(const s of env.LIVE.store.raw.samples)csv+=['MG-RIG','measured',new Date(s.timestamp).toISOString(),s.temperature??'',s.expected??'',s.current_filtered??'','',s.vibration??'',s.a_status||''].join(',')+'\n';
   for(const m of fleet.motors)for(const s of m.history)csv+=[m.id,'simulated',new Date(s.timestamp).toISOString(),s.temperature??'',s.expected,s.current,s.voltage,s.vibration,s.status].join(',')+'\n';return new Response(csv,{headers:{'content-type':'text/csv','content-disposition':'attachment; filename="motoguard_simulated_telemetry.csv"'}});}
  throw problem('Endpoint not found',404);
 }catch(e){if(!e.status)console.error(e);return json({error:e.status?e.message:'The operation could not be completed.',detail:undefined},e.status||500);}};
 handle.init=init;return handle;
}
