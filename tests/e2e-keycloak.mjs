// End-to-end check against a running stack (Keycloak + platform with --rig-sim):
//   node --env-file=.env tests/e2e-keycloak.mjs
// Signs in through the real Keycloak login form with the generated demo accounts,
// then exercises roles, four-eyes threshold approval, limit push to the rig and the audit chain.
import fs from 'node:fs';
const APP = process.env.APP_URL || 'http://127.0.0.1:3000';
const users = Object.fromEntries(JSON.parse(fs.readFileSync('runtime/keycloak-users.txt.json', 'utf8')).map(u => [u.username, u]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? '✓' : '✗'} ${label}`); if (!ok) failures++; };

async function login(username) {
  const jar = new Map();
  const keep = r => { for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  let r = await fetch(APP + '/auth/login', { redirect: 'manual' }); keep(r);
  r = await fetch(r.headers.get('location'), { redirect: 'manual', headers: { cookie: cookie() } }); keep(r);
  const html = await r.text();
  const action = html.match(/<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
  if (!action) throw Error('Keycloak login form not found');
  r = await fetch(action, { method: 'POST', redirect: 'manual', headers: { cookie: cookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username, password: users[username].password, credentialId: '' }) }); keep(r);
  const cb = r.headers.get('location');
  if (!cb?.startsWith(APP + '/auth/callback')) throw Error('Keycloak did not redirect back (wrong password or role?)');
  r = await fetch(cb, { redirect: 'manual', headers: { cookie: cookie() } }); keep(r);
  if (!jar.get('mg_session')) throw Error('No MotorGuard session after callback: ' + r.status);
  const api = async (path, method = 'GET', body) => { const res = await fetch(APP + path, { method, headers: { cookie: 'mg_session=' + jar.get('mg_session'), ...(body ? { 'content-type': 'application/json', origin: APP } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: res.status, body: await res.json().catch(() => ({})) }; };
  return { api, token: jar.get('mg_session') };
}

const mgr = await login('manager');
const me = await mgr.api('/api/auth/status');
check(me.body.user?.role === 'manager', `Keycloak sign-in maps mg-manager → manager (${me.body.user?.name})`);

const tech = await login('technician');
check((await tech.api('/api/thresholds', 'POST', { changes: { cooling_slope: 0.6 }, reason: 'technician try' })).status === 403, 'Technician cannot change thresholds (403)');
check((await tech.api('/api/live/command', 'POST', { command: 'SET TEMP_WARN 70' })).status === 403, 'Operators cannot send SET limit commands directly (403)');
const aud = await login('auditor');
check((await aud.api('/api/alerts/ack', 'POST', { id: 'x' })).status === 403, 'Auditor (viewer) is read-only (403)');
check((await aud.api('/api/audit')).status === 200, 'Auditor can read the audit trail');

let th = (await mgr.api('/api/thresholds')).body;
const v0 = th.version;
const adv = await mgr.api('/api/thresholds', 'POST', { changes: { cooling_slope: th.values.cooling_slope === 0.6 ? 0.55 : 0.6 }, reason: 'Tune cooling sensitivity for demo rig', base_version: v0 });
check(adv.status === 200 && adv.body.applied?.version === v0 + 1, 'Advisory change applies immediately (single approval)');
check((await mgr.api('/api/thresholds', 'POST', { changes: { temp_warning: 60, temp_danger: 55 }, reason: 'invalid order test' })).status === 422, 'Warning ≥ trip is rejected (422)');
check((await mgr.api('/api/thresholds', 'POST', { changes: { temp_danger: 95 }, reason: 'out of range test' })).status === 422, 'Out-of-range safety limit rejected (422)');

th = (await mgr.api('/api/thresholds')).body;
const newWarn = th.values.temp_warning === 42 ? 43 : 42;
const prop = await mgr.api('/api/thresholds', 'POST', { changes: { temp_warning: newWarn }, reason: 'Earlier warning after fan incident review', base_version: th.version });
const pid = prop.body.proposal?.id;
check(prop.status === 200 && !!pid && !prop.body.applied, 'Safety-limit change becomes a pending proposal');
check((await mgr.api('/api/thresholds/proposals/' + pid, 'POST', { decision: 'approve' })).status === 403, 'Proposer cannot approve own safety change (four-eyes)');
const mgr2 = await login('manager2');
const ok = await mgr2.api('/api/thresholds/proposals/' + pid, 'POST', { decision: 'approve', note: 'Reviewed' });
check(ok.status === 200 && ok.body.status === 'approved', `Second manager approves → v${ok.body.version}`);

let synced = false;
for (let i = 0; i < 20 && !synced; i++) { await sleep(1000); const d = (await mgr.api('/api/thresholds')).body.device; synced = d?.in_sync && d.reported?.TEMP_WARN === newWarn; }
check(synced, `Rig firmware confirmed TEMP_WARN=${newWarn} (desired = reported)`);

const audit = (await mgr.api('/api/audit')).body;
check(audit.integrity?.valid === true, `Audit hash chain valid (${audit.integrity?.entries} entries)`);
check(audit.entries.some(e => e.action.startsWith('Approved safety-limit change')), 'Approval recorded in the audit trail');

let live = null;
for (let i = 0; i < 10 && !live?.analysis?.spectrum; i++) { live = (await mgr.api('/api/live')).body; if (!live.analysis?.spectrum) await sleep(1000); }
check(!!live.spectrum?.bins && !!live.analysis?.spectrum, `Vibration spectrum and signature diagnosis present (${live.analysis?.spectrum?.summary})`);

// Feedback loop: technician stops the rig, labels the alert, quality stats update
await tech.api('/api/live/command', 'POST', { command: 'STOP' });
let alert = null;
for (let i = 0; i < 10 && !alert; i++) { await sleep(1000); alert = (await tech.api('/api/live')).body.alerts?.find(a => a.status === 'open' && /stopped the motor/.test(a.title)); }
check(!!alert, 'Operator STOP raises a live alert');
const fb = alert ? await tech.api('/api/alerts/feedback', 'POST', { id: alert.id, verdict: 'real' }) : { status: 0 };
check(fb.status === 200, 'Technician labels the alert (real fault)');
const aq = (await mgr.api('/api/alert-quality')).body;
check(aq.rules?.some(r => r.title === alert?.title && r.real >= 1), 'Alert-quality statistics include the verdict');
await tech.api('/api/live/command', 'POST', { command: 'RESET' });

const out = await mgr.api('/api/auth/logout', 'POST', {});
check(out.body.logout_url?.includes('/protocol/openid-connect/logout'), 'Logout returns the Keycloak end-session URL');
check((await mgr.api('/api/snapshot')).status === 401, 'Session is gone after logout');

console.log(failures ? `\n${failures} check(s) failed` : '\nAll end-to-end checks passed');
process.exit(failures ? 1 : 0);
