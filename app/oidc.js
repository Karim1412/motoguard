// OpenID Connect (Keycloak) for the MotorGuard server.
// Authorization code flow + PKCE (S256), confidential client, ID-token signature check
// against the realm JWKS, nonce/state replay protection, role mapping from the
// "mg_roles" claim, refresh-token revalidation (disabled users lose access within
// REVALIDATE_MS) and RP-initiated logout.
import * as jose from 'jose';

export const ROLE_MAP = { 'mg-admin': 'admin', 'mg-manager': 'manager', 'mg-engineer': 'engineer', 'mg-technician': 'technician', 'mg-viewer': 'viewer' };
const ROLE_RANK = ['admin', 'manager', 'engineer', 'technician', 'viewer'];
const REVALIDATE_MS = 5 * 60 * 1000;
const SESSION_MS = 8 * 60 * 60 * 1000;
const b64url = buf => Buffer.from(buf).toString('base64url');
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

let cache = { issuer: null, meta: null, jwks: null, at: 0 };

export function oidcConfig(env) {
  if (env.AUTH_MODE !== 'oidc') return null;
  const c = { issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET, appUrl: (env.APP_URL || 'http://127.0.0.1:3000').replace(/\/$/, '') };
  if (!c.issuer || !c.clientId || !c.clientSecret) throw Object.assign(Error('OIDC is enabled but OIDC_ISSUER / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET are missing'), { status: 500 });
  c.redirectUri = c.appUrl + '/auth/callback';
  c.adminConsole = c.issuer.replace(/\/realms\/.*/, '') + '/admin/motorguard/console/';
  c.accountConsole = c.issuer + '/account';
  return c;
}

async function metadata(c) {
  if (cache.issuer === c.issuer && cache.meta && Date.now() - cache.at < 3600_000) return cache;
  const r = await fetch(c.issuer + '/.well-known/openid-configuration');
  if (!r.ok) throw Object.assign(Error('Identity provider (Keycloak) is not reachable'), { status: 503 });
  const meta = await r.json();
  if (meta.issuer !== c.issuer) throw Object.assign(Error('Identity provider issuer mismatch'), { status: 500 });
  cache = { issuer: c.issuer, meta, jwks: jose.createRemoteJWKSet(new URL(meta.jwks_uri)), at: Date.now() };
  return cache;
}

export function roleFrom(claims) {
  const mapped = (claims.mg_roles || claims.realm_access?.roles || []).map(r => ROLE_MAP[r]).filter(Boolean);
  return ROLE_RANK.find(r => mapped.includes(r)) || null;
}

async function tokenRequest(c, params) {
  const { meta } = await metadata(c);
  const r = await fetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(encodeURIComponent(c.clientId) + ':' + encodeURIComponent(c.clientSecret)).toString('base64') },
    body: new URLSearchParams(params),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(Error('Token request rejected: ' + (body.error_description || body.error || r.status)), { status: 401 });
  return body;
}

async function verifyIdToken(c, idToken, nonce) {
  const { jwks } = await metadata(c);
  const { payload } = await jose.jwtVerify(idToken, jwks, { issuer: c.issuer, audience: c.clientId, clockTolerance: 30 });
  if (nonce !== undefined && payload.nonce !== nonce) throw Object.assign(Error('Login nonce mismatch'), { status: 401 });
  return payload;
}

