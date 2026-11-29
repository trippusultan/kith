// Acceptance check for FEATURES.md 3.10 (profiles).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('profiles');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['profiles'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const hub = await w.guild(alice, 'Hub', bob); await w.guild(carol, 'Solo');
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol);
  // FEATURES 3.14 superseded the 3.10 shape: every profile carries the v2 fields too (defaults below).
  const V2 = { pronouns: null, avatar_url: null, banner_url: null, status: null, links: [] };
  const blank = (u) => ({ user: u.user, display_name: null, bio: null, accent_color: null, ...V2 });
  const patch = (user, body) => call('PATCH', '/api/users/@me/profile', { token: user.token, body });
  const profile = (user, id) => call('GET', `/api/users/${id}/profile`, { token: user.token });

  // ---- reading ----
  let r = await profile(alice, alice.id);
  assert.equal(r.status, 200); assert.deepEqual(r.body, blank(alice), 'unset profile: nulls');
  assert.deepEqual((await profile(alice, bob.id)).body, blank(bob), 'users sharing a guild can read each other');
  assert.equal((await profile(alice, carol.id)).status, 404, 'strangers get 404');
  assert.equal((await profile(alice, '999999999999')).status, 404);
  assert.equal((await call('GET', `/api/users/${alice.id}/profile`)).status, 401);
  assert.ok(Array.isArray(A.ready.d.profiles) && sameIds(A.ready.d.profiles.map((p) => p.user.id), [alice.id, bob.id]), 'READY.profiles: yourself and everyone you share a guild with');
  assert.deepEqual(C.ready.d.profiles.map((p) => p.user.id), [carol.id], 'a loner only sees themself');

  // ---- updating ----
  assert.equal((await call('PATCH', '/api/users/@me/profile', { body: { display_name: 'x', bio: null, accent_color: null } })).status, 401);
  w.bus.clear();
  r = await patch(alice, { display_name: '  Ally  ', bio: 'Hello there', accent_color: '#aabbcc' });
  assert.equal(r.status, 200);
  const mine = { user: alice.user, display_name: 'Ally', bio: 'Hello there', accent_color: '#aabbcc', ...V2 };
  assert.deepEqual(r.body, mine, 'display_name is trimmed');
  const evs = w.seen((p) => p.t === 'USER_UPDATE');
  assert.ok(evs.length >= 1 && evs.every((p) => !p.guild_id && sameIds(p.user_ids, [alice.id, bob.id])), 'USER_UPDATE goes to the caller and everyone sharing a guild, not strangers');
  assert.deepEqual(evs[0].d, mine, 'USER_UPDATE carries the profile');
  assert.deepEqual((await A.next((f) => f.t === 'USER_UPDATE')).d, mine);
  assert.deepEqual((await B.next((f) => f.t === 'USER_UPDATE')).d, mine);
  await C.none((f) => f.t === 'USER_UPDATE');
  assert.deepEqual((await profile(bob, alice.id)).body, mine, 'others read the new profile');
  const B2 = await w.stream(bob);
  assert.deepEqual(B2.ready.d.profiles.find((p) => p.user.id === alice.id), mine, 'READY.profiles carries current values');

  // clearing, empty bio, limits
  r = await patch(alice, { display_name: null, bio: null, accent_color: null });
  assert.equal(r.status, 200); assert.deepEqual(r.body, blank(alice), 'null clears');
  r = await patch(alice, { display_name: 'Al', bio: '', accent_color: null });
  assert.equal(r.status, 200); assert.ok(r.body.bio === '' || r.body.bio === null, 'an empty bio is allowed');
  r = await patch(alice, { display_name: '  ' + 'd'.repeat(32) + '  ', bio: 'b'.repeat(190), accent_color: '#0a1b2c' });
  assert.equal(r.status, 200); assert.equal(r.body.display_name, 'd'.repeat(32), '32 characters after trimming'); assert.equal(r.body.bio.length, 190);
  const okBody = { display_name: 'Fine', bio: 'fine', accent_color: '#112233' };
  for (const [label, bad] of [['empty name', { display_name: '' }], ['blank name', { display_name: '   ' }], ['long name', { display_name: 'd'.repeat(33) }], ['long bio', { bio: 'b'.repeat(191) }], ['colour word', { accent_color: 'red' }], ['short hex', { accent_color: '#abc' }], ['bad hex', { accent_color: '#gg0000' }]]) {
    r = await patch(alice, { ...okBody, ...bad });
    assert.equal(r.status, 400, label); assert.equal(typeof r.body.error, 'string', label + ' has an error code');
  }
  assert.equal((await profile(alice, alice.id)).body.display_name, 'd'.repeat(32), 'rejected updates change nothing');

  // ---- sharing changes who can see and hear ----
  assert.equal((await patch(carol, { display_name: 'Carol C', bio: null, accent_color: null })).status, 200);
  await w.join(hub.id, alice, carol);
  assert.equal((await profile(carol, alice.id)).status, 200, 'sharing a guild unlocks the profile');
  assert.equal((await profile(alice, carol.id)).body.display_name, 'Carol C');
  w.bus.clear();
  await patch(bob, { display_name: 'Bobby', bio: 'hi', accent_color: null });
  const ev2 = w.seen((p) => p.t === 'USER_UPDATE');
  assert.ok(ev2.length >= 1 && ev2.every((p) => sameIds(p.user_ids, [alice.id, bob.id, carol.id])), 'now carol hears about bob too');
  assert.equal((await A.next((f) => f.t === 'USER_UPDATE' && f.d.user.id === bob.id)).d.display_name, 'Bobby');

  // ---- cascade ----
  const rowsFor = (id) => app.store.db.prepare('SELECT COUNT(*) AS n FROM profiles WHERE user_id = ?').get(id).n;
  assert.equal(rowsFor(carol.id), 1);
  // Core has no user deletion (FEATURES 1.1 cascades only guild-owned rows and sessions), so clear the core rows that
  // reference carol first; the point is that the profiles row cascades with the users row.
  for (const sql of ['DELETE FROM guilds WHERE owner_id = ?', 'DELETE FROM members WHERE user_id = ?', 'DELETE FROM invites WHERE creator_id = ?', 'DELETE FROM messages WHERE author_id = ?']) app.store.db.prepare(sql).run(carol.id);
  app.store.db.prepare('DELETE FROM users WHERE id = ?').run(carol.id);
  assert.equal(rowsFor(carol.id), 0, 'profiles cascade with the user');
  assert.equal(rowsFor(bob.id), 1);

  console.log('profiles check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
