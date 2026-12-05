// ===== Live rig page + notifications (appended after app.js; uses its helpers) =====
let LIVE = null, LIVE_SEQ = 0, LIVE_FIRST = true, LIVE_BUSY = false;
let LIVE_AUDIO = null, LIVE_ARMED = localStorage.getItem('mg_live_alerts') === '1';
let LIVE_CONFIRM = null, LIVE_CONFIRM_TIMER = null;
const LIVE_BASE_TITLE = document.title;

function liveChart(points, series, { unit = '', digits = 1, height = 210, floor = null, refLines = [] } = {}) {
  const pts = (points || []).filter(p => series.some(s => Number.isFinite(p[s.key])));
  if (pts.length < 2) return '<div class="empty">Waiting for readings…</div>';
  const W = 860, H = height, L = 54, R = 16, T = 14, B = 30;
  const vals = pts.flatMap(p => series.map(s => p[s.key])).filter(Number.isFinite).concat(refLines.map(r => r.value));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max((hi - lo) * 0.15, unit === '°C' ? 1 : 0.05);
  lo -= pad; hi += pad; if (floor !== null) lo = Math.max(floor, lo);
  const t0 = pts[0].timestamp, t1 = pts.at(-1).timestamp;
  const xx = v => L + (v - t0) / Math.max(1, t1 - t0) * (W - L - R), yy = v => H - B - (v - lo) / Math.max(1e-9, hi - lo) * (H - T - B);
  let svg = `<svg class="live-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map(s => s.label).join(', '))}">`;
  for (let i = 0; i <= 4; i++) { const v = lo + (hi - lo) * i / 4, y = yy(v); svg += `<line class="chart-grid" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/><text class="live-axis" x="${L - 8}" y="${y + 4}" text-anchor="end">${v.toFixed(digits)}</text>`; }
  const span = (t1 - t0) / 1000;
  for (let i = 0; i <= 4; i++) { const t = t0 + (t1 - t0) * i / 4; svg += `<text class="live-axis" x="${xx(t)}" y="${H - 8}" text-anchor="middle">${i === 4 ? 'now' : span > 180 ? '−' + ((t1 - t) / 60000).toFixed(span > 900 ? 0 : 1) + ' min' : '−' + Math.round((t1 - t) / 1000) + ' s'}</text>`; }
  for (const r of refLines) { const y = yy(r.value); svg += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="${r.color}" stroke-dasharray="4 4" stroke-width="1.3"/><text class="live-axis" x="${W - R}" y="${y - 4}" text-anchor="end" fill="${r.color}">${esc(r.label)}</text>`; }
  for (const s of series) {
    let d = '', on = false;
    for (const p of pts) { if (!Number.isFinite(p[s.key])) { on = false; continue; } d += `${on ? 'L' : 'M'}${xx(p.timestamp).toFixed(1)},${yy(p[s.key]).toFixed(1)} `; on = true; }
    svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2.4}" ${s.dashed ? 'stroke-dasharray="6 4"' : ''}/>`;
  }
  svg += '</svg>';
  return svg + `<div class="chart-legend">${series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>`;
}

const liveNum = (v, n = 1) => Number.isFinite(v) ? v.toFixed(n) : '—';
const liveAge = ms => ms == null ? 'never' : ms < 1500 ? 'just now' : ms < 60000 ? Math.round(ms / 1000) + ' s ago' : Math.round(ms / 60000) + ' min ago';
const liveDot = ok => `<i class="live-dot ${ok ? 'on' : 'off'}"></i>`;

