// Acceptance check for FEATURES.md 3.15.1 (readstate).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('w3-readstate');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['readstate', 'mentions', 'dms'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Readers', bob);
  const ch = g.general.id;
  const other = await w.channel(alice, g.id, 'other');
  const read = (u, cid, body) => call('PUT', `/api/channels/${cid}/read`, { token: u.token, body });
  const rs = (stream, cid) => (stream.ready.d.read_states || []).find((x) => String(x.channel_id) === String(cid));
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;

  const A1 = await w.stream(alice); const A2 = await w.stream(alice); const B = await w.stream(bob);
  assert.ok(Array.isArray(A1.ready.d.read_states), 'READY carries read_states for the caller');

  // ---- mention counting ----
  const m1 = await w.msg(bob, ch, 'plain words');
  const m2 = await w.msg(bob, ch, 'hello @alice are you there');
  const m3 = await w.msg(bob, ch, 'more plain words');
  const o1 = await w.msg(bob, other.id, 'ping @alice in the other room');
  let A3 = await w.stream(alice);
  assert.equal(rs(A3, ch)?.mention_count, 1, 'only the message that mentions alice counts');
  assert.equal(rs(A3, other.id)?.mention_count, 1, 'counts are per channel');
  const own = await w.msg(alice, ch, 'note to self @alice');
  const A3b = await w.stream(alice);
  assert.equal(rs(A3b, ch)?.mention_count, 1, 'the author is never counted');
  const B3 = await w.stream(bob);
  assert.ok(!rs(B3, ch) || Number(rs(B3, ch).mention_count) === 0, 'bob was not mentioned');

  // ---- PUT /read validation and access ----
  assert.equal((await call('PUT', `/api/channels/${ch}/read`, { body: { message_id: m1.id } })).status, 401, 'needs auth');
  let r = await read(alice, ch, { message_id: '999999999999999999' });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_message', 'unknown message');
  assert.equal((await read(alice, ch, { message_id: o1.id })).body.error, 'invalid_message', 'a message of another channel is invalid');
  assert.equal((await read(alice, ch, {})).body?.error, 'invalid_message', 'missing message_id');
  assert.equal((await read(alice, ch, { message_id: 'abc' })).body?.error, 'invalid_message', 'junk message_id');
  assert.equal((await read(carol, ch, { message_id: m1.id })).status, 404, 'no access, no read state');
  assert.equal((await read(alice, '123456789', { message_id: m1.id })).status, 404, 'unknown channel');

  // ---- marking read: event, audience, reset ----
  w.bus.clear();
  assert.equal((await read(alice, ch, { message_id: m2.id })).status, 204);
  const ev = w.seen((p) => p.t === 'READ_STATE_UPDATE')[0];
  assert.ok(ev, 'READ_STATE_UPDATE dispatched');
  assert.deepEqual(ev.user_ids, [alice.id], 'sent to the caller only');
  assert.equal(ev.guild_id, undefined);
  assert.equal(String(ev.d.channel_id), ch); assert.equal(String(ev.d.last_read_id), m2.id); assert.equal(Number(ev.d.mention_count), 0, 'mention_count resets');
  const t1 = await A1.next((f) => f.t === 'READ_STATE_UPDATE' && String(f.d.channel_id) === ch);
  const t2 = await A2.next((f) => f.t === 'READ_STATE_UPDATE' && String(f.d.channel_id) === ch);
  assert.equal(String(t1.d.last_read_id), m2.id); assert.equal(String(t2.d.last_read_id), m2.id, 'every tab of the caller syncs');
  await B.none((f) => f.t === 'READ_STATE_UPDATE', 300);

  // ---- forward only ----
  w.bus.clear();
  assert.equal((await read(alice, ch, { message_id: m1.id })).status, 204, 'an older id is accepted but ignored');
  assert.ok(w.seen((p) => p.t === 'READ_STATE_UPDATE').every((p) => String(p.d.last_read_id) === m2.id), 'never moves backwards');
  A3 = await w.stream(alice);
  assert.equal(String(rs(A3, ch).last_read_id), m2.id, 'last_read_id stayed at m2');
  assert.equal(Number(rs(A3, ch).mention_count), 0);
  assert.equal(Number(rs(A3, other.id).mention_count), 1, 'other channels untouched');
  assert.equal((await read(alice, ch, { message_id: m3.id })).status, 204);
  assert.equal(String(rs(await w.stream(alice), ch).last_read_id), m3.id, 'forward move sticks');
  assert.equal((await read(bob, ch, { message_id: m3.id })).status, 204, 'any member can mark read');
  assert.equal(String(rs(await w.stream(bob), ch).last_read_id), m3.id);
  assert.equal(String(rs(await w.stream(alice), ch).last_read_id), m3.id, 'read states are per user');

  // ---- new mentions after reading, repeated ----
  await w.msg(bob, ch, '@alice again');
  await w.msg(bob, ch, 'and once more @ALICE');
  assert.equal(Number(rs(await w.stream(alice), ch).mention_count), 2, 'mentions accumulate');

  // ---- DMs: every message counts for the other participant ----
  const dm = (await call('POST', '/api/dms', { token: bob.token, body: { user_id: alice.id } })).body;
  await w.msg(bob, dm.id, 'hi alice');
  await w.msg(bob, dm.id, 'are you there');
  const A4 = await w.stream(alice);
  assert.equal(Number(rs(A4, dm.id)?.mention_count), 2, 'each DM message counts for the recipient');
  const B4 = await w.stream(bob);
  assert.ok(!rs(B4, dm.id) || Number(rs(B4, dm.id).mention_count) === 0, 'not for the sender');
  const dmMsgs = (await call('GET', `/api/channels/${dm.id}/messages`, { token: alice.token })).body;
  assert.equal((await read(alice, dm.id, { message_id: dmMsgs[0].id })).status, 204, 'DM channels accept read marks');
  assert.equal(Number(rs(await w.stream(alice), dm.id).mention_count), 0);
  assert.equal((await read(carol, dm.id, { message_id: dmMsgs[0].id })).status, 404, 'strangers cannot touch a DM');

  // ---- cleanup ----
  assert.ok(count('SELECT COUNT(*) AS n FROM read_states WHERE channel_id = ?', other.id) >= 1);
  assert.equal(app.store.deleteChannel(other.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM read_states WHERE channel_id = ?', other.id), 0, 'deleting a channel removes its read states');
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM read_states WHERE channel_id = ?', ch), 0, 'deleting a guild removes its read states');

  console.log('w3-readstate check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
