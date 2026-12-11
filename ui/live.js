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
    ...(l.sensors?.mlx90614 ? [['Frame (IR, no contact)', liveNum(l.ir_temp, 1), '°C', 'MLX90614 · redundant temperature']] : []),
    ...(l.sensors?.ina ? [['Supply', liveNum(l.bus_voltage, 2), 'V', `INA · ${liveNum(l.ina_current, 3)} A · ${liveNum(l.bus_voltage * l.ina_current, 2)} W`]] : []),
    ...(l.sensors?.tach ? [['Shaft speed', liveNum(l.rpm, 0), 'rpm', 'Hall tachometer']] : []),
  ].map(([k, v, u, s]) => `<div class="panel live-tile"><div class="meta">${esc(k)}</div><div class="live-value">${v}<small> ${u}</small></div><div class="meta">${esc(s)}</div></div>`).join('');

  const TL = LIVE.thresholds || {};
  const pts = LIVE.samples || [];
  const charts = `<div class="grid live-charts">
    <section class="panel panel-pad"><h2>Temperature</h2>${liveChart(pts, [{ key: 'temperature', label: 'Motor surface (measured)', color: '#c2410c' }, { key: 'expected', label: 'Expected from load (rig reference)', color: '#64748b', dashed: true }, { key: 'ambient', label: 'Ambient', color: '#0e7490', width: 1.6 }], { unit: '°C', digits: 1, refLines: [{ value: TL.temp_warning ?? 45, label: `warning ${TL.temp_warning ?? 45} °C`, color: '#af741f' }, { value: TL.temp_danger ?? 60, label: `trip ${TL.temp_danger ?? 60} °C`, color: '#b74b3b' }] })}</section>
    <section class="panel panel-pad"><h2>Current</h2>${liveChart(pts, [{ key: 'current_filtered', label: 'Filtered current', color: '#167c6c' }, { key: 'current', label: 'Instant current', color: '#9bc7bd', width: 1.2 }], { unit: 'A', digits: 2, floor: 0, refLines: [{ value: TL.current_warning ?? 1, label: `warning ${TL.current_warning ?? 1} A`, color: '#af741f' }, { value: TL.current_blockage ?? 1.3, label: `blockage ${TL.current_blockage ?? 1.3} A`, color: '#b74b3b' }] })}</section>
    <section class="panel panel-pad"><h2>Vibration</h2>${liveChart(pts, [{ key: 'vibration', label: 'Vibration RMS', color: '#6d28d9' }], { unit: 'g', digits: 2, floor: 0, refLines: [{ value: TL.vibration_warning ?? 0.3, label: `warning ${TL.vibration_warning ?? 0.3} g`, color: '#af741f' }] })}</section>
    ${pts.some(p => Number.isFinite(p.anomaly)) ? `<section class="panel panel-pad"><h2>Behaviour anomaly score</h2>${liveChart(pts, [{ key: 'anomaly', label: 'Distance from learned normal (σ)', color: '#be185d' }], { unit: 'σ', digits: 1, floor: 0, refLines: [{ value: TL.anomaly_watch ?? 5, label: 'watch', color: '#af741f' }, { value: TL.anomaly_alert ?? 10, label: 'alert', color: '#b74b3b' }] })}</section>` : ''}
    ${pts.some(p => Number.isFinite(p.voltage)) ? `<section class="panel panel-pad"><h2>Supply</h2>${liveChart(pts, [{ key: 'voltage', label: 'Bus voltage (INA)', color: '#0369a1' }], { unit: 'V', digits: 1, refLines: [{ value: TL.undervoltage_v ?? 10.5, label: 'sag', color: '#b74b3b' }] })}</section>` : ''}
  </div>`;

  const bh = a.behaviour || {}, pr = a.prediction || {}, fu = a.fusion || {}, lim = LIVE.limits || {};
  const canRelearn = ['admin', 'manager', 'engineer'].includes(S.user.role);
  const gauge = bh.state === 'scoring' && Number.isFinite(bh.score) ? `<div class="intel-score ${bh.score >= bh.alert ? 'bad' : bh.score >= bh.watch ? 'warn' : 'ok'}">${bh.score.toFixed(1)}<small>σ</small></div>` : bh.state === 'scoring' ? '<div class="intel-score">—</div>' : `<div class="intel-learn"><div class="meta">Learning normal behaviour</div><div class="health-track"><i style="width:${Math.min(100, Math.round(100 * bh.learned / bh.target))}%"></i></div><div class="meta">${bh.learned}/${bh.target} s of healthy running</div></div>`;
  const parts = (bh.parts || []).map(p => `<div class="intel-part"><span>${esc(p.label)}</span><span class="intel-bar"><i style="width:${Math.min(100, Math.abs(p.z) / Math.max(bh.alert, 1) * 100)}%" class="${Math.abs(p.z) >= bh.alert ? 'bad' : Math.abs(p.z) >= bh.watch ? 'warn' : ''}"></i></span><span class="meta">${p.z >= 0 ? '+' : ''}${p.z.toFixed(1)}σ · ${liveNum(p.value, p.unit === 'rpm' ? 0 : 2)} vs ${liveNum(p.mean, p.unit === 'rpm' ? 0 : 2)} ${esc(p.unit)}</span></div>`).join('');
  const ttl = Number.isFinite(pr.ttl_trip_min) ? `<div class="intel-score ${pr.ttl_trip_min <= (TL.ttl_alert_min ?? 10) ? 'bad' : 'warn'}">${pr.ttl_trip_min < 100 ? pr.ttl_trip_min.toFixed(1) : '>99'}<small> min</small></div><div class="meta">until ${pr.trip_limit} °C trip at ${liveNum(pr.slope, 2)} °C/min${Number.isFinite(pr.ttl_warning_min) ? ` · warning in ${pr.ttl_warning_min.toFixed(1)} min` : ''}</div>` : `<div class="intel-score ok">Stable</div><div class="meta">No rising trend toward the ${pr.trip_limit ?? 60} °C trip</div>`;
  const fusion = [['IR ↔ contact temperature', fu.ir], ['INA ↔ ACS712 current', fu.ina], ['Tachometer', fu.tach]].map(([n, on]) => `<div class="quality-row"><span>${n}</span><span class="${on ? 'good' : 'meta'}">${on ? 'cross-checking' : 'sensor not fitted'}</span></div>`).join('') + (fu.notes || []).map(n => `<div class="explanation">${esc(n.reason)}</div>`).join('');
  const intel = `<div class="grid intel-grid">
    <section class="panel panel-pad"><div class="intel-head"><h2>Learned behaviour model</h2>${canRelearn ? `<button class="btn ghost" data-live="relearn" title="Forget the learned normal behaviour and learn again (e.g. after a planned change)">${LIVE_CONFIRM === 'RELEARN' ? 'Confirm re-learn' : 'Re-learn'}</button>` : ''}</div>${gauge}${parts}${relBlock(a.relations)}<div class="meta">Per-signal statistics plus the joint (covariance) model of healthy running; the score is the largest distance from normal and names the signal behind it.</div></section>
    <section class="panel panel-pad"><h2>Predicted time to trip</h2>${ttl}<div class="meta" style="margin-top:8px">Thermal model K ${a.calibrated ? `learned: <b>${liveNum(a.k_learned, 1)} °C/A²</b>` : 'still learning (needs steady healthy running)'}</div></section>
    <section class="panel panel-pad"><h2>Sensor fusion & limits</h2>${fusion}<div class="quality-row"><span><b>Safety limits on the rig</b></span><span class="${lim.in_sync ? 'good' : 'warn'}">${lim.in_sync ? '✓ v' + lim.version : 'pending'}</span></div><div class="meta">${esc(lim.note || '')} · <a href="#thresholds">Thresholds</a></div></section>
  </div>
  <div class="grid intel-grid2">
    <section class="panel panel-pad"><h2>Vibration signature <span class="meta">on-board FFT · 256 samples @ 400 Hz</span></h2>${spectrumChart(LIVE.spectrum, a.spectrum)}${specDiag(a.spectrum)}</section>
    <section class="panel panel-pad"><h2>Health trend &amp; maintenance forecast</h2>${trendBlock(a.trend)}</section>
  </div>
  <div class="grid intel-grid2">
    <section class="panel panel-pad"><h2>Duty cycle <span class="meta">load / unload model · leak &amp; short-cycling</span></h2>${dutyBlock(a.duty)}</section>
    <section class="panel panel-pad"><h2>Energy &amp; cost <span class="meta">baseline per load state</span></h2>${energyBlock(a.duty, TL)}</section>
  </div>`;
  const alerts = (LIVE.alerts || []).filter(x => x.status !== 'resolved' || (x.resolved_at && Date.now() - x.resolved_at < 120000 && !x.verdict)).slice(0, 6);
  const alertHtml = alerts.length ? alerts.map(x => `<div class="alert-item"><div class="alert-icon ${x.severity}">${x.severity === 'limited' ? '?' : '!'}</div><div><b>${esc(x.title)}</b><div class="meta">${esc(x.reason || '')}</div><div class="meta">${date(x.created_at)} · ${esc(x.status)}${x.acknowledged_by ? ' by ' + esc(x.acknowledged_by) : ''}</div></div>${edit && !x.verdict ? `<div class="fb-btns"><button class="btn ghost" data-live="fb" data-verdict="real" data-id="${x.id}" title="Confirmed fault — the rule was right">Real fault</button><button class="btn ghost" data-live="fb" data-verdict="false_alarm" data-id="${x.id}" title="Nothing wrong — teaches the system">False alarm</button></div>` : x.verdict ? `<span class="meta">${x.verdict === 'real' ? '✓ confirmed fault' : 'false alarm'}</span>` : ''}</div>`).join('') : '<div class="empty">No open alert on the rig</div>';
  const recs = (a.recommendations || []).map(r => `<div class="live-rec"><b>${esc(r.title)}</b><div class="meta">${esc(r.reason)}</div><ol>${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol><div class="meta"><i>${esc(r.evidence)}</i></div></div>`).join('') || '<div class="empty">No inspection suggested right now.</div>';
  const events = (LIVE.events || []).slice(0, 25).map(e => `<div class="live-event ${esc(e.severity)}"><span class="meta">${new Date(e.timestamp).toLocaleTimeString()}</span><b>${esc(String(e.kind).replaceAll('_', ' '))}</b><span>${esc(e.message)}</span></div>`).join('') || '<div class="empty">No events yet</div>';

  const q = a.quality || { findings: [] };
  const sens = l.sensors || {};
  const sensorRows = [['DS18B20', 'Motor surface temperature', sens.ds18b20], ['DHT22', 'Ambient temperature / humidity', sens.dht22], ['ACS712', 'Motor current', sens.acs712], ['ADXL345', 'Vibration', sens.adxl345], ['MLX90614', sens.mlx90614 === undefined ? 'IR frame temperature — not fitted' : 'IR frame temperature', sens.mlx90614 ?? null], ['INA219/226', sens.ina === undefined ? 'Bus voltage & current — not fitted' : 'Bus voltage & current', sens.ina ?? null], ['Tachometer', sens.tach === undefined ? 'Shaft speed — not fitted' : 'Shaft speed', sens.tach ?? null]]
    .map(([n, d, ok]) => `<div class="quality-row"><span><b>${n}</b> <span class="meta">${d}</span></span><span class="${ok === true ? 'good' : ok === false ? 'warn' : 'meta'}">${ok === true ? 'Valid' : ok === false ? 'Fault' : '—'}</span></div>`).join('');

  const simBox = sim && edit ? `<section class="panel panel-pad"><h2>Virtual rig scenarios</h2><p class="meta">Only in --rig-sim mode: injects the same faults the real rig produces.</p><div class="buttons">${[['normal', 'Normal'], ['cooling', 'Cooling loss (fan blocked)'], ['blockage', 'Belt blockage'], ['vibration', 'Unbalance'], ['sensor', 'Unplug DS18B20 (IR takes over)'], ['hot', 'Overheat'], ['sag', 'Supply sag'], ['stall', 'Shaft stall'], ['acsfault', 'Faulty current sensor'], ['misalign', 'Misalignment'], ['looseness', 'Looseness'], ['bearing', 'Bearing wear'], ['wear', 'Gradual wear (trend)'], ['cycling', 'Load cycling (learn duty)'], ['leak', 'Air leak (longer loaded)'], ['shortcycle', 'Short-cycling'], ['drag', 'Mechanical drag (energy)']].map(([k, n]) => `<button class="btn" data-live="cmd" data-cmd="SIM ${k}">${n}</button>`).join('')}</div></section>` : '';

  return header('Live rig', 'Real measurements from the 12 V conveyor · ESP32 → Wi-Fi or USB → MQTT → MotorGuard', buttons) + strip + hero +
    `<div class="live-tiles">${tiles}</div>` + intel + charts +
    `<div class="grid overview-grid"><section class="panel"><div class="panel-head"><h2>Open alerts · rig</h2></div><div class="panel-pad">${alertHtml}</div></section><section class="panel panel-pad"><h2>What to do</h2>${recs}</section></div>` +
    `<div class="grid overview-grid"><section class="panel panel-pad"><h2>Event log</h2><div class="live-events">${events}</div></section><section class="panel panel-pad"><h2>Sensor integrity</h2><p class="meta">${q.status === 'VALID' ? 'All required readings valid.' : 'Health is withheld: ' + esc(q.findings.filter(f => f.type !== 'not fitted').map(f => f.reason).join('; '))}</p>${sensorRows}
      <h2 style="margin-top:18px">MQTT topics</h2><div class="live-topics">${['telemetry', 'event', 'ack', 'limits', 'gateway', 'link', 'cmd', 'alert'].map(t => `<code>motorguard/MG-RIG/${t}</code>`).join('')}</div></section></div>` + simBox +
    `<p class="meta">Thresholds v${LIVE.thresholds_version ?? '—'} are managed on the <a href="#thresholds">Thresholds</a> page. Expected temperature: T = ambient + K·I² (τ = ${LIVE.config?.TAU_S} s), K learned on this rig. Restart is always an operator decision; the firmware refuses it while unsafe.</p>`;
}

