export const SENSOR_KEYS=['temperature','ambient','current','voltage','vibration','speed'];
export const SCENARIOS={normal:'Normal operation',cooling:'Cooling loss',overload:'Conveyor overload',vibration:'Vibration increase',voltage:'Voltage sag',outage:'Power outage',missing:'Temperature sensor disconnected',stuck:'Temperature sensor frozen',spike:'Temperature sensor spike'};
export const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
export const mean=a=>a.reduce((s,v)=>s+v,0)/Math.max(1,a.length);
// Allow a few ULPs at split boundaries for exp() differences between Python and V8.
export function scoreTree(model,x,expFeature=-1){let total=model.base;for(const tree of model.trees){let i=0;for(let safety=0;safety<100;safety++){const n=tree[i];if(n[0]){total+=n[5];break;}i=!Number.isFinite(x[n[1]])?(n[6]?n[3]:n[4]):x[n[1]]<=n[2]+(n[1]===expFeature?4*Number.EPSILON*Math.max(1,Math.abs(n[2])):0)?n[3]:n[4];}}return total;}
export function pmsmStep(model,forecast,state,input,observed){
 const keys=['ambient','coolant','u_d','u_q','motor_speed','i_d','i_q'];for(const k of keys)if(!Number.isFinite(input[k]))throw Error('Missing PMSM input: '+k);
 const [ambient,coolant,ud,uq,speed,id,iq]=keys.map(k=>input[k]),current=Math.hypot(id,iq),product=ud*id+uq*iq;
 const smooth=[current*current,Math.abs(speed),Math.abs(product),coolant,ambient];
 state.count=(state.count||0)+1;const elapsed=state.count*5;
 if(!state.avgs)state.avgs=[30,120,600,1800].map(()=>[...smooth]);else [30,120,600,1800].forEach((tau,j)=>{const a=Math.exp(-5/tau);state.avgs[j]=smooth.map((v,i)=>a*state.avgs[j][i]+(1-a)*v);});
 const changes=state.prev?[current-state.prev[0],speed-state.prev[1]]:[0,0];state.prev=[current,speed];
 const x=[ambient,coolant,ud,uq,speed,id,iq,current,Math.hypot(ud,uq),Math.abs(speed),current*current,product,Math.abs(product),...state.avgs.flat(),Math.exp(-elapsed/300),Math.exp(-elapsed/1800),...changes];
 const a=Math.exp(-5/model.thermal.tau_s);state.ref=a*(state.ref??coolant)+(1-a)*coolant;
 const s=Math.abs(speed)/5000,basis=[1,ambient-coolant,current*current/10000,s,s*s,Math.abs(product)/20000];
 state.basis=basis.map((v,i)=>a*(state.basis?.[i]||0)+(1-a)*v);
 const reference=state.ref+state.basis.reduce((sum,v,i)=>sum+v*model.thermal.coefficients[i],0);
 const predicted=reference+scoreTree(model.regressor,[...x,reference,reference-coolant]);
 const outside=keys.filter(k=>input[k]<model.envelope[k][0]||input[k]>model.envelope[k][1]);state.ood=state.ood||outside.length>0;
 let future=null;
 if(Number.isFinite(observed)){
  const h=state.targets||[];const lag=h.length>=12?h[h.length-12]:(h[0]??observed);const alpha=1-Math.exp(-5/60);state.targetEma=state.targetEma===undefined?observed:alpha*observed+(1-alpha)*state.targetEma;
  if(forecast)future=observed+scoreTree(forecast,[...x,observed,observed-lag,state.targetEma,observed-reference],33);
  state.targets=[...h.slice(-11),observed];
 }
 return {expected:predicted,reference,forecast60:future,lower:predicted+model.bands[0],upper:predicted+model.bands[1],initialized:elapsed>=600,outside,history_outside:!!state.ood,target:'stator_winding',profile:'pmsm_public_winding_v1'};
}
export function sensorIntegrity(history,sample,now=sample.timestamp){
 const limits={temperature:[-20,180],ambient:[-20,70],current:[0,20],voltage:[0,30],vibration:[0,15],speed:[0,15000]};const findings=[];
 for(const key of SENSOR_KEYS){const v=sample[key];if(!Number.isFinite(v))findings.push({sensor:key,type:'missing',reason:'No usable reading'});else if(v<limits[key][0]||v>limits[key][1])findings.push({sensor:key,type:'range',reason:'Outside the configured 12 V sensor range'});}
 if(!Number.isFinite(sample.timestamp)||now-sample.timestamp>15000||sample.timestamp-now>5000)findings.push({sensor:'timestamp',type:'stale',reason:'Telemetry is stale or clock is inconsistent'});
 const last=history.at(-1);if(last&&sample.timestamp<=last.timestamp)findings.push({sensor:'timestamp',type:'order',reason:'Duplicate or out-of-order telemetry'});
 if(last&&Number.isFinite(sample.temperature)&&Number.isFinite(last.temperature)&&sample.timestamp-last.timestamp<=6000&&Math.abs(sample.temperature-last.temperature)>4)findings.push({sensor:'temperature',type:'spike',reason:'Temperature changed by more than 4°C in one sample'});
 const recent=[...history.slice(-11),sample];
 if(recent.length>=12&&recent.every(s=>Number.isFinite(s.temperature))&&Math.max(...recent.map(s=>s.temperature))-Math.min(...recent.map(s=>s.temperature))<1e-6&&recent.some(s=>s.current>.2))findings.push({sensor:'temperature',type:'stuck',reason:'Temperature is unchanged across 12 active samples'});
 return {status:findings.length?'LIMITED':'VALID',score:findings.length?null:100,findings,checked:SENSOR_KEYS.length};
}
export function recommendations(motor){
 const a=motor.analysis,s=motor.last;if(!a||!s)return [];
 if(a.quality.status==='LIMITED')return [{code:'sensor',priority:1,title:'Restore measurement confidence',reason:a.quality.findings.map(f=>f.sensor+': '+f.reason).join('; '),steps:['Inspect the indicated sensor and its connection.','Check timestamps and compare with an independent measurement.','Resume condition assessment after valid readings return.'],evidence:'Data-quality rule; no motor-health conclusion.'}];
 const out=[];
 if(s.voltage<9)out.push({code:'power',priority:1,title:'Review supply before restarting',reason:`Supply is ${s.voltage.toFixed(1)} V; nominal is 12 V.`,steps:['Inspect the recorded supply event.','Confirm stable voltage and inspect the conveyor before manual restart.','Follow the site restart procedure; MotoGuard does not control the contactor.'],evidence:'Configured voltage threshold.'});
 if(a.residual>4)out.push({code:'cooling',priority:1,title:'Inspect cooling and load',reason:`Surface temperature is ${a.residual.toFixed(1)}°C above the simulation reference.`,steps:['Inspect fan rotation and airflow.','Check obstruction, mechanical load and ambient conditions.','Compare the intervention forecast with subsequent readings.'],evidence:'Thermal deviation suggests an inspection; it does not diagnose a blocked fan.'});
 if(s.current>3)out.push({code:'load',priority:2,title:'Inspect conveyor resistance',reason:`Current is ${s.current.toFixed(2)} A.`,steps:['Inspect belt alignment and mechanical resistance.','Review the drive rating and load history.'],evidence:'Configured prototype current threshold.'});
 if(s.vibration>.7)out.push({code:'vibration',priority:2,title:'Inspect mechanical vibration',reason:`Vibration RMS is ${s.vibration.toFixed(2)} g.`,steps:['Inspect mounting, alignment and conveyor rollers.','Compare vibration at the same speed and load.'],evidence:'Configured demo threshold; not an ISO vibration severity class.'});
 return out;
}
export function analyzeMotor(motor,sample){
 const quality=sensorIntegrity(motor.history,sample,sample.timestamp),expected=motor.reference;
 const residual=Number.isFinite(sample.temperature)?sample.temperature-expected:null;
 const thermal=residual===null?0:clamp((residual-2)/12,0,1),vibration=clamp((sample.vibration-.28)/1.2,0,1),electrical=clamp(Math.max((sample.current-2.5)/2,(10.5-sample.voltage)/10.5),0,1);
 const instant=Math.max(thermal,vibration,electrical);motor.persistence=quality.status==='VALID'&&instant>.45?(motor.persistence||0)+1:0;
 const status=quality.status==='LIMITED'?'LIMITED':motor.persistence>=3?'ALERT':instant>.2?'WATCH':'NORMAL';
 const health=quality.status==='LIMITED'?null:Math.round(clamp(100-50*thermal-25*vibration-25*electrical,0,100));
 const reasons=[];if(residual>2)reasons.push({signal:'temperature',observed:sample.temperature,reference:expected,detail:'Above expected heating'});if(sample.vibration>.4)reasons.push({signal:'vibration',observed:sample.vibration,reference:.28,detail:'Vibration above the demo reference'});if(sample.voltage<10.5)reasons.push({signal:'voltage',observed:sample.voltage,reference:12,detail:'Supply voltage below the configured reference'});if(sample.current>2.5)reasons.push({signal:'current',observed:sample.current,reference:2.5,detail:'Current above the configured reference'});
 return {status,health,quality,residual,expected,risk:quality.status==='VALID'?Math.round(instant*100):null,reasons,confidence:quality.status==='VALID'?'Simulation reference':'Insufficient sensor confidence',model:'dc12v_physics_simulation_v1',health_note:'Transparent priority index, not remaining life or failure probability.'};
}
export function newMotor(id,name,scenario='normal',criticality='high'){
 const m={id,name,location:'Prototype lab',profile:'dc12v_surface_sim_v1',criticality,scenario,load:.6,airflow:1,clock:Date.now()-600000,temperature:25,reference:25,history:[],persistence:0,version:0};
 advanceMotor(m,120,true);m.scenario=scenario;return m;
}
export function advanceMotor(motor,steps=12,initial=false){
 const events=[];for(let i=0;i<steps;i++){
  const old=motor.last;motor.clock+=5000;motor.sequence=(motor.sequence||0)+1;const n=motor.sequence,scenario=initial?'normal':motor.scenario,noise=.012*Math.sin(n*1.73+motor.id.length);
  const load=scenario==='overload'?1.35:motor.load,air=scenario==='cooling'?.15:motor.airflow;const outage=scenario==='outage',voltage=outage?0:scenario==='voltage'?7.8:12+.05*Math.sin(n/8);
  const current=outage?0:.4+2.5*load+noise,speed=outage?0:Math.max(0,1200-230*load+25*Math.sin(n/15));const ambient=25+.2*Math.sin(n/80);
  const power=voltage*current;const eq=ambient+power*.7/Math.max(.25,air),tau=180/Math.max(.4,air);motor.temperature+=(eq-motor.temperature)*(1-Math.exp(-5/tau));
  const eqRef=ambient+power*.7;motor.reference+=(eqRef-motor.reference)*(1-Math.exp(-5/180));
  let temperature=motor.temperature+noise;if(scenario==='missing')temperature=null;if(scenario==='stuck')temperature=motor.frozen??(motor.frozen=old?.temperature??temperature);else motor.frozen=null;if(scenario==='spike'&&i===0)temperature+=18;
  const sample={timestamp:motor.clock,sequence:n,temperature,ambient,current,voltage,speed,vibration:scenario==='vibration'?1.25+noise:.14+.16*load+Math.abs(noise),source:'simulated'};
  motor.analysis=analyzeMotor(motor,sample);motor.last=sample;motor.history.push({...sample,expected:motor.reference,status:motor.analysis.status,health:motor.analysis.health});motor.history=motor.history.slice(-720);
  if(old&&old.voltage>=10.5&&voltage<10.5)events.push({type:voltage<1?'outage':'voltage_sag',message:`Supply fell to ${voltage.toFixed(1)} V`,timestamp:motor.clock});
  if(old&&old.voltage<10.5&&voltage>=10.5)events.push({type:'supply_restored',message:'Supply restored. Manual restart inspection recommended.',timestamp:motor.clock});
 }motor.recommendations=recommendations(motor);return events;
}
export function simulateTwin(motor,{load,airflow,horizon=600}){
 if(motor.analysis?.quality.status!=='VALID')throw Error('Restore valid sensor data before planning an intervention.');
 if(!Number.isFinite(load)||load<.1||load>1.4||!Number.isFinite(airflow)||airflow<.1||airflow>1)throw Error('Invalid scenario settings');
 const currentAir=motor.scenario==='cooling'?.15:motor.airflow,currentLoad=motor.scenario==='overload'?1.35:motor.load;let base=motor.last.temperature,action=base;const points=[];
 for(let t=0;t<=horizon;t+=5){if(t){const amb=motor.last.ambient;const equilibrium=(l,a)=>amb+12*(.4+2.5*l)*.7/Math.max(.25,a);base+=(equilibrium(currentLoad,currentAir)-base)*(1-Math.exp(-5/(180/Math.max(.4,currentAir))));action+=(equilibrium(load,airflow)-action)*(1-Math.exp(-5/(180/Math.max(.4,airflow))));}points.push({t,baseline:base,action});}
 return {motor_id:motor.id,created_at:Date.now(),start_sequence:motor.sequence,start_sim_time:motor.clock,load,airflow,horizon,points,projected_difference:base-action,source:'simulated',model:'dc12v_first_order_twin_v1',status:'planned',assumptions:['Constant 12 V supply and ambient','Assumed cooling response','No physical intervention validation']};
}
