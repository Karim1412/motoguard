import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveStore, RIG_CONFIG } from '../app/live.js';
import { DEFAULTS, validate, firmwareCommands } from '../app/thresholds.js';
import { newRelations, relLearn, relFinalize, relScore } from '../app/models.js';

const T = 'motorguard/MG-RIG/';
function rig({ thresholds = {}, sensors = {}, baseline = 60 } = {}) {
  let clock = 5_000_000, seq = 0;
  const store = createLiveStore({ now: () => clock, config: { ...RIG_CONFIG, BASELINE_SAMPLES: baseline } });
  store.applyThresholds({ ...DEFAULTS, warmup_s: 30, ...thresholds }, 2);
  store.ingest(T + 'gateway', JSON.stringify({ online: true, serial: true, port: 'COM1' }));
  const send = (over = {}) => {
    clock += 1000; seq += 1;
    const n = Math.sin(seq) * 0.01;
    store.ingest(T + 'telemetry', JSON.stringify({ type: 'telemetry', firmware: 'motorguard-rig-1.4', seq, uptime_ms: seq * 1000, temperature: 31 + n, ambient: 24, humidity: 50, current: 0.42 + n, current_filtered: 0.42 + n, vibration: 0.09 + n / 2, motor_state: 'FORWARD', health: 'HEALTHY', warning: 'None', fault: 'None', latched: false, startup_grace: false, sensors: { dht22: true, ds18b20: true, adxl345: true, acs712: true, ...sensors }, ...over }));
  };
  return { store, send };
}

test('Thresholds: order and range are validated; safety values become firmware SET commands', () => {
  assert.deepEqual(validate(DEFAULTS), []);
  assert.ok(validate({ ...DEFAULTS, temp_warning: 65, temp_danger: 60 }).some(e => /lower than/.test(e)));
  assert.ok(validate({ ...DEFAULTS, current_critical: 9 }).some(e => /between/.test(e)));
  assert.ok(firmwareCommands(DEFAULTS).includes('SET TEMP_DANGER 60.0'));
  assert.ok(firmwareCommands(DEFAULTS).includes('SET I_BLOCK 1.30'));
});

test('Behaviour model flags a vibration change still BELOW the fixed 0.30 g limit, and names the signal', () => {
  const { store, send } = rig();
  for (let i = 0; i < 40; i++) send();          // warm-up
  for (let i = 0; i < 70; i++) send();          // learning window
  let a = store.state().analysis;
  assert.equal(a.behaviour.state, 'scoring');
  assert.ok(a.behaviour.score < 5, 'normal running scores low: ' + a.behaviour.score);
  for (let i = 0; i < 5; i++) send({ vibration: 0.28 }); // under the fixed warning threshold
  a = store.state().analysis;
  assert.ok(a.behaviour.score >= 10, 'vibration change is far from normal: ' + a.behaviour.score);
  assert.equal(a.behaviour.parts[0].key, 'vibration');
  assert.equal(a.status, 'ALERT');
  assert.ok(store.alerts()[0].title === 'Abnormal behaviour detected');
  assert.ok(a.reasons.some(r => r.signal === 'model' && /vibration/.test(r.detail)));
  assert.ok(!a.reasons.some(r => r.detail === 'Vibration above the warning limit'), 'fixed threshold not reached');
});

test('Prediction: a rising trend gives minutes to the trip limit and alerts when close', () => {
  const { store, send } = rig({ thresholds: { ttl_alert_min: 10 } });
  for (let i = 0; i < 40; i++) send();
  for (let i = 0; i < 60; i++) send({ temperature: 50 + i * 0.05 }); // 3 °C/min, ~53 °C
  const p = store.state().analysis.prediction;
  assert.ok(p.ttl_trip_min > 1 && p.ttl_trip_min < 4, 'ttl ' + p.ttl_trip_min);
  assert.equal(store.state().analysis.status, 'ALERT');
});

test('Sensor fusion: IR sensor takes over when the DS18B20 fails (no loss of confidence)', () => {
  const { store, send } = rig({ sensors: { mlx90614: true } });
  for (let i = 0; i < 5; i++) send({ ir_temp: 30.5 });
  send({ temperature: null, ir_temp: 30.6, sensors: { dht22: true, ds18b20: false, adxl345: true, acs712: true, mlx90614: true } });
  const a = store.state().analysis;
  assert.equal(a.quality.status, 'VALID');
  assert.ok(a.quality.findings.some(f => f.type === 'fallback'));
  assert.equal(store.motor().last.temperature, 30.6);
});

