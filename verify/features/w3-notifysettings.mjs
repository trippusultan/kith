// Acceptance check for FEATURES.md 3.15.2 (notifysettings).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world } from './_kit.mjs';

const dir = tmpDir('w3-notifysettings');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['notifysettings', 'dms'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Quiet', bob);
  const ch = g.general.id;
  const priv = await w.guild(carol, 'Elsewhere');
  const put = (u, id, body) => call('PUT', `/api/users/@me/notify/${id}`, { token: u.token, body });
  const del = (u, id) => call('DELETE', `/api/users/@me/notify/${id}`, { token: u.token });
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const mine = (stream, id) => (stream.ready.d.notify_settings || []).find((x) => String(x.target_id) === String(id));

  const A = await w.stream(alice); const B = await w.stream(bob);
  assert.deepEqual(A.ready.d.notify_settings, [], 'READY carries an empty notify_settings list by default');

  // ---- set a channel setting ----
  assert.equal((await call('PUT', `/api/users/@me/notify/${ch}`, { body: { kind: 'channel', muted: true, level: 'all' } })).status, 401, 'needs auth');
  w.bus.clear();
  let r = await put(alice, ch, { kind: 'channel', muted: true, level: 'mentions' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.kind, 'channel'); assert.equal(r.body.level, 'mentions'); assert.ok(r.body.muted, 'muted is truthy');
  const ev = w.seen((p) => p.t === 'NOTIFY_SETTINGS_UPDATE')[0];
  assert.ok(ev, 'NOTIFY_SETTINGS_UPDATE dispatched');
  assert.deepEqual(ev.user_ids, [alice.id], 'only to the caller'); assert.equal(ev.guild_id, undefined);
  assert.ok(JSON.stringify(ev.d).includes(ch), 'the payload names the target');
  const got = await A.next((f) => f.t === 'NOTIFY_SETTINGS_UPDATE' && JSON.stringify(f.d).includes(ch));
  assert.ok(got);
  await B.none((f) => f.t === 'NOTIFY_SETTINGS_UPDATE', 300);

  // ---- set a guild setting, then update in place ----
  r = await put(alice, g.id, { kind: 'guild', muted: false, level: 'none' });
  assert.equal(r.status, 200); assert.equal(r.body.kind, 'guild'); assert.equal(r.body.level, 'none'); assert.ok(!r.body.muted);
  r = await put(alice, g.id, { kind: 'guild', muted: true, level: 'all' });
  assert.equal(r.status, 200); assert.equal(r.body.level, 'all');
  assert.equal(count('SELECT COUNT(*) AS n FROM notify_settings WHERE user_id = ? AND target_id = ?', alice.id, g.id), 1, 'one row per user and target');

  // ---- READY and isolation ----
  const A2 = await w.stream(alice);
  assert.equal(A2.ready.d.notify_settings.length, 2);
  assert.equal(mine(A2, ch).level, 'mentions'); assert.equal(mine(A2, g.id).kind, 'guild'); assert.equal(mine(A2, g.id).level, 'all');
  const B2 = await w.stream(bob);
  assert.deepEqual(B2.ready.d.notify_settings, [], 'settings are private to their owner');

  // ---- validation ----
  const bad = async (u, id, body) => { const x = await put(u, id, body); assert.equal(x.status, 400, JSON.stringify(body)); assert.equal(x.body.error, 'invalid_settings', JSON.stringify(body)); };
  await bad(alice, ch, { kind: 'channel', muted: true, level: 'loud' });
  await bad(alice, ch, { kind: 'planet', muted: true, level: 'all' });
  await bad(alice, ch, { kind: 'channel', muted: 'yes', level: 'all' });
  assert.equal(count('SELECT COUNT(*) AS n FROM notify_settings WHERE user_id = ?', alice.id), 2, 'bad bodies change nothing');

  // ---- 404s: unknown targets, other people's guilds and channels ----
  assert.equal((await put(alice, '123456789', { kind: 'channel', muted: true, level: 'all' })).status, 404, 'unknown target');
  assert.equal((await put(alice, priv.id, { kind: 'guild', muted: true, level: 'all' })).status, 404, 'a guild you are not in');
  assert.equal((await put(alice, priv.general.id, { kind: 'channel', muted: true, level: 'all' })).status, 404, 'a channel you cannot access');
  assert.equal((await put(carol, ch, { kind: 'channel', muted: true, level: 'all' })).status, 404, 'not a member');

  // ---- DM channels are targets for participants only ----
  const dm = (await call('POST', '/api/dms', { token: bob.token, body: { user_id: alice.id } })).body;
  assert.equal((await put(alice, dm.id, { kind: 'channel', muted: true, level: 'none' })).status, 200, 'a DM channel you can access');
  assert.equal((await put(carol, dm.id, { kind: 'channel', muted: true, level: 'none' })).status, 404, 'a DM you are not in');

  // ---- reset to defaults ----
  w.bus.clear();
  assert.equal((await del(alice, ch)).status, 204);
  const dv = w.seen((p) => p.t === 'NOTIFY_SETTINGS_UPDATE')[0];
  assert.ok(dv && dv.user_ids.length === 1 && dv.user_ids[0] === alice.id, 'DELETE also dispatches to the caller');
  assert.ok(JSON.stringify(dv.d).includes(ch));
  const A3 = await w.stream(alice);
  assert.ok(!mine(A3, ch), 'back to defaults: no entry'); assert.ok(mine(A3, g.id), 'other entries stay');
  assert.equal(count('SELECT COUNT(*) AS n FROM notify_settings WHERE user_id = ? AND target_id = ?', alice.id, ch), 0);

  console.log('w3-notifysettings check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
