// Vibration spectrum: the same algorithm as the ESP32 firmware (computeSpectrum), plus the
// fault-signature diagnosis used by the platform.
//
// Diagnosis follows classic machinery-vibration practice (ISO 20816 / ISO 13373 rules of thumb):
//   unbalance     dominant component at 1× running speed, little at 2×
//   misalignment  strong 2× (≥ half of 1×), often with 1×
//   looseness     several running-speed harmonics (3× and above)
//   bearing/lubrication  energy concentrated in the high band (> 50 Hz here), broadband
// Running speed comes from the tachometer when fitted, otherwise from the dominant peak
// learned during healthy running. The output is a likely cause with its evidence, not a certainty.

export const FFT_N = 256, FS_HZ = 400;

export function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

// Same output shape as the firmware telemetry "spec" object.
export function computeSpectrum(xs, ys, zs, fs = FS_HZ) {
  const n = xs.length, power = new Float64Array(n / 2);
  for (const v of [xs, ys, zs]) {
    const mean = v.reduce((a, b) => a + b, 0) / n, re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = (v[i] - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
    fftInPlace(re, im);
    for (let k = 0; k < n / 2; k++) power[k] += re[k] * re[k] + im[k] * im[k];
  }
  const scale = 2 / (n * 0.5), df = fs / n, amp = new Float64Array(n / 2);
  let low = 0, mid = 0, high = 0;
  for (let k = 1; k < n / 2; k++) { const a = Math.sqrt(power[k]) * scale; amp[k] = a; const f = k * df; if (f < 10) low += a * a; else if (f < 50) mid += a * a; else high += a * a; }
  const top = [];
  for (let k = 2; k < n / 2 - 1; k++) if (amp[k] > amp[k - 1] && amp[k] >= amp[k + 1]) top.push([k * df, amp[k]]);
  top.sort((a, b) => b[1] - a[1]);
  const bins = Array.from({ length: 32 }, (_, b) => Math.round(Math.max(...Array.from({ length: 4 }, (_, j) => b * 4 + j).filter(k => k > 0).map(k => amp[k])) * 1000));
  const t3 = [...top.slice(0, 3)]; while (t3.length < 3) t3.push([0, 0]);
  return { fs, n, peak_hz: t3[0][0], peak_g: t3[0][1], bands: [Math.sqrt(low), Math.sqrt(mid), Math.sqrt(high)], top: t3.map(([f, a]) => [+f.toFixed(2), +a.toFixed(4)]), bins };
}

// Amplitude near a frequency, using the reported peaks (±8 %, at least ±1 bin).
function near(spec, f) {
  if (!(f > 0)) return 0;
  const tol = Math.max(f * 0.08, spec.fs / spec.n * 1.01);
  return Math.max(0, ...spec.top.filter(([pf, a]) => a > 0 && Math.abs(pf - f) <= tol).map(([, a]) => a));
}

export const ABS_ELEVATED_G = 0.12;

export function diagnose(spec, { runHz = null, runSource = 'unknown', baselineRms = null } = {}) {
  if (!spec || !Array.isArray(spec.bands)) return null;
  const [low, mid, high] = spec.bands, total = Math.hypot(low, mid, high) || 1e-9;
  const out = { run_hz: runHz, run_source: runSource, total_g: total, high_share: high / total, components: null, findings: [], summary: '' };
  // Relative to learned healthy running; before a baseline exists only clearly high vibration counts
  // (otherwise the watch state would keep the behaviour model from ever learning).
  const elevated = baselineRms ? total >= baselineRms * 1.6 : total >= ABS_ELEVATED_G;
  if (runHz > 0) {
    const a1 = near(spec, runHz), a2 = near(spec, 2 * runHz), a3 = Math.max(near(spec, 3 * runHz), near(spec, 4 * runHz));
    out.components = { x1: a1, x2: a2, x3plus: a3 };
    const harmonic = a3 / total >= 0.2;
    out.harmonic = harmonic;
    if (a1 / total >= 0.5 && a2 < 0.5 * a1 && !harmonic) out.findings.push({ fault: 'unbalance', label: 'Unbalance', confidence: Math.min(0.95, 0.5 + a1 / total / 2), evidence: `1× (${runHz.toFixed(1)} Hz) carries ${Math.round(100 * a1 / total)} % of the vibration; 2× is small`, action: 'Check rollers and pulley for added mass, deposits or a loose part; balance or clean.' });
    if (a2 >= 0.5 * a1 && a2 / total >= 0.25) out.findings.push({ fault: 'misalignment', label: 'Misalignment', confidence: Math.min(0.9, 0.4 + a2 / Math.max(a1, 1e-9) / 3), evidence: `2× (${(2 * runHz).toFixed(1)} Hz) is ${Math.round(100 * a2 / Math.max(a1, 1e-9))} % of 1×`, action: 'Check motor–conveyor alignment, coupling and belt tracking.' });
    if (harmonic && a1 > 0) out.findings.push({ fault: 'looseness', label: 'Mechanical looseness', confidence: Math.min(0.9, 0.55 + a3 / total), evidence: `Running-speed harmonics at 3×/4× (${Math.round(100 * a3 / total)} % of total)`, action: 'Tighten motor and frame fixings; check the mounting base for cracks.' });
  }
  if (high / total >= 0.5 && !out.harmonic) out.findings.push({ fault: 'bearing', label: 'Bearing / lubrication', confidence: Math.min(0.85, 0.4 + high / total / 2), evidence: `${Math.round(100 * high / total)} % of the vibration energy is above 50 Hz (broadband)`, action: 'Listen to and touch-check the bearings; lubricate; plan a bearing inspection.' });
  out.findings.sort((a, b) => b.confidence - a.confidence);
  out.elevated = elevated;
  out.summary = !elevated ? 'Vibration signature normal' : out.findings.length ? `Likely ${out.findings[0].label.toLowerCase()}` : 'Elevated vibration, no characteristic signature';
  return out;
}

// Synthetic accelerometer window for the virtual rig: running-speed components + noise.
export function syntheticWindow({ runHz = 24.5, a1 = 0.02, a2 = 0.005, harmonics = 0, bearing = 0, noise = 0.004, seed = 1 } = {}) {
  let r = seed * 9301 + 49297; const rnd = () => ((r = (r * 9301 + 49297) % 233280) / 233280 - 0.5);
  const xs = [], ys = [], zs = [];
  for (let i = 0; i < FFT_N; i++) {
    const t = i / FS_HZ, w = 2 * Math.PI * runHz * t;
    let v = a1 * Math.sin(w) + a2 * Math.sin(2 * w + 0.4);
    for (let h = 3; h < 3 + harmonics; h++) v += a1 * 0.45 * Math.sin(h * w + h);
    if (bearing) v += bearing * (Math.sin(2 * Math.PI * 147 * t) * (1 + 0.6 * Math.sin(2 * Math.PI * runHz * t)) + 0.7 * Math.sin(2 * Math.PI * 171 * t) + rnd() * 1.2);
    xs.push(v + noise * rnd()); ys.push(0.7 * v + noise * rnd()); zs.push(1 + 0.3 * v + noise * rnd());
  }
  return { xs, ys, zs };
}