function liveRig() {
  if (!LIVE) return header('Live rig', 'Connecting to the rig…') + '<div class="panel panel-pad"><div class="empty">Waiting for the first update…</div></div>';
  if (!LIVE.enabled) return header('Live rig', 'The live rig is not enabled on this server.') + `<div class="panel panel-pad"><p>${esc(LIVE.hint || '')}</p><p class="meta">Run <code>start-prototype.bat</code> (ESP32 on USB) or <code>start-rig-sim.bat</code> (virtual rig).</p></div>`;
  const a = LIVE.analysis || {}, l = LIVE.last || {}, link = LIVE.link || {}, gw = link.gateway || {};
  const sim = LIVE.mode === 'simulated-rig', edit = canEdit();
  const confirming = LIVE_CONFIRM;
  const buttons =
    `<button class="btn ${LIVE_ARMED ? '' : 'primary'}" data-live="arm">${LIVE_ARMED ? '🔔 Alerts on' : 'Enable alerts & sound'}</button>` +
    (edit ? `<button class="btn" data-live="cmd" data-cmd="PING">Ping rig</button>` +
      `<button class="btn ${confirming === 'RESET' ? 'primary' : ''}" data-live="cmd" data-cmd="RESET" ${l.latched ? '' : 'disabled title="No latched fault"'}>${confirming === 'RESET' ? 'Confirm restart' : 'Operator restart'}</button>` +
      `<button class="btn live-stop" data-live="cmd" data-cmd="STOP" ${l.motor_state === 'STOPPED' ? 'disabled' : ''}>${confirming === 'STOP' ? 'Confirm stop' : 'Stop motor'}</button>` : '');

  const streaming = link.streaming, serialOK = gw.online && gw.serial;
  const strip = `<div class="live-strip">
    <span>${liveDot(gw.online)} MQTT broker <b>${gw.online ? 'online' : 'offline'}</b></span>
    ${sim ? `<span>${liveDot(serialOK)} Virtual rig</span>` : `<span>${liveDot(link.wifi)} Wi-Fi <b>${link.wifi ? esc((link.ssid || '') + ' · ' + (link.device?.ip || '')) + (Number.isFinite(link.rssi) ? ` · ${link.rssi} dBm ${link.rssi > -60 ? '▂▄▆█' : link.rssi > -70 ? '▂▄▆' : link.rssi > -80 ? '▂▄' : '▂'}` : '') : 'off'}</b></span>
    <span>${liveDot(serialOK)} USB <b>${serialOK ? esc(gw.port || '') + (link.wifi ? ' (standby)' : '') : 'not connected'}</b></span>`}
    <span>${liveDot(streaming)} Telemetry <b>${liveAge(link.age_ms)}</b></span>
    <span>Firmware <b>${esc(link.firmware || '—')}</b></span>
    <span>Broker <b>${esc((LIVE.network?.lan?.[0]?.address ? 'mqtt://' + LIVE.network.lan[0].address + ':' + LIVE.network.port : LIVE.broker) || '')}${LIVE.network?.auth ? ' 🔒' : ''}</b></span>
    ${sim ? '<span class="source">VIRTUAL RIG</span>' : '<span class="source measured">REAL DATA</span>'}
  </div>`;

  const statusText = { NORMAL: 'Normal', WATCH: 'Watch', ALERT: 'Alert', LIMITED: 'Limited confidence' }[a.status] || a.status;
  const lead = a.reasons?.[0]?.detail || (a.status === 'LIMITED' ? a.quality?.findings?.[0]?.reason : 'All monitored signals within their references');
  const leds = `<div class="live-leds" title="Mirror of the rig LEDs"><i class="led g ${l.health === 'HEALTHY' ? 'lit' : ''}"></i><i class="led y ${l.health === 'WARNING' ? 'lit' : ''}"></i><i class="led r ${l.health === 'DANGER' ? 'lit' : ''}"></i></div>`;
  const hero = `<section class="panel live-hero ${esc(a.status || '')}">
    <div><div class="meta">MotorGuard assessment · measured</div><div class="live-status">${badge(a.status)} <span>${esc(statusText)}</span></div><p class="live-lead">${esc(lead || '')}</p></div>
    <div class="live-hero-side"><div><div class="meta">Health index</div><div class="live-big">${a.health ?? '—'}<small>/100</small></div></div>
    <div><div class="meta">Rig protection</div><div class="live-fw">${leds}<b>${esc(l.motor_state || '—')}</b><span class="meta">${esc(l.health || '')}${l.latched ? ' · latched' : ''}</span></div>${l.latched ? `<div class="live-fault">${esc(l.fault)}</div>` : l.warning && l.warning !== 'None' ? `<div class="meta">${esc(l.warning)}</div>` : ''}</div></div>
  </section>`;

  const tiles = [
    ['Motor surface', liveNum(l.temperature, 2), '°C', `DS18B20 · slope ${liveNum(a.slope, 2)} °C/min`],
    ['Expected (rig reference)', liveNum(a.expected, 1), '°C', `residual ${liveNum(a.residual, 1)} °C`],
    ['Ambient', liveNum(l.ambient, 1), '°C', `DHT22 · ${liveNum(l.humidity, 0)} % RH`],
    ['Current', liveNum(l.current_filtered, 3), 'A', `ACS712 · instant ${liveNum(l.current, 3)} A`],
    ['Vibration', liveNum(l.vibration, 3), 'g RMS', 'ADXL345 · 25-sample window'],
  ].map(([k, v, u, s]) => `<div class="panel live-tile"><div class="meta">${esc(k)}</div><div class="live-value">${v}<small> ${u}</small></div><div class="meta">${esc(s)}</div></div>`).join('');

  const pts = LIVE.samples || [];
  const charts = `<div class="grid live-charts">
    <section class="panel panel-pad"><h2>Temperature</h2>${liveChart(pts, [{ key: 'temperature', label: 'Motor surface (measured)', color: '#c2410c' }, { key: 'expected', label: 'Expected from load (rig reference)', color: '#64748b', dashed: true }, { key: 'ambient', label: 'Ambient', color: '#0e7490', width: 1.6 }], { unit: '°C', digits: 1, refLines: [{ value: 45, label: 'warning 45 °C', color: '#af741f' }] })}</section>
    <section class="panel panel-pad"><h2>Current</h2>${liveChart(pts, [{ key: 'current_filtered', label: 'Filtered current', color: '#167c6c' }, { key: 'current', label: 'Instant current', color: '#9bc7bd', width: 1.2 }], { unit: 'A', digits: 2, floor: 0, refLines: [{ value: 1.0, label: 'warning 1.0 A', color: '#af741f' }, { value: 1.3, label: 'blockage 1.3 A', color: '#b74b3b' }] })}</section>
    <section class="panel panel-pad"><h2>Vibration</h2>${liveChart(pts, [{ key: 'vibration', label: 'Vibration RMS', color: '#6d28d9' }], { unit: 'g', digits: 2, floor: 0, refLines: [{ value: 0.3, label: 'warning 0.30 g', color: '#af741f' }] })}</section>
  </div>`;

  const alerts = (LIVE.alerts || []).filter(x => x.status !== 'resolved');
  const alertHtml = alerts.length ? alerts.map(x => `<div class="alert-item"><div class="alert-icon ${x.severity}">${x.severity === 'limited' ? '?' : '!'}</div><div><b>${esc(x.title)}</b><div class="meta">${esc(x.reason || '')}</div><div class="meta">${date(x.created_at)} · ${esc(x.status)}${x.acknowledged_by ? ' by ' + esc(x.acknowledged_by) : ''}</div></div>${edit && x.status === 'open' ? `<button class="btn ghost" data-live="ack" data-id="${x.id}">Acknowledge</button>` : ''}</div>`).join('') : '<div class="empty">No open alert on the rig</div>';
  const recs = (a.recommendations || []).map(r => `<div class="live-rec"><b>${esc(r.title)}</b><div class="meta">${esc(r.reason)}</div><ol>${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol><div class="meta"><i>${esc(r.evidence)}</i></div></div>`).join('') || '<div class="empty">No inspection suggested right now.</div>';
  const events = (LIVE.events || []).slice(0, 25).map(e => `<div class="live-event ${esc(e.severity)}"><span class="meta">${new Date(e.timestamp).toLocaleTimeString()}</span><b>${esc(String(e.kind).replaceAll('_', ' '))}</b><span>${esc(e.message)}</span></div>`).join('') || '<div class="empty">No events yet</div>';

  const q = a.quality || { findings: [] };
  const sens = l.sensors || {};
  const sensorRows = [['DS18B20', 'Motor surface temperature', sens.ds18b20], ['DHT22', 'Ambient temperature / humidity', sens.dht22], ['ACS712', 'Motor current', sens.acs712], ['ADXL345', 'Vibration', sens.adxl345], ['Voltage', 'Not fitted on this rig', null], ['Tachometer', 'Not fitted on this rig', null]]
    .map(([n, d, ok]) => `<div class="quality-row"><span><b>${n}</b> <span class="meta">${d}</span></span><span class="${ok === true ? 'good' : ok === false ? 'warn' : 'meta'}">${ok === true ? 'Valid' : ok === false ? 'Fault' : '—'}</span></div>`).join('');

  const simBox = sim && edit ? `<section class="panel panel-pad"><h2>Virtual rig scenarios</h2><p class="meta">Only in --rig-sim mode: injects the same faults the real rig produces.</p><div class="buttons">${[['normal', 'Normal'], ['cooling', 'Cooling loss (fan blocked)'], ['blockage', 'Belt blockage'], ['vibration', 'Vibration'], ['sensor', 'Unplug DS18B20'], ['hot', 'Overheat']].map(([k, n]) => `<button class="btn" data-live="cmd" data-cmd="SIM ${k}">${n}</button>`).join('')}</div></section>` : '';

  return header('Live rig', 'Real measurements from the 12 V conveyor · ESP32 → Wi-Fi or USB → MQTT → MotorGuard', buttons) + strip + hero +
    `<div class="live-tiles">${tiles}</div>` + charts +
    `<div class="grid overview-grid"><section class="panel"><div class="panel-head"><h2>Open alerts · rig</h2></div><div class="panel-pad">${alertHtml}</div></section><section class="panel panel-pad"><h2>What to do</h2>${recs}</section></div>` +
    `<div class="grid overview-grid"><section class="panel panel-pad"><h2>Event log</h2><div class="live-events">${events}</div></section><section class="panel panel-pad"><h2>Sensor integrity</h2><p class="meta">${q.status === 'VALID' ? 'All required readings valid.' : 'Health is withheld: ' + esc(q.findings.filter(f => f.type !== 'not fitted').map(f => f.reason).join('; '))}</p>${sensorRows}
      <h2 style="margin-top:18px">MQTT topics</h2><div class="live-topics">${['telemetry', 'event', 'ack', 'gateway', 'cmd', 'alert'].map(t => `<code>motorguard/MG-RIG/${t}</code>`).join('')}</div></section></div>` + simBox +
    `<p class="meta">Expected temperature: first-order rig reference T = ambient + K·I² (τ = ${LIVE.config?.TAU_S} s). ${a.calibrated ? `K learned on this rig during steady healthy running: <b>${liveNum(a.k_learned, 1)} °C/A²</b>.` : `K not learned yet (default ${LIVE.config?.K_C_PER_A2} °C/A²): it is learned after ${Math.round((LIVE.config?.WARMUP_S || 0) / 60)} min warm-up plus 1 min of steady healthy running; residual alarms stay off until then.`} Cooling loss is flagged when temperature rises ≥ ${LIVE.config?.COOLING_SLOPE} °C/min for ${LIVE.config?.COOLING_HOLD_S} s while current stays within ±${Math.round((LIVE.config?.CURRENT_FLAT || 0) * 100)} %. Restart is always an operator decision; the firmware refuses it while unsafe.</p>`;
}