test('Sensor fusion: INA reading 0 A identifies a faulty ACS712 instead of a short', () => {
  const { store, send } = rig({ sensors: { ina: true } });
  for (let i = 0; i < 4; i++) send({ motor_state: 'STOPPED', health: 'DANGER', latched: true, fault: 'Operator stop from dashboard', current: 5.5, current_filtered: 5.5, ina_current: 0.01, bus_voltage: 12.1 });
  const a = store.state().analysis;
  assert.equal(a.off_current, false);
  assert.equal(a.acs_fault, true);
  assert.equal(a.recommendations[0].code, 'acs');
});

test('Safety limits: desired vs reported drives the commands sent to the rig', () => {
  const { store, send } = rig();
  send();
  const first = store.pendingCommands();
  assert.ok(first.includes('SET TEMP_WARN 45.00') && first.at(-1) === 'LIMITS');
  store.ingest(T + 'limits', JSON.stringify({ TEMP_WARN: 45, TEMP_DANGER: 60, I_WARN: 1, I_BLOCK: 1.3, I_CRIT: 2, VIB_WARN: 0.3, VIB_DANGER: 0.8 }));
  assert.equal(store.limitsStatus().in_sync, true);
  store.applyThresholds({ ...DEFAULTS, temp_warning: 42 }, 3);
  assert.deepEqual(store.limitsStatus().pending, ['TEMP_WARN']);
  assert.deepEqual(store.pendingCommands(), ['SET TEMP_WARN 42.00', 'LIMITS']);
});

import { computeSpectrum, diagnose, syntheticWindow } from '../app/spectrum.js';

test('FFT finds a known 25 Hz tone with the right amplitude (firmware algorithm parity)', () => {
  const w = syntheticWindow({ runHz: 25, a1: 0.1, a2: 0, noise: 0 });
  const s = computeSpectrum(w.xs, w.ys, w.zs);
  assert.ok(Math.abs(s.peak_hz - 25) < 1.6, 'peak at ' + s.peak_hz);
  // x + 0.7x + 0.3x on three axes -> combined amplitude ≈ 0.1·√(1+0.49+0.09)
  assert.ok(Math.abs(s.peak_g - 0.1 * Math.sqrt(1.58)) < 0.02, 'amplitude ' + s.peak_g);
  assert.equal(s.bins.length, 32);
});

test('Vibration signature diagnosis separates unbalance, misalignment, looseness and bearing wear', () => {
  const cases = { unbalance: { a1: 0.12 }, misalignment: { a1: 0.05, a2: 0.06 }, looseness: { a1: 0.05, harmonics: 3 }, bearing: { bearing: 0.05 } };
  for (const [fault, o] of Object.entries(cases)) {
    const w = syntheticWindow({ runHz: 24.5, ...o });
    const d = diagnose(computeSpectrum(w.xs, w.ys, w.zs), { runHz: 24.5, runSource: 'tachometer', baselineRms: 0.03 });
    assert.equal(d.findings[0].fault, fault, `${fault} → ${d.summary}`);
  }
  const n = syntheticWindow({ runHz: 24.5 });
  assert.equal(diagnose(computeSpectrum(n.xs, n.ys, n.zs), { runHz: 24.5, baselineRms: 0.03 }).elevated, false);
});

test('Health trend: a steady decline projects when maintenance is due', () => {
  let clock = 9_000_000, seq = 0;
  const store = createLiveStore({ now: () => clock, config: { ...RIG_CONFIG, BASELINE_SAMPLES: 60, TREND_BUCKET_S: 10 } });
  store.applyThresholds({ ...DEFAULTS, warmup_s: 30, maint_health: 60 }, 2);
  store.ingest(T + 'gateway', JSON.stringify({ online: true, serial: true }));
  for (let i = 0; i < 400; i++) {
    clock += 1000; seq += 1;
    const temp = 31 + Math.max(0, i - 100) * 0.02;   // slow degradation after 100 s
    store.ingest(T + 'telemetry', JSON.stringify({ seq, uptime_ms: seq * 1000, temperature: temp, ambient: 24, current: 0.42, current_filtered: 0.42, vibration: 0.09, motor_state: 'FORWARD', health: 'HEALTHY', sensors: { dht22: true, ds18b20: true, adxl345: true, acs712: true } }));
  }
  const tr = store.state().analysis.trend;
  assert.ok(tr.n >= 8 && tr.slope_per_h < 0, 'declining: ' + JSON.stringify({ n: tr.n, slope: tr.slope_per_h }));
});

