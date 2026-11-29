// Acceptance check for FEATURES.md 3.8, server part (`mentions` decoration).
// The client half of richtext (Markdown renderer, autocomplete, notifications) is checked by its own client tests.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('richtext');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['mentions'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const bobby = await w.reg('bobby');
  const ann = await w.reg('ann.lee'); const zoe = await w.reg('Zoe_Q'); const dave = await w.reg('dave'); // dave never joins
  const g = await w.guild(alice, 'Mentions', bob, carol, bobby, ann, zoe);
  const ch = g.general.id;
  const B = await w.stream(bob);
  const say = async (content) => (await w.msg(alice, ch, content));

  // ---- the decoration is always present ----
  const none = await say('no mentions at all');
  assert.deepEqual(none.mentions, [], 'mentions is an empty array when nobody is mentioned');

  // ---- who counts as mentioned ----
  let m = await say('hey @bob and @Carol!');
  assert.ok(sameIds(m.mentions, [bob.id, carol.id]), 'case-insensitive, several users');
  m = await say('look @bobby');
  assert.deepEqual(m.mentions, [bobby.id], '@bobby is bobby, not bob (word boundary)');
  m = await say('@bob_x is nobody');
  assert.deepEqual(m.mentions, [], 'a longer word is not a mention of bob');
  m = await say('where is @dave');
  assert.deepEqual(m.mentions, [], 'only members of the guild can be mentioned');
  m = await say('@bob @BOB @bob again');
  assert.deepEqual(m.mentions, [bob.id], 'each user once');
  m = await say('ping @bob.');
  assert.deepEqual(m.mentions, [bob.id], 'trailing punctuation ends the word');
  m = await say('(@carol)');
  assert.deepEqual(m.mentions, [carol.id], 'brackets around a mention');
  m = await say('first line\n@carol on the second');
  assert.deepEqual(m.mentions, [carol.id], 'works across lines');
  m = await say('hello @ann.lee, hello @zoe_q');
  assert.ok(sameIds(m.mentions, [ann.id, zoe.id]), 'dots and underscores belong to usernames; case does not matter');
  m = await say('only @ann here');
  assert.deepEqual(m.mentions, [], '@ann is not ann.lee');
  assert.ok(!m.mentions.includes(dave.id));

  // ---- decoration on dispatched, listed and edited messages ----
  w.bus.clear();
  const sent = await say('psst @carol and @bobby');
  assert.ok(sameIds(sent.mentions, [carol.id, bobby.id]));
  const ev = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === sent.id)[0];
  assert.ok(sameIds(ev.d.mentions, [carol.id, bobby.id]), 'the bus payload is decorated');
  const live = await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === sent.id);
  assert.ok(sameIds(live.d.mentions, [carol.id, bobby.id]), 'the SSE frame is decorated');
  const list = (await call('GET', `/api/channels/${ch}/messages`, { token: bob.token })).body;
  assert.ok(sameIds(list.find((x) => x.id === sent.id).mentions, [carol.id, bobby.id]), 'listed messages are decorated');
  assert.ok(list.every((x) => Array.isArray(x.mentions)), 'every listed message has mentions');
  w.bus.clear();
  const r = await call('PATCH', `/api/channels/${ch}/messages/${sent.id}`, { token: alice.token, body: { content: 'now just @bob' } });
  assert.equal(r.status, 200); assert.deepEqual(r.body.mentions, [bob.id], 'an edit recomputes mentions');
  const up = await B.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === sent.id);
  assert.deepEqual(up.d.mentions, [bob.id], 'the update frame is decorated');

  // a member who mentions others, and mentions in another channel of the same guild
  const second = await w.channel(alice, g.id, 'second');
  const other = await w.msg(bob, second.id, 'hi @alice and @carol');
  assert.ok(sameIds(other.mentions, [alice.id, carol.id]), 'mentions work in every text channel');

  console.log('richtext check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
