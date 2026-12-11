// Managed thresholds — the configuration layer the maintenance manager controls.
//
// advisory : MotorGuard analysis sensitivity. A manager change applies immediately.
// safety   : limits enforced by the ESP32 protection firmware. Four-eyes principle
//            (IEC 62443-3-3 SR 2.1 RE / dual approval): one manager proposes, a different
//            manager or administrator approves. The approved values are pushed to the device,
//            which clamps them to its own hard limits and reports back what it applied.
// Every applied change creates a new version with who / when / why, in the hash-chained audit log.

export const THRESHOLDS = [
  // ---- safety: enforced on the ESP32 (firmware key in `fw`) ----
  { key: 'temp_warning', group: 'Temperature', label: 'Motor temperature — warning', unit: '°C', cls: 'safety', fw: 'TEMP_WARN', def: 45, min: 30, max: 70, step: 0.5, help: 'Firmware turns the yellow LED on and reports a warning.' },
  { key: 'temp_danger', group: 'Temperature', label: 'Motor temperature — trip', unit: '°C', cls: 'safety', fw: 'TEMP_DANGER', def: 60, min: 40, max: 80, step: 0.5, help: 'Firmware stops the motor and latches the fault.' },
  { key: 'current_warning', group: 'Current', label: 'Current — warning', unit: 'A', cls: 'safety', fw: 'I_WARN', def: 1.0, min: 0.2, max: 2.5, step: 0.05, help: 'Filtered current that raises a warning.' },
  { key: 'current_blockage', group: 'Current', label: 'Current — blockage', unit: 'A', cls: 'safety', fw: 'I_BLOCK', def: 1.3, min: 0.3, max: 3.0, step: 0.05, help: 'Instant current held 150 ms → blockage routine (stop, short reverse, latch).' },
  { key: 'current_critical', group: 'Current', label: 'Current — critical trip', unit: 'A', cls: 'safety', fw: 'I_CRIT', def: 2.0, min: 0.5, max: 4.0, step: 0.05, help: 'Immediate stop and latch.' },
  { key: 'vibration_warning', group: 'Vibration', label: 'Vibration — warning', unit: 'g RMS', cls: 'safety', fw: 'VIB_WARN', def: 0.3, min: 0.1, max: 1.5, step: 0.01, help: 'RMS over the 25-sample window.' },
  { key: 'vibration_danger', group: 'Vibration', label: 'Vibration — trip', unit: 'g RMS', cls: 'safety', fw: 'VIB_DANGER', def: 0.8, min: 0.2, max: 2.0, step: 0.01, help: 'Firmware stops the motor and latches the fault.' },
  // ---- advisory: MotorGuard analysis (applied immediately) ----
  { key: 'cooling_slope', group: 'Cooling-loss detection', label: 'Temperature rise rate', unit: '°C/min', cls: 'advisory', def: 0.5, min: 0.1, max: 3, step: 0.05, help: 'Rise rate, with flat current, that suggests lost cooling.' },
  { key: 'cooling_hold_s', group: 'Cooling-loss detection', label: 'Confirmation time', unit: 's', cls: 'advisory', def: 15, min: 5, max: 120, step: 1, help: 'How long the condition must persist before an alert.' },
  { key: 'current_flat_pct', group: 'Cooling-loss detection', label: '"Flat current" tolerance', unit: '%', cls: 'advisory', def: 15, min: 5, max: 50, step: 1, help: 'Current change still considered unchanged load.' },
  { key: 'warmup_s', group: 'Cooling-loss detection', label: 'Warm-up after start', unit: 's', cls: 'advisory', def: 180, min: 30, max: 900, step: 10, help: 'Start-up heating ignored for this long.' },
  { key: 'residual_watch', group: 'Thermal model', label: 'Above expected — watch', unit: '°C', cls: 'advisory', def: 5, min: 2, max: 30, step: 0.5, help: 'Measured minus expected (learned rig model).' },
  { key: 'residual_alert', group: 'Thermal model', label: 'Above expected — alert', unit: '°C', cls: 'advisory', def: 10, min: 3, max: 40, step: 0.5, help: '' },
  { key: 'ttl_alert_min', group: 'Prediction', label: 'Time-to-trip alert', unit: 'min', cls: 'advisory', def: 10, min: 1, max: 60, step: 1, help: 'Alert when the temperature trend reaches the trip limit within this time.' },
  { key: 'maint_health', group: 'Prediction', label: 'Maintenance health level', unit: '/100', cls: 'advisory', def: 60, min: 20, max: 90, step: 1, help: 'The health trend is projected to this level to estimate when maintenance is due.' },
  { key: 'anomaly_watch', group: 'Learned behaviour model', label: 'Anomaly score — watch', unit: 'σ', cls: 'advisory', def: 5, min: 2, max: 20, step: 0.5, help: 'Distance from the learned healthy behaviour.' },
  { key: 'anomaly_alert', group: 'Learned behaviour model', label: 'Anomaly score — alert', unit: 'σ', cls: 'advisory', def: 10, min: 3, max: 40, step: 0.5, help: 'Held for 3 consecutive samples.' },
  { key: 'duty_rise_pp', group: 'Duty cycle & energy', label: 'Duty-cycle rise — leak watch', unit: 'pts', cls: 'advisory', def: 15, min: 5, max: 60, step: 1, help: 'Loaded-time share above the learned baseline (percentage points) that flags a leak / extra demand.' },
  { key: 'short_cycle_x', group: 'Duty cycle & energy', label: 'Short-cycling factor', unit: '×', cls: 'advisory', def: 2, min: 1.3, max: 6, step: 0.1, help: 'Load cycles per hour, as a multiple of the learned rate, that flags short-cycling.' },
  { key: 'energy_excess_pct', group: 'Duty cycle & energy', label: 'Energy above baseline — watch', unit: '%', cls: 'advisory', def: 10, min: 2, max: 60, step: 1, help: 'Energy over the rolling window vs the learned per-state baseline.' },
  { key: 'energy_tariff', group: 'Duty cycle & energy', label: 'Electricity tariff', unit: 'TND/kWh', cls: 'advisory', def: 0.3, min: 0.05, max: 2, step: 0.01, help: 'Your contract tariff (assumed until the site provides it); used to express waste as money.' },
  { key: 'plant_kw', group: 'Duty cycle & energy', label: 'Reference motor average power', unit: 'kW', cls: 'advisory', def: 22, min: 0.5, max: 500, step: 0.5, help: 'The rig\'s excess percentage is scaled to this motor (Moderne Métal compressor: 22 kW).' },
  { key: 'plant_hours', group: 'Duty cycle & energy', label: 'Operating hours per year', unit: 'h', cls: 'advisory', def: 1200, min: 100, max: 8760, step: 50, help: 'Full-load-equivalent hours. 22 kW × 1,200 h ≈ the 26,000 kWh/yr of the Moderne Métal compressor (site data).' },
  { key: 'stale_s', group: 'Data quality', label: 'Telemetry timeout', unit: 's', cls: 'advisory', def: 5, min: 2, max: 60, step: 1, help: 'No data for this long → LIMITED confidence.' },
  { key: 'sensor_disagree_c', group: 'Data quality', label: 'IR vs contact disagreement', unit: '°C', cls: 'advisory', def: 8, min: 2, max: 30, step: 0.5, help: 'MLX90614 vs DS18B20 (when the IR sensor is fitted).' },
  { key: 'current_disagree_a', group: 'Data quality', label: 'INA vs ACS712 disagreement', unit: 'A', cls: 'advisory', def: 0.4, min: 0.1, max: 3, step: 0.05, help: 'Two independent current sensors (when the INA is fitted).' },
  { key: 'undervoltage_v', group: 'Supply', label: 'Supply sag', unit: 'V', cls: 'advisory', def: 10.5, min: 6, max: 11.8, step: 0.1, help: '12 V bus below this → supply event (INA sensor).' },
];
const BY_KEY = Object.fromEntries(THRESHOLDS.map(t => [t.key, t]));
export const DEFAULTS = Object.fromEntries(THRESHOLDS.map(t => [t.key, t.def]));
const ORDER = [['temp_warning', 'temp_danger'], ['current_warning', 'current_blockage'], ['current_blockage', 'current_critical'], ['vibration_warning', 'vibration_danger'], ['residual_watch', 'residual_alert'], ['anomaly_watch', 'anomaly_alert']];

