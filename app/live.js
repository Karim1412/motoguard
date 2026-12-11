// Live rig store: turns measured MQTT messages from the ESP32 into the same
// motor / analysis / alert shapes the dashboard already uses, plus a
// notification feed. Pure JavaScript, no Node-only imports.
//
// Intelligence layered on the firmware protection:
//  1. Physics: first-order thermal reference T = ambient + K·I², K learned on this rig.
//  2. Cooling loss: temperature rising with flat current (the 2024 fan-jam signature).
//  3. Prediction: time until the trend reaches the firmware trip limit.
//  4. Learned behaviour model: per-signal statistics of healthy running; every new sample
//     gets a distance (σ) and the signal that drives it — explainable anomaly detection.
//  5. Sensor fusion: redundant sensors cross-check each other (IR vs contact temperature,
//     INA vs ACS712 current) and the redundant one takes over when the primary fails.
//  6. Safety-limit synchronisation: desired (approved) vs reported (device) limits.
//  7. Relationship model: the signals' joint behaviour (covariance) — what each signal should be
//     given the others.
//  8. Duty-cycle and energy models: loaded/unloaded time, cycle rate and energy vs a learned
//     baseline (leak / short-cycling / efficiency loss, expressed in kWh and money).

import { DEFAULTS, THRESHOLDS } from './thresholds.js';
import { diagnose } from './spectrum.js';
import { newRelations, relLearn, relFinalize, relScore, createDutyModel } from './models.js';

export const RIG_ID = 'MG-RIG';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const finite = Number.isFinite;
const uid = () => (globalThis.crypto?.randomUUID?.() || String(Math.random()).slice(2));
const FW_KEYS = Object.fromEntries(THRESHOLDS.filter(t => t.fw).map(t => [t.fw, t.key]));

// Physical constants of the rig model (not manager thresholds).
export const RIG_CONFIG = {
  K_C_PER_A2: 8,        // default steady surface rise per A^2 (degC), replaced by the learned K
  TAU_S: 240,           // thermal time constant (s)
  BASELINE_SAMPLES: 240, // seconds of healthy running learned before the behaviour model scores
  TREND_BUCKET_S: 60,    // one health-trend point per minute of warm running
  TREND_MAX: 10080,      // 7 days of points
  DUTY_WINDOW_S: 600,    // rolling window for duty cycle and energy
  DUTY_BASELINE_S: 900,  // healthy running learned for the duty / energy baseline
  NOMINAL_V: 12,         // supply used to estimate power when no INA is fitted
};
const REL_KEYS = ['current', 'vibration', 'rise', 'power', 'rpm', 'vib_high'];


// Behaviour-model features. floor = smallest standard deviation used, so a very
// steady signal does not turn sensor noise into a huge score.
const FEATURES = [
  { key: 'current', label: 'Current', unit: 'A', floor: 0.03 },
  { key: 'vibration', label: 'Vibration', unit: 'g', floor: 0.015 },
  { key: 'slope', label: 'Temperature rise rate', unit: '°C/min', floor: 0.15 },
  { key: 'rise', label: 'Temperature rise over ambient', unit: '°C', floor: 0.6 },
  { key: 'power', label: 'Electrical power', unit: 'W', floor: 0.3 },
  { key: 'rpm', label: 'Shaft speed', unit: 'rpm', floor: 15 },
  { key: 'vib_high', label: 'High-frequency vibration (> 50 Hz)', unit: 'g', floor: 0.004 },
];
const FLOORS = Object.fromEntries(FEATURES.map(f => [f.key, f.floor]));

