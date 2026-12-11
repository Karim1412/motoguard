// MotorGuard rig gateway
//
//   ESP32 --USB serial--> gateway --MQTT--> broker --MQTT--> platform / any MQTT client
//                              <--MQTT cmd-- dashboard buttons
//
// Topics (DEVICE = MG-RIG):
//   motorguard/MG-RIG/telemetry   JSON, 1 Hz, retained
//   motorguard/MG-RIG/event       JSON, protection events
//   motorguard/MG-RIG/ack         JSON, command replies
//   motorguard/MG-RIG/hello       JSON, firmware banner, retained
//   motorguard/MG-RIG/gateway     JSON {online, serial, port}, retained (+ last will)
//   motorguard/MG-RIG/cmd         text: PING | STOP | RESET | VERBOSE 0|1   (SIM ... in simulation)
//   motorguard/MG-RIG/alert       JSON, alerts/notifications published by the platform
//
// Standalone:  node scripts/rig.mjs [--serial COM11] [--sim] [--mqtt-port 1883] [--bind 0.0.0.0]
// From the platform: started by scripts/server.mjs with --hardware or --rig-sim.

import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeSpectrum, syntheticWindow } from '../app/spectrum.js';

export const DEVICE = 'MG-RIG';
export const TOPIC = `motorguard/${DEVICE}`;
const ALLOWED = /^(PING|STOP|RESET|LIMITS|VERBOSE [01]|SET (TEMP_WARN|TEMP_DANGER|I_WARN|I_BLOCK|I_CRIT|VIB_WARN|VIB_DANGER) \d{1,3}(\.\d{1,3})?|SIM (normal|cooling|blockage|sensor|vibration|hot|sag|stall|acsfault|misalign|looseness|bearing|wear|cycling|leak|shortcycle|drag))$/i;
const ESP_VENDORS = ['10C4', '1A86', '0403', '303A', '067B'];

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), '[rig]', ...a);

// ---------------------------------------------------------------- broker
// Broker login from .env (MQTT_USER / MQTT_PASSWORD). Without it the broker is anonymous.
export function mqttAuth() {
  const password = process.env.MQTT_PASSWORD;
  return password ? { user: process.env.MQTT_USER || 'motorguard', password } : null;
}

// IPv4 addresses a device on the same Wi-Fi (or the laptop hotspot) can use.
export function lanAddresses() {
  const skip = /vethernet|virtualbox|vmware|hyper-v|loopback|docker|wsl|bluetooth/i;
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !skip.test(name) && !a.address.startsWith('169.254.')) out.push({ name, address: a.address });
  }
  const rank = n => /wi-?fi|wlan|wireless/i.test(n.name) ? 0 : n.address === '192.168.137.1' ? 1 : 2;
  return out.sort((a, b) => rank(a) - rank(b));
}

async function startBroker(port, bind, auth = null) {
  const free = await new Promise(res => {
    const probe = net.connect(port, '127.0.0.1');
    probe.once('connect', () => { probe.destroy(); res(false); });
    probe.once('error', () => res(true));
  });
  if (!free) { log(`MQTT broker already running on port ${port} — using it`); return { external: true, close() {} }; }
  const aedes = (await import('aedes')).default();
  if (auth) {
    aedes.authenticate = (client, username, password, done) => {
      const ok = username === auth.user && password && password.toString() === auth.password;
      if (!ok) log(`MQTT login refused for client ${client?.id || '?'}`);
      done(null, ok);
    };
  } else if (bind !== '127.0.0.1') log('WARNING: broker reachable on the network WITHOUT a password. Run "npm run rig:wifi" to set one.');
  // ACL: only the platform/gateway may command the rig; the rig may only publish its own topics.
  aedes.authorizePublish = (client, packet, done) => {
    const id = client?.id || '', t = packet.topic;
    if (t === `${TOPIC}/cmd` && !/^motorguard-(platform|gateway)-/.test(id)) { log(`ACL: ${id} may not publish commands`); return done(new Error('not authorised')); }
    if (/^mg-rig-/.test(id) && !t.startsWith(TOPIC + '/')) return done(new Error('not authorised'));
    done(null);
  };
  aedes.on('client', c => { if (/^mg-rig-/.test(c.id)) log(`ESP32 connected over Wi-Fi (${c.id})`); });
  aedes.on('clientDisconnect', c => { if (/^mg-rig-/.test(c.id)) log(`ESP32 Wi-Fi client disconnected (${c.id})`); });
  const server = net.createServer(aedes.handle);
  await new Promise((res, rej) => server.once('error', rej).listen(port, bind, res));
  log(`MQTT broker listening on mqtt://${bind}:${port}${auth ? ' (password required)' : ''}`);
  return { external: false, aedes, close() { server.close(); aedes.close(); } };
}

