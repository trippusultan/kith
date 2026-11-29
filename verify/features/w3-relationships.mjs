// Acceptance check for FEATURES.md 3.15.3 (relationships).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world } from './_kit.mjs';

const dir = tmpDir('w3-relationships');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['relationships'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave); const E = await w.stream(eve);
  const ask = (u, username) => call('POST', '/api/users/@me/relationships', { token: u.token, body: { username } });
  const put = (u, other, type) => call('PUT', `/api/users/@me/relationships/${other.id}`, { token: u.token, body: { type } });
  const del = (u, other) => call('DELETE', `/api/users/@me/relationships/${other.id}`, { token: u.token });
  const list = async (u) => (await call('GET', '/api/users/@me/relationships', { token: u.token })).body;
  const typeOf = async (u, other) => (await list(u)).find((x) => x.user.id === other.id)?.type ?? null;
  const upd = (s, other, type) => s.next((f) => f.t === 'RELATIONSHIP_UPDATE' && f.d.user.id === other.id && f.d.type === type);
  const ok2xx = (r, msg) => assert.ok(r.status >= 200 && r.status < 300, msg + ' ' + r.status + JSON.stringify(r.body));

  assert.equal((await call('GET', '/api/users/@me/relationships')).status, 401, 'needs auth');
  assert.deepEqual(A.ready.d.relationships, [], 'READY relationships empty at first');

  // ---- friend request: both rows, events to the two sides only ----
  w.bus.clear();
  ok2xx(await ask(alice, 'bob'), 'send request');
  const evs = w.seen((p) => p.t === 'RELATIONSHIP_UPDATE');
  assert.equal(evs.length, 2, 'one dispatch per side');
  assert.ok(evs.every((p) => p.user_ids && p.user_ids.length === 1 && p.guild_id === undefined), 'user_ids targets only');
  assert.ok(evs.some((p) => p.user_ids[0] === alice.id && p.d.user.id === bob.id && p.d.type === 'outgoing'));
  assert.ok(evs.some((p) => p.user_ids[0] === bob.id && p.d.user.id === alice.id && p.d.type === 'incoming'));
  await upd(A, bob, 'outgoing'); await upd(B, alice, 'incoming');
  const l = await list(alice); assert.equal(l.length, 1);
  assert.deepEqual([l[0].user.id, l[0].user.username, l[0].type], [bob.id, 'bob', 'outgoing']); assert.ok(l[0].since != null, 'since is set');
  assert.equal(await typeOf(bob, alice), 'incoming');
  assert.equal(await typeOf(eve, alice), null, 'strangers see nothing');
  assert.equal((await w.stream(alice)).ready.d.relationships.some((x) => x.user.id === bob.id && x.type === 'outgoing'), true, 'READY relationships');

  // ---- validation ----
  let r = await ask(alice, 'alice'); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_target', 'self');
  assert.equal((await ask(alice, 'nobody_here')).status, 404, 'unknown username');
  r = await put(alice, bob, 'friend'); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_state', 'cannot accept your own request');
  r = await put(eve, alice, 'friend'); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_state', 'nothing to accept');
  assert.equal((await put(bob, alice, 'enemy')).status, 400, 'unknown type');

  // ---- accept ----
  w.bus.clear();
  ok2xx(await put(bob, alice, 'friend'), 'accept');
  await upd(A, bob, 'friend'); await upd(B, alice, 'friend');
  assert.equal(await typeOf(alice, bob), 'friend'); assert.equal(await typeOf(bob, alice), 'friend');
  assert.equal(w.seen((p) => p.t === 'RELATIONSHIP_UPDATE').length, 2);
  r = await ask(alice, 'bob'); assert.equal(r.status, 409); assert.equal(r.body.error, 'already_friends');
  assert.equal((await ask(bob, 'alice')).status, 409, 'from either side');

  // ---- crossing requests become friendship ----
  ok2xx(await ask(carol, 'dave'), 'carol asks dave');
  await upd(D, carol, 'incoming');
  ok2xx(await ask(dave, 'carol'), 'dave asks back');
  await upd(C, dave, 'friend'); await upd(D, carol, 'friend');
  assert.equal(await typeOf(carol, dave), 'friend'); assert.equal(await typeOf(dave, carol), 'friend', 'an incoming request turns into friendship on both sides');

  // ---- remove friend: both sides ----
  w.bus.clear();
  assert.equal((await del(alice, bob)).status, 204);
  const rem = w.seen((p) => p.t === 'RELATIONSHIP_UPDATE');
  assert.equal(rem.length, 2); assert.ok(rem.every((p) => p.d.type === null), 'type null when removed');
  await upd(A, bob, null); await upd(B, alice, null);
  assert.equal(await typeOf(alice, bob), null); assert.equal(await typeOf(bob, alice), null);

  // ---- decline and cancel remove both rows ----
  ok2xx(await ask(alice, 'bob'), 're-request');
  assert.equal((await del(bob, alice)).status, 204, 'decline an incoming request');
  assert.equal(await typeOf(alice, bob), null); assert.equal(await typeOf(bob, alice), null);
  ok2xx(await ask(bob, 'alice'), 'bob asks alice');
  assert.equal((await del(bob, alice)).status, 204, 'cancel an outgoing request');
  assert.equal(await typeOf(alice, bob), null);

  // ---- blocking: only the blocker keeps a row ----
  ok2xx(await ask(alice, 'bob'), 'pending request before the block');
  ok2xx(await put(bob, alice, 'blocked'), 'bob blocks alice');
  assert.equal(await typeOf(bob, alice), 'blocked'); assert.equal(await typeOf(alice, bob), null, 'the pending request vanished on both sides');
  await upd(B, alice, 'blocked'); await upd(A, bob, null);
  r = await ask(alice, 'bob'); assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'blocked by them');
  r = await ask(bob, 'alice'); assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'you blocked them');
  assert.equal((await put(alice, bob, 'friend')).status, 400, 'no request to accept after a block');

  // ---- blocking a friend, and blocking a stranger ----
  ok2xx(await put(dave, carol, 'blocked'), 'dave blocks his friend');
  assert.equal(await typeOf(dave, carol), 'blocked'); assert.equal(await typeOf(carol, dave), null, 'friendship gone for the blocked side too');
  await upd(D, carol, 'blocked'); await upd(C, dave, null);
  ok2xx(await put(eve, alice, 'blocked'), 'block without any prior relationship');
  assert.equal(await typeOf(eve, alice), 'blocked');

  // ---- unblock ----
  assert.equal((await del(bob, alice)).status, 204, 'remove a block');
  await upd(B, alice, null);
  assert.equal(await typeOf(bob, alice), null);
  ok2xx(await ask(alice, 'bob'), 'requests work again after unblocking');
  assert.equal(await typeOf(bob, alice), 'incoming');

  // ---- bystanders never hear about it ----
  await E.none((f) => f.t === 'RELATIONSHIP_UPDATE' && f.d.user.id !== alice.id, 300);
  const sawEveOthers = w.seen((p) => p.t === 'RELATIONSHIP_UPDATE' && p.user_ids.includes(eve.id) && p.d.user.id !== alice.id);
  assert.equal(sawEveOthers.length, 0, 'eve was only told about her own block');

  console.log('w3-relationships check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