export function validate(values) {
  const errors = [];
  for (const t of THRESHOLDS) { const v = values[t.key]; if (!Number.isFinite(v) || v < t.min || v > t.max) errors.push(`${t.label} must be between ${t.min} and ${t.max} ${t.unit}`); }
  for (const [a, b] of ORDER) if (values[a] >= values[b]) errors.push(`${BY_KEY[a].label} must be lower than ${BY_KEY[b].label}`);
  return errors;
}

// Firmware commands for the safety values.
export const firmwareCommands = values => THRESHOLDS.filter(t => t.fw).map(t => `SET ${t.fw} ${Number(values[t.key]).toFixed(t.step < 0.1 ? 2 : 1)}`);

export function createThresholds({ record, put, audit, now, uuid, problem }) {
  const listeners = [];

  async function state(db) {
    let s = await record(db, 'thresholds');
    if (!s) {
      await db.prepare("INSERT OR IGNORE INTO records(id,kind,body,revision,updated_at) VALUES('thresholds','thresholds',?,0,?)").bind(JSON.stringify({ version: 1, values: DEFAULTS, history: [{ version: 1, changes: {}, by: 'system', reason: 'Factory defaults', at: now() }] }), now()).run();
      s = await record(db, 'thresholds');
    }
    s.values = { ...DEFAULTS, ...s.values }; // new keys get their default
    return s;
  }

  async function apply(db, s, changes, meta) {
    const values = { ...s.values, ...changes };
    const errors = validate(values);
    if (errors.length) throw problem(errors.join('; '), 422);
    const diff = Object.fromEntries(Object.entries(changes).filter(([k, v]) => s.values[k] !== v).map(([k, v]) => [k, [s.values[k], v]]));
    if (!Object.keys(diff).length) throw problem('Nothing changed', 422);
    const version = s.version + 1;
    const next = { version, values, history: [{ version, changes: diff, ...meta, at: now() }, ...s.history].slice(0, 200) };
    await put(db, 'thresholds', 'thresholds', next, s._revision);
    for (const fn of listeners) fn(values, version);
    return { version, diff };
  }

  function clean(changes) {
    if (!changes || typeof changes !== 'object') throw problem('changes must be an object');
    const out = {};
    for (const [k, v] of Object.entries(changes)) {
      if (!BY_KEY[k]) throw problem('Unknown threshold: ' + k);
      const n = Number(v); if (!Number.isFinite(n)) throw problem(`${BY_KEY[k].label}: not a number`);
      out[k] = Math.round(n / BY_KEY[k].step) * BY_KEY[k].step; out[k] = +out[k].toFixed(4);
    }
    if (!Object.keys(out).length) throw problem('No threshold given');
    return out;
  }

  async function view(db) {
    const s = await state(db);
    const proposals = (await db.prepare("SELECT body FROM records WHERE kind='threshold_proposal' ORDER BY updated_at DESC LIMIT 25").all()).results.map(r => JSON.parse(r.body));
    return { defs: THRESHOLDS, defaults: DEFAULTS, version: s.version, values: s.values, history: s.history.slice(0, 40), proposals };
  }

  // Manager submits changes. Advisory part applies now; any safety part becomes a proposal.
  async function submit(db, user, { changes, reason, base_version }) {
    const c = clean(changes), why = String(reason || '').trim();
    if (why.length < 5) throw problem('Give a reason for the change (at least 5 characters) — it is kept in the audit trail.');
    const s = await state(db);
    if (base_version !== undefined && base_version !== s.version) throw problem('Thresholds changed since you opened them. Reload and try again.', 409);
    const advisory = Object.fromEntries(Object.entries(c).filter(([k]) => BY_KEY[k].cls === 'advisory'));
    const safety = Object.fromEntries(Object.entries(c).filter(([k]) => BY_KEY[k].cls === 'safety'));
    const errors = validate({ ...s.values, ...c });
    if (errors.length) throw problem(errors.join('; '), 422);
    const result = {};
    if (Object.keys(advisory).length) {
      result.applied = await apply(db, s, advisory, { by: user.name, by_role: user.role, reason: why, approval: 'single (advisory)' });
      await audit(db, user, 'Changed advisory thresholds', `v${result.applied.version}`, { changes: result.applied.diff, reason: why });
    }
    if (Object.keys(safety).length) {
      const s2 = await state(db);
      const changed = Object.fromEntries(Object.entries(safety).filter(([k, v]) => s2.values[k] !== v));
      if (Object.keys(changed).length) {
        const p = { id: 'tp-' + uuid(), changes: Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, [s2.values[k], v]])), reason: why, base_version: s2.version, status: 'pending', proposed_by: { id: user.id, name: user.name, role: user.role }, created_at: now() };
        await put(db, p.id, 'threshold_proposal', p);
        await audit(db, user, 'Proposed safety-limit change (needs second approval)', p.id, { changes: p.changes, reason: why });
        result.proposal = p;
      }
    }
    return result;
  }

  async function decide(db, user, id, { decision, note }) {
    const p = await record(db, id);
    if (!p || !String(id).startsWith('tp-')) throw problem('Proposal not found', 404);
    if (p.status !== 'pending') throw problem('This proposal was already ' + p.status, 409);
    if (!['approve', 'reject'].includes(decision)) throw problem('decision must be approve or reject');
    if (decision === 'approve' && p.proposed_by.id === user.id) throw problem('Four-eyes rule: a different manager or administrator must approve a safety-limit change.', 403);
    const comment = String(note || '').trim().slice(0, 500);
    if (decision === 'reject') {
      Object.assign(p, { status: 'rejected', decided_by: { id: user.id, name: user.name, role: user.role }, decided_at: now(), note: comment });
      await put(db, p.id, 'threshold_proposal', p, p._revision);
      await audit(db, user, 'Rejected safety-limit change', p.id, { note: comment });
      return { status: 'rejected' };
    }
    if (Date.now() - p.created_at > 7 * 86400_000) throw problem('Proposal expired (7 days). Submit a new one.', 409);
    const s = await state(db);
    const applied = await apply(db, s, Object.fromEntries(Object.entries(p.changes).map(([k, [, v]]) => [k, v])), { by: p.proposed_by.name, by_role: p.proposed_by.role, approved_by: user.name, approved_role: user.role, reason: p.reason, approval: 'dual (four-eyes)' });
    Object.assign(p, { status: 'approved', decided_by: { id: user.id, name: user.name, role: user.role }, decided_at: now(), note: comment, applied_version: applied.version });
    await put(db, p.id, 'threshold_proposal', p, p._revision);
    await audit(db, user, 'Approved safety-limit change', `${p.id} → v${applied.version}`, { changes: applied.diff, proposed_by: p.proposed_by.name, note: comment });
    return { status: 'approved', version: applied.version };
  }

  return { state, view, submit, decide, onApplied: fn => listeners.push(fn) };
}
