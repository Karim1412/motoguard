import fs from 'node:fs';
import {sensorIntegrity} from '../app/engine.js';
const trace=JSON.parse(fs.readFileSync(new URL('../data/dc_temperature_trace.json',import.meta.url)));
// Only temperature findings are assessed. No vibration channel is manufactured.
const detect=(h,s)=>sensorIntegrity(h,s,s.timestamp).findings.filter(f=>f.sensor==='temperature');
const audit=trace.rows.map((s,i)=>({index:i,flags:detect(trace.rows.slice(Math.max(0,i-12),i),s)})).filter(r=>r.flags.length);
const cases=[];
for(let i=20;i<trace.rows.length;i+=5){
 const h=structuredClone(trace.rows.slice(i-12,i)),s=structuredClone(trace.rows[i]);
 for(const kind of ['missing','range','spike','stuck']){
  const history=structuredClone(h),sample={...s};
  if(kind==='missing')sample.temperature=null;
  if(kind==='range')sample.temperature=500;
  if(kind==='spike')sample.temperature=history.at(-1).temperature+20;
  if(kind==='stuck'){for(const r of history)r.temperature=history.at(-1).temperature;sample.temperature=history.at(-1).temperature;}
  cases.push({index:i,kind,detected:detect(history,sample).some(f=>f.type===kind)});
 }
}
const report={source:trace.source,file_sha256:trace.file_sha256,scope:trace.scope,unmodified_samples:trace.rows.length,unmodified_flagged:audit.length,unmodified_findings:audit,corruption_cases:cases.length,corruption_detected:cases.filter(c=>c.detected).length,by_type:Object.fromEntries(['missing','range','spike','stuck'].map(kind=>[kind,{cases:cases.filter(c=>c.kind===kind).length,detected:cases.filter(c=>c.kind===kind&&c.detected).length}])),limits:'Corruption is injected, not a labelled physical fault. Unmodified traces are not certified fault-free. No sensor-fault accuracy, recall or false-positive rate is inferred.',summary:`Audited ${trace.rows.length} measured temperature samples; ${audit.length} flagged. ${cases.filter(c=>c.detected).length}/${cases.length} injected corruption checks detected. Physical sensor-fault recall remains unmeasured.`};
fs.writeFileSync(new URL('../models/sensor_validation.json',import.meta.url),JSON.stringify(report,null,2));console.log(report.summary);
