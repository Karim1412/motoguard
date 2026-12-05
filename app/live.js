// Live rig store: turns measured MQTT messages from the ESP32 into the same
// motor / analysis / alert shapes the dashboard already uses, plus a
// notification feed. Pure JavaScript, no Node-only imports.

export const RIG_ID = 'MG-RIG';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const finite = Number.isFinite;
const uid = () => (globalThis.crypto?.randomUUID?.() || String(Math.random()).slice(2));

// Rig thermal reference: first-order model, T_ref -> ambient + K * I^2.
// K and TAU are uncalibrated defaults for the 12 V gear-motor; calibrate on healthy runs.
export const RIG_CONFIG = {
  K_C_PER_A2: 8,        // steady surface rise per A^2 (degC)
  TAU_S: 240,           // thermal time constant (s)
  STALE_MS: 5000,       // no telemetry for this long -> data is stale
  COOLING_SLOPE: 0.5,   // degC/min rise that the load does not explain
  COOLING_HOLD_S: 15,   // seconds the condition must persist (3 x 5 s windows)
  CURRENT_FLAT: 0.15,   // relative current change still considered "flat"
  WARMUP_S: 180,        // ignore start-up heating for this long after each motor start
};

export function createLiveStore({ mode = 'hardware', now = () => Date.now(), config = RIG_CONFIG } = {}) {
  const S = {
    mode, samples: [], events: [], alerts: [], notes: [], noteSeq: 0,
    gateway: { online: false, since: null, port: null, broker: null }, device: null,
    firmware: null, lastRx: 0, ref: null, refTs: null, coolingSince: null,
    lastStatus: null, commands: [], acks: [], runSince: null, kLearned: null, steadySince: null, created: now(),
  };

  function notify(level, title, body) {
    S.noteSeq += 1;
    S.notes.push({ n: S.noteSeq, ts: now(), level, title, body });
    S.notes = S.notes.slice(-200);
  }

  function addEvent(kind, severity, message, extra = {}) {
    const e = { id: uid(), type: kind, kind, severity, message, timestamp: now(), motor_id: RIG_ID, motor: 'Mini-conveyor · live rig', source: 'measured', ...extra };
    S.events.unshift(e);
    S.events = S.events.slice(0, 300);
    return e;
  }

  // ---------- analysis ----------
  function slopePerMin(points) {
    const p = points.filter(s => finite(s.temperature));
    if (p.length < 20) return null;
    const t0 = p[0].timestamp;
    const xs = p.map(s => (s.timestamp - t0) / 60000), ys = p.map(s => s.temperature);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    return den > 0 ? num / den : null;
  }
  const meanOf = (arr, key) => { const v = arr.map(s => s[key]).filter(finite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

  function analyze() {
    const t = now(), last = S.samples.at(-1);
    const findings = [];
    if (!last) findings.push({ sensor: 'timestamp', type: 'stale', reason: 'Waiting for the first rig telemetry over MQTT' });
    else {
      if (t - S.lastRx > config.STALE_MS) findings.push({ sensor: 'timestamp', type: 'stale', reason: `No telemetry for ${Math.round((t - S.lastRx) / 1000)} s — check the Wi-Fi / USB link and the gateway` });
      const sens = last.sensors || {};
      if (sens.ds18b20 === false || !finite(last.temperature)) findings.push({ sensor: 'temperature', type: 'missing', reason: 'DS18B20 reading unavailable' });
      if (sens.dht22 === false || !finite(last.ambient)) findings.push({ sensor: 'ambient', type: 'missing', reason: 'DHT22 reading unavailable' });
      if (sens.acs712 === false || !finite(last.current)) findings.push({ sensor: 'current', type: 'missing', reason: 'ACS712 reading unavailable' });
      if (sens.adxl345 === false || !finite(last.vibration)) findings.push({ sensor: 'vibration', type: 'missing', reason: 'ADXL345 reading unavailable' });
      if (finite(last.temperature) && (last.temperature < -20 || last.temperature > 125)) findings.push({ sensor: 'temperature', type: 'range', reason: 'Outside the DS18B20 working range' });
      if (finite(last.current) && last.current > 20) findings.push({ sensor: 'current', type: 'range', reason: 'Outside the ACS712-20A range' });
      const prev = S.samples.at(-2);
      if (prev && finite(prev.temperature) && finite(last.temperature) && last.timestamp - prev.timestamp <= 2500 && Math.abs(last.temperature - prev.temperature) > 4) findings.push({ sensor: 'temperature', type: 'spike', reason: 'Temperature jumped more than 4 °C in one sample' });
    }
    // Sensors this rig does not have: reported, never counted against confidence.
    const notFitted = [{ sensor: 'voltage', type: 'not fitted', reason: 'No voltage sensor on this rig' }, { sensor: 'speed', type: 'not fitted', reason: 'No tachometer on this rig' }];
    const blocking = findings.length > 0;
    const quality = { status: blocking ? 'LIMITED' : 'VALID', score: blocking ? null : 100, findings: [...findings, ...notFitted], checked: 4 };

    const recent = last ? S.samples.filter(s => s.timestamp >= t - 60000) : [];
    const slope = slopePerMin(recent);
    const iNow = meanOf(S.samples.filter(s => s.timestamp >= t - 30000), 'current_filtered');
    const iBefore = meanOf(S.samples.filter(s => s.timestamp < t - 30000 && s.timestamp >= t - 90000), 'current_filtered');
    const iChange = finite(iNow) && finite(iBefore) ? Math.abs(iNow - iBefore) / Math.max(iBefore, 0.05) : null;
    const residual = last && finite(last.temperature) && finite(S.ref) ? last.temperature - S.ref : null;

    const running = last?.motor_state === 'FORWARD' && !last.startup_grace;
    const warm = running && S.runSince !== null && t - S.runSince >= config.WARMUP_S * 1000;
    const calibrated = S.kLearned !== null; // residual alarms only once K is learned on this rig
    const coolingNow = !blocking && warm && finite(slope) && slope >= config.COOLING_SLOPE && finite(iChange) && iChange < config.CURRENT_FLAT;
    if (coolingNow) S.coolingSince = S.coolingSince ?? t; else S.coolingSince = null;
    const coolingConfirmed = S.coolingSince !== null && t - S.coolingSince >= config.COOLING_HOLD_S * 1000;

    const reasons = [], recs = [];
    const fwHealth = last?.health;
    // Safety: current flowing while the firmware says the motor is off (short, stuck driver, or a bad sensor).
    const offStates = ['STOPPED', 'INITIALIZING', 'RECOVERY_PAUSE'];
    const offWindow = S.samples.filter(x => x.timestamp >= t - 3000);
    const offCurrent = !!last && offWindow.length >= 2 && offWindow.every(x => offStates.includes(x.motor_state) && finite(x.current_filtered) && x.current_filtered > 0.3) && last.sensors?.acs712 !== false;
    if (coolingConfirmed) reasons.push({ signal: 'temperature', observed: last.temperature, reference: S.ref, detail: `Temperature rising ${slope.toFixed(2)} °C/min while current is flat (±${(iChange * 100).toFixed(0)} %) — cooling loss suspected` });
    else if (finite(slope) && slope > 0.3 && warm) reasons.push({ signal: 'temperature', observed: last.temperature, reference: S.ref, detail: `Temperature rising ${slope.toFixed(2)} °C/min` });
    if (warm && calibrated && finite(residual) && residual > 5) reasons.push({ signal: 'temperature', observed: last.temperature, reference: S.ref, detail: `${residual.toFixed(1)} °C above the rig reference` });
    if (last && finite(last.vibration) && last.vibration >= 0.3) reasons.push({ signal: 'vibration', observed: last.vibration, reference: 0.3, detail: 'Vibration above the firmware warning level' });
    if (last && finite(last.current_filtered) && last.current_filtered >= 1.0) reasons.push({ signal: 'current', observed: last.current_filtered, reference: 1.0, detail: 'Current above the firmware warning level' });
    if (offCurrent) reasons.unshift({ signal: 'current', observed: last.current_filtered, reference: 0, detail: `${last.current_filtered.toFixed(2)} A flowing while the motor is commanded OFF — possible short, stuck driver or faulty current sensor` });
    if (fwHealth === 'DANGER') reasons.unshift({ signal: 'firmware', observed: null, reference: null, detail: 'Protection latched: ' + (last.fault || 'fault') });
    else if (fwHealth === 'WARNING' && last.warning && !/Waiting|starting|Operator restart/i.test(last.warning)) reasons.push({ signal: 'firmware', observed: null, reference: null, detail: 'Firmware warning: ' + last.warning });

    let status;
    if (offCurrent) status = 'ALERT';
    else if (blocking) status = 'LIMITED';
    else if (fwHealth === 'DANGER' || coolingConfirmed || (warm && calibrated && finite(residual) && residual > 10)) status = 'ALERT';
    else if (reasons.length) status = 'WATCH';
    else status = 'NORMAL';

    const thermal = clamp(Math.max(warm && calibrated && finite(residual) ? (residual - 2) / 12 : 0, warm && finite(slope) ? (slope - 0.2) / 1.5 : 0, last && finite(last.temperature) ? (last.temperature - 35) / 25 : 0), 0, 1);
    const vibration = last && finite(last.vibration) ? clamp((last.vibration - 0.15) / 0.65, 0, 1) : 0;
    const electrical = last && finite(last.current_filtered) ? clamp((last.current_filtered - 0.8) / 1.2, 0, 1) : 0;
    let health = blocking ? null : Math.round(clamp(100 - 50 * thermal - 25 * vibration - 25 * electrical, 0, 100));
    if (health !== null && fwHealth === 'DANGER') health = Math.min(health, 20);

    if (offCurrent) recs.push({ code: 'safety', priority: 0, title: 'Disconnect the 12 V supply and inspect', reason: reasons[0].detail, steps: ['Unplug the 12 V supply now; the firmware can only turn the PWM pins off.', 'Touch-check the BTS7960, motor and wiring for heat (carefully).', 'Check the BTS7960 enable/PWM wiring and the ACS712 zero (motor off should read ≈ 0 A).', 'Power up again only when the off-state current is near zero.'], evidence: 'Safety rule: current must be near zero whenever the motor is commanded off.' });
    if (blocking) recs.push({ code: 'sensor', priority: 1, title: 'Restore measurement confidence', reason: findings.map(f => f.sensor + ': ' + f.reason).join('; '), steps: ['Check the link strip: Wi-Fi connected (or USB cable plugged in and the serial port shown).', 'Inspect the indicated sensor wiring (DS18B20 on GPIO 4, DHT22 on GPIO 13, ADXL345 on I²C, ACS712 on GPIO 34).', 'Health is withheld until every required reading is valid again.'], evidence: 'Data-quality rule on measured telemetry.' });
    if (last?.latched) recs.push({ code: 'fault', priority: 1, title: 'Inspect, then restart from the dashboard', reason: 'Protection stopped the motor: ' + (last.fault || 'fault'), steps: ['Inspect the conveyor: belt, rollers, motor body and wiring.', 'Wait until the motor is below 45 °C and all sensors are valid.', 'Use “Operator restart” on the Live rig page; the firmware refuses it if conditions are unsafe.'], evidence: 'Firmware latched protection; restart is always a manual decision.' });
    if (coolingConfirmed || (warm && calibrated && finite(residual) && residual > 5)) recs.push({ code: 'cooling', priority: 1, title: 'Inspect cooling and airflow', reason: reasons.find(r => r.signal === 'temperature')?.detail || 'Heating not explained by the load', steps: ['Check that the fan turns and nothing blocks the airflow.', 'Check belt tension and mechanical drag.', 'Watch the temperature slope return to zero after the intervention.'], evidence: 'Rate-of-rise with flat current; uncalibrated rig reference.' });
    if (last && finite(last.current_filtered) && last.current_filtered >= 1.0) recs.push({ code: 'load', priority: 2, title: 'Inspect conveyor resistance', reason: `Current is ${last.current_filtered.toFixed(2)} A`, steps: ['Look for a jam, belt rubbing or a seized roller.', 'Blockage above 1.3 A triggers the firmware reverse-and-stop routine.'], evidence: 'Firmware current thresholds (1.0 A warning, 1.3 A blockage, 2.0 A critical).' });
    if (last && finite(last.vibration) && last.vibration >= 0.3) recs.push({ code: 'vibration', priority: 2, title: 'Inspect mechanical vibration', reason: `Vibration RMS is ${last.vibration.toFixed(3)} g`, steps: ['Check roller mounting, belt alignment and loose parts.'], evidence: 'Firmware vibration thresholds (0.30 g warning, 0.80 g stop).' });

    return {
      status, health, quality, residual, expected: S.ref, slope, current_change: iChange,
      risk: blocking ? null : Math.round(Math.max(thermal, vibration, electrical) * 100), reasons,
      confidence: blocking ? 'Insufficient sensor confidence' : 'Measured · uncalibrated rig reference',
      model: 'dc12v_rig_measured_v1', health_note: 'Transparent priority index on measured data, not remaining life or failure probability.',
      recommendations: recs.sort((a, b) => a.priority - b.priority), cooling_confirmed: coolingConfirmed, off_current: offCurrent,
      warmed_up: warm, calibrated, k_learned: S.kLearned, k_used: S.kLearned ?? config.K_C_PER_A2,
    };
  }

  function updateAlerts(a) {
    const open = S.alerts.find(x => x.status !== 'resolved');
    const last = S.samples.at(-1);
    if (!last && now() - S.created < 15000) return; // still starting up
    if (['ALERT', 'LIMITED'].includes(a.status)) {
      const title = a.off_current ? 'Current while the motor is off' : a.status === 'LIMITED' ? 'Measurement confidence lost' : last?.latched ? 'Protection stopped the motor' : a.cooling_confirmed ? 'Cooling loss suspected' : 'Operating deviation detected';
      const reason = a.recommendations[0]?.reason || a.reasons.map(r => r.detail).join('; ');
      if (!open || open.title !== title) {
        if (open) { open.status = 'resolved'; open.resolved_at = now(); }
        const severity = a.status === 'LIMITED' ? 'limited' : 'high';
        S.alerts.unshift({ id: 'live-' + uid(), motor_id: RIG_ID, motor: 'Mini-conveyor · live rig', title, severity, status: 'open', created_at: now(), source: 'measured', reason });
        notify(a.status === 'LIMITED' ? 'warning' : 'critical', title, reason);
      }
    } else if (open) {
      open.status = 'resolved'; open.resolved_at = now();
      notify('ok', 'Live rig back to ' + a.status.toLowerCase(), open.title + ' resolved');
    }
    S.alerts = S.alerts.slice(0, 100);
  }

  // Learn the rig's own heating constant while it runs steadily and healthily:
  // K = (T_surface - T_ambient) / I^2, averaged slowly. Makes the reference fit this motor.
  function learnSteadyState(sample, a) {
    const t = sample.timestamp, I = sample.current_filtered;
    const steady = a.warmed_up && sample.health === 'HEALTHY' && !a.cooling_confirmed && finite(a.slope) && Math.abs(a.slope) < 0.1 && finite(I) && I > 0.1 && finite(sample.temperature) && finite(sample.ambient);
    if (!steady) { S.steadySince = null; return; }
    S.steadySince = S.steadySince ?? t;
    if (t - S.steadySince < 60000) return;
    const k = clamp((sample.temperature - sample.ambient) / (I * I), 0.5, 80);
    S.kLearned = S.kLearned === null ? k : 0.98 * S.kLearned + 0.02 * k;
  }

  function evaluate() {
    const a = analyze();
    S.analysis = a;
    updateAlerts(a);
    if (S.lastStatus && S.lastStatus !== a.status && a.status === 'WATCH') notify('warning', 'Live rig needs attention', a.reasons[0]?.detail || 'Watch condition');
    S.lastStatus = a.status;
    return a;
  }

  // USB (gateway serial bridge) and/or Wi-Fi (the ESP32's own MQTT session)
  function linkInfo() {
    const usb = !!(S.gateway.online && S.gateway.serial);
    const wifi = !!S.device?.online;
    const via = wifi && usb ? (S.gateway.port === 'virtual' ? 'virtual rig' : `Wi-Fi ${S.device.ip || ''} + USB`) : wifi ? `Wi-Fi ${S.device.ip || ''}`.trim() : usb ? (S.gateway.port === 'virtual' ? 'virtual rig' : `USB ${S.gateway.port || ''}`.trim()) : 'none';
    return { connected: usb || wifi, usb, wifi, via, rssi: wifi ? S.device.rssi ?? null : null, ssid: wifi ? S.device.ssid || null : null };
  }

  // ---------- ingestion ----------
  function ingest(topic, payload) {
    let msg;
    try { msg = typeof payload === 'string' ? JSON.parse(payload) : JSON.parse(payload.toString()); } catch { msg = null; }
    const leaf = topic.split('/').at(-1);
    if (leaf === 'gateway' || leaf === 'link') {
      if (!msg) return;
      const before = linkInfo();
      if (leaf === 'gateway') S.gateway = { ...S.gateway, ...msg };
      else S.device = { ...msg, ts: now() };
      const after = linkInfo();
      if (before.connected !== after.connected) S.gateway.since = now();
      if (before.connected && !after.connected) { addEvent('link_lost', 'warning', 'Rig link lost (USB and Wi-Fi)'); notify('warning', 'Rig disconnected', msg.note || 'Neither USB nor Wi-Fi is delivering data from the ESP32'); }
      else if (!before.connected && after.connected) { addEvent('link_up', 'info', `Rig connected via ${after.via}`); notify('ok', 'Rig connected', `ESP32 streaming over MQTT via ${after.via}`); }
      else if (before.connected && after.connected && before.via !== after.via) addEvent('link_change', 'info', `Rig link now via ${after.via}`);
      return;
    }
    if (!msg) return;
    if (leaf === 'telemetry') {
      const t = now();
      const prev = S.samples.at(-1);
      if (prev && finite(prev.uptime_ms) && finite(msg.uptime_ms) && msg.uptime_ms + 2000 < prev.uptime_ms) {
        addEvent('device_restart', 'warning', 'ESP32 restarted (uptime reset)');
        notify('warning', 'Rig restarted', 'The ESP32 rebooted; protection re-checks sensors and recalibrates current');
      }
      if (prev && msg.seq === prev.seq && msg.uptime_ms === prev.uptime_ms) return; // duplicate
      const sample = {
        timestamp: t, seq: msg.seq, uptime_ms: msg.uptime_ms,
        temperature: msg.temperature, ambient: msg.ambient, humidity: msg.humidity,
        current: msg.current, current_filtered: msg.current_filtered, vibration: msg.vibration,
        ax: msg.ax, ay: msg.ay, az: msg.az, motor_state: msg.motor_state, health: msg.health,
        warning: msg.warning, fault: msg.fault, latched: !!msg.latched, startup_grace: !!msg.startup_grace,
        rpwm: msg.rpwm, lpwm: msg.lpwm, sensors: msg.sensors || {}, firmware: msg.firmware,
        voltage: null, speed: null, source: 'measured',
      };
      // thermal reference
      const amb = finite(sample.ambient) ? sample.ambient : finite(prev?.ambient) ? prev.ambient : 25;
      const I = sample.motor_state === 'FORWARD' && finite(sample.current_filtered) ? sample.current_filtered : 0; // reference heating only from commanded running
      if (sample.motor_state === 'FORWARD' && (prev?.motor_state !== 'FORWARD' || S.runSince === null)) S.runSince = prev ? t : t - config.WARMUP_S * 1000;
      if (sample.motor_state !== 'FORWARD') S.runSince = null;
      if (!finite(S.ref)) S.ref = finite(sample.temperature) ? sample.temperature : amb;
      else {
        const dt = Math.max(0, (t - (S.refTs || t)) / 1000);
        const eq = amb + (S.kLearned ?? config.K_C_PER_A2) * I * I;
        S.ref += (eq - S.ref) * (1 - Math.exp(-dt / config.TAU_S));
      }
      S.refTs = t;
      sample.expected = S.ref;
      S.firmware = msg.firmware || S.firmware;
      S.lastRx = t;
      S.samples.push(sample);
      if (S.samples.length > 3600) S.samples.splice(0, S.samples.length - 3600);
      const a = evaluate();
      sample.a_status = a.status; sample.a_health = a.health;
      learnSteadyState(sample, a);
      return;
    }
    if (leaf === 'event') {
      const sev = msg.severity || 'info';
      addEvent(msg.kind || 'event', sev, msg.message || '', { motor_state: msg.motor_state });
      if (msg.kind === 'health') return; // the status/alert logic already notifies health changes
      if (sev === 'danger') notify('critical', titleFor(msg.kind), msg.message);
      else if (sev === 'warning') notify('warning', titleFor(msg.kind), msg.message);
      return;
    }
    if (leaf === 'ack') {
      S.acks.unshift({ ...msg, timestamp: now() }); S.acks = S.acks.slice(0, 50);
      addEvent('command_' + String(msg.command || '').toLowerCase(), msg.ok ? 'info' : 'warning', `${msg.command}: ${msg.message}`);
      notify(msg.ok ? 'ok' : 'warning', msg.ok ? `Command ${msg.command} accepted` : `Command ${msg.command} refused`, msg.message);
      return;
    }
    if (leaf === 'hello') { S.firmware = msg.firmware; addEvent('firmware_hello', 'info', `Firmware ${msg.firmware} online`); }
  }

  function titleFor(kind) {
    return ({ emergency_stop: 'Emergency stop', blockage: 'Motor blockage detected', reverse: 'Clearing blockage', health: 'Health changed', calibration: 'Current sensor calibration', device_restart: 'Rig restarted' })[kind] || 'Rig event';
  }

  // ---------- views ----------
  function motor() {
    const a = S.analysis || evaluate();
    const last = S.samples.at(-1);
    const hist = [];
    for (let i = S.samples.length - 1, lastTs = Infinity; i >= 0 && hist.length < 720; i--) {
      const s = S.samples[i]; if (lastTs - s.timestamp >= 4900) { hist.push({ timestamp: s.timestamp, temperature: s.temperature, expected: s.expected, ambient: s.ambient, current: s.current_filtered, voltage: null, vibration: s.vibration, speed: null, status: s.a_status, health: s.a_health }); lastTs = s.timestamp; }
    }
    hist.reverse();
    return {
      id: RIG_ID, name: 'Mini-conveyor · live rig', location: 'Lab bench · USB → MQTT', profile: 'dc12v_rig_measured_v1',
      criticality: 'critical', scenario: 'measured', live: true, source: 'measured', mode: S.mode,
      clock: last?.timestamp || now(), sequence: last?.seq || 0, temperature: last?.temperature ?? null, reference: S.ref,
      history: hist, persistence: 0, version: 0,
      last: { timestamp: last?.timestamp || now(), sequence: last?.seq || 0, temperature: last?.temperature ?? null, ambient: last?.ambient ?? null, current: last?.current_filtered ?? null, voltage: null, vibration: last?.vibration ?? null, speed: null, source: 'measured' },
      analysis: { status: a.status, health: a.health, quality: a.quality, residual: a.residual, expected: a.expected, risk: a.risk, reasons: a.reasons, confidence: a.confidence, model: a.model, health_note: a.health_note },
      recommendations: a.recommendations,
    };
  }

  function state({ since = 0, window = 600 } = {}) {
    const a = S.analysis || evaluate();
    const t = now(), last = S.samples.at(-1);
    return {
      mode: S.mode, motor_id: RIG_ID, server_time: t,
      link: { ...linkInfo(), gateway: S.gateway, device: S.device, firmware: S.firmware, last_rx: S.lastRx || null, age_ms: S.lastRx ? t - S.lastRx : null, streaming: !!S.lastRx && t - S.lastRx <= config.STALE_MS },
      last: last || null, analysis: a,
      samples: S.samples.filter(s => s.timestamp >= t - window * 1000).map(s => ({ timestamp: s.timestamp, temperature: s.temperature, expected: s.expected, ambient: s.ambient, current: s.current, current_filtered: s.current_filtered, vibration: s.vibration })),
      events: S.events.slice(0, 40), alerts: S.alerts.slice(0, 20),
      notifications: S.notes.filter(n => n.n > since), note_seq: S.noteSeq, acks: S.acks.slice(0, 5),
      config,
    };
  }

  function ack(id, by) {
    const a = S.alerts.find(x => x.id === id);
    if (!a) return false;
    if (a.status === 'resolved') throw Object.assign(Error('Alert is already resolved'), { status: 409 });
    a.status = 'acknowledged'; a.acknowledged_by = by; return true;
  }

  function tick() { if (S.samples.length || S.gateway.online) evaluate(); }

  return { ingest, motor, state, ack, tick, addEvent, notify, alerts: () => S.alerts, events: () => S.events, raw: S };
}
