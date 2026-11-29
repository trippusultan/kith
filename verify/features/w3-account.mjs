// Acceptance check for FEATURES.md 3.15.9 (account).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('w3-account'); const dir2 = tmpDir('w3-account-profiles');
let app; let w; let app2; let w2;
const aborts = [];
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['account'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  await w.guild(alice, 'Home', bob);
  const B = await w.stream(bob); const C = await w.stream(carol);
  const T1 = alice.token;
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const login = async (username, password, ua) => {
    const res = await fetch(w.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', ...(ua ? { 'user-agent': ua } : {}) }, body: JSON.stringify({ username, password }) });
    return { status: res.status, body: await res.json() };
  };
  const me = (token) => call('GET', '/api/users/@me', { token });
  const sessions = async (token) => (await call('GET', '/api/users/@me/sessions', { token })).body;
  const patch = (token, body) => call('PATCH', '/api/users/@me', { token, body });
  // resolves true when the server ends the stream
  const watchStream = async (token) => {
    const ctrl = new AbortController(); aborts.push(ctrl);
    const res = await fetch(`${w.base}/gateway?token=${encodeURIComponent(token)}`, { signal: ctrl.signal });
    assert.equal(res.status, 200);
    const ended = (async () => { const rd = res.body.getReader(); try { for (;;) { const { done } = await rd.read(); if (done) return true; } } catch { return true; } })();
    return () => Promise.race([ended, sleep(3000).then(() => false)]);
  };

  // ---- sessions: shape ----
  const l2 = await login('alice', 'password-alice', 'ParleyOracle/1.0'); const T2 = l2.body.token;
  const l3 = await login('alice', 'password-alice'); const T3 = l3.body.token;
  let list = await sessions(T1);
  assert.equal((await call('GET', '/api/users/@me/sessions')).status, 401, 'needs auth');
  assert.equal(list.length, 3, 'register plus two logins');
  assert.ok(list.every((s) => /^[0-9a-f]{16}$/.test(s.id)), 'id = first 16 hex of the token hash');
  assert.deepEqual(Object.keys(list[0]).sort(), ['created_at', 'current', 'id', 'last_seen', 'user_agent']);
  assert.equal(list.filter((s) => s.current).length, 1, 'exactly one current session');
  assert.ok(list.some((s) => s.user_agent === 'ParleyOracle/1.0'), 'user agent is recorded at login');
  assert.ok(list.every((s) => s.created_at != null && s.last_seen != null));
  const raw = JSON.stringify(list);
  assert.ok(!raw.includes(T1) && !raw.includes(T2) && !raw.includes(T3), 'tokens never leak');
  const list2 = await sessions(T2);
  assert.notEqual(list2.find((s) => s.current).id, list.find((s) => s.current).id, 'current follows the caller');
  assert.equal((await sessions(bob.token)).length, 1, 'sessions are per user');

  // ---- account changes: validation ----
  let r = await patch(T1, { username: 'alicia', current_password: 'wrong-password' });
  assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials');
  assert.equal((await patch(T1, { password: 'brand-new-pass', current_password: 'wrong-password' })).body.error, 'invalid_credentials', 'for passwords too');
  assert.equal((await me(T1)).body.username, 'alice', 'nothing changed');
  assert.equal((await patch(T1, { username: 'a', current_password: 'password-alice' })).body.error, 'invalid_username');
  assert.equal((await patch(T1, { username: 'bad name!', current_password: 'password-alice' })).status, 400);
  r = await patch(T1, { username: 'BOB', current_password: 'password-alice' });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'username_taken', 'case-insensitive');
  assert.equal((await patch(T1, { password: 'short', current_password: 'password-alice' })).body.error, 'invalid_password');
  assert.equal((await patch(T1, { password: 'p'.repeat(129), current_password: 'password-alice' })).body.error, 'invalid_password');
  assert.equal((await patch(undefined, { username: 'zed', current_password: 'x' })).status, 401, 'needs auth');

  // ---- username change ----
  w.bus.clear();
  r = await patch(T1, { username: 'alicia', current_password: 'password-alice' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((r.body.user || r.body).username, 'alicia');
  assert.equal((await me(T1)).body.username, 'alicia');
  const uu = w.seen((p) => p.t === 'USER_UPDATE')[0];
  assert.ok(uu && uu.user_ids.includes(bob.id) && !uu.user_ids.includes(carol.id), 'sent to people sharing a guild, not to strangers');
  assert.equal(uu.d.user.username, 'alicia'); assert.equal(uu.d.user.id, alice.id);
  assert.equal((await B.next((f) => f.t === 'USER_UPDATE' && f.d.user.id === alice.id)).d.user.username, 'alicia');
  await C.none((f) => f.t === 'USER_UPDATE', 300);
  assert.equal((await login('alicia', 'password-alice')).status, 200, 'login with the new name');
  assert.equal((await login('alice', 'password-alice')).status, 401, 'the old name is free');
  assert.equal((await call('POST', '/api/auth/register', { body: { username: 'alice', password: 'password-else' } })).status, 201, 'and can be taken by someone else');

  // ---- password change revokes the other sessions ----
  const endsT3 = await watchStream(T3);
  r = await patch(T1, { password: 'brand-new-pass', current_password: 'password-alice' });
  assert.ok(r.status >= 200 && r.status < 300, 'password change: ' + r.status + JSON.stringify(r.body));
  assert.equal((await me(T1)).status, 200, 'the current session survives');
  assert.equal((await me(T2)).status, 401, 'others are revoked'); assert.equal((await me(T3)).status, 401);
  assert.equal(await endsT3(), true, 'their streams end');
  assert.equal((await login('alicia', 'password-alice')).status, 401, 'old password no longer works');
  const l4 = await login('alicia', 'brand-new-pass'); assert.equal(l4.status, 200);
  assert.equal((await me(bob.token)).status, 200, 'other users are untouched');
  assert.equal((await call('GET', `/gateway?token=${T2}`)).status, 401, 'new streams with a revoked token fail');

  // ---- revoking one session ----
  const T4 = l4.body.token;
  const l5 = await login('alicia', 'brand-new-pass', 'ParleyOracle/Other'); const T5 = l5.body.token;
  const endsT5 = await watchStream(T5);
  const t5id = (await sessions(T5)).find((s) => s.current).id;
  assert.equal((await call('DELETE', `/api/users/@me/sessions/${'0'.repeat(16)}`, { token: T1 })).status, 404, 'unknown id');
  assert.equal((await call('DELETE', `/api/users/@me/sessions/${t5id}`, { token: bob.token })).status, 404, 'other peoples sessions are invisible');
  assert.equal((await me(T5)).status, 200);
  assert.equal((await call('DELETE', `/api/users/@me/sessions/${t5id}`, { token: T1 })).status, 204);
  assert.equal((await me(T5)).status, 401, 'revoked'); assert.equal(await endsT5(), true, 'and its stream ends');
  assert.ok(!(await sessions(T1)).some((s) => s.id === t5id), 'gone from the list');

  // ---- logout removes the session too ----
  const before = (await sessions(T1)).length;
  assert.equal((await call('POST', '/api/auth/logout', { token: T4 })).status, 204);
  assert.equal((await sessions(T1)).length, before - 1);

  // ---- revoking all the others ----
  const T6 = (await login('alicia', 'brand-new-pass')).body.token; const T7 = (await login('alicia', 'brand-new-pass')).body.token;
  assert.equal((await call('DELETE', '/api/users/@me/sessions', { token: T1 })).status, 204);
  assert.equal((await me(T6)).status, 401); assert.equal((await me(T7)).status, 401); assert.equal((await me(T1)).status, 200);
  list = await sessions(T1);
  assert.equal(list.length, 1); assert.equal(list[0].current, true, 'only the current session is left');
  assert.equal((await me(bob.token)).status, 200, 'bob is untouched');

  // ---- bookkeeping ----
  const total = list.length + (await sessions(bob.token)).length + (await sessions(carol.token)).length;
  assert.ok(count('SELECT COUNT(*) AS n FROM session_meta') >= total, 'every live session has a meta row');

  // ======== USER_UPDATE shape with profiles loaded ========
  app2 = createApp({ dbFile: ':memory:', dataDir: dir2, features: ['account', 'profiles'] });
  w2 = await world(app2);
  const p1 = await w2.reg('pat'); const p2 = await w2.reg('quinn');
  await w2.guild(p1, 'Profiled', p2);
  const Q = await w2.stream(p2);
  const r2 = await w2.call('PATCH', '/api/users/@me', { token: p1.token, body: { username: 'patricia', current_password: 'password-pat' } });
  assert.equal(r2.status, 200);
  const upd = await Q.next((f) => f.t === 'USER_UPDATE' && f.d.user.id === p1.id);
  assert.equal(upd.d.user.username, 'patricia');
  assert.ok('display_name' in upd.d && 'bio' in upd.d && 'accent_color' in upd.d, 'USER_UPDATE has the profile shape when profiles is loaded');

  console.log('w3-account check passed');
} finally {
  for (const c of aborts) c.abort();
  if (w) await w.closeStreams();
  if (w2) await w2.closeStreams();
  if (app) app.close();
  if (app2) app2.close();
  rmDir(dir); rmDir(dir2);
}
