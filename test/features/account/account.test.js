import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { hashPassword, verifyPassword } from '../../../server/features/account.js';
import { checkForm, describeAgent, ago } from '../../../client/features/account.js';

test('checkForm builds a PATCH body or an error', () => {
  const me = { username: 'alice' };
  const ok = (v) => checkForm({ username: 'alice', current_password: 'pw', password: '', confirm: '', ...v }, me);
  assert.match(ok({}).error, /Nothing/);
  assert.deepEqual(ok({ username: ' bob ' }).body, { username: 'bob', current_password: 'pw' });
  assert.match(ok({ username: 'b' }).error, /Usernames/);
  assert.match(ok({ password: 'short', confirm: 'short' }).error, /8 to 128/);
  assert.match(ok({ password: 'long-enough', confirm: 'long-enough2' }).error, /match/);
  assert.match(ok({ username: 'bob', current_password: '' }).error, /current password/);
  assert.deepEqual(ok({ password: 'long-enough', confirm: 'long-enough' }).body, { password: 'long-enough', current_password: 'pw' });
});

test('describeAgent and ago', () => {
  assert.equal(describeAgent('Mozilla/5.0 (Windows NT 10.0; Win64) Gecko/20100101 Firefox/130.0'), 'Firefox on Windows');
  assert.equal(describeAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Edg/120'), 'Edge on Windows');
  assert.equal(describeAgent(null), 'Unknown device');
  assert.equal(describeAgent('Oracle/1.0'), 'Oracle/1.0');
  const now = Date.parse('2026-01-10T00:00:00Z');
  assert.equal(ago('2026-01-09T23:59:50Z', now), 'just now');
  assert.equal(ago('2026-01-09T23:58:00Z', now), '2 minutes ago');
  assert.equal(ago('2026-01-09T23:00:00Z', now), '1 hour ago');
  assert.equal(ago('2026-01-07T00:00:00Z', now), '3 days ago');
  assert.equal(ago('nope', now), 'unknown');
});

test('password hashes stay compatible with core auth', async () => {
  const stored = await hashPassword('correct horse');
  assert.match(stored, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
  assert.equal(await verifyPassword('correct horse', stored), true);
  assert.equal(await verifyPassword('wrong', stored), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('account over http: last_seen throttle, login with the new hash, cascade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-acct-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['account'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, { token, body, ua } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...(ua ? { 'user-agent': ua } : {}) }, body: body && JSON.stringify(body) });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const reg = await call('POST', '/api/auth/register', { body: { username: 'ann', password: 'password-ann' }, ua: 'Reg/1' });
    const T = reg.body.token;
    const meta = () => app.store.db.prepare('SELECT * FROM session_meta').all();
    assert.equal(meta().length, 1, 'register fills a meta row');
    assert.equal(meta()[0].user_agent, 'Reg/1');
    app.store.db.prepare("UPDATE session_meta SET last_seen = '2000-01-01T00:00:00.000Z'").run();
    await call('GET', '/api/users/@me', { token: T });
    const first = meta()[0].last_seen;
    assert.ok(first > '2001', 'first use touches last_seen');
    await call('GET', '/api/users/@me', { token: T });
    assert.equal(meta()[0].last_seen, first, 'at most once a minute');
    // password change keeps the core hash format, so login works
    assert.equal((await call('PATCH', '/api/users/@me', { token: T, body: { password: 'another-pass-1', current_password: 'password-ann' } })).status, 200);
    assert.equal((await call('POST', '/api/auth/login', { body: { username: 'ann', password: 'another-pass-1' } })).status, 200);
    assert.equal((await call('POST', '/api/auth/login', { body: { username: 'ann', password: 'password-ann' } })).status, 401);
    assert.equal((await call('PATCH', '/api/users/@me', { token: T, body: {} })).status, 400);
    assert.equal((await call('PATCH', '/api/users/@me', { token: T, body: { username: 'ann2' } })).body.error, 'invalid_credentials', 'missing current password');
    // revoking removes the meta row with it
    const ids = (await call('GET', '/api/users/@me/sessions', { token: T })).body;
    const other = ids.find((s) => !s.current);
    assert.equal((await call('DELETE', `/api/users/@me/sessions/${other.id}`, { token: T })).status, 204);
    assert.equal(meta().length, 1);
    assert.equal((await call('DELETE', '/api/users/@me/sessions/zzz', { token: T })).status, 404);
  } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