test('Feedback: a false alarm on a behaviour alert is absorbed into the learned normal behaviour', () => {
  const { store, send } = rig();
  for (let i = 0; i < 110; i++) send();
  for (let i = 0; i < 60; i++) send({ vibration: 0.28 });
  assert.ok(store.state().analysis.behaviour.score >= 10);
  const n = store.absorbRecent(60);
  assert.ok(n >= 50);
  send({ vibration: 0.28 });
  assert.ok(store.state().analysis.behaviour.score < 10, 'adapted score ' + store.state().analysis.behaviour.score);
});

test('Relationship model: heating normal on its own but wrong for the load is caught (joint model, not per-signal)', () => {
  const R = newRelations(['current', 'vibration', 'rise']);
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let k = 0; k < 1500; k++) {                               // healthy running at varying load: heating follows I²
    const I = 0.32 + 0.2 * (k % 300) / 300 + rnd() * 0.01;
    relLearn(R, { current: I, vibration: 0.09 + rnd() * 0.01, rise: 30 * I * I + rnd() * 0.3 });
  }
  const F = relFinalize(R, { current: 0.03, vibration: 0.015, rise: 0.6 });
  const normal = relScore(F, { current: 0.5, vibration: 0.09, rise: 30 * 0.25 });
  assert.ok(normal.score < 3, 'normal point ' + normal.score);
  // 8 °C rise is a normal value (seen at high load), but the load is low: the model expects ≈ 3.5 °C
  const r = relScore(F, { current: 0.34, vibration: 0.09, rise: 8 });
  const sdRise = Math.sqrt(R.C[2][2] / (R.n - 1)), meanRise = R.mean[2];
  assert.ok(Math.abs(8 - meanRise) / sdRise < 2, 'rise alone is within 2σ of normal');
  assert.equal(r.drivers[0].key, 'rise');
  assert.ok(Math.abs(r.drivers[0].expected - 30 * 0.34 * 0.34) < 1, 'expected rise ' + r.drivers[0].expected);
  assert.ok(r.score >= 5, 'relationship score ' + r.score);
  assert.ok(r.drivers[0].from.includes('current'));
  // and the store builds the model from healthy running
  const { store, send } = rig();
  for (let i = 0; i < 110; i++) send();
  assert.deepEqual(store.state().analysis.relations.keys, ['current', 'vibration', 'rise']);
});

function cyclingRig() {
  const r = rig({ sensors: { ina: true }, baseline: 60 });
  let t = 0;
  const cycle = (loadedS, unloadedS, scale = 1) => {
    const period = loadedS + unloadedS, cur = (t % period) < loadedS ? 0.62 : 0.35; t++;
    r.send({ current: cur * scale, current_filtered: cur * scale, ina_current: cur * scale, bus_voltage: 12 });
  };
  return { ...r, cycle };
}

test('Duty-cycle model: learns loaded/unloaded cycling, then flags the air-leak signature and its energy cost', () => {
  const { store: cfg, cycle } = cyclingRig();
  for (let i = 0; i < 40; i++) cycle(20, 40);                    // warm-up
  for (let i = 0; i < 1000; i++) cycle(20, 40);                  // fit + 15 min baseline (default config)
  let d = cfg.state().analysis.duty;
  assert.equal(d.mode, 'cycling');
  assert.ok(Math.abs(d.baseline.duty - 1 / 3) < 0.05, 'baseline duty ' + d.baseline.duty);
  assert.ok(Math.abs(d.baseline.rate_h - 60) < 6, 'baseline rate ' + d.baseline.rate_h);
  assert.equal(d.findings.length, 0, 'healthy cycling raises nothing: ' + JSON.stringify(d.findings));
  for (let i = 0; i < 660; i++) cycle(40, 20);                   // same demand pattern, loaded twice as long
  d = cfg.state().analysis.duty;
  assert.ok(d.findings.some(f => f.code === 'leak'), JSON.stringify(d.findings));
  assert.ok(d.energy.excess_pct > 15 && d.energy.duty_pct > d.energy.efficiency_pct, JSON.stringify(d.energy));
  assert.ok(d.energy.plant.extra_cost_year > 1000, 'cost ' + d.energy.plant.extra_cost_year);
  const a = cfg.state().analysis;
  assert.ok(a.recommendations.some(r => r.code === 'leak'));
  assert.notEqual(a.status, 'NORMAL');
});

