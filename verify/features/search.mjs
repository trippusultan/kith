// Acceptance check for FEATURES.md 3.9 (search).
// Only whole-word queries are used: FTS5 and the LIKE fallback differ on partial words, and the spec allows both.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, idGt } from './_kit.mjs';

const dir = tmpDir('search');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['search'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Finders', bob);
  const gen = g.general.id; const random = (await w.channel(alice, g.id, 'random')).id; const zoo = (await w.channel(alice, g.id, 'zoo')).id;
  await w.guild(carol, 'Elsewhere');
  const gs = (user, params, gid = g.id) => call('GET', `/api/guilds/${gid}/messages/search?${new URLSearchParams(params)}`, { token: user.token });
  const cs = (user, params, cid = gen) => call('GET', `/api/channels/${cid}/messages/search?${new URLSearchParams(params)}`, { token: user.token });

  const g1 = await w.msg(alice, gen, 'the quick brown fox'); const g2 = await w.msg(bob, gen, 'a lazy brown dog');
  const g3 = await w.msg(alice, gen, 'quick red apple'); const g4 = await w.msg(bob, gen, 'apple pie is red and sweet');
  const r1 = await w.msg(alice, random, 'banana split with red cherry'); const r2 = await w.msg(bob, random, 'Banana bread');
  const ids = (r) => r.body.messages.map((m) => m.id);

  // ---- guild search ----
  let r = await gs(alice, { q: 'brown' });
  assert.equal(r.status, 200); assert.equal(r.body.total, 2); assert.deepEqual(ids(r), [g2.id, g1.id], 'newest first');
  assert.deepEqual(ids(await gs(bob, { q: 'RED apple' })), [g4.id, g3.id], 'all words, any order, any case');
  assert.deepEqual(ids(await gs(bob, { q: 'red' })), [r1.id, g4.id, g3.id], 'across channels of the guild');
  r = await gs(alice, { q: 'quick dog' });
  assert.equal(r.status, 200); assert.equal(r.body.total, 0); assert.deepEqual(r.body.messages, [], 'every word must appear in the same message');
  assert.deepEqual(ids(await gs(alice, { q: 'banana' })), [r2.id, r1.id], 'case-insensitive');
  assert.deepEqual(ids(await gs(alice, { q: 'red', author_id: bob.id })), [g4.id], 'author filter');
  assert.deepEqual(ids(await gs(alice, { q: 'red', channel_id: random })), [r1.id], 'channel filter');
  assert.deepEqual(ids(await gs(alice, { q: 'red', channel_id: gen, author_id: alice.id })), [g3.id], 'filters combine');

  // results are the ordinary decorated messages
  const listed = (await call('GET', `/api/channels/${gen}/messages`, { token: alice.token })).body;
  r = await gs(alice, { q: 'brown' });
  assert.deepEqual(r.body.messages[1], listed.find((m) => m.id === g1.id), 'search results have the normal message shape');
  assert.equal(r.body.messages[0].author.username, 'bob');

  // ---- channel search ----
  r = await cs(bob, { q: 'red' });
  assert.equal(r.status, 200); assert.equal(r.body.total, 2); assert.deepEqual(ids(r), [g4.id, g3.id], 'channel search stays in its channel');
  assert.deepEqual(ids(await cs(bob, { q: 'banana' }, random)), [r2.id, r1.id]);

  // ---- paging ----
  const zebras = []; for (let i = 0; i < 55; i++) zebras.push((await w.msg(i % 2 ? alice : bob, zoo, 'zebra number ' + i)).id);
  const newest = [...zebras].reverse();
  r = await gs(alice, { q: 'zebra' });
  assert.equal(r.body.total, 55); assert.deepEqual(ids(r), newest.slice(0, 25), 'default limit is 25');
  assert.deepEqual(ids(await gs(alice, { q: 'zebra', limit: '50' })), newest.slice(0, 50), 'limit 50');
  assert.deepEqual(ids(await gs(alice, { q: 'zebra', limit: '50', offset: '50' })), newest.slice(50), 'offset skips the newest');
  r = await gs(alice, { q: 'zebra', limit: '3', offset: '10' });
  assert.deepEqual(ids(r), newest.slice(10, 13)); assert.equal(r.body.total, 55, 'total ignores paging');
  assert.deepEqual(ids(await gs(alice, { q: 'zebra', limit: '1' })), [newest[0]]);
  r = await cs(alice, { q: 'zebra', limit: '5' }, zoo);
  assert.equal(r.body.messages.length, 5); assert.ok(r.body.messages.every((m, i, a) => i === 0 || idGt(a[i - 1].id, m.id)), 'strictly newest first');

  // ---- validation and access ----
  for (const bad of [{}, { q: '' }, { q: 'x'.repeat(201) }]) {
    r = await gs(alice, bad);
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_query', 'bad q ' + JSON.stringify(bad).slice(0, 20));
  }
  assert.equal((await cs(alice, { q: '' })).body.error, 'invalid_query', 'channel search validates q too');
  r = await gs(alice, { q: 'a'.repeat(200) });
  assert.equal(r.status, 200); assert.equal(r.body.total, 0, '200 characters is allowed');
  assert.equal((await gs(carol, { q: 'brown' })).status, 404, 'non-members get 404');
  assert.equal((await cs(carol, { q: 'brown' })).status, 404);
  assert.equal((await call('GET', `/api/guilds/${g.id}/messages/search?q=brown`)).status, 401);

  // ---- index stays in sync with edits and deletes ----
  const ed = await call('PATCH', `/api/channels/${gen}/messages/${g1.id}`, { token: alice.token, body: { content: 'slow green turtle' } });
  assert.equal(ed.status, 200);
  assert.deepEqual(ids(await gs(alice, { q: 'turtle' })), [g1.id], 'edited text is searchable');
  assert.deepEqual(ids(await gs(alice, { q: 'fox' })), [], 'old text is gone after an edit');
  assert.deepEqual(ids(await gs(alice, { q: 'brown' })), [g2.id]);
  assert.equal((await call('DELETE', `/api/channels/${gen}/messages/${g2.id}`, { token: bob.token })).status, 204);
  r = await gs(alice, { q: 'brown' });
  assert.equal(r.body.total, 0); assert.deepEqual(r.body.messages, [], 'deleted messages leave the index');
  const fresh = await w.msg(bob, gen, 'pomegranate arrives later');
  assert.deepEqual(ids(await gs(alice, { q: 'pomegranate' })), [fresh.id], 'new messages are indexed immediately');

  console.log('search check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
