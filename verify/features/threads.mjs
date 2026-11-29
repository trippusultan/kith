// Acceptance check for FEATURES.md 3.11 (threads).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, sleep, world } from './_kit.mjs';

const dir = tmpDir('threads');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['threads'] });
  w = await world(app);
  const { call } = w;
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Threaded', bob); await w.guild(carol, 'Apart');
  const ch = g.general.id;
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol);
  const start = (user, mid, name, cid = ch) => call('POST', `/api/channels/${cid}/messages/${mid}/threads`, { token: user.token, body: { name } });
  const listed = async () => (await call('GET', `/api/channels/${ch}/messages?limit=100`, { token: alice.token })).body;
  const m1 = await w.msg(bob, ch, 'starter one'); const m2 = await w.msg(alice, ch, 'starter two'); const m3 = await w.msg(bob, ch, 'starter three');
  assert.equal(m1.thread, null, 'thread is null on plain messages');

  // ---- create ----
  w.bus.clear();
  let r = await start(alice, m1.id, '  Plans  ');
  assert.equal(r.status, 201);
  const t1 = r.body;
  assert.equal(t1.type, 'thread'); assert.equal(t1.guild_id, g.id); assert.equal(t1.parent_id, ch); assert.equal(t1.starter_message_id, m1.id);
  assert.equal(t1.name.toLowerCase(), 'plans', 'name is trimmed'); assert.equal(t1.message_count, 0); assert.ok('last_message_at' in t1);
  const tc = w.seen((p) => p.t === 'THREAD_CREATE')[0];
  assert.ok(tc && tc.guild_id === g.id && tc.d.id === t1.id && tc.d.starter_message_id === m1.id, 'THREAD_CREATE goes to the guild with the thread');
  const mu = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === m1.id)[0];
  assert.ok(mu && mu.guild_id === g.id, 'the starter is re-dispatched');
  assert.deepEqual(Object.keys(mu.d.thread).sort(), ['id', 'last_message_at', 'message_count', 'name']);
  assert.equal(mu.d.thread.id, t1.id); assert.equal(mu.d.thread.message_count, 0); assert.equal(mu.d.edited_at, null);
  assert.equal((await B.next((f) => f.t === 'THREAD_CREATE')).d.id, t1.id);
  assert.equal((await A.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === m1.id)).d.thread.id, t1.id);
  await C.none((f) => f.t === 'THREAD_CREATE' || f.t === 'THREAD_UPDATE');
  const all = await listed();
  assert.equal(all.find((m) => m.id === m1.id).thread.name, t1.name, 'listed starters carry the thread');
  assert.equal(all.find((m) => m.id === m2.id).thread, null);

  // ---- errors ----
  r = await start(bob, m1.id, 'again');
  assert.equal(r.status, 409); assert.equal(r.body.error, 'thread_exists', 'one thread per message');
  assert.equal((await start(alice, m2.id, '')).status, 400, 'empty name');
  assert.equal((await start(alice, m2.id, '   ')).status, 400, 'blank name');
  assert.equal((await start(alice, m2.id, 'n'.repeat(101))).status, 400, 'name over 100');
  assert.equal((await start(carol, m2.id, 'intruder')).status, 404, 'non-members get 404');
  assert.equal((await start(alice, '999999999999', 'ghost')).status, 404);
  assert.equal((await call('POST', `/api/channels/${ch}/messages/${m2.id}/threads`, { body: { name: 'x' } })).status, 401);

  // ---- messages in a thread ----
  w.bus.clear();
  const tm1 = await w.msg(bob, t1.id, 'first reply');
  assert.equal(tm1.channel_id, t1.id); assert.equal(tm1.guild_id, g.id, 'thread messages carry the guild id');
  const tu = w.seen((p) => p.t === 'THREAD_UPDATE')[0];
  assert.ok(tu && tu.guild_id === g.id && tu.d.id === t1.id && tu.d.message_count === 1, 'THREAD_UPDATE with the new count goes to the guild');
  assert.ok(tu.d.last_message_at, 'last_message_at is set');
  const su = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === m1.id)[0];
  assert.ok(su && su.d.thread.message_count === 1, 'the starter decoration is bumped');
  assert.equal((await A.next((f) => f.t === 'THREAD_UPDATE' && f.d.message_count === 1)).d.id, t1.id);
  assert.equal((await B.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === m1.id && f.d.thread && f.d.thread.message_count === 1)).d.thread.id, t1.id);
  await sleep(15); await w.msg(alice, t1.id, 'second reply');
  assert.equal((await listed()).find((m) => m.id === m1.id).thread.message_count, 2, 'count after two replies');
  assert.equal((await call('GET', `/api/channels/${t1.id}/messages`, { token: bob.token })).body.length, 2, 'thread history uses the normal message routes');
  assert.equal((await call('GET', `/api/channels/${t1.id}/messages`, { token: carol.token })).status, 404);
  assert.equal((await w.send(carol, t1.id, 'let me in')).status, 404);
  r = await start(alice, tm1.id, 'nested', t1.id);
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_parent', 'threads only start in guild text channels');
  assert.ok(!(await call('GET', `/api/guilds/${g.id}/channels`, { token: alice.token })).body.some((c) => c.id === t1.id), 'threads are not in the guild channel list');

  // ---- listing by latest activity ----
  await sleep(15);
  const t2 = (await start(alice, m2.id, 'x'.repeat(100))).body;
  assert.equal(t2.name.length, 100, 'a 100 character name is fine');
  await sleep(15); await w.msg(alice, t2.id, 'activity in two');
  let lst = (await call('GET', `/api/channels/${ch}/threads`, { token: bob.token })).body;
  assert.deepEqual(lst.map((t) => t.id), [t2.id, t1.id], 'latest activity first');
  await sleep(15); await w.msg(bob, t1.id, 'activity in one');
  lst = (await call('GET', `/api/channels/${ch}/threads`, { token: bob.token })).body;
  assert.deepEqual(lst.map((t) => t.id), [t1.id, t2.id], 'new activity moves a thread up');
  assert.equal(lst[0].message_count, 3); assert.equal(lst[0].starter_message_id, m1.id); assert.equal(lst[1].message_count, 1); assert.equal(lst[0].type, 'thread');
  assert.equal((await call('GET', `/api/channels/${ch}/threads`, { token: carol.token })).status, 404);

  // ---- cascades ----
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE starter_message_id = ?', m1.id), 1);
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${m1.id}`, { token: bob.token })).status, 204);
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE starter_message_id = ?', m1.id), 0, 'deleting the starter deletes the thread row');
  assert.deepEqual((await call('GET', `/api/channels/${ch}/threads`, { token: bob.token })).body.map((t) => t.id), [t2.id]);

  const side = await w.channel(alice, g.id, 'side');
  const sm = await w.msg(alice, side.id, 'side starter'); const st = (await start(alice, sm.id, 'side thread', side.id)).body;
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE parent_channel_id = ?', side.id), 1);
  assert.equal(app.store.deleteChannel(side.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE parent_channel_id = ?', side.id), 0, 'threads cascade with the parent channel');
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE channel_id = ?', st.id), 0);

  const doomed = await w.guild(alice, 'Doomed'); const dm = await w.msg(alice, doomed.general.id, 'doomed starter');
  const dt = (await start(alice, dm.id, 'doomed thread', doomed.general.id)).body;
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE channel_id = ?', dt.id), 1);
  assert.equal(app.store.deleteGuild(doomed.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM threads WHERE channel_id = ?', dt.id), 0, 'store.deleteGuild leaves no threads');

  console.log('threads check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