// ---------------------------------------------------------------- CSV log
function csvLogger(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const cols = ['received_at', 'seq', 'uptime_ms', 'temperature', 'ambient', 'humidity', 'current', 'current_filtered', 'vibration', 'ax', 'ay', 'az', 'motor_state', 'health', 'warning', 'fault', 'latched'];
  return msg => {
    const file = path.join(dir, `rig_${new Date().toISOString().slice(0, 10)}.csv`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, cols.join(',') + '\n');
    const row = cols.map(c => c === 'received_at' ? new Date().toISOString() : msg[c] ?? '').map(v => /[,"]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : v);
    fs.appendFile(file, row.join(',') + '\n', () => {});
  };
}

// ---------------------------------------------------------------- virtual rig
// Emits exactly the firmware's JSON lines so the full chain can be tested without hardware.
export class VirtualRig {
  constructor(onLine) {
    this.onLine = onLine; this.seq = 0; this.ev = 0; this.t0 = Date.now();
    this.temp = 27; this.amb = 24.5; this.hum = 48; this.cur = 0; this.curf = 0; this.vib = 0.06; this.volt = 12.05; this.rpm = 0;
    this.state = 'INITIALIZING'; this.health = 'WARNING'; this.warning = 'Waiting for sensors'; this.fault = 'None';
    this.latched = false; this.scenario = 'normal'; this.startAt = 0; this.dsOK = true; this.wear = 0;
    this.lim = { TEMP_WARN: 45, TEMP_DANGER: 60, I_WARN: 1.0, I_BLOCK: 1.3, I_CRIT: 2.0, VIB_WARN: 0.3, VIB_DANGER: 0.8 };
    this.hard = { TEMP_WARN: [30, 70], TEMP_DANGER: [40, 80], I_WARN: [0.2, 2.5], I_BLOCK: [0.3, 3.0], I_CRIT: [0.5, 4.0], VIB_WARN: [0.1, 1.5], VIB_DANGER: [0.2, 2.0] };
    this.line({ type: 'hello', device: DEVICE, firmware: 'motorguard-rig-sim-1.5' });
    this.event('sensors', 'info', 'Detected: MLX90614 IR, INA219 V/I, tachometer');
    this.limits();
    this.event('boot', 'info', 'Virtual rig ready; checking sensors');
    setTimeout(() => this.start(), 2500);
    this.timer = setInterval(() => this.step(), 1000);
  }
  up() { return Date.now() - this.t0; }
  line(o) { this.onLine(JSON.stringify(o)); }
  event(kind, severity, message) { this.line({ type: 'event', device: DEVICE, seq: ++this.ev, uptime_ms: this.up(), kind, severity, message, motor_state: this.state }); }
  ack(command, ok, message) { this.line({ type: 'ack', device: DEVICE, command, ok, message }); }
  limits() { this.line({ type: 'limits', device: DEVICE, ...this.lim }); }
  start() { this.state = 'FORWARD'; this.startAt = Date.now(); this.event('motor_start', 'info', 'Motor running forward; 2 s startup grace'); }
  stop(reason) { if (this.state === 'STOPPED') return; this.state = 'STOPPED'; this.latched = true; this.health = 'DANGER'; this.fault = reason; this.event('emergency_stop', 'danger', reason); }
  command(cmd) {
    const c = cmd.trim().toUpperCase();
    if (c === 'PING') return this.ack('PING', true, 'motorguard-rig-sim-1.5');
    if (c === 'LIMITS') { this.limits(); return this.ack('LIMITS', true, 'Limits reported'); }
    const set = c.match(/^SET ([A-Z_]+) (-?[0-9.]+)$/);
    if (set) {
      const [, k, v] = set; if (!this.hard[k]) return this.ack('SET', false, 'Unknown limit ' + k);
      const val = Math.min(this.hard[k][1], Math.max(this.hard[k][0], Number(v)));
      const next = { ...this.lim, [k]: val };
      if (next.TEMP_WARN >= next.TEMP_DANGER || next.I_WARN >= next.I_BLOCK || next.I_BLOCK >= next.I_CRIT || next.VIB_WARN >= next.VIB_DANGER) return this.ack('SET', false, `Refused ${k}: order warning < trip violated`);
      this.lim = next; return this.ack('SET', true, `${k}=${val.toFixed(2)}${val !== Number(v) ? ' (clamped to hard limit)' : ''}`);
    }
    if (c === 'STOP') { this.stop('Operator stop from dashboard'); return this.ack('STOP', true, 'Motor stopped by operator'); }
    if (c === 'RESET') {
      if (!this.latched) return this.ack('RESET', false, 'Nothing to reset: no latched fault');
      if (this.scenario === 'acsfault') return this.ack('RESET', false, 'Refused: current present while the motor is off');
      if (this.temp >= this.lim.TEMP_WARN) return this.ack('RESET', false, `Refused: motor still above ${this.lim.TEMP_WARN} C; let it cool`);
      this.latched = false; this.fault = 'None'; this.state = 'INITIALIZING'; this.health = 'WARNING'; this.warning = 'Operator restart';
      this.ack('RESET', true, 'Fault cleared by operator; motor restarts after sensor check');
      this.event('operator_reset', 'info', 'Operator cleared the latched fault');
      return setTimeout(() => this.start(), 1500);
    }
    if (c.startsWith('SIM ')) {
      this.scenario = c.slice(4).toLowerCase(); this.dsOK = this.scenario !== 'sensor'; if (this.scenario !== 'wear') this.wear = 0;
      if (this.scenario === 'blockage' && this.state === 'FORWARD') { this.event('blockage', 'danger', 'Motor blockage detected at 1.42 A'); this.state = 'RECOVERY_PAUSE'; setTimeout(() => { this.event('reverse', 'warning', 'Short reverse to clear the blockage'); this.stop('Blockage recovery completed'); }, 700); }
      if (this.scenario === 'sensor') this.event('sensor_fallback', 'warning', 'DS18B20 lost - protection continues on the MLX90614 IR temperature');
      if (this.scenario === 'acsfault') this.stop('Operator stop from dashboard');
      return this.ack('SIM', true, 'Scenario ' + this.scenario);
    }
    if (c.startsWith('VERBOSE')) return this.ack('VERBOSE', true, 'Ignored in simulation');
    this.ack('UNKNOWN', false, 'Commands: PING, STOP, RESET, LIMITS, SET <key> <value>, VERBOSE 0|1');
  }
  step() {
    const sc = this.scenario, L = this.lim;
    const running = this.state === 'FORWARD';
    const grace = running && Date.now() - this.startAt < 2000;
    const n = Math.sin(this.seq / 3) * 0.01;
    this.volt = sc === 'sag' ? 9.4 + n : 12.05 + n;
    const stall = sc === 'stall';
    // Load cycling (conveyor parcels / compressor load-unload): loaded / unloaded seconds per scenario.
    const cyc = { cycling: [20, 40], leak: [40, 20], shortcycle: [5, 10], drag: [20, 40] }[sc];
    if (cyc && running) this.lt = (this.lt || 0) + 1;
    const loaded = cyc && (this.lt % (cyc[0] + cyc[1])) < cyc[0];
    const base = cyc ? (loaded ? 0.62 : 0.35) * (sc === 'drag' ? 1.18 : 1) : 0.42;
    this.cur = running ? (sc === 'blockage' ? 1.1 : stall ? 0.95 : base * this.volt / 12) + n : 0.01 + Math.abs(n) / 3;
    this.curf = 0.6 * this.curf + 0.4 * this.cur;
    this.rpm = running ? (stall ? 0 : 1470 * this.volt / 12 + n * 100) : 0;   // motor shaft, ~24.5 Hz
    const heat = running ? (sc === 'cooling' ? 26 : sc === 'hot' ? 40 : stall ? 20 : cyc ? 7 * (this.cur / 0.42) ** 2 : 7 + 9 * this.wear) : 0;
    const eq = this.amb + heat; const tau = sc === 'cooling' ? 420 : 160;
    this.temp += (eq - this.temp) * (1 - Math.exp(-1 / tau)) + n * 0.5;
    if (sc === 'wear' && running) this.wear = Math.min(1, this.wear + 1 / 600);   // ~10 min from new to worn
    const sig = { runHz: Math.max(this.rpm, 60) / 60, a1: 0.035, a2: 0.008, harmonics: 0, bearing: 0, seed: this.seq };
    if (sc === 'vibration') sig.a1 = 0.3;
    if (sc === 'misalign') { sig.a1 = 0.08; sig.a2 = 0.12; }
    if (sc === 'looseness') { sig.a1 = 0.09; sig.harmonics = 3; }
    if (sc === 'bearing') sig.bearing = 0.09;
    if (sc === 'wear') { sig.bearing = 0.11 * this.wear; sig.a1 = 0.035 + 0.05 * this.wear; }
    if (!running) { sig.a1 = 0.002; sig.a2 = 0; sig.bearing = 0; }
    const w = syntheticWindow(sig);
    this.spec = computeSpectrum(w.xs, w.ys, w.zs);
    this.vib = Math.hypot(...this.spec.bands) * 1.05 + Math.abs(n) * 0.2;
    if (running && this.temp >= L.TEMP_DANGER) this.stop('Critical motor temperature');
    if (running && this.vib >= L.VIB_DANGER) this.stop('Critical motor vibration');
    if (!this.latched) {
      if (this.state === 'INITIALIZING') { this.health = 'WARNING'; this.warning = 'Waiting for sensors'; }
      else if (grace) { this.health = 'WARNING'; this.warning = 'Motor starting - stabilizing'; }
      else if (!this.dsOK) { this.health = 'WARNING'; this.warning = 'DS18B20 failed - using IR temperature'; }
      else if (this.temp >= L.TEMP_WARN) { this.health = 'WARNING'; this.warning = 'High motor temperature'; }
      else if (this.vib >= L.VIB_WARN) { this.health = 'WARNING'; this.warning = 'Abnormal motor vibration'; }
      else if (this.curf >= L.I_WARN) { this.health = 'WARNING'; this.warning = 'High motor current'; }
      else { this.health = 'HEALTHY'; this.warning = 'None'; }
    }
    const acs = sc === 'acsfault' && !running ? 5.5 : this.curf;
    this.line({ type: 'telemetry', device: DEVICE, firmware: 'motorguard-rig-sim-1.5', seq: ++this.seq, uptime_ms: this.up(),
      temperature: this.dsOK ? +this.temp.toFixed(2) : null, ambient: +this.amb.toFixed(1), humidity: this.hum,
      current: +(sc === 'acsfault' && !running ? 5.5 : this.cur).toFixed(3), current_filtered: +acs.toFixed(3), vibration: +this.vib.toFixed(3), ax: 0.01, ay: -0.02, az: 1.0,
      ir_temp: +(this.temp - 0.8 + n).toFixed(2), ir_ambient: +(this.amb + 1.2).toFixed(2), bus_voltage: +this.volt.toFixed(3), ina_current: +this.cur.toFixed(3), rpm: +this.rpm.toFixed(0), spec: this.spec,
      motor_state: this.state, health: this.health, warning: this.health === 'WARNING' ? this.warning : 'None', fault: this.health === 'DANGER' ? this.fault : 'None',
      latched: this.latched, startup_grace: grace, rpwm: running ? 1 : 0, lpwm: 0, acs_offset_mv: 1258.4,
      sensors: { dht22: true, ds18b20: this.dsOK, adxl345: true, acs712: true, mlx90614: true, ina: true, tach: true } });
  }
  close() { clearInterval(this.timer); }
}

// ---------------------------------------------------------------- serial bridge
async function serialBridge({ path: wanted, onLine, onStatus }) {
  const { SerialPort } = await import('serialport');
  const { ReadlineParser } = await import('@serialport/parser-readline');
  let port = null, stopped = false;

  async function pick() {
    if (wanted) return wanted;
    const list = await SerialPort.list();
    const esp = list.find(p => ESP_VENDORS.includes(String(p.vendorId || '').toUpperCase()))
      || list.find(p => /silicon|wch|ch34|cp210|espressif|ftdi/i.test(p.manufacturer || ''));
    return esp?.path || null;
  }

  async function connect() {
    if (stopped) return;
    const p = await pick();
    if (!p) { onStatus({ serial: false, port: null, note: 'No ESP32 USB port found' }); return setTimeout(connect, 3000); }
    port = new SerialPort({ path: p, baudRate: 115200, autoOpen: false });
    port.open(err => {
      if (err) { onStatus({ serial: false, port: p, note: err.message }); port = null; return setTimeout(connect, 3000); }
      log(`serial connected on ${p}`);
      onStatus({ serial: true, port: p });
      const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
      parser.on('data', l => onLine(String(l).trim()));
    });
    port.on('close', () => { log('serial closed'); onStatus({ serial: false, port: p, note: 'USB link closed' }); port = null; if (!stopped) setTimeout(connect, 2000); });
    port.on('error', e => log('serial error:', e.message));
  }
  connect();
  return {
    write(cmd) { if (!port?.isOpen) return false; port.write(cmd + '\n'); return true; },
    close() { stopped = true; port?.close(); },
  };
}

// ---------------------------------------------------------------- start
export async function startRig({ simulate = false, serialPath = process.env.RIG_PORT, mqttPort = Number(process.env.MQTT_PORT || 1883), bind = process.env.MQTT_BIND || '127.0.0.1', logDir, store = null } = {}) {
  const mqtt = (await import('mqtt')).default;
  const auth = mqttAuth();
  const broker = await startBroker(mqttPort, bind, auth);
  const url = `mqtt://127.0.0.1:${mqttPort}`;
  const creds = auth ? { username: auth.user, password: auth.password } : {};
  const lan = lanAddresses();
  if (bind === '0.0.0.0' && lan.length) log(`Wi-Fi devices can reach the broker at ${lan.map(a => a.address + ':' + mqttPort).join(', ')}`);

  // --- gateway client: device side
  const gw = mqtt.connect(url, { ...creds, clientId: 'motorguard-gateway-' + process.pid, will: { topic: `${TOPIC}/gateway`, payload: JSON.stringify({ online: false, serial: false }), retain: true, qos: 1 } });
  await new Promise((r, j) => { gw.once('connect', r); gw.once('error', j); });
  const csv = logDir ? csvLogger(logDir) : () => {};
  let status = { online: true, serial: false, port: null, mode: simulate ? 'virtual rig' : 'usb serial', broker: url };
  const publishStatus = extra => { status = { ...status, ...extra, ts: Date.now() }; gw.publish(`${TOPIC}/gateway`, JSON.stringify(status), { retain: true, qos: 1 }); };

  // When the ESP32 is on Wi-Fi it publishes by itself: the USB copy is then not forwarded
  // (no duplicates) and commands are not written twice. USB takes over again if Wi-Fi drops.
  let direct = false;
  const onLine = line => {
    if (!line.startsWith('{')) { if (line) log('debug:', line.slice(0, 120)); return; }
    let msg; try { msg = JSON.parse(line); } catch { return log('bad JSON line ignored'); }
    const kind = msg.type;
    if (kind === 'telemetry') {
      const nowDirect = !!msg.net?.mqtt;
      if (nowDirect !== direct) { direct = nowDirect; log(direct ? `rig publishes over Wi-Fi (${msg.net.ip}); USB is standby` : 'rig not on Wi-Fi MQTT; forwarding USB data'); publishStatus({ wifi_direct: direct }); }
    }
    if (direct && kind !== 'hello') return;
    if (kind === 'telemetry') gw.publish(`${TOPIC}/telemetry`, line, { retain: true });
    else if (kind === 'event') gw.publish(`${TOPIC}/event`, line, { qos: 1 });
    else if (kind === 'ack') gw.publish(`${TOPIC}/ack`, line, { qos: 1 });
    else if (kind === 'hello') gw.publish(`${TOPIC}/hello`, line, { retain: true, qos: 1 });
    else if (kind === 'limits') gw.publish(`${TOPIC}/limits`, line, { retain: true, qos: 1 });
  };

  let device;
  if (simulate) { device = new VirtualRig(onLine); publishStatus({ serial: true, port: 'virtual' }); device.write = c => (device.command(c), true); }
  else device = await serialBridge({ path: serialPath, onLine, onStatus: s => publishStatus(s) });
  if (!simulate) publishStatus({});

  gw.subscribe([`${TOPIC}/cmd`, `${TOPIC}/telemetry`], { qos: 1 });
  gw.on('message', (topic, buf) => {
    if (topic === `${TOPIC}/telemetry`) { try { csv(JSON.parse(buf.toString())); } catch {} return; } // one log for USB and Wi-Fi
    if (topic !== `${TOPIC}/cmd`) return;
    const cmd = buf.toString().trim();
    if (!ALLOWED.test(cmd) || (/^SIM /i.test(cmd) && !simulate)) return log('command rejected:', cmd);
    if (direct) return log('command ->', cmd, '(delivered over Wi-Fi)');
    log('command ->', cmd, device.write(cmd) ? '(USB)' : '(USB not connected; a Wi-Fi rig receives it directly)');
  });

  // --- platform client: consumes MQTT like any other subscriber
  let platform = null;
  if (store) {
    platform = mqtt.connect(url, { ...creds, clientId: 'motorguard-platform-' + process.pid });
    platform.on('connect', () => platform.subscribe(`${TOPIC}/#`, { qos: 1 }));
    platform.on('message', (topic, buf) => { if (!topic.endsWith('/cmd') && !topic.endsWith('/alert')) store.ingest(topic, buf.toString()); });
    let lastNote = 0;
    setInterval(() => {
      store.tick();
      for (const c of store.pendingCommands()) platform.publish(`${TOPIC}/cmd`, c, { qos: 1 }); // desired-state sync of safety limits
      for (const n of store.raw.notes.filter(x => x.n > lastNote)) platform.publish(`${TOPIC}/alert`, JSON.stringify(n), { qos: 1 });
      lastNote = store.raw.noteSeq;
    }, 1000);
  }

  return {
    url, mode: simulate ? 'simulated-rig' : 'hardware',
    network: { bind, port: mqttPort, lan: bind === '0.0.0.0' ? lan : [], auth: !!auth },
    command(cmd) {
      const c = String(cmd || '').trim().toUpperCase();
      if (!ALLOWED.test(c) || (c.startsWith('SIM ') && !simulate)) throw Object.assign(Error('Unknown or disallowed command'), { status: 400 });
      (platform || gw).publish(`${TOPIC}/cmd`, c, { qos: 1 });
      return c;
    },
    close() { device?.close?.(); gw.end(true); platform?.end(true); broker.close(); },
  };
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = k => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rig = await startRig({ simulate: process.argv.includes('--sim'), serialPath: arg('--serial'), mqttPort: Number(arg('--mqtt-port') || 1883), bind: arg('--bind') || '127.0.0.1', logDir: path.join(root, 'runtime', 'rig') });
  log(`gateway running (${rig.mode}). Subscribe with: mosquitto_sub -h 127.0.0.1 -t "${TOPIC}/#" -v`);
}
