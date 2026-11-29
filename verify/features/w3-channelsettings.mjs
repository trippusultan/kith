// Acceptance check for FEATURES.md 3.15.7 (channelsettings).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('w3-channelsettings');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['channelsettings', 'moderation'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Layout', bob, carol, dave);
  const g2 = await w.guild(alice, 'Other');
  const general = g.general; const second = await w.channel(alice, g.id, 'second'); const third = await w.channel(alice, g.id, 'third');
  const lounge = await w.channel(alice, g.id, 'lounge', 'voice');
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const builders = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Builders', permissions: ['manage_channels'] } })).body;
  const janitors = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Janitors', permissions: ['manage_messages'] } })).body;
  await call('PUT', `/api/guilds/${g.id}/members/${carol.id}/roles/${builders.id}`, { token: alice.token });
  await call('PUT', `/api/guilds/${g.id}/members/${dave.id}/roles/${janitors.id}`, { token: alice.token });
  const A = await w.stream(alice); const B = await w.stream(bob); const E = await w.stream(eve);
  const settings = (u, cid, body) => call('PATCH', `/api/channels/${cid}/settings`, { token: u.token, body });
  const isMeta = (f) => f.t === 'GUILD_CHANNEL_META_UPDATE' && f.d.guild_id === g.id;

  // ---- READY defaults ----
  const gx0 = A.ready.d.guilds.find((x) => x.id === g.id);
  assert.ok(Array.isArray(gx0.categories), 'READY guild entries carry categories'); assert.equal(typeof gx0.channel_meta, 'object', '... and channel_meta');

  // ---- settings: permissions and shape ----
  const body = { topic: 'Welcome aboard', slowmode: 0, category_id: null };
  assert.equal((await settings(bob, general.id, body)).status, 403, 'plain members cannot');
  assert.equal((await settings(dave, general.id, body)).status, 403, 'manage_messages is not manage_channels');
  assert.equal((await settings(eve, general.id, body)).status, 404, 'outsiders get 404');
  assert.equal((await call('PATCH', `/api/channels/${general.id}/settings`, { body })).status, 401);
  w.bus.clear();
  let r = await settings(carol, general.id, body);
  assert.equal(r.status, 200, 'manage_channels through a role');
  assert.deepEqual(r.body, { channel_id: general.id, topic: 'Welcome aboard', slowmode: 0, category_id: null });
  const ev = w.seen((p) => p.t === 'GUILD_CHANNEL_META_UPDATE')[0];
  assert.ok(ev && ev.guild_id === g.id && ev.d.guild_id === g.id, 'GUILD_CHANNEL_META_UPDATE goes to the guild');
  assert.deepEqual(ev.d.channel_meta[general.id], { topic: 'Welcome aboard', slowmode: 0, category_id: null });
  assert.ok(Array.isArray(ev.d.categories));
  await B.next(isMeta); await E.none((f) => f.t === 'GUILD_CHANNEL_META_UPDATE', 300);
  assert.equal((await settings(alice, lounge.id, { topic: 'Voice topic', slowmode: 0, category_id: null })).status, 200, 'voice channels too');

  // ---- settings: validation ----
  const bad = async (b) => { const x = await settings(alice, general.id, b); assert.equal(x.status, 400, JSON.stringify(b)); assert.equal(x.body.error, 'invalid_settings', JSON.stringify(b)); };
  await bad({ topic: 't'.repeat(1025), slowmode: 0, category_id: null });
  await bad({ topic: 'x', slowmode: 7, category_id: null });
  await bad({ topic: 'x', slowmode: -5, category_id: null });
  await bad({ topic: 'x', slowmode: 21601, category_id: null });
  await bad({ topic: 'x', slowmode: 0, category_id: '123456789' });
  assert.equal((await settings(alice, general.id, { topic: 't'.repeat(1024), slowmode: 21600, category_id: null })).status, 200, 'the largest topic and slowmode are fine');
  assert.equal((await settings(alice, general.id, { topic: '', slowmode: 7200, category_id: null })).status, 200);
  assert.equal((await settings(alice, general.id, { topic: 'Welcome aboard', slowmode: 0, category_id: null })).status, 200);

  // ---- categories ----
  const mkCat = (u, name, gid = g.id) => call('POST', `/api/guilds/${gid}/categories`, { token: u.token, body: { name } });
  assert.equal((await mkCat(bob, 'Nope')).status, 403); assert.equal((await mkCat(eve, 'Nope')).status, 404);
  assert.equal((await mkCat(alice, '')).status, 400, 'empty name'); assert.equal((await mkCat(alice, 'c'.repeat(101))).status, 400, 'name over 100');
  w.bus.clear();
  r = await mkCat(carol, 'Text');
  assert.equal(r.status, 201); assert.equal(r.body.name, 'Text'); assert.ok(r.body.id);
  const text = r.body;
  const e2 = w.seen((p) => p.t === 'GUILD_CHANNEL_META_UPDATE')[0];
  assert.ok(e2 && e2.d.categories.some((c) => c.id === text.id && c.name === 'Text'), 'creating a category dispatches the new list');
  const voice = (await mkCat(alice, 'Voice')).body;
  const foreign = (await mkCat(alice, 'Foreign', g2.id)).body;
  assert.equal((await settings(alice, general.id, { topic: 'x', slowmode: 0, category_id: foreign.id })).body.error, 'invalid_settings', 'a category of another guild is invalid');
  r = await call('PATCH', `/api/categories/${text.id}`, { token: alice.token, body: { name: 'Chat', position: 4 } });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'Chat'); assert.equal(r.body.position, 4);
  assert.equal((await call('PATCH', `/api/categories/${text.id}`, { token: bob.token, body: { name: 'Hack', position: 0 } })).status, 403);
  assert.equal((await call('PATCH', `/api/categories/${text.id}`, { token: eve.token, body: { name: 'Hack', position: 0 } })).status, 404);
  assert.equal((await call('PATCH', '/api/categories/123456789', { token: alice.token, body: { name: 'Hack', position: 0 } })).status, 404, 'unknown category');
  await B.next((f) => isMeta(f) && f.d.categories.some((c) => c.name === 'Chat'));

  // ---- assigning channels to a category, then deleting the category ----
  r = await settings(alice, second.id, { topic: '', slowmode: 0, category_id: text.id });
  assert.equal(r.status, 200); assert.equal(r.body.category_id, text.id);
  await settings(alice, third.id, { topic: 'Third', slowmode: 0, category_id: text.id });
  const B2 = await w.stream(bob); const gx = B2.ready.d.guilds.find((x) => x.id === g.id);
  assert.equal(gx.categories.length, 2); assert.equal(gx.channel_meta[second.id].category_id, text.id); assert.equal(gx.channel_meta[third.id].topic, 'Third');
  assert.deepEqual(gx.channel_meta[general.id], { topic: 'Welcome aboard', slowmode: 0, category_id: null });
  assert.equal((await call('DELETE', `/api/categories/${voice.id}`, { token: bob.token })).status, 403);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/categories/${text.id}`, { token: carol.token })).status, 204);
  const e3 = w.seen((p) => p.t === 'GUILD_CHANNEL_META_UPDATE')[0];
  assert.ok(e3 && !e3.d.categories.some((c) => c.id === text.id) && e3.d.channel_meta[second.id].category_id === null && e3.d.channel_meta[third.id].category_id === null, 'its channels become uncategorised');
  assert.equal(count('SELECT COUNT(*) AS n FROM categories WHERE id = ?', text.id), 0);

  // ---- channel order ----
  const order = (u, arr) => call('PUT', `/api/guilds/${g.id}/channel-order`, { token: u.token, body: arr });
  const want = [lounge, third, general, second].map((c, i) => ({ id: c.id, position: i, category_id: c === third ? voice.id : null }));
  assert.equal((await order(bob, want)).status, 403); assert.equal((await order(eve, want)).status, 404);
  w.bus.clear();
  r = await order(carol, want); assert.ok(r.status >= 200 && r.status < 300, 'reorder: ' + r.status + JSON.stringify(r.body));
  const listed = (await call('GET', `/api/guilds/${g.id}/channels`, { token: bob.token })).body;
  assert.deepEqual(listed.map((c) => c.id), want.map((c) => c.id), 'the channel list follows the new order');
  assert.deepEqual(listed.map((c) => c.position), [0, 1, 2, 3]);
  const e4 = w.seen((p) => p.t === 'GUILD_CHANNEL_META_UPDATE').pop();
  assert.ok(e4 && e4.d.channel_meta[third.id].category_id === voice.id, 'the category move is dispatched');
  assert.equal(e4.d.channel_meta[third.id].topic, 'Third', 'moving keeps the topic');

  // ---- slowmode ----
  const slow = await w.channel(alice, g.id, 'slow');
  assert.equal((await settings(alice, slow.id, { topic: '', slowmode: 5, category_id: null })).status, 200);
  assert.equal((await w.send(bob, slow.id, 'first')).status, 201, 'the first message is free');
  r = await w.send(bob, slow.id, 'second');
  assert.equal(r.status, 429); assert.equal(r.body.error, 'slowmode'); assert.ok(typeof r.body.retry_after === 'number' && r.body.retry_after > 0 && r.body.retry_after <= 5, 'retry_after in seconds');
  assert.equal((await w.send(bob, general.id, 'elsewhere one')).status, 201); assert.equal((await w.send(bob, general.id, 'elsewhere two')).status, 201, 'other channels are not slowed');
  for (const u of [alice, carol, dave]) { assert.equal((await w.send(u, slow.id, 'a')).status, 201); assert.equal((await w.send(u, slow.id, 'b')).status, 201, u.name + ' is exempt'); }
  await sleep(5400);
  assert.equal((await w.send(bob, slow.id, 'after the wait')).status, 201, 'allowed again after the delay');
  assert.equal((await settings(alice, slow.id, { topic: '', slowmode: 0, category_id: null })).status, 200);
  assert.equal((await w.send(bob, slow.id, 'free one')).status, 201); assert.equal((await w.send(bob, slow.id, 'free two')).status, 201, 'slowmode 0 turns it off');

  // ---- cleanup ----
  assert.ok(count('SELECT COUNT(*) AS n FROM channel_meta WHERE channel_id = ?', slow.id) >= 0);
  assert.equal(app.store.deleteChannel(third.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM channel_meta WHERE channel_id = ?', third.id), 0, 'deleting a channel removes its meta');
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM categories WHERE guild_id = ?', g.id), 0, 'deleting a guild removes its categories');
  assert.equal(count('SELECT COUNT(*) AS n FROM channel_meta WHERE channel_id = ?', general.id), 0, '... and channel meta');

  console.log('w3-channelsettings check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
