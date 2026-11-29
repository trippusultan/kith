// Acceptance check for FEATURES.md 3.7 (reactions, replies, pins).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, sleep, world, sameIds, uid } from './_kit.mjs';

const dir = tmpDir('reactions');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['reactions', 'replies', 'pins'] });
  w = await world(app);
  const { call } = w;
  const db = app.store.db;
  const count = (sql, ...p) => db.prepare(sql).get(...p).n;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Reactors', bob, carol);
  const ch = g.general.id; const other = await w.channel(alice, g.id, 'other');
  await w.guild(eve, 'Eves');
  const B = await w.stream(bob); const C = await w.stream(carol); const E = await w.stream(eve);
  const rx = (user, mid, emoji, method = 'PUT', cid = ch) => call(method, `/api/channels/${cid}/messages/${mid}/reactions/${encodeURIComponent(emoji)}`, { token: user.token });
  const listed = async (user, cid = ch) => (await call('GET', `/api/channels/${cid}/messages?limit=100`, { token: user.token })).body;
  const mine = async (id) => (await listed(alice)).find((m) => m.id === id);

  // ---- reactions ----
  const m = await w.msg(alice, ch, 'react to me');
  assert.deepEqual(m.reactions, [], 'reactions decoration starts empty'); assert.equal(m.reply_to, null, 'reply_to is null without a reply'); assert.equal(m.pinned, false, 'pinned defaults to false');
  w.bus.clear();
  assert.equal((await rx(bob, m.id, '👍')).status, 204);
  const ev = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === m.id)[0];
  assert.ok(ev && ev.guild_id === g.id, 'a reaction dispatches MESSAGE_UPDATE to the guild');
  assert.deepEqual(ev.d.reactions, [{ emoji: '👍', count: 1, user_ids: [bob.id] }]); assert.equal(ev.d.edited_at, null, 'reactions are not edits');
  assert.deepEqual((await C.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === m.id && f.d.reactions.length === 1)).d.reactions[0].user_ids, [bob.id]);
  await E.none((f) => f.t === 'MESSAGE_UPDATE', 200);
  assert.equal((await rx(alice, m.id, '👍')).status, 204);
  let cur = (await mine(m.id)).reactions;
  assert.equal(cur[0].count, 2); assert.ok(sameIds(cur[0].user_ids, [alice.id, bob.id]));
  assert.equal((await rx(bob, m.id, '👍')).status, 204); assert.equal((await mine(m.id)).reactions[0].count, 2, 'reacting twice counts once');
  await rx(bob, m.id, '🎉'); await rx(alice, m.id, '❤️');
  assert.deepEqual((await mine(m.id)).reactions.map((x) => x.emoji), ['👍', '🎉', '❤️'], 'in order of first use');
  assert.equal((await rx(bob, m.id, '👍', 'DELETE')).status, 204);
  cur = (await mine(m.id)).reactions;
  assert.deepEqual(cur[0], { emoji: '👍', count: 1, user_ids: [alice.id] });
  await rx(alice, m.id, '👍', 'DELETE');
  assert.ok(!(await mine(m.id)).reactions.some((x) => x.emoji === '👍'), 'an emoji with no reactors disappears');
  assert.equal((await rx(carol, m.id, '👨‍👩‍👧‍👦')).status, 204, 'a ZWJ sequence is one emoji');
  assert.equal((await rx(carol, m.id, '🇮🇳')).status, 204, 'a regional-indicator pair is one emoji');
  const zwjTooLong = ['👨', '👩', '👧', '👦', '👦', '👦'].join('‍');
  for (const bad of ['a', 'ab', '👍👍', '1', ':smile:', zwjTooLong]) {
    const r = await rx(bob, m.id, bad);
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_emoji', 'rejects ' + JSON.stringify(bad));
  }
  assert.equal((await rx(eve, m.id, '👍')).status, 404, 'non-members get 404');
  assert.equal((await rx(bob, '999999999999', '👍')).status, 404);
  assert.equal((await rx(bob, m.id, '👍', 'PUT', other.id)).status, 404, 'message must belong to the channel');
  assert.equal((await call('PUT', `/api/channels/${ch}/messages/${m.id}/reactions/${encodeURIComponent('👍')}`)).status, 401);

  const lim = await w.msg(alice, ch, 'limit me');
  const twenty = ['😀', '😁', '😂', '🤣', '😃', '😄', '😅', '😆', '😉', '😊', '😋', '😎', '😍', '😘', '🥰', '😗', '😙', '😚', '🙂', '🤗'];
  for (const e of twenty) assert.equal((await rx(bob, lim.id, e)).status, 204);
  const over = await rx(bob, lim.id, '🤩');
  assert.equal(over.status, 400); assert.equal(over.body.error, 'limit_reached', 'at most 20 distinct emoji');
  assert.equal((await rx(carol, lim.id, '😀')).status, 204, 'an existing emoji can still be added to');
  assert.equal(count('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?', lim.id), 21);
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${lim.id}`, { token: alice.token })).status, 204);
  assert.equal(count('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?', lim.id), 0, 'reactions cascade with the message');

  // ---- replies ----
  const long = await w.msg(alice, ch, 'x'.repeat(300));
  w.bus.clear();
  let r = await w.send(bob, ch, 'replying', { reply_to_id: long.id });
  assert.equal(r.status, 201);
  const reply = r.body;
  assert.deepEqual(Object.keys(reply.reply_to).sort(), ['author', 'content', 'id']);
  assert.equal(reply.reply_to.id, long.id); assert.equal(uid(reply.reply_to.author), alice.id); assert.equal(reply.reply_to.content, 'x'.repeat(200), 'quoted content is cut to 200 characters');
  const created = await C.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === reply.id);
  assert.equal(created.d.reply_to.id, long.id, 'dispatched replies are decorated');
  assert.equal((await listed(carol)).find((x) => x.id === reply.id).reply_to.content.length, 200, 'listed replies are decorated');
  r = await call('PATCH', `/api/channels/${ch}/messages/${reply.id}`, { token: bob.token, body: { content: 'replying, edited' } });
  assert.equal(r.body.reply_to.id, long.id, 'edits keep the reply');
  const short = await w.msg(alice, ch, 'short one');
  const reply2 = await w.msg(carol, ch, 'also replying', { reply_to_id: short.id });
  assert.equal(reply2.reply_to.content, 'short one');
  const foreign = await w.msg(alice, other.id, 'elsewhere');
  for (const bad of [foreign.id, '999999999999', 'abc']) {
    r = await w.send(bob, ch, 'bad reply', { reply_to_id: bad });
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_reply', 'reply target ' + bad);
  }
  assert.equal(count('SELECT COUNT(*) AS n FROM message_replies WHERE message_id = ?', reply2.id), 1);
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${short.id}`, { token: alice.token })).status, 204);
  assert.deepEqual((await listed(bob)).find((x) => x.id === reply2.id).reply_to, { id: short.id, deleted: true }, 'a deleted target is marked deleted');
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${reply2.id}`, { token: carol.token })).status, 204);
  assert.equal(count('SELECT COUNT(*) AS n FROM message_replies WHERE message_id = ?', reply2.id), 0, 'message_replies cascade with the reply');

  // ---- pins ----
  const pin = (user, mid, method = 'PUT', cid = ch) => call(method, `/api/channels/${cid}/pins/${mid}`, { token: user.token });
  const p1 = await w.msg(alice, ch, 'pin one'); const p2 = await w.msg(alice, ch, 'pin two'); const p3 = await w.msg(bob, ch, 'pin three');
  r = await pin(bob, p1.id);
  assert.equal(r.status, 403, 'without manage_messages (no role feature loaded: owner only)'); assert.equal(r.body.error, 'forbidden');
  assert.equal((await pin(eve, p1.id)).status, 404);
  assert.equal((await pin(alice, foreign.id)).status, 404, 'message must be in that channel');
  w.bus.clear();
  assert.equal((await pin(alice, p1.id)).status, 204);
  const pe = w.seen((p) => p.t === 'CHANNEL_PINS_UPDATE')[0];
  assert.ok(pe && pe.guild_id === g.id, 'CHANNEL_PINS_UPDATE goes to the guild'); assert.deepEqual(pe.d, { channel_id: ch, guild_id: g.id });
  const pu = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === p1.id)[0];
  assert.equal(pu.d.pinned, true, 'pinning re-dispatches the message'); assert.equal(pu.d.edited_at, null);
  await B.next((f) => f.t === 'CHANNEL_PINS_UPDATE' && f.d.channel_id === ch);
  assert.equal((await B.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === p1.id && f.d.pinned === true)).d.pinned, true);
  await sleep(5); await pin(alice, p2.id); await sleep(5); await pin(alice, p3.id);
  const pins = (await call('GET', `/api/channels/${ch}/pins`, { token: bob.token })).body;
  assert.deepEqual(pins.map((x) => x.id), [p3.id, p2.id, p1.id], 'most recently pinned first');
  assert.ok(pins.every((x) => x.pinned === true && Array.isArray(x.reactions) && 'reply_to' in x), 'pins are decorated messages');
  assert.equal((await call('GET', `/api/channels/${ch}/pins`, { token: eve.token })).status, 404);
  assert.equal((await mine(p1.id)).pinned, true); assert.equal((await mine(m.id)).pinned, false);
  assert.equal((await pin(bob, p2.id, 'DELETE')).status, 403);
  w.bus.clear();
  assert.equal((await pin(alice, p2.id, 'DELETE')).status, 204);
  assert.equal(w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === p2.id)[0].d.pinned, false);
  assert.ok(w.seen((p) => p.t === 'CHANNEL_PINS_UPDATE').length === 1, 'unpinning dispatches too');
  assert.deepEqual((await call('GET', `/api/channels/${ch}/pins`, { token: alice.token })).body.map((x) => x.id), [p3.id, p1.id]);
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${p1.id}`, { token: alice.token })).status, 204);
  assert.equal(count('SELECT COUNT(*) AS n FROM pins WHERE message_id = ?', p1.id), 0, 'pins cascade with the message');
  assert.deepEqual((await call('GET', `/api/channels/${ch}/pins`, { token: alice.token })).body.map((x) => x.id), [p3.id]);

  // 50 pins per channel
  const bulk = await w.channel(alice, g.id, 'bulk');
  const ids = []; for (let i = 0; i < 51; i++) ids.push((await w.msg(alice, bulk.id, 'b' + i)).id);
  for (let i = 0; i < 50; i++) assert.equal((await pin(alice, ids[i], 'PUT', bulk.id)).status, 204);
  r = await pin(alice, ids[50], 'PUT', bulk.id);
  assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached', 'at most 50 pins per channel');
  assert.equal((await call('GET', `/api/channels/${bulk.id}/pins`, { token: alice.token })).body.length, 50);

  // ---- cascades through a core guild delete ----
  const doomed = await w.guild(alice, 'Doomed', bob);
  const d1 = await w.msg(alice, doomed.general.id, 'target'); const d2 = await w.msg(bob, doomed.general.id, 'reply', { reply_to_id: d1.id });
  await rx(bob, d1.id, '👍', 'PUT', doomed.general.id); await pin(alice, d1.id, 'PUT', doomed.general.id);
  const sum = () => count('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?', d1.id) + count('SELECT COUNT(*) AS n FROM pins WHERE message_id = ?', d1.id) + count('SELECT COUNT(*) AS n FROM message_replies WHERE message_id = ?', d2.id);
  assert.equal(sum(), 3);
  assert.equal(app.store.deleteGuild(doomed.id), true);
  assert.equal(sum(), 0, 'store.deleteGuild leaves no reactions, pins or replies');

  console.log('reactions check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