test('Duty-cycle model: short-cycling and efficiency loss are told apart from a leak', () => {
  const c = cyclingRig();
  for (let i = 0; i < 1040; i++) c.cycle(20, 40);
  for (let i = 0; i < 660; i++) c.cycle(5, 10);                  // same duty, 4× the cycles
  let d = c.store.state().analysis.duty;
  assert.ok(d.findings.some(f => f.code === 'short'), JSON.stringify(d.findings));
  assert.ok(!d.findings.some(f => f.code === 'leak'));
  const e = cyclingRig();
  for (let i = 0; i < 1040; i++) e.cycle(20, 40);
  for (let i = 0; i < 660; i++) e.cycle(20, 40, 1.18);           // same cycles, 18 % more current (drag)
  d = e.store.state().analysis.duty;
  assert.ok(d.findings.some(f => f.code === 'energy'), JSON.stringify(d));
  assert.ok(!d.findings.some(f => f.code === 'leak'));
  assert.ok(d.energy.efficiency_pct > 10 && Math.abs(d.energy.duty_pct) < 5, JSON.stringify(d.energy));
});

test('Health trend: a recent decline after a long healthy history is still forecast', () => {
  let clock = 9_000_000, seq = 0;
  const store = createLiveStore({ now: () => clock, config: { ...RIG_CONFIG, BASELINE_SAMPLES: 60, TREND_BUCKET_S: 10 } });
  store.applyThresholds({ ...DEFAULTS, warmup_s: 30, maint_health: 60 }, 2);
  store.ingest(T + 'gateway', JSON.stringify({ online: true, serial: true }));
  const raw = store.raw;
  // 200 healthy points, then 40 points falling 0.5/point (one point per 10 s)
  for (let i = 0; i < 240; i++) raw.trend.push({ t: clock + i * 10000, health: i < 200 ? 99 + (i % 2) : 99 - (i - 200) * 0.5, anomaly: null, rms: 0.09 });
  clock += 240 * 10000;
  for (let i = 0; i < 3; i++) { clock += 1000; seq += 1; store.ingest(T + 'telemetry', JSON.stringify({ seq, uptime_ms: seq * 1000, temperature: 31, ambient: 24, current: 0.42, current_filtered: 0.42, vibration: 0.09, motor_state: 'FORWARD', health: 'HEALTHY', sensors: { dht22: true, ds18b20: true, adxl345: true, acs712: true } })); }
  const tr = store.state().analysis.trend;
  assert.equal(tr.window, 'recent');
  assert.ok(Number.isFinite(tr.eta_h) && tr.r2 > 0.9, JSON.stringify({ eta: tr.eta_h, r2: tr.r2 }));
  // 79.5 now, falling 180 points/h → 60 in ≈ 0.11 h
  assert.ok(tr.eta_h > 0.05 && tr.eta_h < 0.2, 'eta ' + tr.eta_h);
});

test('Health trend: health already below the maintenance level says "due now", never "no maintenance"', () => {
  let clock = 9_000_000;
  const store = createLiveStore({ now: () => clock, config: { ...RIG_CONFIG, TREND_BUCKET_S: 10 } });
  store.applyThresholds({ ...DEFAULTS, maint_health: 60 }, 2);
  for (let i = 0; i < 100; i++) store.raw.trend.push({ t: clock + i * 10000, health: Math.max(50, 99 - i * 0.6), anomaly: null, rms: 0.09 });
  store.tick();
  const a = store.state().analysis;
  assert.equal(a.trend.due, true);
  assert.ok(a.reasons.some(r => /plan maintenance now/.test(r.detail)));
  assert.ok(a.recommendations.some(r => r.code === 'trend'));
});
