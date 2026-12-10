// ===== Thresholds (manager-controlled, four-eyes for safety limits) and Audit trail =====
let AQ = null;
let TH = null, TH_AT = 0, TH_BUSY = false, AU = null, AU_AT = 0, AU_BUSY = false;
const typingNow = () => ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);

async function loadThresholds(force = false) {
  if (TH_BUSY || (!force && TH && Date.now() - TH_AT < 8000)) return;
  TH_BUSY = true;
  try { [TH, AQ] = await Promise.all([api('/api/thresholds'), api('/api/alert-quality')]); TH_AT = Date.now(); if (route() === 'thresholds' && !typingNow()) render(); }
  catch (e) { toast(e.message, true); } finally { TH_BUSY = false; }
}
async function loadAudit(force = false) {
  if (AU_BUSY || (!force && AU && Date.now() - AU_AT < 8000)) return;
  AU_BUSY = true;
  try { AU = await api('/api/audit'); AU_AT = Date.now(); if (route() === 'audit') render(); }
  catch (e) { toast(e.message, true); } finally { AU_BUSY = false; }
}

const fmtV = (v, d) => Number.isFinite(v) ? (d.step < 0.1 ? v.toFixed(2) : d.step < 1 ? v.toFixed(1) : String(Math.round(v))) : '—';
const who = p => p ? `${esc(p.name)} <span class="meta">(${esc(p.role || '')})</span>` : '—';

