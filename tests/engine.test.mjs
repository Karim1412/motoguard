import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {pmsmStep,scoreTree,newMotor,advanceMotor,sensorIntegrity,simulateTwin} from '../app/engine.js';
const read=n=>JSON.parse(fs.readFileSync(new URL('../models/'+n+'.json',import.meta.url)));
test('PMSM and forecast reproduce Python on 320 held-out chronological windows',()=>{
 const temp=read('temperature'),forecast=read('forecast');let state={},last;
 for(const r of read('parity')){if(last!==r.profile){state={};last=r.profile;}const p=pmsmStep(temp,forecast,state,r.inputs,r.observed);assert.ok(Math.abs(p.expected-r.temperature)<1e-8);assert.ok(Math.abs(p.forecast60-r.forecast)<1e-8);}
});
test('Healthy reference is independent of observed target; missing observations do not produce a forecast',()=>{
 const r=read('parity')[0],temp=read('temperature'),forecast=read('forecast');const a=pmsmStep(temp,forecast,{},r.inputs,20),b=pmsmStep(temp,forecast,{},r.inputs,100);assert.equal(a.expected,b.expected);assert.notEqual(a.forecast60,b.forecast60);assert.equal(pmsmStep(temp,forecast,{},r.inputs,null).forecast60,null);
});
test('SKAB runtime probability matches Python exported trees',()=>{
 const model=read('anomaly');for(const row of read('anomaly_parity'))assert.ok(Math.abs(1/(1+Math.exp(-scoreTree(model.regressor,row.features)))-row.score)<1e-10);
});
test('Measured train/validation/calibration/test profile IDs are disjoint',()=>{
 const split=read('forecast_metrics').split,all=Object.values(split).flat();assert.equal(new Set(all).size,all.length);const a=read('anomaly_split');const ids=Object.values(a).flat();assert.equal(new Set(ids).size,ids.length);
});
test('Missing and frozen sensors suppress health rather than report healthy',()=>{
 for(const scenario of ['missing','stuck']){const m=newMotor('TEST','Bench',scenario);advanceMotor(m,15);assert.equal(m.analysis.status,'LIMITED');assert.equal(m.analysis.health,null);assert.equal(m.recommendations[0].code,'sensor');}
});
test('Stale, future, duplicate, spike and out-of-range values fail data quality',()=>{
 const m=newMotor('TEST','Bench'),s={...m.last};assert.equal(sensorIntegrity([],s,s.timestamp+16000).status,'LIMITED');assert.equal(sensorIntegrity([],s,s.timestamp-6000).status,'LIMITED');assert.equal(sensorIntegrity([s],s).status,'LIMITED');assert.ok(sensorIntegrity([s],{...s,timestamp:s.timestamp+5000,temperature:s.temperature+20}).findings.some(f=>f.type==='spike'));assert.ok(sensorIntegrity([],{...s,voltage:100}).findings.some(f=>f.type==='range'));
});
test('Cooling loss reaches an explained alert; nominal operation remains normal',()=>{
 const normal=newMotor('TEST','Bench'),cool=newMotor('TEST','Bench','cooling');advanceMotor(normal,120);advanceMotor(cool,120);assert.equal(normal.analysis.status,'NORMAL');assert.equal(cool.analysis.status,'ALERT');assert.ok(cool.analysis.reasons.some(r=>r.signal==='temperature'));assert.ok(cool.recommendations.some(r=>r.code==='cooling'));
});
test('Power events occur on edges, with manual restart advice',()=>{
 const m=newMotor('TEST','Bench');m.scenario='outage';assert.equal(advanceMotor(m,12).filter(e=>e.type==='outage').length,1);assert.equal(advanceMotor(m,12).length,0);m.scenario='normal';const events=advanceMotor(m,12);assert.equal(events[0].type,'supply_restored');assert.match(events[0].message,/Manual restart/);
});
test('Twin preview does not mutate the asset or its measurements',()=>{
 const m=newMotor('TEST','Bench','cooling');advanceMotor(m,60);const before=JSON.stringify(m),t=simulateTwin(m,{load:.4,airflow:1});assert.equal(JSON.stringify(m),before);assert.ok(t.projected_difference>0);assert.equal(t.points.length,121);assert.equal(t.source,'simulated');
});
