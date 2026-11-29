import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { base32Encode, base32Decode, hotp, matchStep } from '../../../server/features/mfa.js';
import { totp, groupSecret, backupCodesText } from '../../../client/features/mfa.js';

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"

test('client totp matches the RFC 6238 SHA1 vectors (last six digits)', () => {
  for (const [t, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
    assert.equal(totp(SECRET, t * 1000), code, 'T=' + t);
  }
});

test('server hotp, base32 and the client agree', () => {
  assert.equal(base32Encode(Buffer.from('12345678901234567890')), SECRET);
  assert.deepEqual(base32Decode(SECRET), Buffer.from('12345678901234567890'));
  const key = base32Decode(SECRET);
  for (const t of [59000, 1700000000000, 1234567890000]) assert.equal(hotp(key, Math.floor(t / 30000)), totp(SECRET, t));
});

test('matchStep: window, replay and malformed codes', () => {
  const now = 1700000000000; const step = Math.floor(now / 30000); const key = base32Decode(SECRET);
  assert.equal(matchStep(SECRET, hotp(key, step), 0, now), step);
  assert.equal(matchStep(SECRET, hotp(key, step - 1), 0, now), step - 1);
  assert.equal(matchStep(SECRET, hotp(key, step + 1), 0, now), step + 1);
  assert.equal(matchStep(SECRET, hotp(key, step + 2), 0, now), null, 'too far');
  assert.equal(matchStep(SECRET, hotp(key, step), step, now), null, 'replay of last_step');
  assert.equal(matchStep(SECRET, hotp(key, step - 1), step, now), null, 'older than last_step');
  for (const bad of [undefined, 123456, '12345', '1234567', 'abcdef']) assert.equal(matchStep(SECRET, bad, 0, now), null);
});

test('display helpers', () => {
  assert.equal(groupSecret('ABCDEFGHIJ'), 'ABCD EFGH IJ');
  assert.match(backupCodesText(['aaaa-bbbb']), /aaaa-bbbb/);
});

test('flow: enable, login, replay, backup code, shared limiter, cascade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-mfa-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['mfa'] });
  const server = app.server;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, token) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    if (30000 - (Date.now() % 30000) < 4000) await new Promise((r) => setTimeout(r, 4200));
    const reg = await call('POST', '/api/auth/register', { username: 'mia', password: 'password-mia' });
    const t = reg.body.token; const id = reg.body.user.id;
    const s = await call('POST', '/api/users/@me/mfa/totp', { password: 'password-mia' }, t);
    assert.equal(s.status, 200);
    const now = Date.now();
    const en = await call('POST', '/api/users/@me/mfa/totp/enable', { code: totp(s.body.secret, now) }, t);
    assert.equal(en.status, 200);
    const backup = en.body.backup_codes;
    const login = (code) => call('POST', '/api/auth/login', { username: 'mia', password: 'password-mia', code });
    assert.equal((await login()).body.error, 'mfa_required');
    assert.equal((await login(totp(s.body.secret, now))).body.error, 'invalid_code', 'replay of the enabling step');
    assert.equal((await login(totp(s.body.secret, now + 30000))).status, 200);
    assert.equal((await login(totp(s.body.secret, now + 30000))).status, 401, 'replay');
    const raw = JSON.stringify(app.store.db.prepare('SELECT * FROM mfa_backup_codes').all());
    assert.ok(!raw.includes(backup[0]) && !raw.includes(backup[0].replace('-', '')), 'hashed');
    assert.equal((await login(backup[0])).status, 200);
    assert.equal((await login(backup[0])).status, 401, 'single use');
    // three wrong codes so far (replay, replay, reused backup); two more make five; the sixth attempt is limited even with a correct backup code
    for (let i = 0; i < 2; i++) assert.equal((await login('000000')).status, 401);
    assert.equal((await call('DELETE', '/api/users/@me/mfa/totp', { code: backup[1] }, t)).status, 429, 'shared with the routes');
    assert.equal((await login(backup[1])).status, 429);
    app.store.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM mfa_backup_codes').get().n, 0);
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
