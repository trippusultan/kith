// Acceptance check for FEATURES.md 3.15.4 (group DMs, extends 3.1).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('w3-groupdms'); const dir2 = tmpDir('w3-groupdms-plain');
let app; let w; let app2; let w2;
try {
  // ======== part 1: dms + relationships ========
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['dms', 'relationships'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const eve = await w.reg('eve'); const frank = await w.reg('frank');
  const extras = []; for (let i = 1; i <= 11; i++) extras.push(await w.reg('mate' + i));
  const g = await w.guild(alice, 'Crowd', bob, carol, dave, ...extras);
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave);
  const mk = (u, body) => call('POST', '/api/dms', { token: u.token, body });
  const ids = (xs) => xs.map((x) => x.id);

  // make eve a friend of alice with no shared guild
  assert.ok((await call('POST', '/api/users/@me/relationships', { token: alice.token, body: { username: 'eve' } })).status < 300);
  assert.ok((await call('PUT', `/api/users/@me/relationships/${alice.id}`, { token: eve.token, body: { type: 'friend' } })).status < 300);

  // ---- creating a group ----
  w.bus.clear();
  let r = await mk(alice, { user_ids: [bob.id, carol.id] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const grp = r.body;
  assert.equal(grp.type, 'dm'); assert.equal(grp.guild_id, null); assert.equal(grp.name, '', 'default name is empty');
  assert.equal(grp.owner_id, alice.id, 'the creator owns it');
  assert.ok(sameIds(ids(grp.recipients), [alice.id, bob.id, carol.id]), 'recipients include the caller');
  const cc = w.seen((p) => p.t === 'CHANNEL_CREATE' && p.d.id === grp.id)[0];
  assert.ok(cc && sameIds(cc.user_ids, [alice.id, bob.id, carol.id]), 'CHANNEL_CREATE goes to every recipient');
  await B.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === grp.id); await C.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === grp.id);
  await D.none((f) => f.t === 'CHANNEL_CREATE' && f.d.id === grp.id, 300);
  r = await mk(alice, { user_ids: [bob.id, carol.id], name: 'Crew' });
  assert.equal(r.status, 201); assert.equal(r.body.name, 'Crew'); assert.notEqual(r.body.id, grp.id, 'groups are never merged');
  assert.equal((await mk(alice, { user_ids: [bob.id, carol.id], name: 'n'.repeat(101) })).status, 400, 'name over 100');
  r = await mk(alice, { user_ids: [bob.id, eve.id] });
  assert.equal(r.status, 201, 'a friend without a shared guild is allowed'); assert.ok(sameIds(ids(r.body.recipients), [alice.id, bob.id, eve.id]));
  r = await mk(alice, { user_ids: [bob.id, frank.id] });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'a stranger is refused');
  assert.equal((await mk(alice, { user_ids: extras.slice(0, 10).map((x) => x.id) })).status, 400, 'more than 9 others');
  const nine = await mk(alice, { user_ids: extras.slice(0, 9).map((x) => x.id) });
  assert.equal(nine.status, 201, '9 others is the limit'); assert.equal(nine.body.recipients.length, 10);

  // ---- 1:1 behaviour is unchanged ----
  r = await mk(bob, { user_id: dave.id });
  assert.equal(r.status, 201); assert.equal(r.body.recipients.length, 2);
  const again = await mk(dave, { user_id: bob.id });
  assert.equal(again.status, 200); assert.equal(again.body.id, r.body.id, 'the existing 1:1 DM is returned');
  const one = r.body;

  // ---- listing, access, messages ----
  const lst = (await call('GET', '/api/dms', { token: carol.token })).body;
  assert.ok(lst.some((c) => c.id === grp.id && c.recipients.length === 3), 'GET /api/dms lists group DMs');
  assert.equal((await call('GET', `/api/channels/${grp.id}/messages`, { token: dave.token })).status, 404, 'non-participants get 404');
  w.bus.clear();
  const gm = await w.msg(bob, grp.id, 'hello group');
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === gm.id)[0];
  assert.ok(mc && sameIds(mc.user_ids, [alice.id, bob.id, carol.id]), 'messages reach all participants');
  await C.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === gm.id);
  await D.none((f) => f.t === 'MESSAGE_CREATE' && f.d.id === gm.id, 300);

  // ---- rename ----
  w.bus.clear();
  r = await call('PATCH', `/api/dms/${grp.id}`, { token: bob.token, body: { name: 'Renamed' } });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'Renamed', 'any participant may rename');
  const cu = w.seen((p) => p.t === 'CHANNEL_UPDATE' && p.d.id === grp.id)[0];
  assert.ok(cu && cu.d.name === 'Renamed' && sameIds(cu.user_ids, [alice.id, bob.id, carol.id]), 'CHANNEL_UPDATE to participants');
  await A.next((f) => f.t === 'CHANNEL_UPDATE' && f.d.id === grp.id && f.d.name === 'Renamed');
  assert.equal((await call('PATCH', `/api/dms/${grp.id}`, { token: dave.token, body: { name: 'Hijack' } })).status, 404, 'outsiders cannot rename');
  assert.equal((await call('PATCH', `/api/dms/${grp.id}`, { token: bob.token, body: { name: 'x'.repeat(101) } })).status, 400);

  // ---- adding recipients (owner only) ----
  const add = (u, cid, target) => call('PUT', `/api/dms/${cid}/recipients/${target.id}`, { token: u.token });
  assert.equal((await add(bob, grp.id, dave)).status, 403, 'only the owner adds');
  w.bus.clear();
  assert.equal((await add(alice, grp.id, dave)).status, 204);
  const ra = w.seen((p) => p.t === 'CHANNEL_RECIPIENT_ADD')[0];
  assert.ok(ra && ra.d.channel_id === grp.id && ra.d.user.id === dave.id, 'CHANNEL_RECIPIENT_ADD { channel_id, user }');
  assert.ok(sameIds(ra.user_ids, [alice.id, bob.id, carol.id, dave.id]), 'sent to the participants including the newcomer');
  await D.next((f) => f.t === 'CHANNEL_RECIPIENT_ADD' && f.d.channel_id === grp.id); await B.next((f) => f.t === 'CHANNEL_RECIPIENT_ADD' && f.d.channel_id === grp.id);
  assert.equal((await call('GET', `/api/channels/${grp.id}/messages`, { token: dave.token })).status, 200, 'the newcomer has access');
  assert.equal((await call('GET', '/api/dms', { token: alice.token })).body.find((c) => c.id === grp.id).recipients.length, 4);

  // ---- the 10 participant limit ----
  const full = nine.body;
  r = await add(alice, full.id, extras[10]);
  assert.equal(r.status, 400); assert.equal(r.body.error, 'too_many_recipients');

  // ---- removing and leaving ----
  assert.equal((await call('DELETE', `/api/dms/${grp.id}/recipients/${carol.id}`, { token: bob.token })).status, 403, 'a non-owner cannot remove others');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/dms/${grp.id}/recipients/${dave.id}`, { token: alice.token })).status, 204, 'the owner removes anyone');
  const rr = w.seen((p) => p.t === 'CHANNEL_RECIPIENT_REMOVE')[0];
  assert.ok(rr && rr.d.channel_id === grp.id && rr.d.user.id === dave.id && sameIds(rr.user_ids, [alice.id, bob.id, carol.id, dave.id]), 'CHANNEL_RECIPIENT_REMOVE to everyone before and after');
  const cd = w.seen((p) => p.t === 'CHANNEL_DELETE' && p.d.id === grp.id)[0];
  assert.ok(cd && cd.user_ids.length === 1 && cd.user_ids[0] === dave.id, 'CHANNEL_DELETE only to the removed user');
  await D.next((f) => f.t === 'CHANNEL_DELETE' && f.d.id === grp.id);
  assert.equal((await call('GET', `/api/channels/${grp.id}/messages`, { token: dave.token })).status, 404, 'removed users lose access');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/dms/${grp.id}/recipients/${carol.id}`, { token: carol.token })).status, 204, 'anyone can leave');
  assert.ok(w.seen((p) => p.t === 'CHANNEL_RECIPIENT_REMOVE' && p.d.user.id === carol.id).length >= 1);
  await C.next((f) => f.t === 'CHANNEL_DELETE' && f.d.id === grp.id);
  assert.ok(!(await call('GET', '/api/dms', { token: carol.token })).body.some((c) => c.id === grp.id), 'the leaver no longer lists it');
  assert.equal((await call('GET', '/api/dms', { token: alice.token })).body.find((c) => c.id === grp.id).recipients.length, 2);

  // ---- blocking, 1:1 only ----
  assert.equal((await call('PUT', `/api/users/@me/relationships/${dave.id}`, { token: bob.token, body: { type: 'blocked' } })).status < 300, true);
  r = await mk(dave, { user_id: bob.id }); assert.equal(r.status, 403); assert.equal(r.body.error, 'blocked', 'blocked by them');
  r = await mk(bob, { user_id: dave.id }); assert.equal(r.status, 403); assert.equal(r.body.error, 'blocked', 'you blocked them');
  r = await w.send(dave, one.id, 'are you there'); assert.equal(r.status, 403); assert.equal(r.body.error, 'blocked', 'messaging an existing 1:1 DM is refused');
  r = await w.send(bob, one.id, 'no'); assert.equal(r.status, 403); assert.equal(r.body.error, 'blocked', 'for the blocker too');
  const mixed = await mk(alice, { user_ids: [bob.id, dave.id] });
  assert.equal(mixed.status, 201, 'a block does not prevent shared group DMs');
  assert.equal((await w.send(dave, mixed.body.id, 'in the group')).status, 201, 'group messaging ignores blocks');
  assert.equal((await call('DELETE', `/api/users/@me/relationships/${dave.id}`, { token: bob.token })).status, 204);
  assert.equal((await w.send(dave, one.id, 'back again')).status, 201, 'unblocking restores messaging');

  // ======== part 2: dms alone ========
  app2 = createApp({ dbFile: ':memory:', dataDir: dir2, features: ['dms'] });
  w2 = await world(app2);
  const p1 = await w2.reg('pat'); const p2 = await w2.reg('quinn'); const p3 = await w2.reg('rae'); const p4 = await w2.reg('sam');
  await w2.guild(p1, 'Plain', p2, p3);
  const r2 = await w2.call('POST', '/api/dms', { token: p1.token, body: { user_ids: [p2.id, p3.id], name: 'Trio' } });
  assert.equal(r2.status, 201); assert.equal(r2.body.name, 'Trio'); assert.equal(r2.body.owner_id, p1.id);
  assert.equal((await w2.call('POST', '/api/dms', { token: p1.token, body: { user_ids: [p2.id, p4.id] } })).status, 403, 'without relationships only shared guilds count');
  assert.equal((await w2.msg(p2, r2.body.id, 'works without relationships')).author.id, p2.id);

  console.log('w3-groupdms check passed');
} finally {
  if (w) await w.closeStreams();
  if (w2) await w2.closeStreams();
  if (app) app.close();
  if (app2) app2.close();
  rmDir(dir); rmDir(dir2);
}