const page = (title, body, status = 200) => new Response(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:'Segoe UI',Arial,sans-serif;background:#f5f7f7;color:#182d31;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#fff;border:1px solid #e0e7e7;border-radius:12px;padding:32px 40px;max-width:520px}a{color:#167c6c}</style></head><body><main>${body}</main></body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export function createOidc({ now = () => Date.now(), uuid = () => crypto.randomUUID(), audit }) {

  async function login(request, env) {
    const c = oidcConfig(env), { meta } = await metadata(c), db = env.DB;
    const state = random(), nonce = random(), verifier = random(48);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    await db.prepare('INSERT INTO records(id,kind,body,revision,updated_at) VALUES(?,?,?,0,?)').bind('oidc:' + state, 'oidc_state', JSON.stringify({ nonce, verifier, exp: now() + 600_000 }), now()).run();
    await db.prepare("DELETE FROM records WHERE kind='oidc_state' AND updated_at<?").bind(now() - 600_000).run();
    const url = new URL(meta.authorization_endpoint);
    url.search = new URLSearchParams({ response_type: 'code', client_id: c.clientId, redirect_uri: c.redirectUri, scope: 'openid profile email', state, nonce, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    const r = new Response(null, { status: 302, headers: { location: url.toString(), 'cache-control': 'no-store' } });
    // Lax: the callback is a top-level navigation coming back from Keycloak.
    r.headers.append('set-cookie', `mg_oidc=${state}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600${c.appUrl.startsWith('https:') ? '; Secure' : ''}`);
    return r;
  }

  async function callback(request, env) {
    const c = oidcConfig(env), db = env.DB, url = new URL(request.url);
    if (url.searchParams.get('error')) return page('Sign-in cancelled', `<h2>Sign-in did not complete</h2><p>${esc(url.searchParams.get('error_description') || url.searchParams.get('error'))}</p><p><a href="/auth/login">Try again</a></p>`, 400);
    const state = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '';
    const cookieState = (request.headers.get('cookie') || '').match(/(?:^|;\s*)mg_oidc=([^;]+)/)?.[1];
    const row = state ? await db.prepare("SELECT body FROM records WHERE id=? AND kind='oidc_state'").bind('oidc:' + state).first() : null;
    if (row) await db.prepare('DELETE FROM records WHERE id=?').bind('oidc:' + state).run();
    const saved = row ? JSON.parse(row.body) : null;
    if (!saved || saved.exp < now() || cookieState !== state || !code) return page('Sign-in expired', '<h2>This sign-in link is no longer valid</h2><p><a href="/auth/login">Sign in again</a></p>', 400);
    const tokens = await tokenRequest(c, { grant_type: 'authorization_code', code, redirect_uri: c.redirectUri, code_verifier: saved.verifier });
    const claims = await verifyIdToken(c, tokens.id_token, saved.nonce);
    const role = roleFrom(claims);
    const email = String(claims.email || '').toLowerCase();
    if (!role) { await audit(db, { name: claims.preferred_username || email || claims.sub }, 'Sign-in refused: no MotorGuard role', 'Keycloak'); return page('No access', `<h2>No MotorGuard role</h2><p>${esc(email || claims.preferred_username)} signed in, but has no MotorGuard role in Keycloak. Ask an administrator to assign one (mg-admin, mg-manager, mg-engineer, mg-technician or mg-viewer).</p>`, 403); }
    if (!email) return page('No email', '<h2>Your Keycloak account has no email address</h2>', 403);
    const name = claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || claims.preferred_username || email;
    const existing = await db.prepare('SELECT id FROM members WHERE email=?').bind(email).first();
    const memberId = existing?.id || 'kc-' + claims.sub;
    if (existing) await db.prepare('UPDATE members SET role=?,name=? WHERE id=?').bind(role, name, memberId).run();
    else await db.prepare('INSERT INTO members(id,email,name,role,password,created_at) VALUES(?,?,?,?,NULL,?)').bind(memberId, email, name, role, now()).run();
    const token = uuid() + uuid();
    await db.prepare('INSERT INTO sessions(token,member_id,expires_at) VALUES(?,?,?)').bind(token, memberId, now() + SESSION_MS).run();
    await db.prepare('INSERT INTO records(id,kind,body,revision,updated_at) VALUES(?,?,?,0,?)').bind('oidcs:' + token, 'oidc_session', JSON.stringify({ refresh_token: tokens.refresh_token, id_token: tokens.id_token, sub: claims.sub, checked_at: now() }), now()).run();
    await audit(db, { name }, 'Signed in (Keycloak, role ' + role + ')', email);
    const secure = c.appUrl.startsWith('https:') ? '; Secure' : '';
    // Same-site JavaScript hop so the Strict session cookie is sent on the next page load.
    const r = page('Signing in…', '<p>Signing in…</p><script>location.replace("/")</script>');
    r.headers.append('set-cookie', `mg_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
    r.headers.append('set-cookie', `mg_oidc=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0`);
    return r;
  }

  // Called for authenticated requests: every 5 minutes, refresh with Keycloak.
  // A disabled user, revoked session or removed role ends the MotorGuard session.
  async function revalidate(env, token, member) {
    const db = env.DB, c = oidcConfig(env);
    const row = await db.prepare("SELECT body FROM records WHERE id=? AND kind='oidc_session'").bind('oidcs:' + token).first();
    if (!row) return member; // local break-glass session
    const s = JSON.parse(row.body);
    if (now() - s.checked_at < REVALIDATE_MS) return member;
    try {
      const tokens = await tokenRequest(c, { grant_type: 'refresh_token', refresh_token: s.refresh_token });
      const claims = await verifyIdToken(c, tokens.id_token);
      const role = roleFrom(claims);
      if (!role) throw Error('role removed');
      if (role !== member.role) await db.prepare('UPDATE members SET role=? WHERE id=?').bind(role, member.id).run();
      await db.prepare('UPDATE records SET body=?,updated_at=? WHERE id=?').bind(JSON.stringify({ ...s, refresh_token: tokens.refresh_token || s.refresh_token, id_token: tokens.id_token || s.id_token, checked_at: now() }), now(), 'oidcs:' + token).run();
      return { ...member, role };
    } catch (e) {
      if (e.status === 503) return member; // Keycloak briefly unreachable: keep the session
      await db.prepare('DELETE FROM sessions WHERE token=?').bind(token).run();
      await db.prepare('DELETE FROM records WHERE id=?').bind('oidcs:' + token).run();
      await audit(db, member, 'Session ended by identity provider', e.message);
      return null;
    }
  }

  async function logoutUrl(env, token) {
    const c = oidcConfig(env), db = env.DB, { meta } = await metadata(c);
    const row = token ? await db.prepare("SELECT body FROM records WHERE id=? AND kind='oidc_session'").bind('oidcs:' + token).first() : null;
    if (row) await db.prepare('DELETE FROM records WHERE id=?').bind('oidcs:' + token).run();
    const hint = row ? JSON.parse(row.body).id_token : null;
    if (!meta.end_session_endpoint) return '/';
    const u = new URL(meta.end_session_endpoint);
    u.search = new URLSearchParams({ client_id: c.clientId, post_logout_redirect_uri: c.appUrl + '/', ...(hint ? { id_token_hint: hint } : {}) }).toString();
    return u.toString();
  }

  return { login, callback, revalidate, logoutUrl };
}
