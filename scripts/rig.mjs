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

export const DEVICE = 'MG-RIG';
export const TOPIC = `motorguard/${DEVICE}`;
const ALLOWED = /^(PING|STOP|RESET|VERBOSE [01]|SIM (normal|cooling|blockage|sensor|vibration|hot))$/i;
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
class VirtualRig {
  constructor(onLine) {
    this.onLine = onLine; this.seq = 0; this.ev = 0; this.t0 = Date.now();
    this.temp = 27; this.amb = 24.5; this.hum = 48; this.cur = 0; this.curf = 0; this.vib = 0.06;
    this.state = 'INITIALIZING'; this.health = 'WARNING'; this.warning = 'Waiting for sensors'; this.fault = 'None';
    this.latched = false; this.scenario = 'normal'; this.startAt = 0; this.sensorsOK = true;
    this.line({ type: 'hello', device: DEVICE, firmware: 'motorguard-rig-sim-1.2' });
    this.event('boot', 'info', 'Virtual rig ready; checking sensors');
    setTimeout(() => this.start(), 2500);
    this.timer = setInterval(() => this.step(), 1000);
  }
  up() { return Date.now() - this.t0; }
  line(o) { this.onLine(JSON.stringify(o)); }
  event(kind, severity, message) { this.line({ type: 'event', device: DEVICE, seq: ++this.ev, uptime_ms: this.up(), kind, severity, message, motor_state: this.state }); }
  ack(command, ok, message) { this.line({ type: 'ack', device: DEVICE, command, ok, message }); }
  start() { this.state = 'FORWARD'; this.startAt = Date.now(); this.event('motor_start', 'info', 'Motor running forward; 2 s startup grace'); }
  stop(reason) { if (this.state === 'STOPPED') return; this.state = 'STOPPED'; this.latched = true; this.health = 'DANGER'; this.fault = reason; this.event('emergency_stop', 'danger', reason); }
  command(cmd) {
    const c = cmd.trim().toUpperCase();
    if (c === 'PING') return this.ack('PING', true, 'motorguard-rig-sim-1.2');
    if (c === 'STOP') { this.stop('Operator stop from dashboard'); return this.ack('STOP', true, 'Motor stopped by operator'); }
    if (c === 'RESET') {
      if (!this.latched) return this.ack('RESET', false, 'Nothing to reset: no latched fault');
      if (!this.sensorsOK) return this.ack('RESET', false, 'Refused: a required sensor is not valid');
      if (this.temp >= 45) return this.ack('RESET', false, 'Refused: motor still above 45 C; let it cool');
      this.latched = false; this.fault = 'None'; this.state = 'INITIALIZING'; this.health = 'WARNING'; this.warning = 'Operator restart';
      this.ack('RESET', true, 'Fault cleared by operator; motor restarts after sensor check');
      this.event('operator_reset', 'info', 'Operator cleared the latched fault');
      return setTimeout(() => this.start(), 1500);
    }
    if (c.startsWith('SIM ')) {
      this.scenario = c.slice(4).toLowerCase(); this.sensorsOK = this.scenario !== 'sensor';
      if (this.scenario === 'blockage' && this.state === 'FORWARD') { this.event('blockage', 'danger', 'Motor blockage detected at 1.42 A'); this.state = 'RECOVERY_PAUSE'; setTimeout(() => { this.event('reverse', 'warning', 'Short reverse to clear the blockage'); this.stop('Blockage recovery completed'); }, 700); }
      if (this.scenario === 'sensor' && this.state !== 'STOPPED') this.stop('DS18B20 disconnected');
      return this.ack('SIM', true, 'Scenario ' + this.scenario);
    }
    if (c.startsWith('VERBOSE')) return this.ack('VERBOSE', true, 'Ignored in simulation');
    this.ack('UNKNOWN', false, 'Commands: PING, STOP, RESET, VERBOSE 0|1');
  }
  step() {
    const running = this.state === 'FORWARD';
    const grace = running && Date.now() - this.startAt < 2000;
    const n = Math.sin(this.seq / 3) * 0.01;
    this.cur = running ? (this.scenario === 'blockage' ? 1.1 : 0.42) + n : 0.01 + Math.abs(n) / 3;
    this.curf = 0.6 * this.curf + 0.4 * this.cur;
    const heat = running ? (this.scenario === 'cooling' ? 26 : this.scenario === 'hot' ? 40 : 7) : 0;
    const eq = this.amb + heat; const tau = this.scenario === 'cooling' ? 420 : 160;
    this.temp += (eq - this.temp) * (1 - Math.exp(-1 / tau)) + n * 0.5;
    this.vib = running ? (this.scenario === 'vibration' ? 0.42 : 0.09) + Math.abs(n) : 0.02;
    if (running && this.temp >= 60) this.stop('Critical motor temperature');
    if (!this.latched) {
      if (this.state === 'INITIALIZING') { this.health = 'WARNING'; this.warning = 'Waiting for sensors'; }
      else if (grace) { this.health = 'WARNING'; this.warning = 'Motor starting - stabilizing'; }
      else if (this.temp >= 45) { this.health = 'WARNING'; this.warning = 'High motor temperature'; }
      else if (this.vib >= 0.3) { this.health = 'WARNING'; this.warning = 'Abnormal motor vibration'; }
      else { this.health = 'HEALTHY'; this.warning = 'None'; }
    }
    const ok = this.sensorsOK;
    this.line({ type: 'telemetry', device: DEVICE, firmware: 'motorguard-rig-sim-1.2', seq: ++this.seq, uptime_ms: this.up(),
      temperature: ok ? +this.temp.toFixed(2) : null, ambient: +this.amb.toFixed(1), humidity: this.hum,
      current: +this.cur.toFixed(3), current_filtered: +this.curf.toFixed(3), vibration: +this.vib.toFixed(3), ax: 0.01, ay: -0.02, az: 1.0,
      motor_state: this.state, health: this.health, warning: this.health === 'WARNING' ? this.warning : 'None', fault: this.health === 'DANGER' ? this.fault : 'None',
      latched: this.latched, startup_grace: grace, rpwm: running ? 1 : 0, lpwm: 0, acs_offset_mv: 1258.4,
      sensors: { dht22: true, ds18b20: ok, adxl345: true, acs712: true } });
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
