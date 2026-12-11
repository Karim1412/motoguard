// Learned models that make the measured data more useful. Pure JavaScript.
//
// 1. Relationship model (multivariate Gaussian of healthy running).
//    Learns the mean vector and covariance of the signals together. For every signal it
//    predicts the value the OTHER signals imply (Gaussian conditional expectation, from the
//    precision matrix) — so "current normal on its own, but too high for this temperature and
//    speed" is caught even when no single signal leaves its normal range.
// 2. Duty-cycle model. Separates loaded / unloaded running from the current (1-D two-cluster
//    fit, only accepted when the load really alternates), learns the healthy duty and cycle
//    rate, then watches for more time loaded at the same demand (the compressed-air leak
//    signature) and for short-cycling.
// 3. Energy model (ISO 50006-style baseline). Learns the power drawn in each load state;
//    actual energy vs baseline energy splits the excess into "less efficient" (more power in
//    the same state) and "running loaded longer" (duty), and converts it into kWh and money.

const finite = Number.isFinite;

// ---------------------------------------------------------------- linear algebra
export function invert(A) {
  const n = A.length, M = A.map((r, i) => [...r, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c]; for (let j = 0; j < 2 * n; j++) M[c][j] /= d;
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c]; if (f) for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[c][j]; }
  }
  return M.map(r => r.slice(n));
}

// ---------------------------------------------------------------- 1. relationship model
export function newRelations(keys) { return { keys, n: 0, mean: keys.map(() => 0), C: keys.map(() => keys.map(() => 0)) }; }

export function relLearn(R, x) {
  const v = R.keys.map(k => x[k]); if (!v.every(finite)) return false;
  R.n += 1; const d = v.map((xi, i) => xi - R.mean[i]);
  for (let i = 0; i < v.length; i++) R.mean[i] += d[i] / R.n;
  for (let i = 0; i < v.length; i++) for (let j = 0; j < v.length; j++) R.C[i][j] += d[i] * (v[j] - R.mean[j]);
  return true;
}

// floors: smallest standard deviation per signal. A light ridge keeps the covariance invertible, and
// every conditional standard deviation is floored, so sensor noise on a very steady signal — or two
// signals that are almost copies of each other — cannot explode the score.
export function relFinalize(R, floors) {
  if (R.n < 30) return null;
  const S = R.C.map((row, i) => row.map((c, j) => c / (R.n - 1) + (i === j ? (0.25 * (floors[R.keys[i]] || 0)) ** 2 + 1e-12 : 0)));
  const P = invert(S); if (!P) return null;
  return { keys: R.keys, mean: [...R.mean], P, d: R.keys.length, floors: R.keys.map(k => floors[k] || 0) };
}

// Wilson–Hilferty: chi-square(d) distance → equivalent one-dimensional sigma.
export const chi2Sigma = (d2, d) => { const a = 2 / (9 * d); return (Math.cbrt(d2 / d) - (1 - a)) / Math.sqrt(a); };

export function relScore(F, x) {
  if (!F) return null;
  const v = F.keys.map(k => x[k]); if (!v.every(finite)) return null;
  const dx = v.map((xi, i) => xi - F.mean[i]);
  let d2 = 0; for (let i = 0; i < F.d; i++) for (let j = 0; j < F.d; j++) d2 += dx[i] * F.P[i][j] * dx[j];
  const drivers = F.keys.map((key, i) => {
    let s = 0; for (let j = 0; j < F.d; j++) if (j !== i) s += F.P[i][j] * dx[j];
    const expected = F.mean[i] - s / F.P[i][i], sd = Math.max(1 / Math.sqrt(F.P[i][i]), F.floors?.[i] || 0);
    const others = F.keys.filter((k, j) => j !== i && Math.abs(F.P[i][j] * dx[j]) > 1e-9 * Math.abs(F.P[i][i]));
    return { key, value: v[i], expected, sd, z: (v[i] - expected) / sd, from: others };
  }).sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  return { score: Math.abs(drivers[0].z), distance: Math.max(0, chi2Sigma(Math.max(d2, 0), F.d)), d2, drivers };
}

// ---------------------------------------------------------------- 2 + 3. duty cycle and energy
export function twoMeans(xs) {
  if (xs.length < 20) return null;
  let a = Math.min(...xs), b = Math.max(...xs);
  if (b - a < 1e-6) return null;
  for (let it = 0; it < 25; it++) {
    const m = (a + b) / 2; let sa = 0, na = 0, sb = 0, nb = 0;
    for (const x of xs) if (x < m) { sa += x; na++; } else { sb += x; nb++; }
    if (!na || !nb) return null; a = sa / na; b = sb / nb;
  }
  const split = (a + b) / 2; let ss = 0, nl = 0;
  for (const x of xs) { const c = x < split ? a : b; ss += (x - c) ** 2; if (x >= split) nl++; }
  return { low: a, high: b, split, gap: b - a, sd: Math.sqrt(ss / xs.length), loadedShare: nl / xs.length };
}

