import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveStore, RIG_CONFIG } from '../app/live.js';
import { DEFAULTS, validate, firmwareCommands } from '../app/thresholds.js';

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