// ---------- notifications ----------
function liveBeep(level) {
  if (!LIVE_ARMED) return;
  try {
    LIVE_AUDIO = LIVE_AUDIO || new (window.AudioContext || window.webkitAudioContext)();
    const tones = level === 'critical' ? [880, 660, 880, 660] : level === 'warning' ? [660, 520] : [523, 784];
    tones.forEach((f, i) => { const o = LIVE_AUDIO.createOscillator(), g = LIVE_AUDIO.createGain(); o.frequency.value = f; o.type = 'square'; g.gain.value = 0.06; o.connect(g); g.connect(LIVE_AUDIO.destination); const t = LIVE_AUDIO.currentTime + i * 0.22; o.start(t); o.stop(t + 0.18); });
  } catch {}
}
function liveNotify(list) {
  for (const n of list) {
    toast(`${n.title} — ${n.body}`, n.level === 'critical' || n.level === 'warning');
    liveBeep(n.level);
    if (LIVE_ARMED && 'Notification' in window && Notification.permission === 'granted') {
      try { new Notification('MotorGuard · ' + n.title, { body: n.body, tag: 'motorguard-' + n.n, requireInteraction: n.level === 'critical' }); } catch {}
    }
  }
}
function liveTitle() {
  const open = (LIVE?.alerts || []).some(x => x.status === 'open');
  document.title = open ? '⚠ ALERT · ' + LIVE_BASE_TITLE : LIVE_BASE_TITLE;
}

