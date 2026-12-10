// Prepares and starts the Keycloak identity stack (Docker) for MotorGuard.
//   npm run keycloak:setup
// - generates secrets (client secret, admin and DB passwords, demo user passwords) into .env
//   and runtime/keycloak-users.txt — nothing secret is committed
// - renders deploy/keycloak/import/motorguard-realm.json from the template
// - docker compose up -d, waits until the realm is ready
// Re-running keeps existing secrets (Keycloak only imports a realm that does not exist yet).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(root, '.env');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function readEnv() {
  const env = {};
  if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) env[m[1]] = m[2]; }
  return env;
}
function setEnv(key, value) {
  let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  const re = new RegExp(`^${key}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, `${key}=${value}`) : (text && !text.endsWith('\n') ? text + '\n' : text) + `${key}=${value}\n`;
  fs.writeFileSync(envFile, text);
}
// Meets the realm policy: 12+ chars, upper, lower, digit.
const strongPassword = () => 'Mg' + crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x') + Math.floor(Math.random() * 90 + 10);
const secret = () => crypto.randomBytes(24).toString('base64url');

const env = readEnv();
const want = {
  AUTH_MODE: 'oidc',
  APP_URL: env.APP_URL || 'http://127.0.0.1:3000',
  KC_PUBLIC_URL: env.KC_PUBLIC_URL || 'http://localhost:8080',
  OIDC_CLIENT_ID: 'motorguard-web',
  OIDC_CLIENT_SECRET: env.OIDC_CLIENT_SECRET || secret(),
  KC_ADMIN_USER: env.KC_ADMIN_USER || 'kcadmin',
  KC_ADMIN_PASSWORD: env.KC_ADMIN_PASSWORD || strongPassword(),
  KC_DB_PASSWORD: env.KC_DB_PASSWORD || secret(),
};
want.OIDC_ISSUER = `${want.KC_PUBLIC_URL}/realms/motorguard`;
for (const [k, v] of Object.entries(want)) if (env[k] !== v) setEnv(k, v);

// Demo users, one per IEC 62443-style role. Two managers so dual approval can be shown.
const usersFile = path.join(root, 'runtime', 'keycloak-users.txt');
fs.mkdirSync(path.dirname(usersFile), { recursive: true });
let users;
if (fs.existsSync(usersFile + '.json')) users = JSON.parse(fs.readFileSync(usersFile + '.json', 'utf8'));
else {
  users = [
    ['admin', 'Amira', 'Admin', 'mg-admin'],
    ['manager', 'Mehdi', 'Manager', 'mg-manager'],
    ['manager2', 'Salma', 'Manager', 'mg-manager'],
    ['engineer', 'Elyes', 'Engineer', 'mg-engineer'],
    ['technician', 'Tarek', 'Technician', 'mg-technician'],
    ['auditor', 'Ines', 'Auditor', 'mg-viewer'],
  ].map(([username, first, last, role]) => ({ username, first, last, role, email: `${username}@motorguard.local`, password: strongPassword() }));
  fs.writeFileSync(usersFile + '.json', JSON.stringify(users, null, 1));
}
fs.writeFileSync(usersFile, ['MotorGuard demo accounts (Keycloak realm "motorguard") — keep private', '', ...users.map(u => `${u.role.padEnd(14)} ${u.username.padEnd(11)} ${u.password}`), '', `Keycloak admin console: ${want.KC_PUBLIC_URL}/admin   user ${want.KC_ADMIN_USER}   password ${want.KC_ADMIN_PASSWORD}`].join('\n') + '\n');

const template = fs.readFileSync(path.join(root, 'deploy/keycloak/realm-template.json'), 'utf8');
const realm = JSON.parse(template.replaceAll('__APP_URL__', want.APP_URL).replaceAll('__CLIENT_SECRET__', want.OIDC_CLIENT_SECRET));
realm.users = users.map(u => ({ username: u.username, email: u.email, firstName: u.first, lastName: u.last, enabled: true, emailVerified: true, realmRoles: [u.role], credentials: [{ type: 'password', value: u.password, temporary: false }] }));
const importDir = path.join(root, 'deploy/keycloak/import');
fs.mkdirSync(importDir, { recursive: true });
fs.writeFileSync(path.join(importDir, 'motorguard-realm.json'), JSON.stringify(realm, null, 1));

console.log('Starting Keycloak + PostgreSQL (Docker)…');
execFileSync('docker', ['compose', '--env-file', envFile, '-f', path.join(root, 'deploy/docker-compose.yml'), 'up', '-d'], { stdio: 'inherit' });

process.stdout.write('Waiting for the motorguard realm');
for (let i = 0; i < 120; i++) {
  try { const r = await fetch(`${want.OIDC_ISSUER}/.well-known/openid-configuration`); if (r.ok) { console.log(' — ready.'); break; } } catch {}
  process.stdout.write('.'); await sleep(2000);
  if (i === 119) { console.log('\nKeycloak did not become ready. Check: docker compose -f deploy/docker-compose.yml logs keycloak'); process.exit(1); }
}
console.log(`\nAccounts: ${usersFile}\nKeycloak admin console: ${want.KC_PUBLIC_URL}/admin\nStart the platform with start-prototype.bat (AUTH_MODE=oidc is in .env).`);
