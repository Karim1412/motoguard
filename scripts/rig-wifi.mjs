// One-time Wi-Fi setup for the MotorGuard rig (run with the ESP32 on USB):
//   npm run rig:wifi            (or setup-wifi.bat)
// Asks for the Wi-Fi name and password, picks this laptop's address as the MQTT broker,
// creates a broker password in .env, sends everything to the ESP32 over USB (stored in its
// flash), then waits until the ESP32 reports it is connected over Wi-Fi.
// The Wi-Fi password is sent only to the ESP32; it is not printed or saved on the laptop.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { lanAddresses } from './rig.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
const arg = k => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function ask(question, { hidden = false, fallback = '' } = {}) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = s => { if (s.includes(question)) rl.output.write(s); else rl.output.write(s.replace(/[^\r\n]/g, '*')); };
    }
    rl.question(question, answer => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim() || fallback); });
  });
}

function readEnv() {
  const env = {};
  if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) env[m[1]] = m[2]; }
  return env;
}
function setEnv(key, value) {
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  const re = new RegExp(`^${key}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, `${key}=${value}`) : (text && !text.endsWith('\n') ? text + '\n' : text) + `${key}=${value}\n`;
  fs.writeFileSync(envFile, text);
}

const { SerialPort } = await import('serialport');
const { ReadlineParser } = await import('@serialport/parser-readline');

console.log('\n  MotorGuard rig — Wi-Fi / MQTT setup\n');

// 1. serial port
const ports = await SerialPort.list();
const esp = arg('--serial') || process.env.RIG_PORT || ports.find(p => ['10C4', '1A86', '0403', '303A', '067B'].includes(String(p.vendorId || '').toUpperCase()))?.path;
if (!esp) { console.log('  No ESP32 found on USB. Plug it in (data cable) and run again.'); process.exit(1); }

// 2. broker address
const lan = lanAddresses();
if (!lan.length) { console.log('  This laptop has no network address. Connect it to the Wi-Fi (or turn on Mobile Hotspot) first.'); process.exit(1); }
console.log('  Laptop addresses the ESP32 can use as the MQTT broker:');
lan.forEach((a, i) => console.log(`    ${i + 1}. ${a.address}   (${a.name})${a.address === '192.168.137.1' ? '  <- Windows Mobile Hotspot' : ''}`));
let host = arg('--broker');
while (!host) {
  const answer = await ask(`  Broker address — list number or IP [1]: `, { fallback: '1' });
  if (/^\d+$/.test(answer) && Number(answer) >= 1 && Number(answer) <= lan.length) host = lan[Number(answer) - 1].address;
  else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(answer)) host = answer;
  else console.log(`  Type a number from 1 to ${lan.length}, or an IP address such as ${lan[0].address}.`);
}
console.log(`  Using broker ${host}:1883`);

// 3. Wi-Fi
console.log('\n  The ESP32 must join the SAME network as this laptop (2.4 GHz; ESP32 has no 5 GHz).');
const ssid = arg('--ssid') || await ask('  Wi-Fi name (SSID): ');
if (!ssid || ssid.includes('|')) { console.log('  A Wi-Fi name is required (and cannot contain "|").'); process.exit(1); }
const password = process.env.RIG_WIFI_PASSWORD ?? await ask('  Wi-Fi password (hidden): ', { hidden: true });

// 4. broker login (kept in .env, also used by the platform)
const env = readEnv();
const mqttUser = env.MQTT_USER || 'motorguard';
let mqttPass = env.MQTT_PASSWORD;
if (!mqttPass) { mqttPass = crypto.randomBytes(12).toString('hex'); setEnv('MQTT_USER', mqttUser); setEnv('MQTT_PASSWORD', mqttPass); console.log('\n  Created a broker password in .env (MQTT_USER / MQTT_PASSWORD).'); }

// 5. send to ESP32
console.log(`\n  Sending settings to the ESP32 on ${esp}…`);
const port = new SerialPort({ path: esp, baudRate: 115200, autoOpen: false });
await new Promise((res, rej) => port.open(e => e ? rej(e) : res())).catch(e => {
  console.log(`  Could not open ${esp}: ${e.message}`);
  console.log('  Close the dashboard window (start-prototype) and the Arduino serial monitor, then run this again.');
  process.exit(1);
});
const acks = [];
let lastNet = null;
port.pipe(new ReadlineParser({ delimiter: '\n' })).on('data', l => {
  l = String(l).trim(); if (!l.startsWith('{')) return;
  try { const m = JSON.parse(l); if (m.type === 'ack') acks.push(m); if (m.type === 'telemetry') lastNet = m.net; } catch {}
});
const send = async (line, cmd, label) => {
  const before = acks.length;
  port.write(line + '\n');
  for (let i = 0; i < 30; i++) { await sleep(100); const a = acks.slice(before).find(x => x.command === cmd); if (a) { console.log(`   ${a.ok ? '✓' : '✗'} ${label}: ${a.message}`); return a.ok; } }
  console.log(`   ✗ ${label}: no answer — is the MotorGuard firmware (1.3+) flashed?`); return false;
};
await sleep(2500); // opening the port may reset the board
if (!await send('PING', 'PING', 'Firmware')) process.exit(1);
await send(`MQTTAUTH ${mqttUser}|${mqttPass}`, 'MQTTAUTH', 'Broker login');
await send(`BROKER ${host}:1883`, 'BROKER', 'Broker');
const wifiOK = await send(`WIFI ${ssid}|${password}`, 'WIFI', 'Wi-Fi');
if (!wifiOK) process.exit(1);

console.log('\n  Waiting for the ESP32 to join Wi-Fi…  (the broker must be running for the last step:');
console.log('  start-prototype.bat in another window — it can be started now)\n');
let joined = false;
for (let i = 0; i < 45; i++) {
  await sleep(1000);
  if (lastNet?.wifi && !joined) { joined = true; console.log(`   ✓ Wi-Fi connected — ESP32 address ${lastNet.ip}, signal ${lastNet.rssi} dBm`); }
  if (lastNet?.mqtt) { console.log('   ✓ MQTT connected — the rig now publishes over Wi-Fi. You can unplug the USB cable.'); break; }
  if (i === 44) {
    await send('NET', 'NET', 'Status');
    if (!lastNet?.wifi) console.log('\n  Not on Wi-Fi yet: check the name/password, that the network is 2.4 GHz, and the distance.');
    else console.log('\n  On Wi-Fi but not on MQTT: start start-prototype.bat, and allow Node.js through the Windows firewall\n  (Private networks) — or run allow-mqtt-firewall.bat as administrator. The ESP32 keeps retrying.');
  }
}
port.close();
console.log('\n  Settings are stored on the ESP32 and survive power-off. Re-run this to change network.\n');