async function livePoll() {
  if (LIVE_BUSY || !S?.live?.enabled) return;
  LIVE_BUSY = true;
  try {
    const d = await api('/api/live?since=' + LIVE_SEQ + '&window=600');
    LIVE = d;
    if (LIVE_FIRST) LIVE_FIRST = false; else liveNotify(d.notifications || []);
    LIVE_SEQ = d.note_seq || LIVE_SEQ;
    liveTitle();
    if (route() === 'live' && !$('modal-root').children.length && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) render();
  } catch {} finally { LIVE_BUSY = false; }
}
setInterval(livePoll, 1000);

document.addEventListener('click', async event => {
  const el = event.target.closest('[data-live]');
  if (!el) return;
  const kind = el.dataset.live;
  try {
    if (kind === 'arm') {
      LIVE_ARMED = !LIVE_ARMED; localStorage.setItem('mg_live_alerts', LIVE_ARMED ? '1' : '0');
      if (LIVE_ARMED) {
        LIVE_AUDIO = LIVE_AUDIO || new (window.AudioContext || window.webkitAudioContext)(); LIVE_AUDIO.resume?.();
        if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
        liveBeep('ok'); toast('Alerts on: desktop notifications and sound for the live rig');
      } else toast('Live rig alerts muted');
      render(); return;
    }
    if (kind === 'ack') { await api('/api/alerts/ack', 'POST', { id: el.dataset.id }); toast('Alert acknowledged'); await livePoll(); return; }
    if (kind === 'cmd') {
      const cmd = el.dataset.cmd;
      if ((cmd === 'STOP' || cmd === 'RESET') && LIVE_CONFIRM !== cmd) {
        LIVE_CONFIRM = cmd; clearTimeout(LIVE_CONFIRM_TIMER); LIVE_CONFIRM_TIMER = setTimeout(() => { LIVE_CONFIRM = null; render(); }, 4000); render(); return;
      }
      LIVE_CONFIRM = null;
      const r = await api('/api/live/command', 'POST', { command: cmd });
      toast('Sent to rig: ' + r.sent);
    }
  } catch (e) { toast(e.message, true); }
});