function spectrumChart(spec, diag) {
  if (!spec?.bins?.length) return '<div class="empty">Waiting for the first spectrum (firmware 1.5+)</div>';
  const W = 860, H = 190, L = 44, B = 26, T = 10, bins = spec.bins, max = Math.max(...bins, 20), bw = (W - L - 10) / bins.length, df = spec.fs / spec.n * 4;
  let svg = `<svg class="live-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Vibration spectrum">`;
  for (let i = 0; i <= 3; i++) { const y = T + (H - T - B) * i / 3; svg += `<line class="chart-grid" x1="${L}" x2="${W - 10}" y1="${y}" y2="${y}"/><text class="live-axis" x="${L - 6}" y="${y + 4}" text-anchor="end">${Math.round(max * (1 - i / 3))}</text>`; }
  bins.forEach((v, i) => { const h = (H - T - B) * v / max, f = (i + 0.5) * df; svg += `<rect x="${L + i * bw + 1}" y="${H - B - h}" width="${bw - 2}" height="${h}" fill="${f >= 50 ? '#be185d' : f >= 10 ? '#167c6c' : '#94a3b8'}" rx="1.5"><title>${(i * df).toFixed(0)}–${((i + 1) * df).toFixed(0)} Hz: ${v} mg</title></rect>`; });
  if (diag?.run_hz) [1, 2, 3].forEach(k => { const f = diag.run_hz * k; if (f < spec.fs / 2) { const x = L + f / df * bw; svg += `<line x1="${x}" x2="${x}" y1="${T}" y2="${H - B}" stroke="#af741f" stroke-dasharray="3 3"/><text class="live-axis" x="${x + 3}" y="${T + 10}" fill="#af741f">${k}×</text>`; } });
  for (let f = 0; f <= 200; f += 50) svg += `<text class="live-axis" x="${L + f / df * bw}" y="${H - 8}" text-anchor="middle">${f} Hz</text>`;
  return svg + '</svg><div class="chart-legend"><span><i style="background:#94a3b8"></i>&lt; 10 Hz</span><span><i style="background:#167c6c"></i>10–50 Hz</span><span><i style="background:#be185d"></i>&gt; 50 Hz (bearing band)</span><span>amplitude in mg · dashed: 1×, 2×, 3× running speed</span></div>';
}
function specDiag(d) {
  if (!d) return '';
  const head = `<div class="spec-sum ${d.elevated && d.findings.length ? 'warn' : 'ok'}"><b>${esc(d.summary)}</b> <span class="meta">running speed ${d.run_hz ? d.run_hz.toFixed(1) + ' Hz (' + esc(d.run_source) + ')' : 'unknown — learned after healthy running'}</span></div>`;
  return head + (d.elevated ? d.findings.map(f => `<div class="quality-row"><span><b>${esc(f.label)}</b> <span class="meta">${esc(f.evidence)}</span></span><span class="warn">${Math.round(f.confidence * 100)} %</span></div>`).join('') : '');
}
function relBlock(r) {
  if (!r || r.learning) return r?.keys?.length ? `<div class="meta" style="margin-top:6px">Relationship model learning ${r.keys.length} signals together…</div>` : '';
  const d = r.drivers?.[0];
  if (!d || !Number.isFinite(r.score)) return `<div class="meta" style="margin-top:6px">Relationship model ready (${r.keys.length} signals jointly)</div>`;
  const dp = d.key === 'rpm' ? 0 : 2;
  return `<div class="quality-row" style="margin-top:6px"><span><b>Relationships</b> <span class="meta">${esc(d.key)} ${liveNum(d.value, dp)} vs ${liveNum(d.expected, dp)} implied by ${esc((d.from || []).join(', '))}</span></span><span class="${r.broken ? 'warn' : 'good'}">${r.score.toFixed(1)}σ</span></div>`;
}
function dutyBlock(d) {
  if (!d) return '<div class="empty">No data</div>';
  const pct = v => Number.isFinite(v) ? Math.round(v * 100) + ' %' : '—';
  if (d.mode === 'learning' || (!d.baseline && d.mode !== 'cycling')) return `<div class="intel-score">Learning</div><div class="meta">${d.learning ? `${d.learning.run_s}/${d.learning.target_s} s of running` : ''} · looks for alternating loaded / unloaded current</div>`;
  if (d.mode === 'steady') return `<div class="intel-score ok">Steady load</div><div class="meta">No load cycling seen. On a compressor the model separates loaded / unloaded running from the current and learns the healthy duty; it switches on automatically when cycling appears.</div>`;
  const f = d.fit, b = d.baseline, n = d.now || {};
  const bad = d.findings.filter(x => x.code !== 'energy');
  return `<div class="intel-score ${bad.length ? 'warn' : 'ok'}">${pct(n.duty)}<small> loaded</small></div>
    <div class="meta">${b ? `learned ${pct(b.duty)} · ${Math.round(b.rate_h)} cycles/h` : `learning the baseline ${d.learning ? d.learning.run_s + '/' + d.learning.target_s + ' s' : ''}`} · now ${Number.isFinite(n.rate_h) ? Math.round(n.rate_h) : '—'} cycles/h (last ${Math.round(d.window_s / 60)} min)</div>
    <div class="quality-row"><span>Unloaded / loaded current</span><span>${liveNum(f?.low, 2)} A / ${liveNum(f?.high, 2)} A</span></div>
    ${bad.map(x => `<div class="explanation">${esc(x.detail)}</div>`).join('')}
    <div class="meta">More loaded time at the same demand is the compressed-air leak signature; many more cycles per hour is short-cycling.</div>`;
}
function energyBlock(d, TL) {
  const e = d?.energy;
  if (!e) return `<div class="intel-score">${d?.now?.power_w ? liveNum(d.now.power_w, 1) + '<small> W</small>' : 'Learning'}</div><div class="meta">Baseline learned per load state after ${d ? Math.round(d.baseline_s / 60) : '—'} min of healthy running.</div>`;
  const money = v => Math.round(v).toLocaleString('en');
  if (!Number.isFinite(e.excess_pct)) return `<div class="intel-score ok">${liveNum(e.power_w, 1)}<small> W</small></div><div class="meta">${esc(e.note || '')} · ${liveNum(e.rig_kwh_day, 3)} kWh/day on the rig${e.estimated_power ? ' (power estimated at 12 V)' : ''}</div>`;
  const ex = e.excess_pct, bad = ex >= (TL.energy_excess_pct ?? 10);
  return `<div class="intel-score ${bad ? 'warn' : 'ok'}">${ex >= 0 ? '+' : ''}${ex.toFixed(0)}<small> %</small></div>
    <div class="meta">${liveNum(e.power_w, 2)} W vs ${liveNum(e.baseline_w, 2)} W baseline${e.estimated_power ? ' (power estimated at 12 V)' : ''}</div>
    <div class="quality-row"><span>Less efficient (same load state)</span><span>${e.efficiency_pct >= 0 ? '+' : ''}${e.efficiency_pct.toFixed(1)} %</span></div>
    <div class="quality-row"><span>Running loaded longer (duty)</span><span>${e.duty_pct >= 0 ? '+' : ''}${e.duty_pct.toFixed(1)} %</span></div>
    <div class="quality-row"><span><b>Scaled to ${e.plant.kw} kW · ${money(e.plant.hours)} h/yr</b></span><span class="${bad ? 'warn' : ''}"><b>${money(e.plant.extra_kwh_year)} kWh · ${money(e.plant.extra_cost_year)} TND · ${money(e.plant.extra_co2_kg)} kg CO₂ / yr</b></span></div>
    <div class="meta">Tariff ${e.plant.tariff} TND/kWh (assumed), reference power and hours (22 kW × 1,200 h ≈ the site's 26,000 kWh/yr) are set by the manager on the <a href="#thresholds">Thresholds</a> page.</div>`;
}
function trendBlock(tr) {
  if (!tr) return '<div class="empty">No data</div>';
  const pts = (tr.points || []).map(p => ({ timestamp: p.t, health: p.health }));
  const eta = tr.due ? `<div class="intel-score bad">Due now</div><div class="meta">health ${Math.round(tr.health_now)} is at or below the maintenance level ${tr.threshold}</div>` : Number.isFinite(tr.eta_h) ? `<div class="intel-score warn">${tr.eta_h < 1 ? Math.round(tr.eta_h * 60) + '<small> min</small>' : tr.eta_h < 48 ? tr.eta_h.toFixed(1) + '<small> h</small>' : (tr.eta_h / 24).toFixed(1) + '<small> days</small>'}</div><div class="meta">until health reaches the maintenance level ${tr.threshold} · ${tr.slope_per_h.toFixed(2)} points/h · R² ${tr.r2.toFixed(2)}</div>` : `<div class="intel-score ok">${tr.n >= 8 ? 'No maintenance due' : 'Collecting'}</div><div class="meta">${esc(tr.note)}</div>`;
  return eta + (pts.length >= 2 ? liveChart(pts, [{ key: 'health', label: `Health index (${tr.bucket_s}-s points of warm running)`, color: '#167c6c' }], { unit: '', digits: 0, refLines: [{ value: tr.threshold, label: 'maintenance level', color: '#b74b3b' }] }) : '') + '<div class="meta">Least-squares projection of the health index — a planning aid, not a remaining-life guarantee.</div>';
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
    if (kind === 'fb') { const r = await api('/api/alerts/feedback', 'POST', { id: el.dataset.id, verdict: el.dataset.verdict }); toast(el.dataset.verdict === 'real' ? 'Confirmed — counted as a correct alert' : r.adapted ? `Recorded as a false alarm — normal behaviour updated with ${r.adapted} s` : 'Recorded as a false alarm'); await livePoll(); return; }
    if (kind === 'ack') { await api('/api/alerts/ack', 'POST', { id: el.dataset.id }); toast('Alert acknowledged'); await livePoll(); return; }
    if (kind === 'relearn') { if (LIVE_CONFIRM !== 'RELEARN') { LIVE_CONFIRM = 'RELEARN'; clearTimeout(LIVE_CONFIRM_TIMER); LIVE_CONFIRM_TIMER = setTimeout(() => { LIVE_CONFIRM = null; render(); }, 4000); render(); return; } LIVE_CONFIRM = null; await api('/api/live/baseline', 'POST', { action: 'relearn' }); toast('Re-learning normal behaviour'); await livePoll(); return; }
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
