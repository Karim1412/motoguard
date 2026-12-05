import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveStore, RIG_CONFIG } from '../app/live.js';

const T = 'motorguard/MG-RIG/';
function rig(config = {}) {
  let clock = 1_000_000;
  const store = createLiveStore({ now: () => clock, config: { ...RIG_CONFIG, WARMUP_S: 10, ...config } });
  let seq = 0;
  const send = (over = {}) => {
    clock += 1000; seq += 1;
    store.ingest(T + 'telemetry', JSON.stringify({ type: 'telemetry', seq, uptime_ms: seq * 1000, temperature: 30, ambient: 24, humidity: 50, current: 0.4, current_filtered: 0.4, vibration: 0.1, motor_state: 'FORWARD', health: 'HEALTHY', warning: 'None', fault: 'None', latched: false, startup_grace: false, sensors: { dht22: true, ds18b20: true, adxl345: true, acs712: true }, ...over }));
  };
  return { store, send, advance: ms => { clock += ms; } };
}

test('Measured telemetry becomes a NORMAL live motor with history and no alert', () => {
  const { store, send } = rig();
  store.ingest(T + 'gateway', JSON.stringify({ online: true, serial: true, port: 'COM11' }));
  for (let i = 0; i < 30; i++) send();
  const m = store.motor();
  assert.equal(m.id, 'MG-RIG');
  assert.equal(m.analysis.status, 'NORMAL');
  assert.equal(m.analysis.health, 100);
  assert.equal(m.last.voltage, null); // not fitted, never invented
  assert.ok(m.history.length >= 5);
  assert.equal(store.alerts().length, 0);
  assert.ok(store.state().notifications.some(n => n.title === 'Rig connected'));
});

test('Rising temperature with flat current after warm-up raises a cooling-loss alert', () => {
  const { store, send } = rig();
  for (let i = 0; i < 30; i++) send();
  for (let i = 0; i < 60; i++) send({ temperature: 30 + i * 0.05 }); // 3 degC/min, current unchanged
  const s = store.state();
  assert.equal(s.analysis.status, 'ALERT');
  assert.equal(s.analysis.cooling_confirmed, true);
  assert.equal(store.alerts()[0].title, 'Cooling loss suspected');
  assert.ok(s.notifications.some(n => n.level === 'critical'));
});

test('A latched firmware fault is an ALERT and a missing sensor makes it LIMITED with no health', () => {
  const { store, send } = rig();
  for (let i = 0; i < 5; i++) send();
  send({ motor_state: 'STOPPED', health: 'DANGER', fault: 'Motor blockage detected', latched: true });
  assert.equal(store.state().analysis.status, 'ALERT');
  assert.equal(store.alerts()[0].title, 'Protection stopped the motor');
  send({ temperature: null, sensors: { dht22: true, ds18b20: false, adxl345: true, acs712: true }, motor_state: 'STOPPED', health: 'DANGER', latched: true });
  const a = store.state().analysis;
  assert.equal(a.status, 'LIMITED');
  assert.equal(a.health, null);
});

test('Telemetry silence is detected as stale data', () => {
  const { store, send, advance } = rig();
  for (let i = 0; i < 5; i++) send();
  advance(8000); store.tick();
  assert.equal(store.state().analysis.status, 'LIMITED');
  assert.equal(store.state().link.streaming, false);
});

test('Live alerts can be acknowledged once and duplicate packets are ignored', () => {
  const { store, send } = rig();
  send(); send({ motor_state: 'STOPPED', health: 'DANGER', fault: 'Operator stop from dashboard', latched: true });
  const before = store.raw.samples.length;
  store.ingest(T + 'telemetry', JSON.stringify({ ...store.raw.samples.at(-1), type: 'telemetry' }));
  assert.equal(store.raw.samples.length, before);
  const id = store.alerts()[0].id;
  assert.equal(store.ack(id, 'tester'), true);
  assert.equal(store.alerts()[0].status, 'acknowledged');
});

test('Current flowing while the motor is commanded off raises a safety alert', () => {
  const { store, send } = rig();
  for (let i = 0; i < 4; i++) send({ motor_state: 'STOPPED', health: 'DANGER', fault: 'ADXL345 not detected', latched: true, current: 5.5, current_filtered: 5.5 });
  const a = store.state().analysis;
  assert.equal(a.status, 'ALERT');
  assert.equal(a.off_current, true);
  assert.equal(store.alerts()[0].title, 'Current while the motor is off');
  assert.equal(a.recommendations[0].code, 'safety');
});

test('A Wi-Fi link counts as connected without USB and is reported in the link state', () => {
  const { store, send } = rig();
  store.ingest(T + 'gateway', JSON.stringify({ online: true, serial: false, port: null }));
  assert.equal(store.state().link.connected, false);
  store.ingest(T + 'link', JSON.stringify({ online: true, via: 'wifi', ip: '192.168.1.50', ssid: 'Lab', rssi: -58 }));
  send();
  const link = store.state().link;
  assert.equal(link.connected, true);
  assert.equal(link.wifi, true);
  assert.equal(link.usb, false);
  assert.match(link.via, /Wi-Fi 192\.168\.1\.50/);
  assert.ok(store.state().notifications.some(n => n.title === 'Rig connected'));
  store.ingest(T + 'link', JSON.stringify({ online: false, via: 'wifi' }));
  assert.equal(store.state().link.connected, false);
  assert.ok(store.state().notifications.some(n => n.title === 'Rig disconnected'));
});