const transitions = (xs, split, h) => { let st = null, n = 0; for (const x of xs) { const s = x > split + h ? 'L' : x < split - h ? 'U' : st; if (st && s !== st) n++; st = s; } return n; };

export function createDutyModel(config) {
  const W = config.DUTY_WINDOW_S, BASE = config.DUTY_BASELINE_S;
  let M = fresh();
  function fresh() { return { mode: 'learning', fit: null, buf: [], rec: [], st: null, base: null, acc: newAcc(), sinceFit: 0, cycles: 0 }; }
  function newAcc() { return { run: 0, loaded: 0, cycles: 0, eL: 0, eU: 0, eR: 0 }; }

  function tryFit() {
    const f = twoMeans(M.buf);
    if (!f) return null;
    const bimodal = f.gap >= Math.max(0.06, 4 * f.sd) && f.loadedShare > 0.05 && f.loadedShare < 0.95 && transitions(M.buf, f.split, f.gap * 0.15) >= 4;
    return bimodal ? f : null;
  }

  // One telemetry sample. ok = valid, healthy measurement that may be learned from.
  function update(t, { running, current, power, ok, dt, est = false }) {
    const events = [];
    if (!running || !finite(current)) { M.rec.push({ t, dt, s: 'O', p: 0 }); trim(t); M.st = null; return events; }
    M.buf.push(current); if (M.buf.length > 300) M.buf.shift();
    M.sinceFit += 1;
    // Look for load cycling every 15 s (also after a steady-load baseline: a new load pattern restarts the baseline).
    if (M.mode !== 'cycling' && M.sinceFit >= 15 && M.buf.length >= 60) {
      M.sinceFit = 0; const f = tryFit();
      if (f) { M.fit = f; M.mode = 'cycling'; M.base = null; M.acc = newAcc(); M.st = null; events.push({ kind: 'duty_fitted', message: `Load cycling detected (${f.low.toFixed(2)} A unloaded / ${f.high.toFixed(2)} A loaded) — learning the healthy duty cycle` }); }
    }
    let s = 'R';
    if (M.mode === 'cycling') {
      const h = M.fit.gap * 0.15;
      s = current > M.fit.split + h ? 'L' : current < M.fit.split - h ? 'U' : (M.st || (current >= M.fit.split ? 'L' : 'U'));
      if (M.st === 'U' && s === 'L') M.cycles += 1;
    }
    const cycleStart = M.st === 'U' && s === 'L';
    M.st = s;
    M.rec.push({ t, dt, s, p: finite(power) ? power : null, c: cycleStart, est });
    trim(t);
    // baseline accumulation
    if (!M.base && ok) {
      const A = M.acc; A.run += dt; if (s === 'L') A.loaded += dt; if (cycleStart) A.cycles += 1;
      if (finite(power)) { if (s === 'L') A.eL += power * dt; else if (s === 'U') A.eU += power * dt; else A.eR += power * dt; }
      if (A.run >= BASE) {
        const unloaded = A.run - A.loaded;
        M.base = M.mode === 'cycling'
          ? { mode: 'cycling', duty: A.loaded / A.run, rate_h: A.cycles / (A.run / 3600), pL: A.loaded ? A.eL / A.loaded : null, pU: unloaded ? A.eU / unloaded : null, run_s: A.run, learned_at: t }
          : { mode: 'steady', duty: null, rate_h: null, pR: A.eR / A.run, run_s: A.run, learned_at: t };
        if (M.mode !== 'cycling') M.mode = 'steady';
        events.push({ kind: 'duty_baseline', message: M.base.mode === 'cycling' ? `Duty-cycle baseline learned: ${(M.base.duty * 100).toFixed(0)} % loaded, ${M.base.rate_h.toFixed(0)} cycles/h` : `Energy baseline learned at steady load: ${M.base.pR.toFixed(2)} W` });
      }
    }
    return events;
  }
  function trim(t) { const cut = t - Math.max(W, 60) * 1000; let i = 0; while (i < M.rec.length && M.rec[i].t < cut) i++; if (i) M.rec.splice(0, i); }

  // Rolling-window view with baseline comparison. T = thresholds.
  function view(T) {
    const out = { mode: M.mode, window_s: W, baseline_s: BASE, fit: M.fit, baseline: M.base, learning: M.base ? null : { run_s: Math.round(M.acc.run), target_s: BASE }, now: null, energy: null, findings: [] };
    let run = 0, loaded = 0, cycles = 0, e = 0, eExp = 0, eExpBase = 0, eP = 0, pN = 0;
    for (const r of M.rec) {
      if (r.s === 'O') continue;
      run += r.dt; if (r.s === 'L') loaded += r.dt; if (r.c) cycles += 1;
      if (finite(r.p)) { e += r.p * r.dt; eP += r.dt; pN++; }
    }
    if (run < 30) return out;
    const duty = M.mode === 'cycling' ? loaded / run : null;
    out.now = { run_s: Math.round(run), duty, cycles, rate_h: M.mode === 'cycling' ? cycles / (run / 3600) : null, power_w: eP ? e / eP : null };
    const B = M.base; if (!B || !eP) return out;
    const hourW = e / eP;
    if (B.mode === 'steady') {
      // Without load cycling (or a production signal) more power usually just means more load:
      // consumption is reported, excess is not judged.
      out.energy = { power_w: hourW, baseline_w: B.pR, excess_pct: null, rig_kwh_day: hourW * 24 / 1000, note: 'Steady load: consumption only — excess is judged per load state once load cycling is seen', estimated_power: M.rec.some(r => r.est) };
      return out;
    }
    // Expected energy for the same running time: (a) at the actual duty with baseline powers,
    // (b) at the baseline duty with baseline powers. actual-(a) = efficiency, (a)-(b) = duty.
    if (B.mode === 'cycling' && finite(B.pL) && finite(B.pU)) {
      const fL = loaded / run;
      eExp = eP * (fL * B.pL + (1 - fL) * B.pU);
      eExpBase = eP * (B.duty * B.pL + (1 - B.duty) * B.pU);
    } else return out;
    const eff = (e - eExp) / eExpBase, dutyPart = (eExp - eExpBase) / eExpBase, total = (e - eExpBase) / eExpBase;
    const hourWh = hourW; // average W over the window = Wh per hour
    const plantExtraKWh = Math.max(0, total) * T.plant_kw * T.plant_hours;
    out.energy = {
      power_w: hourWh, baseline_w: eExpBase / eP, excess_pct: total * 100, efficiency_pct: eff * 100, duty_pct: dutyPart * 100,
      rig_kwh_day: hourWh * 24 / 1000, rig_extra_kwh_day: Math.max(0, total) * eExpBase / eP * 24 / 1000,
      plant: { kw: T.plant_kw, hours: T.plant_hours, tariff: T.energy_tariff, extra_kwh_year: plantExtraKWh, extra_cost_year: plantExtraKWh * T.energy_tariff, extra_co2_kg: plantExtraKWh * 0.468 },
      estimated_power: M.rec.some(r => r.est),
    };
    const full = run >= W * 0.5;
    if (full && total * 100 >= T.energy_excess_pct) out.findings.push({ code: 'energy', detail: `Energy ${(total * 100).toFixed(0)} % above the learned baseline (${eff * 100 >= dutyPart * 100 ? 'more power in the same load state' : 'running loaded longer'}) — ≈ ${Math.round(plantExtraKWh).toLocaleString('en')} kWh/yr, ${Math.round(plantExtraKWh * T.energy_tariff).toLocaleString('en')} TND/yr at ${T.plant_kw} kW` });
    if (full && B.mode === 'cycling' && duty !== null && (duty - B.duty) * 100 >= T.duty_rise_pp) out.findings.push({ code: 'leak', detail: `Loaded ${(duty * 100).toFixed(0)} % of the time vs ${(B.duty * 100).toFixed(0)} % learned (+${((duty - B.duty) * 100).toFixed(0)} pts) at the same demand — leak / extra-demand signature` });
    if (full && B.mode === 'cycling' && B.rate_h > 0 && cycles >= 4 && out.now.rate_h >= T.short_cycle_x * B.rate_h) out.findings.push({ code: 'short', detail: `${out.now.rate_h.toFixed(0)} load cycles/h vs ${B.rate_h.toFixed(0)} learned (× ${(out.now.rate_h / B.rate_h).toFixed(1)}) — short-cycling` });
    return out;
  }

  return {
    update, view,
    reset() { M = fresh(); },
    export: () => ({ mode: M.mode, fit: M.fit, base: M.base }),
    import(d) { if (d?.base) { M.mode = d.mode; M.fit = d.fit; M.base = d.base; } },
    raw: () => M,
  };
}
