// Acceptance check for FEATURES.md 3.1 (dms).
import { createApp } from '../../server/index.js';
import { assert, isDispatch, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('dms');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['dms'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const hub = await w.guild(alice, 'Hub', bob, dave); // carol shares no guild with alice
  await w.guild(carol, 'Solo');
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave);
  assert.deepEqual(A.ready.d.dms, [], 'READY carries dms (empty at first)');

  // ---- creation ----
  assert.equal((await call('POST', '/api/dms', { body: { user_id: bob.id } })).status, 401);
  w.bus.clear();
  let r = await call('POST', '/api/dms', { token: alice.token, body: { user_id: bob.id } });
  assert.equal(r.status, 201, 'new DM is 201');
  const dm1 = r.body;
  assert.equal(dm1.type, 'dm'); assert.equal(dm1.guild_id, null); assert.equal(dm1.name, '');
  assert.ok(sameIds(dm1.recipients.map((u) => u.id), [alice.id, bob.id]), 'recipients are both participants');
  assert.ok(dm1.recipients.every((u) => typeof u.username === 'string' && u.id), 'recipients are user objects');
  const created = w.seen((p) => p.t === 'CHANNEL_CREATE' && p.d.id === dm1.id);
  assert.equal(created.length, 1, 'one CHANNEL_CREATE for the new DM');
  assert.ok(!created[0].guild_id && sameIds(created[0].user_ids, [alice.id, bob.id]), 'CHANNEL_CREATE targets exactly both participants');
  assert.equal(created[0].d.recipients.length, 2, 'CHANNEL_CREATE carries the payload with recipients');
  await Promise.all([A.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === dm1.id), B.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === dm1.id)]);
  await Promise.all([C.none((f) => f.t === 'CHANNEL_CREATE' && f.d.id === dm1.id), D.none((f) => f.t === 'CHANNEL_CREATE' && f.d.id === dm1.id)]);

  r = await call('POST', '/api/dms', { token: bob.token, body: { username: 'alice' } });
  assert.equal(r.status, 200, 'existing DM is 200'); assert.equal(r.body.id, dm1.id, 'same DM from either side');
  r = await call('POST', '/api/dms', { token: alice.token, body: { user_id: bob.id } });
  assert.equal(r.status, 200); assert.equal(r.body.id, dm1.id);

  // ---- errors ----
  r = await call('POST', '/api/dms', { token: alice.token, body: { user_id: alice.id } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_recipient');
  r = await call('POST', '/api/dms', { token: alice.token, body: { username: 'alice' } });
  assert.equal(r.body.error, 'invalid_recipient', 'self by username too');
  r = await call('POST', '/api/dms', { token: alice.token, body: { user_id: '999999999999' } });
  assert.equal(r.status, 404); assert.equal(r.body.error, 'not_found');
  r = await call('POST', '/api/dms', { token: alice.token, body: { username: 'nobody_here' } });
  assert.equal(r.status, 404); assert.equal(r.body.error, 'not_found');
  r = await call('POST', '/api/dms', { token: alice.token, body: { user_id: carol.id } });
  assert.equal(r.status, 403, 'no shared guild'); assert.equal(r.body.error, 'forbidden');

  // ---- listing and ordering ----
  r = await call('GET', '/api/dms', { token: alice.token });
  assert.equal(r.status, 200); assert.equal(r.body.length, 1);
  assert.equal(r.body[0].id, dm1.id); assert.equal(r.body[0].last_message_id, null, 'empty DM has last_message_id null');
  assert.equal(r.body[0].recipients.length, 2);
  assert.deepEqual((await call('GET', '/api/dms', { token: carol.token })).body, [], 'outsiders see none');

  // ---- messaging inside a DM ----
  w.bus.clear();
  r = await call('POST', `/api/channels/${dm1.id}/messages`, { token: alice.token, body: { content: 'secret hello' } });
  assert.equal(r.status, 201); assert.equal(r.body.guild_id, null, 'DM messages have guild_id null'); assert.equal(r.body.channel_id, dm1.id);
  const m1 = r.body;
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === m1.id)[0];
  assert.ok(mc && !mc.guild_id && sameIds(mc.user_ids, [alice.id, bob.id]), 'MESSAGE_CREATE goes to both participants only');
  assert.equal((await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === m1.id)).d.content, 'secret hello');
  await A.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === m1.id);
  await Promise.all([C.none((f) => f.t === 'MESSAGE_CREATE' && f.d.id === m1.id), D.none((f) => f.t === 'MESSAGE_CREATE' && f.d.id === m1.id)]);
  assert.deepEqual((await call('GET', `/api/channels/${dm1.id}/messages`, { token: bob.token })).body.map((m) => m.id), [m1.id]);
  assert.equal((await call('GET', `/api/channels/${dm1.id}/messages`, { token: dave.token })).status, 404, 'non-participant sharing a guild gets 404');
  assert.equal((await call('GET', `/api/channels/${dm1.id}/messages`, { token: carol.token })).status, 404);
  assert.equal((await w.send(dave, dm1.id, 'intruder')).status, 404);

  // edit: author only; update goes to both
  assert.equal((await call('PATCH', `/api/channels/${dm1.id}/messages/${m1.id}`, { token: bob.token, body: { content: 'forged' } })).status, 403);
  w.bus.clear();
  r = await call('PATCH', `/api/channels/${dm1.id}/messages/${m1.id}`, { token: alice.token, body: { content: 'secret hello again' } });
  assert.equal(r.status, 200); assert.equal(r.body.content, 'secret hello again');
  const mu = w.seen((p) => p.t === 'MESSAGE_UPDATE')[0];
  assert.ok(mu && sameIds(mu.user_ids, [alice.id, bob.id]) && !mu.guild_id, 'MESSAGE_UPDATE targets participants');

  // last_message_id and recency ordering across two DMs
  r = await call('GET', '/api/dms', { token: alice.token });
  assert.equal(String(r.body[0].last_message_id), String(m1.id));
  r = await call('POST', '/api/dms', { token: dave.token, body: { user_id: alice.id } });
  assert.equal(r.status, 201); const dm2 = r.body;
  assert.notEqual(dm2.id, dm1.id);
  const m2 = await w.msg(dave, dm2.id, 'from dave');
  assert.deepEqual((await call('GET', '/api/dms', { token: alice.token })).body.map((d) => d.id), [dm2.id, dm1.id], 'most recent activity first');
  await w.msg(bob, dm1.id, 'bob answers');
  const list = (await call('GET', '/api/dms', { token: alice.token })).body;
  assert.deepEqual(list.map((d) => d.id), [dm1.id, dm2.id], 'activity reorders the list');
  assert.equal(String(list[1].last_message_id), String(m2.id));

  // delete: author only in DMs
  assert.equal((await call('DELETE', `/api/channels/${dm1.id}/messages/${m1.id}`, { token: bob.token })).status, 403, 'only the author deletes in DMs');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/channels/${dm1.id}/messages/${m1.id}`, { token: alice.token })).status, 204);
  const md = w.seen((p) => p.t === 'MESSAGE_DELETE')[0];
  assert.ok(md && sameIds(md.user_ids, [alice.id, bob.id]) && md.d.id === m1.id && md.d.channel_id === dm1.id, 'MESSAGE_DELETE targets participants');

  // ---- READY and channel lists ----
  const A2 = await w.stream(alice); const B2 = await w.stream(bob);
  assert.ok(sameIds(A2.ready.d.dms.map((d) => d.id), [dm1.id, dm2.id]), 'READY.dms lists the caller DMs');
  assert.ok(A2.ready.d.dms.every((d) => d.recipients.length === 2 && 'last_message_id' in d), 'READY.dms uses the GET shape');
  assert.deepEqual(B2.ready.d.dms.map((d) => d.id), [dm1.id], 'only own DMs in READY');
  const guildChannels = (await call('GET', `/api/guilds/${hub.id}/channels`, { token: alice.token })).body;
  assert.ok(guildChannels.every((c) => c.type !== 'dm'), 'DMs never appear in a guild channel list');

  // ---- cleanup ----
  const count = (id) => app.store.db.prepare('SELECT COUNT(*) AS n FROM dm_members WHERE channel_id = ?').get(id).n;
  assert.equal(count(dm1.id), 2); assert.equal(count(dm2.id), 2);
  assert.equal(app.store.deleteChannel(dm2.id), true);
  assert.equal(count(dm2.id), 0, 'dm_members cascade with the channel');
  assert.deepEqual((await call('GET', '/api/dms', { token: alice.token })).body.map((d) => d.id), [dm1.id]);
  assert.equal((await call('GET', '/api/dms', { token: dave.token })).body.length, 0);

  console.log('dms check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