function thresholdsPage() {
  loadThresholds();
  if (!TH) return header('Thresholds', 'Loading…');
  const edit = TH.can_edit, dev = TH.device;
  const groups = [...new Set(TH.defs.map(d => d.group))];
  const pending = TH.proposals.filter(p => p.status === 'pending');
  const syncCard = dev ? `<section class="panel panel-pad th-sync ${dev.in_sync ? 'ok' : 'wait'}"><div><div class="meta">Rig protection firmware</div><b>${dev.in_sync ? `✓ Enforcing approved limits v${dev.version}` : esc(dev.note)}</b>${dev.reported_at ? `<div class="meta">Last confirmation ${date(dev.reported_at)}</div>` : ''}</div>${dev.pending?.length ? `<div class="meta">Waiting for: ${dev.pending.map(esc).join(', ')}</div>` : ''}</section>` : '';
  const rows = g => TH.defs.filter(d => d.group === g).map(d => {
    const v = TH.values[d.key], changed = v !== d.def, rep = d.fw && dev?.reported ? dev.reported[d.fw] : null;
    const mism = d.fw && dev?.reported && Number.isFinite(rep) && Math.abs(rep - v) > 1e-3;
    return `<tr><td><b>${esc(d.label)}</b><div class="meta">${esc(d.help || '')}</div></td>
      <td>${d.cls === 'safety' ? '<span class="th-cls safety" title="Enforced by the ESP32; change needs a second approver">SAFETY · 4-eyes</span>' : '<span class="th-cls advisory">ADVISORY</span>'}</td>
      <td class="num"><b>${fmtV(v, d)}</b> ${esc(d.unit)}${changed ? `<div class="meta">default ${fmtV(d.def, d)}</div>` : ''}</td>
      <td class="num meta">${fmtV(d.min, d)} – ${fmtV(d.max, d)}</td>
      <td class="num">${d.fw ? (Number.isFinite(rep) ? `<span class="${mism ? 'warn' : 'good'}">${fmtV(rep, d)}</span>` : '<span class="meta">—</span>') : '<span class="meta">platform</span>'}</td>
      ${edit ? `<td><input class="th-input" type="number" data-th="${d.key}" step="${d.step}" min="${d.min}" max="${d.max}" value="${fmtV(v, d)}" aria-label="${esc(d.label)}"></td>` : ''}</tr>`;
  }).join('');
  const table = groups.map(g => `<section class="panel"><div class="panel-head"><h2>${esc(g)}</h2></div><div class="table-wrap"><table class="th-table"><thead><tr><th>Threshold</th><th>Class</th><th>Active</th><th>Allowed range</th><th>On the rig</th>${edit ? '<th>New value</th>' : ''}</tr></thead><tbody>${rows(g)}</tbody></table></div></section>`).join('');
  const submit = edit ? `<section class="panel panel-pad"><h2>Submit a change</h2><p class="meta">Advisory changes apply immediately. Safety limits are enforced on the ESP32 and need approval by a <b>second</b> manager or administrator; the rig then confirms the values it applied (clamped to its own hard limits).</p><textarea id="th-reason" rows="2" placeholder="Reason for the change (kept in the audit trail)"></textarea><div class="buttons" style="margin-top:10px"><button class="btn primary" data-thr="submit">Submit changes</button><button class="btn" data-thr="reset">Fill factory defaults</button></div></section>` : `<section class="panel panel-pad"><p class="meta">Read-only: thresholds are changed by a maintenance manager or administrator.</p></section>`;
  const prop = p => `<div class="th-prop ${p.status}"><div><b>${p.status === 'pending' ? 'Awaiting second approval' : p.status === 'approved' ? `Approved → v${p.applied_version}` : 'Rejected'}</b> <span class="meta">${date(p.created_at)} · proposed by ${who(p.proposed_by)}</span></div>
    <ul>${Object.entries(p.changes).map(([k, [a, b]]) => { const d = TH.defs.find(x => x.key === k); return `<li>${esc(d?.label || k)}: <b>${fmtV(a, d)}</b> → <b>${fmtV(b, d)}</b> ${esc(d?.unit || '')}</li>`; }).join('')}</ul>
    <div class="meta">Reason: ${esc(p.reason)}</div>${p.decided_by ? `<div class="meta">${p.status} by ${who(p.decided_by)} ${date(p.decided_at)}${p.note ? ' — ' + esc(p.note) : ''}</div>` : ''}
    ${p.status === 'pending' && edit ? `<div class="buttons">${p.proposed_by.id === TH.me ? '<span class="meta">You proposed this — another manager or administrator must approve it.</span>' : `<button class="btn primary" data-thr="approve" data-id="${p.id}">Approve</button>`}<button class="btn" data-thr="reject" data-id="${p.id}">Reject</button></div><input class="th-note" id="th-note-${p.id}" placeholder="Optional comment for the decision">` : ''}</div>`;
  const proposals = `<section class="panel panel-pad"><h2>Safety-limit approvals ${pending.length ? `<span class="badge WATCH">${pending.length} pending</span>` : ''}</h2>${TH.proposals.length ? TH.proposals.slice(0, 10).map(prop).join('') : '<div class="empty">No safety-limit change proposed yet</div>'}</section>`;
  const history = `<section class="panel panel-pad"><h2>Version history</h2>${TH.history.map(h => `<div class="th-hist"><b>v${h.version}</b> <span class="meta">${date(h.at)}</span> · ${esc(h.by)}${h.approved_by ? ` · approved by ${esc(h.approved_by)}` : ''} <span class="th-cls ${h.approval?.startsWith('dual') ? 'safety' : 'advisory'}">${esc(h.approval || 'initial')}</span><div class="meta">${Object.entries(h.changes || {}).map(([k, [a, b]]) => { const d = TH.defs.find(x => x.key === k); return `${esc(d?.label || k)} ${fmtV(a, d)}→${fmtV(b, d)}`; }).join(' · ') || esc(h.reason)}</div>${h.reason && Object.keys(h.changes || {}).length ? `<div class="meta">“${esc(h.reason)}”</div>` : ''}</div>`).join('')}</section>`;
  const quality = AQ ? `<section class="panel panel-pad"><h2>Alert quality — learned from operator feedback</h2><p class="meta">Technicians mark each alert as a real fault or a false alarm. Rules with low precision get a suggested, less sensitive threshold; false alarms on behaviour alerts also update the learned normal behaviour.</p>${AQ.rules.length ? `<div class="table-wrap"><table><thead><tr><th>Alert rule</th><th>Real</th><th>False</th><th>Precision</th><th>Suggestion</th></tr></thead><tbody>${AQ.rules.map(r => `<tr class="aq-row"><td><b>${esc(r.title)}</b></td><td class="num">${r.real}</td><td class="num">${r.false_alarm}</td><td class="num">${r.precision === null ? '—' : `<span class="${r.precision >= 0.8 ? 'good' : r.precision >= 0.6 ? '' : 'warn'}">${Math.round(r.precision * 100)} %</span>`}</td><td>${r.suggestion ? `${esc(r.suggestion.label)}: ${r.suggestion.from} → <b>${r.suggestion.to}</b> ${esc(r.suggestion.unit)}${edit ? `<div><button class="btn ghost" data-thr="suggest" data-key="${r.suggestion.key}" data-to="${r.suggestion.to}" data-reason="${esc(r.suggestion.reason)}">Apply</button></div>` : ''}` : r.judged >= 3 ? '<span class="meta">rule performing well</span>' : `<span class="meta">${3 - r.judged} more verdict(s) needed</span>`}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No feedback yet — mark alerts as real or false on the Live rig page</div>'}</section>` : '';
  return header('Thresholds', `Active configuration v${TH.version}. Safety limits follow the four-eyes principle (IEC 62443-3-3 SR 2.1); every change is versioned and audited.`) + syncCard +
    `<div class="th-layout"><div>${table}${submit}</div><div>${quality}${proposals}${history}</div></div>`;
}

function auditPage() {
  loadAudit();
  if (!AU) return header('Audit trail', 'Loading…');
  const i = AU.integrity;
  const banner = `<section class="panel panel-pad th-sync ${i.valid ? 'ok' : 'bad'}"><b>${i.valid ? `✓ Hash chain verified — ${i.entries} entries, nothing altered or deleted` : `✗ Integrity check FAILED at entry #${i.broken_at}`}</b><div class="meta">Each entry stores the SHA-256 of the previous one; the database refuses updates and deletes (append-only triggers).${i.head ? ` Head: <code>${esc(i.head.slice(0, 16))}…</code>` : ''}</div></section>`;
  const rows = AU.entries.map(e => { let d = e.detail; try { const j = JSON.parse(d); d = j.reason ? `${j.reason}${j.changes ? ' · ' + Object.entries(j.changes).map(([k, [a, b]]) => `${k} ${a}→${b}`).join(', ') : ''}` : Object.entries(j).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · '); } catch {} return `<tr><td class="num">${e.seq}</td><td>${date(e.created_at)}</td><td>${esc(e.actor)} <span class="meta">${esc(e.role)}</span></td><td>${esc(e.action)}</td><td>${esc(e.target)}</td><td class="meta">${esc(String(d || '').slice(0, 160))}</td><td><code class="meta">${esc(e.hash.slice(0, 10))}</code></td></tr>`; }).join('');
  return header('Audit trail', 'Security-relevant actions: sign-ins, threshold changes and approvals, rig commands, alert acknowledgements (IEC 62443-3-3 SR 2.8).', `<button class="btn" data-thr="audit-refresh">Re-verify</button>`) + banner +
    `<section class="panel"><div class="table-wrap"><table><thead><tr><th>#</th><th>Time</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th><th>Hash</th></tr></thead><tbody>${rows || '<tr><td colspan="7">No entries yet</td></tr>'}</tbody></table></div></section>`;
}

document.addEventListener('click', async event => {
  const el = event.target.closest('[data-thr]');
  if (!el) return;
  const kind = el.dataset.thr;
  try {
    if (kind === 'suggest') { const r = await api('/api/thresholds', 'POST', { changes: { [el.dataset.key]: Number(el.dataset.to) }, reason: el.dataset.reason, base_version: TH.version }); toast(r.applied ? `Applied (v${r.applied.version})` : 'Submitted'); await loadThresholds(true); render(); return; }
    if (kind === 'audit-refresh') { await loadAudit(true); toast('Audit chain re-verified'); return; }
    if (kind === 'reset') { for (const d of TH.defs) { const i = document.querySelector(`[data-th="${d.key}"]`); if (i) i.value = d.def; } toast('Defaults filled in — add a reason and submit'); return; }
    if (kind === 'submit') {
      const changes = {};
      for (const d of TH.defs) { const i = document.querySelector(`[data-th="${d.key}"]`); if (!i) continue; const v = Number(i.value); if (Number.isFinite(v) && Math.abs(v - TH.values[d.key]) > 1e-9) changes[d.key] = v; }
      if (!Object.keys(changes).length) { toast('No value changed', true); return; }
      const r = await api('/api/thresholds', 'POST', { changes, reason: $('th-reason').value, base_version: TH.version });
      toast([r.applied ? `Advisory change applied (v${r.applied.version})` : '', r.proposal ? 'Safety-limit change submitted — waiting for a second approver' : ''].filter(Boolean).join(' · '));
      await loadThresholds(true); render(); return;
    }
    if (kind === 'approve' || kind === 'reject') {
      const note = document.getElementById('th-note-' + el.dataset.id)?.value || '';
      const r = await api('/api/thresholds/proposals/' + el.dataset.id, 'POST', { decision: kind, note });
      toast(r.status === 'approved' ? `Approved — thresholds v${r.version} are being pushed to the rig` : 'Proposal rejected');
      await loadThresholds(true); render();
    }
  } catch (e) { toast(e.message, true); }
});
