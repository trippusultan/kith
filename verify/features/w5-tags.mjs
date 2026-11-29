// Acceptance check for FEATURES.md 3.21: message tags, private to the tagger.
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world } from './_kit.mjs';

const dir = tmpDir('tags');
const FEATURES = ['dms', 'moderation', 'overwrites', 'tags'];
let app; let w;
try {
  app = createApp({ dbFile: path.join(dir, 'kith.db'), dataDir: path.join(dir, 'data'), features: FEATURES });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Porch', bob, carol);
  const general = g.general;
  const as = (u) => ({ token: u.token });
  const post = async (u, cid, content) => (await call('POST', `/api/channels/${cid}/messages`, { ...as(u), body: { content } })).body;
  const tag = (u, cid, m, tags) => call('PUT', `/api/users/@me/tags/${cid}/${m.id}`, { ...as(u), body: { tags } });
  const tags = async (u) => (await call('GET', '/api/users/@me/tags', as(u))).body;
  const withTag = (u, name) => call('GET', `/api/users/@me/tags/${encodeURIComponent(name)}`, as(u));
  const events = (u, t) => w.seen((e) => e.t === t && Array.isArray(e.user_ids) && e.user_ids.map(String).includes(u.id));
  await w.stream(alice); await w.stream(bob);

  const soup = await post(bob, general.id, 'the soup recipe: onions first');
  const bread = await post(bob, general.id, 'the bread recipe: knead longer');
  const chores = await post(alice, general.id, 'sweep the porch');
  assert.deepEqual(await tags(alice), [], 'no tags at first');

  // ---- names ----
  for (const [bad, error] of [[['two words'], 'invalid_tag'], [[''], 'invalid_tag'], [[7], 'invalid_tag'], [['x'.repeat(33)], 'invalid_tag'], [['​'], 'invalid_tag'], ['recipe', 'invalid_tag'], [null, 'invalid_tag']]) {
    assert.equal((await tag(alice, general.id, soup, bad)).body?.error, error, JSON.stringify(bad));
  }
  assert.ok((await tag(alice, general.id, soup, ['two words'])).body.message.includes('two words'), 'a bad tag is named');
  assert.equal((await tag(alice, general.id, soup, Array.from({ length: 11 }, (_, i) => 't' + i))).body?.error, 'too_many_tags');
  assert.equal((await tag(alice, general.id, soup, Array.from({ length: 10 }, (_, i) => 'T' + i).concat(['t0']))).status, 200, '10 after merging duplicates is fine');

  // ---- set and replace ----
  let r = await tag(alice, general.id, soup, ['#Recipe', 'Todo', 'recipe', 'ÄPFEL']);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { message_id: soup.id, channel_id: general.id, tags: ['recipe', 'todo', 'äpfel'] }, 'cleaned, merged, by name');
  assert.equal((await tag(alice, general.id, bread, ['recipe'])).status, 200);
  assert.equal((await tag(alice, general.id, chores, ['todo'])).status, 200);
  assert.deepEqual(await tags(alice), [{ name: 'recipe', count: 2 }, { name: 'todo', count: 2 }, { name: 'äpfel', count: 1 }], 'counts by name');
  r = await withTag(alice, 'Recipe');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.messages.map((m) => m.id), [bread.id, soup.id], 'newest tagged first, the name cleaned');
  assert.equal(r.body.messages[0].content, 'the bread recipe: knead longer', 'the messages themselves');
  assert.equal((await withTag(alice, 'nothing')).status, 404);
  assert.equal((await withTag(alice, 'two words')).status, 404);
  assert.equal((await tag(alice, general.id, { id: '999999999' }, ['x'])).status, 404, 'no such message');
  assert.equal((await tag(alice, g.channels[0].id, { id: 'abc' }, ['x'])).status, 404);

  // ---- private to the tagger ----
  assert.deepEqual(await tags(bob), [], 'bob, who wrote the soup, sees none of alice\'s tags');
  assert.equal((await withTag(bob, 'recipe')).status, 404);
  const fetched = (await call('GET', `/api/channels/${general.id}/messages`, as(bob))).body;
  assert.ok(!JSON.stringify(fetched).includes('äpfel') && !JSON.stringify(fetched).includes('"recipe"'), 'nor in the messages');
  assert.equal((await tag(bob, general.id, soup, ['soup'])).status, 200, 'bob tags the same message his own way');
  assert.deepEqual((await tags(alice)).map((t) => t.name), ['recipe', 'todo', 'äpfel'], 'alice still sees only hers');
  const mine = ['MESSAGE_TAGS_UPDATE', 'TAG_RENAME', 'TAG_DELETE'];
  assert.ok(events(alice, 'MESSAGE_TAGS_UPDATE').length >= 3, 'alice hears of her tags');

  // ---- READY ----
  const ready = (await w.stream(alice)).ready.d.message_tags;
  assert.deepEqual(ready.find((e) => e.message_id === soup.id), { message_id: soup.id, channel_id: general.id, tags: ['recipe', 'todo', 'äpfel'] });
  assert.equal(ready.length, 3);
  assert.deepEqual((await w.stream(bob)).ready.d.message_tags.map((e) => e.tags), [['soup']], 'bob\'s READY has only his');
  assert.deepEqual((await call('GET', '/api/users/@me/tagged', as(alice))).body, ready, 'the tagged list is READY\'s');

  // ---- [] clears ----
  r = await tag(alice, general.id, chores, []);
  assert.deepEqual(r.body.tags, []);
  assert.deepEqual(await tags(alice), [{ name: 'recipe', count: 2 }, { name: 'todo', count: 1 }, { name: 'äpfel', count: 1 }]);

  // ---- rename merges ----
  assert.equal((await tag(alice, general.id, bread, ['recipe', 'kitchen'])).status, 200);
  assert.equal((await call('PATCH', '/api/users/@me/tags/recipe', { ...as(alice), body: { name: 'two words' } })).body?.error, 'invalid_tag');
  assert.equal((await call('PATCH', '/api/users/@me/tags/nope', { ...as(alice), body: { name: 'x' } })).status, 404);
  assert.equal((await call('PATCH', '/api/users/@me/tags/recipe', { ...as(bob), body: { name: 'mine' } })).status, 404, 'bob has no tag recipe');
  r = await call('PATCH', '/api/users/@me/tags/recipe', { ...as(alice), body: { name: '#Kitchen' } });
  assert.deepEqual(r.body, { name: 'kitchen', count: 2 });
  assert.deepEqual(events(alice, 'TAG_RENAME').at(-1).d, { from: 'recipe', to: 'kitchen' });
  assert.deepEqual((await tags(alice)).map((t) => [t.name, t.count]), [['kitchen', 2], ['todo', 1], ['äpfel', 1]], 'bread had both: it keeps one');
  assert.deepEqual((await withTag(alice, 'kitchen')).body.messages.map((m) => m.id).sort(), [soup.id, bread.id].sort());

  // ---- delete leaves the messages ----
  assert.equal((await call('DELETE', '/api/users/@me/tags/kitchen', as(bob))).status, 404, 'bob cannot delete alice\'s tag');
  assert.equal((await call('DELETE', '/api/users/@me/tags/kitchen', as(alice))).status, 204);
  assert.deepEqual(events(alice, 'TAG_DELETE').at(-1).d, { name: 'kitchen' });
  assert.equal((await call('DELETE', '/api/users/@me/tags/kitchen', as(alice))).status, 404, 'gone');
  assert.deepEqual((await tags(alice)).map((t) => t.name), ['todo', 'äpfel']);
  assert.equal((await call('GET', `/api/channels/${general.id}/messages`, as(alice))).body.some((m) => m.id === bread.id), true, 'the message is still there');
  assert.deepEqual((await tags(bob)).map((t) => t.name), ['soup'], 'bob\'s tag on the soup is untouched');

  // ---- out of reach: not counted, not listed, never revealed ----
  const secret = await w.channel(alice, g.id, 'secret');
  const hush = await post(alice, secret.id, 'the surprise is on saturday');
  assert.equal((await tag(bob, secret.id, hush, ['party'])).status, 200);
  assert.ok((await call('PUT', `/api/channels/${secret.id}/overwrites/${bob.id}`, { ...as(alice), body: { type: 'member', allow: [], deny: ['view_channel'] } })).status < 300);
  assert.deepEqual((await tags(bob)).map((t) => t.name), ['soup'], 'a tag left only on a message bob cannot see is not listed');
  assert.equal((await withTag(bob, 'party')).status, 404, 'and its messages are not shown');
  assert.equal((await w.stream(bob)).ready.d.message_tags.some((e) => e.message_id === hush.id), false, 'nor in READY');
  assert.equal((await tag(bob, secret.id, hush, ['again'])).status, 404, 'nor can he tag it now');
  assert.equal((await call('PATCH', '/api/users/@me/tags/party', { ...as(bob), body: { name: 'fun' } })).status, 404, 'a tag he cannot see cannot be renamed');
  assert.equal((await call('DELETE', '/api/users/@me/tags/party', as(bob))).status, 404, 'or deleted');
  assert.equal((await call('GET', '/api/users/@me/tagged', as(bob))).body.some((e) => e.message_id === hush.id), false, 'nor is it in his tagged list');
  assert.ok((await call('DELETE', `/api/channels/${secret.id}/overwrites/${bob.id}`, as(alice))).status < 300);
  assert.deepEqual((await tags(bob)).map((t) => t.name), ['party', 'soup'], 'back in sight, it counts again');

  // ---- deleting the message drops its tags ----
  const brief = await post(bob, general.id, 'short lived');
  assert.equal((await tag(alice, general.id, brief, ['todo'])).status, 200);
  assert.ok((await call('DELETE', `/api/channels/${general.id}/messages/${brief.id}`, as(bob))).status < 300);
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM message_tags WHERE message_id = ?').get(BigInt(brief.id)).n, 0, 'the rows are gone');
  assert.deepEqual((await tags(alice)).find((t) => t.name === 'todo'), { name: 'todo', count: 1 });

  // ---- DMs too ----
  const dm = (await call('POST', '/api/dms', { ...as(alice), body: { user_id: bob.id } })).body;
  const dmMsg = await post(bob, dm.id, 'call me back');
  assert.equal((await tag(alice, dm.id, dmMsg, ['calls'])).status, 200, 'a DM message can be tagged');
  assert.equal((await tag(carol, dm.id, dmMsg, ['nosy'])).status, 404, 'but not by someone outside it');

  // ---- every event reached the tagger alone ----
  const all = w.seen((e) => mine.includes(e.t));
  assert.ok(all.length >= 8, 'events were sent');
  assert.ok(all.every((e) => Array.isArray(e.user_ids) && e.user_ids.length === 1 && !e.guild_id && !e.channel_id), 'each to one person');
  assert.ok(events(bob, 'MESSAGE_TAGS_UPDATE').every((e) => !JSON.stringify(e.d).includes('äpfel') && !JSON.stringify(e.d).includes('calls')), 'bob never hears alice\'s tags');

  // ---- the ceiling: at most 1000 uses, those out of reach cleared first ----
  const sdb = app.store.db;
  const ins = sdb.prepare('INSERT INTO message_tags (user_id, message_id, channel_id, tag, tagged_at) VALUES (?, ?, ?, ?, ?)');
  const uses = () => sdb.prepare('SELECT COUNT(*) AS n FROM message_tags WHERE user_id = ?').get(carol.id).n;
  const stash = [];
  for (let i = 0; i < 100; i++) stash.push(await post(carol, general.id, 'n' + i));
  sdb.exec('BEGIN');
  for (const m of stash) for (let j = 0; j < 10; j++) ins.run(carol.id, BigInt(m.id), general.id, 't' + j, Date.now());
  sdb.exec('COMMIT');
  assert.equal(uses(), 1000);
  const extra = await post(carol, general.id, 'one too many');
  assert.equal((await tag(carol, general.id, extra, ['more'])).body?.error, 'limit_reached', 'at the ceiling');
  assert.equal((await tag(carol, general.id, stash[0], ['t0', 't1'])).status, 200, 'taking some off is fine');
  assert.equal((await tag(carol, general.id, extra, ['more'])).status, 200, 'and makes room');
  const vault = await w.channel(alice, g.id, 'vault');
  const locked = await post(alice, vault.id, 'locked away');
  sdb.prepare('DELETE FROM message_tags WHERE user_id = ? AND message_id = ?').run(carol.id, BigInt(stash[1].id));
  for (let j = 0; j < 10; j++) ins.run(carol.id, BigInt(locked.id), vault.id, 'v' + j, Date.now());
  for (let j = 2; j < 9; j++) ins.run(carol.id, BigInt(stash[0].id), general.id, 't' + j, Date.now()); // back up to the ceiling
  assert.equal(uses(), 1000);
  assert.ok((await call('PUT', `/api/channels/${vault.id}/overwrites/${carol.id}`, { ...as(alice), body: { type: 'member', allow: [], deny: ['view_channel'] } })).status < 300);
  assert.equal((await tag(carol, general.id, stash[1], ['back'])).status, 200, 'out-of-reach uses make way');
  assert.equal(sdb.prepare('SELECT COUNT(*) AS n FROM message_tags WHERE user_id = ? AND message_id = ?').get(carol.id, BigInt(locked.id)).n, 0, 'they were cleared');
  assert.equal(uses(), 991);
  // a refusal at the ceiling changes nothing: the clean-up is rolled back with it
  ins.run(carol.id, BigInt(locked.id), vault.id, 'w0', Date.now()); // one use out of reach
  for (let j = 0; j < 8; j++) ins.run(carol.id, BigInt(stash[1].id), general.id, 'b' + j, Date.now());
  assert.equal(uses(), 1000);
  assert.equal((await tag(carol, general.id, extra, ['more', 'x1', 'x2'])).body?.error, 'limit_reached', 'clearing one would not make room for two');
  assert.equal(uses(), 1000, 'nothing was cleared');
  assert.equal(sdb.prepare('SELECT COUNT(*) AS n FROM message_tags WHERE user_id = ? AND message_id = ?').get(carol.id, BigInt(locked.id)).n, 1, 'the use out of reach is still there');
  assert.deepEqual(sdb.prepare('SELECT tag FROM message_tags WHERE user_id = ? AND message_id = ?').all(carol.id, BigInt(extra.id)).map((r) => r.tag), ['more'], 'and the message is as it was');

  console.log('tags check passed');
} finally {
  await w?.closeStreams();
  app?.close?.();
  rmDir(dir);
}