export function createLiveStore({ mode = 'hardware', now = () => Date.now(), config = RIG_CONFIG } = {}) {
  const S = {
    mode, samples: [], events: [], alerts: [], notes: [], noteSeq: 0,
    gateway: { online: false, since: null, port: null, broker: null }, device: null,
    firmware: null, lastRx: 0, ref: null, refTs: null, coolingSince: null,
    lastStatus: null, acks: [], runSince: null, kLearned: null, steadySince: null, created: now(),
    T: { ...DEFAULTS }, tVersion: 1,
    desired: null, reported: null, reportedAt: null, lastPush: 0, synced: null,
    model: newModel(), anomalyRun: 0, disagreeT: 0, disagreeI: 0, sagActive: false,
    trend: [], bucket: null,
  };
  const duty = createDutyModel(config);
  let relFit = null;
  function newModel() { return { n: 0, mean: {}, m2: {}, count: {}, locked: false, learnedAt: null, peaks: [], runHz: null, absorbed: 0, rel: null }; }
  const labelOf = k => FEATURES.find(f => f.key === k);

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

  // ---------- thresholds & safety-limit sync ----------
  function applyThresholds(values, version) {
    const before = S.desired;
    S.T = { ...DEFAULTS, ...values }; S.tVersion = version ?? S.tVersion;
    S.desired = Object.fromEntries(Object.entries(FW_KEYS).map(([fw, k]) => [fw, S.T[k]]));
    S.lastPush = 0; // push at the next opportunity
    if (before && JSON.stringify(before) !== JSON.stringify(S.desired)) addEvent('limits_changed', 'info', `Approved safety limits v${S.tVersion} — pushing to the rig`);
  }
  const fwVersion = () => { const m = String(S.firmware || '').match(/(\d+)\.(\d+)/); return m ? Number(m[1]) + Number(m[2]) / 100 : 0; };
  const supportsLimits = () => fwVersion() >= 1.04 || S.reported !== null;
  function mismatched() {
    if (!S.desired || !S.reported) return S.desired ? Object.keys(S.desired) : [];
    return Object.keys(S.desired).filter(k => !finite(S.reported[k]) || Math.abs(S.reported[k] - S.desired[k]) > 1e-3);
  }
  function limitsStatus() {
    const diff = mismatched();
    return {
      version: S.tVersion, desired: S.desired, reported: S.reported, reported_at: S.reportedAt,
      supported: supportsLimits(), firmware: S.firmware,
      in_sync: !!S.reported && diff.length === 0, pending: diff,
      note: !S.firmware ? 'Rig not connected yet' : !supportsLimits() ? `Firmware ${S.firmware} enforces its built-in limits; flash firmware 1.4+ for remote limits` : diff.length ? 'Waiting for the rig to confirm the approved limits' : 'The rig confirmed the approved limits',
    };
  }
  // Commands the gateway should publish now (desired-state reconciliation).
  function pendingCommands() {
    if (!S.desired || !linkInfo().connected || !supportsLimits()) return [];
    const diff = mismatched();
    if (S.reported && !diff.length) return [];
    if (now() - S.lastPush < 8000) return [];
    S.lastPush = now();
    const cmds = (S.reported ? diff : Object.keys(S.desired)).map(k => `SET ${k} ${Number(S.desired[k]).toFixed(2)}`);
    // Sent twice: a limit that would briefly cross its partner (e.g. raising both warning and trip)
    // is refused on the first pass and accepted on the second, after its partner moved.
    return [...cmds, ...(cmds.length > 1 ? cmds : []), 'LIMITS'];
  }

  // ---------- analysis helpers ----------
  function slopePerMin(points) {
    const p = points.filter(s => finite(s.temp));
    if (p.length < 20) return null;
    const t0 = p[0].timestamp;
    const xs = p.map(s => (s.timestamp - t0) / 60000), ys = p.map(s => s.temp);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    return den > 0 ? num / den : null;
  }
  const meanOf = (arr, key) => { const v = arr.map(s => s[key]).filter(finite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

  // Behaviour model (Welford running mean / variance per signal).
  function learn(x, absorb = false) {
    const M = S.model; if (!absorb) M.n += 1; else M.absorbed += 1;
    for (const f of FEATURES) {
      const v = x[f.key]; if (!finite(v)) continue;
      const c = (M.count[f.key] || 0) + 1; M.count[f.key] = c;
      const mean = M.mean[f.key] ?? 0, d = v - mean, nm = mean + d / c;
      M.mean[f.key] = nm; M.m2[f.key] = (M.m2[f.key] || 0) + d * (v - nm);
    }
    if (!M.rel) { const keys = REL_KEYS.filter(k => finite(x[k])); if (keys.length >= 2) M.rel = newRelations(keys); }
    if (M.rel) relLearn(M.rel, x);
    if (!absorb && !M.locked && M.n >= config.BASELINE_SAMPLES) {
      M.locked = true; M.learnedAt = now(); relFit = M.rel ? relFinalize(M.rel, FLOORS) : null;
      addEvent('baseline_learned', 'info', `Healthy behaviour learned from ${M.n} s of running`);
      notify('ok', 'Behaviour model ready', `Learned from ${Math.round(M.n / 60)} min of healthy running — anomaly scoring is on`);
    }
  }
  function score(x) {
    const M = S.model; if (!M.locked) return null;
    const parts = [];
    for (const f of FEATURES) {
      const v = x[f.key], c = M.count[f.key] || 0; if (!finite(v) || c < 30) continue;
      const sd = Math.max(Math.sqrt(M.m2[f.key] / (c - 1)), f.floor);
      parts.push({ key: f.key, label: f.label, unit: f.unit, value: v, mean: M.mean[f.key], sd, z: (v - M.mean[f.key]) / sd });
    }
    if (!parts.length) return null;
    parts.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
    const uni = Math.abs(parts[0].z), rel = relScore(relFit, x);
    return { score: Math.max(uni, rel?.score ?? 0), uni, parts, rel };
  }

  function analyze() {
    const t = now(), last = S.samples.at(-1), T = S.T;
    const findings = [];   // blocking: health withheld
    const notes = [];      // non-blocking quality notes
    const sens = last?.sensors || {};
    const irOK = sens.mlx90614 === true && finite(last?.ir_temp);
    const inaOK = sens.ina === true && finite(last?.ina_current);
    if (!last) findings.push({ sensor: 'timestamp', type: 'stale', reason: 'Waiting for the first rig telemetry over MQTT' });
    else {
      if (t - S.lastRx > T.stale_s * 1000) findings.push({ sensor: 'timestamp', type: 'stale', reason: `No telemetry for ${Math.round((t - S.lastRx) / 1000)} s — check the Wi-Fi / USB link and the gateway` });
      const dsBad = sens.ds18b20 === false || !finite(last.temperature);
      if (dsBad && irOK) notes.push({ sensor: 'temperature', type: 'fallback', reason: 'DS18B20 unavailable — using the MLX90614 IR reading (redundant sensor)' });
      else if (dsBad) findings.push({ sensor: 'temperature', type: 'missing', reason: 'DS18B20 reading unavailable' });
      if (sens.dht22 === false || !finite(last.ambient)) findings.push({ sensor: 'ambient', type: 'missing', reason: 'DHT22 reading unavailable' });
      if (sens.acs712 === false || !finite(last.current)) findings.push({ sensor: 'current', type: 'missing', reason: 'ACS712 reading unavailable' });
      if (sens.adxl345 === false || !finite(last.vibration)) findings.push({ sensor: 'vibration', type: 'missing', reason: 'ADXL345 reading unavailable' });
      if (finite(last.temperature) && (last.temperature < -20 || last.temperature > 125)) findings.push({ sensor: 'temperature', type: 'range', reason: 'Outside the DS18B20 working range' });
      if (finite(last.current) && last.current > 20) findings.push({ sensor: 'current', type: 'range', reason: 'Outside the ACS712-20A range' });
      const prev = S.samples.at(-2);
      if (prev && finite(prev.temperature) && finite(last.temperature) && last.timestamp - prev.timestamp <= 2500 && Math.abs(last.temperature - prev.temperature) > 4) findings.push({ sensor: 'temperature', type: 'spike', reason: 'Temperature jumped more than 4 °C in one sample' });
      if (S.disagreeT >= 10) notes.push({ sensor: 'temperature', type: 'disagreement', reason: `IR (${last.ir_temp?.toFixed(1)} °C) and contact (${last.temperature?.toFixed(1)} °C) sensors disagree by more than ${T.sensor_disagree_c} °C` });
      if (S.disagreeI >= 5) notes.push({ sensor: 'current', type: 'disagreement', reason: `INA (${last.ina_current?.toFixed(2)} A) and ACS712 (${last.current_filtered?.toFixed(2)} A) disagree by more than ${T.current_disagree_a} A` });
    }
    const notFitted = [];
    if (!(sens.ina === true)) notFitted.push({ sensor: 'voltage', type: 'not fitted', reason: 'No INA219/INA226 on the I²C bus' });
    if (!(sens.tach === true)) notFitted.push({ sensor: 'speed', type: 'not fitted', reason: 'No tachometer configured' });
    if (!(sens.mlx90614 === true)) notFitted.push({ sensor: 'ir_temperature', type: 'not fitted', reason: 'No MLX90614 on the I²C bus' });
    const blocking = findings.length > 0;
    const quality = { status: blocking ? 'LIMITED' : 'VALID', score: blocking ? null : notes.length ? 80 : 100, findings: [...findings, ...notes, ...notFitted], checked: 4 + (irOK ? 1 : 0) + (inaOK ? 1 : 0) + (sens.tach ? 1 : 0) };

    // Under load cycling the temperature ripples with every cycle: fit the slope over two cycles.
    const dm = duty.raw(), cycling = dm.mode === 'cycling';
    const cycleS = cycling && dm.base?.rate_h > 0 ? 3600 / dm.base.rate_h : cycling ? 120 : 0;
    const slopeWin = clamp(2 * cycleS, 60, 600);
    const recent = last ? S.samples.filter(s => s.timestamp >= t - slopeWin * 1000) : [];
    const slope = slopePerMin(recent);
    const iNow = meanOf(S.samples.filter(s => s.timestamp >= t - 30000), 'current_filtered');
    const iBefore = meanOf(S.samples.filter(s => s.timestamp < t - 30000 && s.timestamp >= t - 90000), 'current_filtered');
    const iChange = finite(iNow) && finite(iBefore) ? Math.abs(iNow - iBefore) / Math.max(iBefore, 0.05) : null;
    const temp = last?.temp;
    const residual = finite(temp) && finite(S.ref) ? temp - S.ref : null;

    const running = last?.motor_state === 'FORWARD' && !last.startup_grace;
    const warm = running && S.runSince !== null && t - S.runSince >= T.warmup_s * 1000;
    const calibrated = S.kLearned !== null;
    // The flat-current rule needs a steady load; under load cycling cooling loss is judged by the
    // thermal model (I²-driven) and the relationship model instead.
    const coolingNow = !blocking && !cycling && warm && finite(slope) && slope >= T.cooling_slope && finite(iChange) && iChange < T.current_flat_pct / 100;
    if (coolingNow) S.coolingSince = S.coolingSince ?? t; else S.coolingSince = null;
    const coolingConfirmed = S.coolingSince !== null && t - S.coolingSince >= T.cooling_hold_s * 1000;

    // Prediction: minutes until the trend reaches the firmware trip limit.
    const ttl = running && finite(temp) && finite(slope) && slope > 0.05 && temp < T.temp_danger ? (T.temp_danger - temp) / slope : null;
    const ttlWarn = running && finite(temp) && finite(slope) && slope > 0.05 && temp < T.temp_warning ? (T.temp_warning - temp) / slope : null;
    const ttlAlert = warm && finite(ttl) && ttl <= T.ttl_alert_min; // start-up heating is excluded

    // Behaviour model
    const feat = last ? currentFeatures(last, slope) : null;
    const anomaly = warm && !blocking && feat ? score(feat) : null;
    if (anomaly && anomaly.score >= T.anomaly_alert) S.anomalyRun += 1; else S.anomalyRun = 0;
    const anomalyAlert = S.anomalyRun >= 3;
    const anomalyWatch = anomaly && anomaly.score >= T.anomaly_watch;

    // Vibration signature
    const tachHz = sens.tach === true && finite(last?.rpm) && last.rpm > 30 ? last.rpm / 60 : null;
    const runHz = tachHz ?? S.model.runHz;
    const spectrum = running && last?.spec ? diagnose(last.spec, { runHz, runSource: tachHz ? 'tachometer' : S.model.runHz ? 'learned dominant peak' : 'unknown', baselineRms: S.model.locked && finite(S.model.mean.vibration) ? Math.max(S.model.mean.vibration, 0.01) : null }) : null;
    const trend = projectTrend(T);

    const reasons = [], recs = [];
    const fwHealth = last?.health;
    // Safety: current flowing while the motor is commanded off. With an INA fitted, its reading
    // decides whether this is real current (short / stuck driver) or a faulty ACS712.
    const offStates = ['STOPPED', 'INITIALIZING', 'RECOVERY_PAUSE'];
    const offWindow = S.samples.filter(x => x.timestamp >= t - 3000);
    const acsHighOff = !!last && offWindow.length >= 2 && offWindow.every(x => offStates.includes(x.motor_state) && finite(x.current_filtered) && x.current_filtered > 0.3) && sens.acs712 !== false;
    const inaSaysZero = inaOK && Math.abs(last.ina_current) < 0.1;
    const offCurrent = acsHighOff && !inaSaysZero;
    const acsFault = acsHighOff && inaSaysZero;

    if (offCurrent) reasons.push({ signal: 'current', observed: last.current_filtered, reference: 0, detail: `${last.current_filtered.toFixed(2)} A flowing while the motor is commanded OFF — possible short, stuck driver or faulty current sensor${inaOK ? ' (confirmed by the INA sensor)' : ''}` });
    if (acsFault) reasons.push({ signal: 'current', observed: last.current_filtered, reference: last.ina_current, detail: `ACS712 reads ${last.current_filtered.toFixed(2)} A with the motor off but the INA reads ${last.ina_current.toFixed(2)} A — ACS712 or its divider is faulty, not the motor` });
    if (fwHealth === 'DANGER') reasons.unshift({ signal: 'firmware', observed: null, reference: null, detail: 'Protection latched: ' + (last.fault || 'fault') });
    if (coolingConfirmed) reasons.push({ signal: 'temperature', observed: temp, reference: S.ref, detail: `Temperature rising ${slope.toFixed(2)} °C/min while current is flat (±${(iChange * 100).toFixed(0)} %) — cooling loss suspected` });
    else if (finite(slope) && slope > 0.3 && warm) reasons.push({ signal: 'temperature', observed: temp, reference: S.ref, detail: `Temperature rising ${slope.toFixed(2)} °C/min` });
    if (warm && finite(ttl) && ttl <= T.ttl_alert_min * 2) reasons.push({ signal: 'prediction', observed: temp, reference: T.temp_danger, detail: `At this trend the motor reaches the ${T.temp_danger} °C trip limit in ≈ ${ttl.toFixed(1)} min` });
    if (warm && calibrated && finite(residual) && residual > T.residual_watch) reasons.push({ signal: 'temperature', observed: temp, reference: S.ref, detail: `${residual.toFixed(1)} °C above the learned thermal model` });
    const relBreak = anomalyWatch && anomaly.rel && anomaly.rel.score > anomaly.uni + 1 && Math.abs(anomaly.parts.find(p => p.key === anomaly.rel.drivers[0].key)?.z ?? 0) < T.anomaly_watch;
    if (relBreak) { const d = anomaly.rel.drivers[0], f = labelOf(d.key), dp = f.unit === 'rpm' ? 0 : 2; reasons.push({ signal: 'model', observed: d.value, reference: d.expected, detail: `Relationship broken: ${f.label.toLowerCase()} ${d.value.toFixed(dp)} ${f.unit} is normal on its own but abnormal for the other signals — they imply ${d.expected.toFixed(dp)} ${f.unit} (${anomaly.rel.score.toFixed(1)}σ, from ${d.from.map(k => labelOf(k).label.toLowerCase()).join(', ')})` }); }
    else if (anomalyWatch) { const p = anomaly.parts[0]; reasons.push({ signal: 'model', observed: p.value, reference: p.mean, detail: `Behaviour ${anomaly.score.toFixed(1)}σ from normal, driven by ${p.label.toLowerCase()} (${p.value.toFixed(p.unit === 'rpm' ? 0 : 2)} ${p.unit} vs ${p.mean.toFixed(p.unit === 'rpm' ? 0 : 2)} learned)` }); }
    if (last && finite(last.vibration) && last.vibration >= T.vibration_warning) reasons.push({ signal: 'vibration', observed: last.vibration, reference: T.vibration_warning, detail: 'Vibration above the warning limit' });
    if (last && finite(last.current_filtered) && running && last.current_filtered >= T.current_warning) reasons.push({ signal: 'current', observed: last.current_filtered, reference: T.current_warning, detail: 'Current above the warning limit' });
    if (inaOK && finite(last.bus_voltage) && last.bus_voltage < T.undervoltage_v) reasons.push({ signal: 'voltage', observed: last.bus_voltage, reference: 12, detail: `Supply at ${last.bus_voltage.toFixed(2)} V (below ${T.undervoltage_v} V)` });
    if (sens.tach === true && running && finite(last.rpm) && last.rpm < 5 && finite(last.current_filtered) && last.current_filtered > T.current_warning * 0.8) reasons.push({ signal: 'speed', observed: last.rpm, reference: null, detail: 'Shaft not turning while current flows — stall or belt jam' });
    for (const n of notes.filter(n => n.type === 'disagreement')) reasons.push({ signal: 'sensor', observed: null, reference: null, detail: n.reason });
    if (spectrum?.elevated && spectrum.findings[0]) reasons.push({ signal: 'spectrum', observed: spectrum.total_g, reference: null, detail: `Vibration signature: ${spectrum.findings[0].label.toLowerCase()} — ${spectrum.findings[0].evidence}` });
    if (trend?.due) reasons.push({ signal: 'trend', observed: trend.health_now, reference: T.maint_health, detail: `Health index ${Math.round(trend.health_now)} is at or below the maintenance level ${T.maint_health} — plan maintenance now` });
    else if (finite(trend?.eta_h)) reasons.push({ signal: 'trend', observed: trend.health_now, reference: T.maint_health, detail: `Health is trending down ${Math.abs(trend.slope_per_h).toFixed(1)} points/h — maintenance level (${T.maint_health}) in ≈ ${fmtEta(trend.eta_h)}` });
    const dv = duty.view(T);
    for (const f of dv.findings) reasons.push({ signal: f.code === 'energy' ? 'energy' : 'duty', observed: null, reference: null, detail: f.detail });
    if (fwHealth === 'WARNING' && last.warning && !/Waiting|starting|Operator restart/i.test(last.warning)) reasons.push({ signal: 'firmware', observed: null, reference: null, detail: 'Firmware warning: ' + last.warning });

    let status;
    if (offCurrent) status = 'ALERT';
    else if (blocking) status = 'LIMITED';
    else if (fwHealth === 'DANGER' || coolingConfirmed || anomalyAlert || ttlAlert || (warm && calibrated && finite(residual) && residual > T.residual_alert)) status = 'ALERT';
    else if (reasons.length) status = 'WATCH';
    else status = 'NORMAL';

    const thermal = clamp(Math.max(warm && calibrated && finite(residual) ? (residual - 2) / (T.residual_alert * 1.2) : 0, warm && finite(slope) ? (slope - 0.2) / 1.5 : 0, finite(temp) ? (temp - (T.temp_warning - 10)) / (T.temp_danger - T.temp_warning + 10) : 0), 0, 1);
    const vibration = last && finite(last.vibration) ? clamp((last.vibration - T.vibration_warning / 2) / (T.vibration_danger - T.vibration_warning / 2), 0, 1) : 0;
    const electrical = last && finite(last.current_filtered) && running ? clamp((last.current_filtered - T.current_warning * 0.8) / (T.current_critical - T.current_warning * 0.8), 0, 1) : 0;
    const behaviour = anomaly ? clamp((anomaly.score - T.anomaly_watch / 2) / T.anomaly_alert, 0, 1) : 0;
    let health = blocking ? null : Math.round(clamp(100 - 40 * thermal - 20 * vibration - 20 * electrical - 20 * behaviour, 0, 100));
    if (health !== null && fwHealth === 'DANGER') health = Math.min(health, 20);

    if (offCurrent) recs.push({ code: 'safety', priority: 0, title: 'Disconnect the 12 V supply and inspect', reason: reasons.find(r => r.signal === 'current').detail, steps: ['Unplug the 12 V supply now; the firmware can only turn the PWM pins off.', 'Touch-check the BTS7960, motor and wiring for heat (carefully).', 'Check the BTS7960 enable/PWM wiring and the ACS712 zero (motor off should read ≈ 0 A).', 'Power up again only when the off-state current is near zero.'], evidence: 'Safety rule: current must be near zero whenever the motor is commanded off.' });
    if (acsFault) recs.push({ code: 'acs', priority: 1, title: 'Repair the ACS712 current measurement', reason: reasons.find(r => r.detail.startsWith('ACS712')).detail, steps: ['Check the ACS712 5 V supply and the 10 k / 15 k divider to GPIO 34.', 'Restart the ESP32 with the motor off so the zero offset is recalibrated.', 'Until fixed, the INA reading is the trustworthy current.'], evidence: 'Sensor fusion: two independent current sensors.' });
    if (blocking) recs.push({ code: 'sensor', priority: 1, title: 'Restore measurement confidence', reason: findings.map(f => f.sensor + ': ' + f.reason).join('; '), steps: ['Check the link strip: Wi-Fi connected (or USB cable plugged in and the serial port shown).', 'Inspect the indicated sensor wiring (DS18B20 on GPIO 4, DHT22 on GPIO 13, ADXL345 on I²C, ACS712 on GPIO 34).', 'Health is withheld until every required reading is valid again.'], evidence: 'Data-quality rule on measured telemetry.' });
    if (last?.latched) recs.push({ code: 'fault', priority: 1, title: 'Inspect, then restart from the dashboard', reason: 'Protection stopped the motor: ' + (last.fault || 'fault'), steps: ['Inspect the conveyor: belt, rollers, motor body and wiring.', `Wait until the motor is below ${T.temp_warning} °C and all sensors are valid.`, 'Use “Operator restart” on the Live rig page; the firmware refuses it if conditions are unsafe.'], evidence: 'Firmware latched protection; restart is always a manual decision.' });
    if (ttlAlert) recs.push({ code: 'predict', priority: 1, title: 'Act before the trip', reason: `≈ ${ttl.toFixed(1)} min to the ${T.temp_danger} °C trip at the current trend`, steps: ['Reduce the load or stop the conveyor in a controlled way.', 'Check the fan and airflow now.', 'A controlled stop avoids an emergency trip and a latched fault.'], evidence: 'Linear trend of the last 60 s; conservative near the limit.' });
    if (coolingConfirmed || (warm && calibrated && finite(residual) && residual > T.residual_watch)) recs.push({ code: 'cooling', priority: 1, title: 'Inspect cooling and airflow', reason: reasons.find(r => r.signal === 'temperature')?.detail || 'Heating not explained by the load', steps: ['Check that the fan turns and nothing blocks the airflow.', 'Check belt tension and mechanical drag.', 'Watch the temperature slope return to zero after the intervention.'], evidence: 'Rate-of-rise with flat current; thermal model K learned on this rig.' });
    if (relBreak && !coolingConfirmed) { const d = anomaly.rel.drivers[0]; recs.push({ code: 'relation', priority: 2, title: `Find why ${labelOf(d.key).label.toLowerCase()} no longer matches the other signals`, reason: reasons.find(r => r.signal === 'model').detail, steps: d.key === 'rise' ? ['Heating does not match the load: check the fan, airflow and dust on the housing.', 'Check the contact sensor is still seated on the motor.'] : d.key === 'current' || d.key === 'power' ? ['More current for the same speed and vibration: check mechanical drag, bearings and belt tension.', 'Check the supply voltage.'] : ['Check the sensor mounting, then the mechanical cause of that signal.'], evidence: `Relationship model (covariance of ${relFit?.keys.length} signals) learned from ${S.model.n} s of healthy running.` }); }
    else if (anomalyWatch && !coolingConfirmed) { const p = anomaly.parts[0]; recs.push({ code: 'model', priority: 2, title: `Investigate ${p.label.toLowerCase()}`, reason: reasons.find(r => r.signal === 'model').detail, steps: ['Compare with the learned normal value shown in the Intelligence panel.', 'Check the mechanical or electrical cause of that signal.', 'If the change is intended (new load, new belt), a manager or engineer can re-learn the baseline.'], evidence: `Behaviour model learned from ${S.model.n} s of healthy running.` }); }
    if (spectrum?.elevated && spectrum.findings[0]) { const f = spectrum.findings[0]; recs.push({ code: 'spectrum', priority: 2, title: `Check for ${f.label.toLowerCase()}`, reason: f.evidence, steps: [f.action, 'Compare the spectrum after the fix: the matching peak should drop.'], evidence: `On-board FFT (256 samples at 400 Hz); running speed from ${spectrum.run_source}; confidence ${Math.round(f.confidence * 100)} %.` }); }
    if (trend?.due || finite(trend?.eta_h)) recs.push({ code: 'trend', priority: 2, title: 'Plan maintenance', reason: reasons.find(r => r.signal === 'trend').detail, steps: ['Schedule an inspection before the projected date.', 'Prepare parts suggested by the vibration signature and recent alerts.'], evidence: `Linear trend of ${trend.n} health points (R² ${trend.r2.toFixed(2)}); a projection, not a remaining-life guarantee.` });
    if (dv.findings.some(f => f.code === 'leak')) recs.push({ code: 'leak', priority: 2, title: 'Duty cycle up at the same demand — look for leaks', reason: dv.findings.find(f => f.code === 'leak').detail, steps: ['Compressor: run an ultrasonic leak survey (fittings, quick couplers, hoses, condensate drains); check the drain valves are not stuck open.', 'Compare with production: if demand really increased, re-learn the baseline.', 'Rig: check what keeps the motor loaded longer per cycle.'], evidence: `Duty-cycle model: ${(dv.baseline?.duty * 100).toFixed(0)} % loaded learned over ${Math.round((dv.baseline?.run_s || 0) / 60)} min; window ${Math.round(dv.window_s / 60)} min.` });
    if (dv.findings.some(f => f.code === 'short')) recs.push({ code: 'short', priority: 2, title: 'Short-cycling — check the control band', reason: dv.findings.find(f => f.code === 'short').detail, steps: ['Compressor: check the pressure-switch / controller band and the receiver volume; a drained receiver or a narrow band causes rapid load/unload.', 'Short-cycling multiplies motor starts and contactor wear.'], evidence: `Cycle rate vs ${dv.baseline?.rate_h?.toFixed(0)} cycles/h learned.` });
    if (dv.findings.some(f => f.code === 'energy')) recs.push({ code: 'energy', priority: 3, title: 'Recover the wasted energy', reason: dv.findings.find(f => f.code === 'energy').detail, steps: ['Efficiency part: inspect bearings, alignment and drag (more power for the same work).', 'Duty part: leaks or unnecessary demand (more loaded time).', `Cost uses the manager-set tariff ${T.energy_tariff} TND/kWh, ${T.plant_kw} kW and ${T.plant_hours} h/yr.`], evidence: 'Energy baseline learned per load state (ISO 50006-style energy performance indicator).' });
    if (last && finite(last.current_filtered) && running && last.current_filtered >= T.current_warning) recs.push({ code: 'load', priority: 2, title: 'Inspect conveyor resistance', reason: `Current is ${last.current_filtered.toFixed(2)} A`, steps: ['Look for a jam, belt rubbing or a seized roller.', `Blockage above ${T.current_blockage} A triggers the firmware reverse-and-stop routine.`], evidence: `Thresholds v${S.tVersion}: ${T.current_warning} A warning, ${T.current_blockage} A blockage, ${T.current_critical} A critical.` });
    if (last && finite(last.vibration) && last.vibration >= T.vibration_warning) recs.push({ code: 'vibration', priority: 2, title: 'Inspect mechanical vibration', reason: `Vibration RMS is ${last.vibration.toFixed(3)} g`, steps: ['Check roller mounting, belt alignment and loose parts.'], evidence: `Thresholds v${S.tVersion}: ${T.vibration_warning} g warning, ${T.vibration_danger} g trip.` });

    return {
      status, health, quality, residual, expected: S.ref, slope, current_change: iChange,
      risk: blocking ? null : Math.round(Math.max(thermal, vibration, electrical, behaviour) * 100), reasons,
      confidence: blocking ? 'Insufficient sensor confidence' : notes.length ? 'Measured · degraded redundancy' : 'Measured',
      model: 'dc12v_rig_measured_v2', health_note: 'Transparent priority index on measured data, not remaining life or failure probability.',
      recommendations: recs.sort((a, b) => a.priority - b.priority), cooling_confirmed: coolingConfirmed, off_current: offCurrent, acs_fault: acsFault,
      warmed_up: warm, calibrated, k_learned: S.kLearned, k_used: S.kLearned ?? config.K_C_PER_A2,
      prediction: { ttl_trip_min: ttl, ttl_warning_min: ttlWarn, trip_limit: T.temp_danger, warning_limit: T.temp_warning, slope },
      behaviour: { state: S.model.locked ? 'scoring' : 'learning', learned: S.model.n, target: config.BASELINE_SAMPLES, score: anomaly?.score ?? null, parts: anomaly?.parts?.slice(0, 6) || [], watch: T.anomaly_watch, alert: T.anomaly_alert, learned_at: S.model.learnedAt },
      fusion: { ir: irOK, ina: inaOK, tach: sens.tach === true, notes },
      spectrum, trend, duty: dv,
      relations: relFit ? { keys: relFit.keys, score: anomaly?.rel?.score ?? null, distance: anomaly?.rel?.distance ?? null, drivers: anomaly?.rel?.drivers?.slice(0, 4) || [], broken: !!relBreak } : { keys: S.model.rel?.keys || [], learning: true },
      thresholds_version: S.tVersion,
    };
  }

  function currentFeatures(s, slope) {
    const I = s.current_filtered;
    return {
      current: I, vibration: s.vibration, slope,
      // independent of the learned K, so the yardstick does not move while K is learned
      rise: finite(s.temp) && finite(s.ambient) ? s.temp - s.ambient : null,
      power: finite(s.power_f) ? s.power_f : null, rpm: s.sensors?.tach ? s.rpm : null,
      vib_high: Array.isArray(s.spec?.bands) ? s.spec.bands[2] : null,
    };
  }

  const fmtEta = h => h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;

  // Health trend: one point per bucket of warm, valid running; least-squares projection.
  function addTrend(sample, a) {
    const t = sample.timestamp;
    if (!(a.warmed_up && a.quality.status === 'VALID' && finite(a.health))) return;
    const B = S.bucket ?? (S.bucket = { start: t, h: 0, an: 0, nan: 0, v: 0, n: 0 });
    B.h += a.health; B.v += finite(sample.vibration) ? sample.vibration : 0; B.n += 1;
    if (finite(a.behaviour.score)) { B.an += a.behaviour.score; B.nan += 1; }
    if (t - B.start >= config.TREND_BUCKET_S * 1000) {
      S.trend.push({ t: B.start + (t - B.start) / 2, health: B.h / B.n, anomaly: B.nan ? B.an / B.nan : null, rms: B.v / B.n });
      if (S.trend.length > config.TREND_MAX) S.trend.splice(0, S.trend.length - config.TREND_MAX);
      S.bucket = null;
    }
  }
  // A recent decline after a long healthy history must still be forecast: fit the last
  // 60 points first (1 h at the default bucket), then the whole history.
  function projectTrend(T) {
    const all = S.trend.slice(-1440);
    if (all.length < 8) return fitTrend(all, T, all);
    const recent = all.length > 60 ? fitTrend(all.slice(-60), T, all) : null;
    const whole = fitTrend(all, T, all);
    if (whole.due || recent?.due) return { ...(recent?.due ? recent : whole), window: recent?.due ? 'recent' : 'all' };
    return recent && finite(recent.eta_h) && !(finite(whole.eta_h) && whole.eta_h < recent.eta_h) ? { ...recent, window: 'recent' } : { ...whole, window: 'all' };
  }
  function fitTrend(pts, T, all) {
    const base = { n: pts.length, bucket_s: config.TREND_BUCKET_S, threshold: T.maint_health, points: all.slice(-180), eta_h: null, slope_per_h: null, r2: null, health_now: null, note: '' };
    if (pts.length < 8) return { ...base, note: `Needs ${8 - pts.length} more trend point${8 - pts.length === 1 ? '' : 's'} of warm running` };
    const t0 = pts[0].t, xs = pts.map(p => (p.t - t0) / 3600000), ys = pts.map(p => p.health);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
    const slope = sxx > 0 ? sxy / sxx : 0, r2 = sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : 0;
    const now = my + slope * (xs.at(-1) - mx);
    const out = { ...base, slope_per_h: slope, r2, health_now: now, due: now <= T.maint_health };
    if (slope < -0.05 && r2 >= 0.5 && now > T.maint_health) out.eta_h = (now - T.maint_health) / -slope;
    out.note = out.due ? 'Health is at or below the maintenance level' : finite(out.eta_h) ? 'Projected from the health trend' : slope < -0.05 ? (r2 < 0.5 ? 'Downward but noisy trend (R² < 0.5): no projection' : 'Below the maintenance level') : 'Stable or improving';
    return out;
  }

  function updateAlerts(a) {
    const open = S.alerts.find(x => x.status !== 'resolved');
    const last = S.samples.at(-1);
    if (!last && now() - S.created < 15000) return; // still starting up
    if (['ALERT', 'LIMITED'].includes(a.status)) {
      const title = a.off_current ? 'Current while the motor is off' : a.status === 'LIMITED' ? 'Measurement confidence lost' : last?.latched ? 'Protection stopped the motor' : a.cooling_confirmed ? 'Cooling loss suspected' : finite(a.prediction.ttl_trip_min) && a.prediction.ttl_trip_min <= S.T.ttl_alert_min ? 'Trip predicted soon' : S.anomalyRun >= 3 ? 'Abnormal behaviour detected' : 'Operating deviation detected';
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
  // K = (T_surface - T_ambient) / I^2, averaged slowly.
  function learnSteadyState(sample, a) {
    const t = sample.timestamp, I = sample.current_filtered;
    const steady = a.warmed_up && sample.health === 'HEALTHY' && !a.cooling_confirmed && finite(a.slope) && Math.abs(a.slope) < 0.1 && finite(I) && I > 0.1 && finite(sample.temp) && finite(sample.ambient);
    if (!steady) { S.steadySince = null; return; }
    S.steadySince = S.steadySince ?? t;
    if (t - S.steadySince < 60000) return;
    const k = clamp((sample.temp - sample.ambient) / (I * I), 0.5, 80);
    S.kLearned = S.kLearned === null ? k : 0.98 * S.kLearned + 0.02 * k;
  }
  // Behaviour learning only on healthy, warmed-up, fully valid running.
  function learnBehaviour(sample, a) {
    if (S.model.locked) return;
    if (a.warmed_up && a.status === 'NORMAL' && sample.health === 'HEALTHY' && a.quality.status === 'VALID') {
      learn(currentFeatures(sample, a.slope));
      if (finite(sample.spec?.peak_hz) && sample.spec.peak_hz > 2) { const M = S.model; M.peaks.push(sample.spec.peak_hz); if (M.peaks.length > 300) M.peaks.shift(); const sorted = [...M.peaks].sort((x, y) => x - y); M.runHz = sorted[Math.floor(sorted.length / 2)]; }
    }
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
      if (before.connected !== after.connected) { S.gateway.since = now(); S.lastPush = 0; }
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
        S.reported = null; S.lastPush = 0;
      }
      if (prev && msg.seq === prev.seq && msg.uptime_ms === prev.uptime_ms) return; // duplicate
      const sens = msg.sensors || {};
      const sample = {
        timestamp: t, seq: msg.seq, uptime_ms: msg.uptime_ms,
        temperature: msg.temperature, ambient: msg.ambient, humidity: msg.humidity,
        current: msg.current, current_filtered: msg.current_filtered, vibration: msg.vibration,
        ax: msg.ax, ay: msg.ay, az: msg.az, motor_state: msg.motor_state, health: msg.health,
        warning: msg.warning, fault: msg.fault, latched: !!msg.latched, startup_grace: !!msg.startup_grace,
        rpwm: msg.rpwm, lpwm: msg.lpwm, sensors: sens, firmware: msg.firmware,
        ir_temp: msg.ir_temp ?? null, ir_ambient: msg.ir_ambient ?? null, bus_voltage: msg.bus_voltage ?? null, ina_current: msg.ina_current ?? null,
        rpm: msg.rpm ?? null, spec: msg.spec && Array.isArray(msg.spec.bands) ? msg.spec : null, source: 'measured',
      };
      // Redundancy: contact sensor first, IR sensor if the contact sensor fails.
      sample.temp = finite(sample.temperature) && sens.ds18b20 !== false ? sample.temperature : sens.mlx90614 === true && finite(sample.ir_temp) ? sample.ir_temp : null;
      sample.voltage = sens.ina === true ? sample.bus_voltage : null;
      sample.power = sens.ina === true && finite(sample.bus_voltage) && finite(sample.ina_current) ? sample.bus_voltage * sample.ina_current : null;
      sample.speed = sens.tach === true ? sample.rpm : null;
      // power filtered like current_filtered (firmware EMA 0.6/0.4) so the two stay comparable
      sample.power_f = finite(sample.power) ? (finite(prev?.power_f) ? 0.6 * prev.power_f + 0.4 * sample.power : sample.power) : null;
      // cross-checks (counters of consecutive disagreeing samples)
      S.disagreeT = sens.mlx90614 === true && sens.ds18b20 !== false && finite(sample.ir_temp) && finite(sample.temperature) && Math.abs(sample.ir_temp - sample.temperature) > S.T.sensor_disagree_c ? S.disagreeT + 1 : 0;
      S.disagreeI = sens.ina === true && finite(sample.ina_current) && finite(sample.current_filtered) && Math.abs(Math.abs(sample.ina_current) - sample.current_filtered) > S.T.current_disagree_a ? S.disagreeI + 1 : 0;
      // supply sag events (INA)
      if (sens.ina === true && finite(sample.bus_voltage)) {
        if (!S.sagActive && sample.bus_voltage < S.T.undervoltage_v) { S.sagActive = true; addEvent('voltage_sag', 'warning', `Supply fell to ${sample.bus_voltage.toFixed(2)} V`); notify('warning', 'Supply sag', `12 V bus at ${sample.bus_voltage.toFixed(2)} V`); }
        else if (S.sagActive && sample.bus_voltage >= S.T.undervoltage_v + 0.3) { S.sagActive = false; addEvent('supply_restored', 'info', `Supply back to ${sample.bus_voltage.toFixed(2)} V — inspect before any restart`); }
      }
      // thermal reference
      const amb = finite(sample.ambient) ? sample.ambient : finite(prev?.ambient) ? prev.ambient : 25;
      const I = sample.motor_state === 'FORWARD' && finite(sample.current_filtered) ? sample.current_filtered : 0;
      if (sample.motor_state === 'FORWARD' && (prev?.motor_state !== 'FORWARD' || S.runSince === null)) S.runSince = prev ? t : t - S.T.warmup_s * 1000;
      if (sample.motor_state !== 'FORWARD') S.runSince = null;
      if (!finite(S.ref)) S.ref = finite(sample.temp) ? sample.temp : amb;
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
      sample.a_status = a.status; sample.a_health = a.health; sample.anomaly = a.behaviour.score;
      learnSteadyState(sample, a);
      learnBehaviour(sample, a);
      addTrend(sample, a);
      const running = sample.motor_state === 'FORWARD' && !sample.startup_grace;
      const est = !finite(sample.power);
      const pw = finite(sample.power) ? sample.power : finite(sample.current_filtered) ? config.NOMINAL_V * sample.current_filtered : null;
      for (const e of duty.update(t, { running, current: sample.current_filtered, power: pw, est, ok: a.quality.status === 'VALID' && sample.health !== 'DANGER', dt: prev ? clamp((t - prev.timestamp) / 1000, 0, 5) : 1 })) { addEvent(e.kind, 'info', e.message); notify('ok', e.kind === 'duty_fitted' ? 'Load cycling detected' : 'Duty / energy baseline ready', e.message); }
      return;
    }
    if (leaf === 'limits') {
      const before = limitsStatus().in_sync;
      S.reported = Object.fromEntries(Object.keys(FW_KEYS).map(k => [k, Number(msg[k])]));
      S.reportedAt = now();
      const st = limitsStatus();
      if (!before && st.in_sync && S.desired) { addEvent('limits_confirmed', 'info', `Rig confirmed safety limits v${S.tVersion}`); notify('ok', 'Safety limits applied on the rig', `Firmware now enforces thresholds v${S.tVersion}`); }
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
      const quiet = ['SET', 'LIMITS'].includes(msg.command) && msg.ok; // sync traffic: log only
      addEvent('command_' + String(msg.command || '').toLowerCase(), msg.ok ? 'info' : 'warning', `${msg.command}: ${msg.message}`);
      if (!quiet) notify(msg.ok ? 'ok' : 'warning', msg.ok ? `Command ${msg.command} accepted` : `Command ${msg.command} refused`, msg.message);
      return;
    }
    if (leaf === 'hello') { S.firmware = msg.firmware; S.reported = null; S.lastPush = 0; addEvent('firmware_hello', 'info', `Firmware ${msg.firmware} online`); }
  }

  function titleFor(kind) {
    return ({ emergency_stop: 'Emergency stop', blockage: 'Motor blockage detected', reverse: 'Clearing blockage', health: 'Health changed', calibration: 'Current sensor calibration', device_restart: 'Rig restarted', sensors: 'Sensors detected' })[kind] || 'Rig event';
  }

  // ---------- views ----------
  function motor() {
    const a = S.analysis || evaluate();
    const last = S.samples.at(-1);
    const hist = [];
    for (let i = S.samples.length - 1, lastTs = Infinity; i >= 0 && hist.length < 720; i--) {
      const s = S.samples[i]; if (lastTs - s.timestamp >= 4900) { hist.push({ timestamp: s.timestamp, temperature: s.temp, expected: s.expected, ambient: s.ambient, current: s.current_filtered, voltage: s.voltage, vibration: s.vibration, speed: s.speed, status: s.a_status, health: s.a_health }); lastTs = s.timestamp; }
    }
    hist.reverse();
    return {
      id: RIG_ID, name: 'Mini-conveyor · live rig', location: 'Lab bench · Wi-Fi / USB → MQTT', profile: 'dc12v_rig_measured_v2',
      criticality: 'critical', scenario: 'measured', live: true, source: 'measured', mode: S.mode,
      clock: last?.timestamp || now(), sequence: last?.seq || 0, temperature: last?.temp ?? null, reference: S.ref,
      history: hist, persistence: 0, version: 0,
      last: { timestamp: last?.timestamp || now(), sequence: last?.seq || 0, temperature: last?.temp ?? null, ambient: last?.ambient ?? null, current: last?.current_filtered ?? null, voltage: last?.voltage ?? null, vibration: last?.vibration ?? null, speed: last?.speed ?? null, source: 'measured' },
      analysis: { status: a.status, health: a.health, quality: a.quality, residual: a.residual, expected: a.expected, risk: a.risk, reasons: a.reasons, confidence: a.confidence, model: a.model, health_note: a.health_note },
      recommendations: a.recommendations,
      intelligence: {
        behaviour: a.behaviour?.state === 'scoring' ? { score: a.behaviour.score, top: a.behaviour.parts?.[0] || null, watch: a.behaviour.watch, alert: a.behaviour.alert } : { learning: `${a.behaviour?.learned}/${a.behaviour?.target} s` },
        prediction: a.prediction, spectrum: a.spectrum ? { summary: a.spectrum.summary, findings: a.spectrum.findings, run_hz: a.spectrum.run_hz, run_source: a.spectrum.run_source, peak_hz: last?.spec?.peak_hz } : null,
        trend: a.trend ? { eta_h: a.trend.eta_h, slope_per_h: a.trend.slope_per_h, r2: a.trend.r2, health_now: a.trend.health_now, note: a.trend.note, threshold: a.trend.threshold } : null,
        relations: a.relations?.drivers?.length ? { score: a.relations.score, broken: a.relations.broken, top: a.relations.drivers[0] } : null,
        duty: a.duty ? { mode: a.duty.mode, baseline: a.duty.baseline, now: a.duty.now, findings: a.duty.findings.map(f => f.detail) } : null,
        energy: a.duty?.energy || null,
        fusion: a.fusion?.notes?.map(n => n.reason) || [], thermal_k: a.k_learned, thresholds_version: a.thresholds_version, limits_in_sync: limitsStatus().in_sync,
      },
    };
  }

  function state({ since = 0, window = 600 } = {}) {
    const a = S.analysis || evaluate();
    const t = now(), last = S.samples.at(-1);
    return {
      mode: S.mode, motor_id: RIG_ID, server_time: t,
      link: { ...linkInfo(), gateway: S.gateway, device: S.device, firmware: S.firmware, last_rx: S.lastRx || null, age_ms: S.lastRx ? t - S.lastRx : null, streaming: !!S.lastRx && t - S.lastRx <= S.T.stale_s * 1000 },
      last: last || null, analysis: a,
      samples: S.samples.filter(s => s.timestamp >= t - window * 1000).map(s => ({ timestamp: s.timestamp, temperature: s.temp, expected: s.expected, ambient: s.ambient, ir_temp: s.ir_temp, current: s.current, current_filtered: s.current_filtered, ina_current: s.ina_current, vibration: s.vibration, voltage: s.voltage, power: s.power, rpm: s.speed, anomaly: s.anomaly })),
      events: S.events.slice(0, 40), alerts: S.alerts.slice(0, 20),
      notifications: S.notes.filter(n => n.n > since), note_seq: S.noteSeq, acks: S.acks.slice(0, 5),
      thresholds: S.T, thresholds_version: S.tVersion, limits: limitsStatus(), spectrum: last?.spec || null,
      config: { ...config, K_LEARNED: S.kLearned },
    };
  }

  function ack(id, by) {
    const a = S.alerts.find(x => x.id === id);
    if (!a) return false;
    if (a.status === 'resolved') throw Object.assign(Error('Alert is already resolved'), { status: 409 });
    a.status = 'acknowledged'; a.acknowledged_by = by; return true;
  }

  function relearn() { S.model = newModel(); relFit = null; duty.reset(); S.anomalyRun = 0; S.kLearned = null; addEvent('baseline_reset', 'info', 'Behaviour baseline and thermal constant reset — learning from healthy running'); notify('ok', 'Re-learning normal behaviour', `Scoring resumes after ${Math.round(config.BASELINE_SAMPLES / 60)} min of healthy running`); }
  const exportModel = () => ({ model: S.model, kLearned: S.kLearned, trend: S.trend, duty: duty.export() });
  function importModel(m) { if (m?.model?.locked) { S.model = { ...newModel(), ...m.model }; S.kLearned = m.kLearned ?? null; relFit = S.model.rel ? relFinalize(S.model.rel, FLOORS) : null; } if (Array.isArray(m?.trend)) S.trend = m.trend.slice(-config.TREND_MAX); duty.import(m?.duty); }
  // Operator feedback "false alarm" on a behaviour alert: absorb the last minute of running into
  // the learned normal behaviour, so the same harmless condition is not flagged again.
  function absorbRecent(seconds = 60) {
    if (!S.model.locked) return 0;
    const t = now(); let n = 0;
    for (const s of S.samples.filter(x => x.timestamp >= t - seconds * 1000 && x.motor_state === 'FORWARD')) { learn(currentFeatures(s, S.analysis?.slope ?? null), true); n++; }
    if (n) { relFit = S.model.rel ? relFinalize(S.model.rel, FLOORS) : relFit; S.anomalyRun = 0; addEvent('baseline_adapted', 'info', `Normal behaviour updated with ${n} s flagged as a false alarm`); }
    return n;
  }

  function tick() { if (S.samples.length || S.gateway.online) evaluate(); }

  return { ingest, motor, state, ack, tick, addEvent, notify, applyThresholds, limitsStatus, pendingCommands, relearn, exportModel, importModel, absorbRecent, alerts: () => S.alerts, events: () => S.events, raw: S };
}
