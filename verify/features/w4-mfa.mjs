// Acceptance check for FEATURES.md 3.16.10 (two-factor authentication).
// TOTP (RFC 6238, HMAC-SHA1) is implemented here, independently of the server.
import { createHmac } from 'node:crypto';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('w4-mfa');
let app; let w;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32encode = (buf) => { let bits = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); let out = ''; for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; };
const b32decode = (s) => { let bits = ''; for (const ch of s.toUpperCase().replace(/=+$/, '')) { const v = B32.indexOf(ch); if (v < 0) throw new Error('not base32: ' + s); bits += v.toString(2).padStart(5, '0'); } const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const hotp = (key, counter, digits = 6) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = h.readUInt32BE(o) & 0x7fffffff;
  return String(n % 10 ** digits).padStart(digits, '0');
};
const stepAt = (ms) => Math.floor(ms / 30000);
const codeAt = (secret, step) => hotp(b32decode(secret), step, 6);
const nowStep = () => stepAt(Date.now());
// Never start a code-sensitive sequence in the last seconds of a step.
const stepSafe = async () => { const left = 30000 - (Date.now() % 30000); if (left < 4000) await sleep(left + 100); };

try {
  // ---- self-check of the check's own TOTP against RFC 6238 appendix B (SHA1) ----
  const rfcKey = Buffer.from('12345678901234567890');
  assert.equal(hotp(rfcKey, stepAt(59 * 1000), 8), '94287082', 'RFC 6238 vector T=59');
  assert.equal(hotp(rfcKey, stepAt(59 * 1000), 6), '287082', 'six digits are the last six');
  assert.equal(hotp(rfcKey, stepAt(1111111109 * 1000), 8), '07081804', 'T=1111111109');
  assert.equal(hotp(rfcKey, stepAt(1111111111 * 1000), 8), '14050471', 'T=1111111111');
  assert.equal(hotp(rfcKey, stepAt(1234567890 * 1000), 8), '89005924', 'T=1234567890');
  assert.equal(hotp(rfcKey, stepAt(2000000000 * 1000), 8), '69279037', 'T=2000000000');
  assert.equal(b32encode(rfcKey), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 'base32 of the RFC secret'); assert.deepEqual(b32decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), rfcKey);

  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['mfa'] });
  w = await world(app);
  const { call } = w;
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const names = ['alice', 'bea', 'cy', 'dee', 'fay', 'gil', 'hal', 'zed'];
  const U = {}; for (const n of names) U[n] = await w.reg(n);
  const pw = (u) => 'password-' + u.name;
  const login = async (u, extra = {}, password = pw(u)) => {
    const res = await fetch(w.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u.name, password, ...extra }) });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  const status = (u) => call('GET', '/api/users/@me/mfa', { token: u.token });
  const setup = (u, password = pw(u)) => call('POST', '/api/users/@me/mfa/totp', { token: u.token, body: password === undefined ? {} : { password } });
  const enable = (u, code) => call('POST', '/api/users/@me/mfa/totp/enable', { token: u.token, body: code === undefined ? {} : { code } });
  const disable = (u, code) => call('DELETE', '/api/users/@me/mfa/totp', { token: u.token, body: { code } });
  const regen = (u, code) => call('POST', '/api/users/@me/mfa/backup-codes', { token: u.token, body: { code } });
  const sessions = (u) => count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', u.id);
  const wrongFor = (secret) => { const ok = new Set([-1, 0, 1].map((d) => codeAt(secret, nowStep() + d))); for (let k = 5; ; k++) { const c = codeAt(secret, nowStep() + k); if (!ok.has(c)) return c; } };
  // set up and enable with the code of the step `shift` from now; returns { secret, backup, step }
  const turnOn = async (u, shift = 0, missingFirst = false) => {
    await stepSafe();
    const s = await setup(u); assert.equal(s.status, 200, 'setup ' + u.name + ': ' + JSON.stringify(s.body));
    if (missingFirst) { const m = await enable(u, undefined); assert.equal(m.status, 400); assert.equal(m.body.error, 'invalid_code', 'a missing code is wrong too'); }
    const step = nowStep() + shift;
    const e = await enable(u, codeAt(s.body.secret, step)); assert.equal(e.status, 200, 'enable ' + u.name + ': ' + JSON.stringify(e.body));
    return { secret: s.body.secret, backup: e.body.backup_codes, step };
  };
  const BACKUP = /^[a-z0-9]{4}-[a-z0-9]{4}$/;

  // ---- status before anything ----
  const alice = U.alice;
  let r = await status(alice); assert.equal(r.status, 200); assert.deepEqual(r.body, { enabled: false, backup_codes_left: 0 });
  assert.equal((await call('GET', '/api/users/@me/mfa')).status, 401, 'needs auth');
  assert.equal((await call('POST', '/api/users/@me/mfa/totp', { body: { password: 'x' } })).status, 401);
  assert.equal((await login(alice)).status, 200, 'login is untouched while MFA is off');

  // ---- setup ----
  r = await setup(alice, 'wrong-password'); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials', 'setup needs the password');
  r = await setup(alice, null); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials', 'a missing password is wrong');
  r = await setup(alice); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['otpauth_url', 'secret']);
  assert.match(r.body.secret, /^[A-Z2-7]{32}$/, '20 random bytes as unpadded base32'); assert.equal(b32decode(r.body.secret).length, 20);
  assert.equal(r.body.otpauth_url, `otpauth://totp/Kith:alice?secret=${r.body.secret}&issuer=Kith`);
  const a1 = r.body.secret;
  assert.deepEqual((await status(alice)).body, { enabled: false, backup_codes_left: 0 }, 'setup alone does not turn MFA on');
  assert.equal((await login(alice)).status, 200, 'and does not change login');
  const a2 = (await setup(alice)).body.secret; assert.match(a2, /^[A-Z2-7]{32}$/, 'a second setup replaces the pending one');

  // ---- enable ----
  r = await enable(U.hal, '123456'); assert.equal(r.status, 400); assert.equal(r.body.error, 'no_pending_setup', 'enable needs a pending setup');
  await stepSafe();
  r = await enable(alice, wrongFor(a2)); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_code', 'wrong code (wrong code 1 for alice)');
  assert.equal((await status(alice)).body.enabled, false, 'a wrong code enables nothing');
  const enabledStep = nowStep();
  r = await enable(alice, codeAt(a2, enabledStep));
  assert.equal(r.status, 200, 'the pending secret is the newest one: ' + JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body), ['backup_codes']); assert.equal(r.body.backup_codes.length, 10);
  assert.ok(r.body.backup_codes.every((c) => BACKUP.test(c)), 'xxxx-xxxx of [a-z0-9]'); assert.equal(new Set(r.body.backup_codes).size, 10, 'distinct');
  const aBackup = r.body.backup_codes;
  assert.deepEqual((await status(alice)).body, { enabled: true, backup_codes_left: 10 });
  assert.equal(count('SELECT COUNT(*) AS n FROM mfa WHERE user_id = ?', alice.id), 1); assert.equal(count('SELECT COUNT(*) AS n FROM mfa_backup_codes WHERE user_id = ?', alice.id), 10);
  const stored = JSON.stringify(app.store.db.prepare('SELECT * FROM mfa_backup_codes WHERE user_id = ?').all(alice.id));
  assert.ok(!aBackup.some((c) => stored.includes(c) || stored.includes(c.replace('-', ''))), 'backup codes are stored hashed');
  r = await enable(alice, codeAt(a2, enabledStep + 1)); assert.equal(r.status, 400, 'no pending setup remains once enabled');
  r = await setup(alice, 'wrong-password'); assert.equal(r.status, 401, 'the password is checked first');
  r = await setup(alice); assert.equal(r.status, 400); assert.equal(r.body.error, 'already_enabled');

  // ---- login ----
  const before = sessions(alice);
  r = await login(alice); assert.equal(r.status, 401); assert.equal(r.body.error, 'mfa_required', 'no code, no session');
  r = await login(alice, {}, 'wrong-password'); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials', 'the password is checked before the code');
  r = await login(alice, { code: codeAt(a2, enabledStep + 1) }, 'wrong-password'); assert.equal(r.body.error, 'invalid_credentials', 'a right code cannot rescue a wrong password');
  await stepSafe();
  r = await login(alice, { code: wrongFor(a2) }); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_code', 'wrong code (wrong code 2 for alice)');
  assert.equal(sessions(alice), before, 'failed attempts create no session');
  assert.notEqual(a1, a2);
  const good = codeAt(a2, nowStep() + 1);
  r = await login(alice, { code: good });
  assert.equal(r.status, 200, 'the next step is accepted: ' + JSON.stringify(r.body)); assert.ok(r.body.token && r.body.user.id === alice.id);
  assert.equal((await call('GET', '/api/users/@me', { token: r.body.token })).status, 200, 'the session works'); assert.equal(sessions(alice), before + 1);
  assert.deepEqual((await status(alice)).body, { enabled: true, backup_codes_left: 10 }, 'a TOTP login uses no backup code');

  // ---- backup codes at login ----
  r = await login(alice, { code: aBackup[0] }); assert.equal(r.status, 200, 'a backup code logs in: ' + JSON.stringify(r.body));
  assert.equal((await status(alice)).body.backup_codes_left, 9);
  r = await login(alice, { code: aBackup[1].replace('-', '') }); assert.equal(r.status, 200, 'accepted without the dash');
  assert.equal((await status(alice)).body.backup_codes_left, 8);
  r = await login(alice, { code: aBackup[0] }); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_code', 'a backup code works once');
  r = await login(alice, { code: aBackup[1] }); assert.equal(r.body.error, 'invalid_code', 'also in the other spelling');
  assert.equal((await status(alice)).body.backup_codes_left, 8, 'failed uses consume nothing');

  // ---- disable with a backup code ----
  assert.equal((await status(alice)).body.enabled, true);
  assert.equal((await call('DELETE', '/api/users/@me/mfa/totp', { body: { code: aBackup[2] } })).status, 401, 'needs auth');
  assert.equal((await disable(alice, aBackup[2])).status, 204, 'a backup code may disable MFA');
  assert.deepEqual((await status(alice)).body, { enabled: false, backup_codes_left: 0 });
  assert.equal((await login(alice)).status, 200, 'login needs no code again');
  assert.equal(count('SELECT COUNT(*) AS n FROM mfa WHERE user_id = ?', alice.id), 0, 'the secret is gone');
  assert.equal((await setup(alice)).status, 200, 'it can be set up again');

  // ---- regenerate backup codes (bea), and old codes die ----
  const bea = U.bea; const b = await turnOn(bea);
  assert.equal((await regen(bea, undefined)).body.error, 'invalid_code'); assert.ok([400, 401].includes((await regen(bea, '00000000')).status), 'a wrong code regenerates nothing');
  assert.equal((await status(bea)).body.backup_codes_left, 10);
  r = await regen(bea, b.backup[0]); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.backup_codes.length, 10); assert.ok(r.body.backup_codes.every((c) => BACKUP.test(c)));
  const bNew = r.body.backup_codes;
  assert.ok(!bNew.some((c) => b.backup.includes(c)), 'the new set shares nothing with the old one');
  assert.equal((await status(bea)).body.backup_codes_left, 10, 'a full fresh set (the code used to regenerate is replaced too)');
  r = await login(bea, { code: b.backup[1] }); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_code', 'old backup codes are void');
  assert.equal((await login(bea, { code: bNew[0] })).status, 200, 'new backup codes work');
  assert.equal((await status(bea)).body.backup_codes_left, 9);
  await stepSafe();
  r = await regen(bea, codeAt(b.secret, nowStep() + 1)); assert.equal(r.status, 200, 'a TOTP code may regenerate too: ' + JSON.stringify(r.body));
  assert.equal((await login(bea, { code: bNew[1] })).status, 401, 'the second set voids the first');
  assert.equal((await disable(bea, r.body.backup_codes[0])).status, 204);

  // ---- a step is never accepted twice, in login or routes (cy) ----
  const cy = U.cy; const c = await turnOn(cy, 0, true);
  r = await login(cy, { code: codeAt(c.secret, c.step) }); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_code', 'the step used to enable is spent');
  r = await disable(cy, codeAt(c.secret, c.step)); assert.ok([400, 401].includes(r.status) && r.body.error === 'invalid_code', 'replay on a route: ' + JSON.stringify(r.body));
  await stepSafe();
  const next = codeAt(c.secret, nowStep() + 1);
  r = await login(cy, { code: next }); assert.equal(r.status, 200, 'a fresh step logs in');
  r = await login(cy, { code: next }); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_code', 'the same step again is a replay');
  assert.equal((await status(cy)).body.enabled, true, 'failed replays disable nothing');
  assert.equal((await disable(cy, c.backup[0])).status, 204);

  // ---- previous step at enable, current step at login (dee) ----
  const dee = U.dee; const d = await turnOn(dee, -1);
  assert.equal((await status(dee)).body.enabled, true, 'the previous step is accepted');
  await stepSafe();
  r = await login(dee, { code: codeAt(d.secret, nowStep()) }); assert.equal(r.status, 200, 'the current step is accepted: ' + JSON.stringify(r.body));
  r = await login(dee, { code: codeAt(d.secret, nowStep() + 3) }); assert.equal(r.status, 401, 'steps further away are not'); assert.equal(r.body.error, 'invalid_code');
  r = await login(dee, { code: '12345' }); assert.equal(r.body.error, 'invalid_code', 'short codes are wrong');
  r = await login(dee, { code: 123456 }); assert.equal(r.status, 401, 'non-string codes are wrong');
  assert.equal((await login(U.hal)).status, 200, 'other users are not affected');

  // ---- rate limit: login (fay) ----
  const fay = U.fay; const f = await turnOn(fay);
  await stepSafe();
  const wf = wrongFor(f.secret);
  for (let i = 1; i <= 5; i++) { r = await login(fay, { code: wf }); assert.equal(r.status, 401, 'wrong code ' + i); assert.equal(r.body.error, 'invalid_code'); }
  r = await login(fay, { code: wf }); assert.equal(r.status, 429); assert.equal(r.body.error, 'rate_limited', 'the sixth is limited'); assert.ok(r.body.retry_after > 0, 'retry_after in the body');
  assert.ok(Number(r.headers.get('retry-after')) > 0, 'and in the header');
  r = await login(fay, { code: codeAt(f.secret, nowStep() + 1) }); assert.equal(r.status, 429, 'even a right code waits while limited');
  assert.equal((await login(U.hal)).status, 200, 'the limit is per user');

  // ---- rate limit is shared between login and routes (gil) ----
  const gil = U.gil; const gl = await turnOn(gil);
  await stepSafe();
  const wg = wrongFor(gl.secret);
  for (let i = 0; i < 3; i++) { r = await disable(gil, wg); assert.ok([400, 401].includes(r.status) && r.body.error === 'invalid_code', 'route wrong code ' + i); }
  for (let i = 0; i < 2; i++) assert.equal((await login(gil, { code: wg })).status, 401, 'login wrong code ' + i);
  r = await regen(gil, wg); assert.equal(r.status, 429); assert.equal(r.body.error, 'rate_limited', 'five wrong codes across login and routes');
  assert.equal((await status(gil)).body.enabled, true, 'reading the status is never limited');

  // ---- users without MFA ----
  const hal = U.hal;
  assert.deepEqual((await status(hal)).body, { enabled: false, backup_codes_left: 0 }, 'status is per user');
  assert.equal((await login(hal, { code: '123456' })).status, 200, 'a stray code is ignored when MFA is off');

  // ---- cascade with the user row ----
  const zed = U.zed; await turnOn(zed);
  assert.equal(count('SELECT COUNT(*) AS n FROM mfa_backup_codes WHERE user_id = ?', zed.id), 10);
  app.store.db.prepare('DELETE FROM users WHERE id = ?').run(zed.id);
  assert.equal(count('SELECT COUNT(*) AS n FROM mfa WHERE user_id = ?', zed.id), 0, 'deleting the user removes the secret');
  assert.equal(count('SELECT COUNT(*) AS n FROM mfa_backup_codes WHERE user_id = ?', zed.id), 0, 'and the backup codes');

  console.log('w4-mfa check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
