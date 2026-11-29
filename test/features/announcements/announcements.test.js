import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../server/index.js';
import { tmpDir, rmDir, world } from '../../../verify/features/_kit.mjs';
import { composerReason, crosspostLabel, canPublish, followGuilds, followChannels, LOCK_REASON } from '../../../client/features/announcements.js';

test('announcements: channel type, follows and crossposting end to end', async () => {
  const dir = tmpDir('ann-unit');
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'announcements'] });
  const w = await world(app);
  try {
    const { call } = w;
    const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const zed = await w.reg('zed'); const eve = await w.reg('eve');
    const g1 = await w.guild(alice, 'Newsroom', bob, carol, zed);
    const g2 = await w.guild(zed, 'Subscribers', bob);
    const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
    const mod = (await call('POST', `/api/guilds/${g1.id}/roles`, { token: alice.token, body: { name: 'Mod', permissions: ['manage_messages', 'manage_webhooks'] } })).body;
    assert.equal((await call('PUT', `/api/guilds/${g1.id}/members/${bob.id}/roles/${mod.id}`, { token: alice.token })).status, 204);
    const Z = await w.stream(zed); const A = await w.stream(alice); const C = await w.stream(carol);
    const msgs = async (u, cid) => (await call('GET', `/api/channels/${cid}/messages?limit=50`, { token: u.token })).body;
    const follow = (u, src, dst) => call('POST', `/api/channels/${src}/followers`, { token: u.token, body: { channel_id: dst } });
    const publish = (u, cid, mid) => call('POST', `/api/channels/${cid}/messages/${mid}/crosspost`, { token: u.token });

    // ---- channel type and posting rights ----
    let r = await call('POST', `/api/guilds/${g1.id}/channels`, { token: alice.token, body: { name: 'news', type: 'announcement' } });
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.type, 'announcement');
    const news = r.body;
    const feed = await w.channel(alice, g1.id, 'feed'); const inbox = await w.channel(zed, g2.id, 'inbox'); const inbox2 = await w.channel(zed, g2.id, 'inbox-two');
    const voice = await w.channel(alice, g1.id, 'vc', 'voice');
    r = await w.send(carol, news.id, 'carol tries');
    assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'plain members cannot post in announcement channels');
    assert.equal((await w.send(alice, news.id, 'owner post')).status, 201, 'the owner can');
    assert.equal((await w.send(bob, news.id, 'moderator post')).status, 201, 'manage_messages holders can');
    assert.equal((await w.send(carol, feed.id, 'ordinary channel')).status, 201, 'text channels are unaffected');
    assert.equal((await call('GET', `/api/channels/${news.id}/messages`, { token: carol.token })).status, 200, 'everyone can read');
    assert.equal((await call('POST', `/api/channels/${news.id}/typing`, { token: carol.token })).status, 204, 'announcement is a text type: typing works');
    const plain = await w.msg(carol, feed.id, 'plain');
    assert.strictEqual(plain.published, false, 'every message carries published'); assert.strictEqual(plain.crosspost_from, null, 'and crosspost_from');

    // ---- follows: create ----
    r = await follow(carol, news.id, feed.id); assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'needs manage_webhooks in the target guild');
    assert.equal((await follow(eve, news.id, feed.id)).status, 404, 'outsiders get 404');
    r = await follow(alice, news.id, inbox.id); assert.equal(r.status, 404, 'target in a guild the caller is not in is invisible (404)');
    r = await follow(alice, feed.id, news.id); assert.equal(r.status, 400); assert.equal(r.body.error, 'not_announcement', 'source must be an announcement channel');
    assert.equal((await follow(alice, news.id, voice.id)).status, 400, 'target must be a text channel');
    assert.equal((await follow(alice, news.id, news.id)).status, 400, 'an announcement channel is not a text target');
    assert.equal((await follow(alice, news.id, '99999999')).status, 404, 'unknown target');
    assert.equal((await follow(bob, news.id, inbox.id)).body.error, 'forbidden', 'a member without manage_webhooks in the target guild');
    r = await follow(alice, news.id, feed.id);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(r.body).sort(), ['guild_id', 'id', 'source_channel_id', 'target_channel_id']);
    assert.equal(r.body.source_channel_id, news.id); assert.equal(r.body.target_channel_id, feed.id); assert.equal(r.body.guild_id, g1.id, 'guild_id is the target channel guild');
    const f1 = r.body;
    r = await follow(alice, news.id, feed.id); assert.equal(r.status, 409); assert.equal(r.body.error, 'already_following');
    r = await follow(zed, news.id, inbox.id); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.guild_id, g2.id, 'cross-guild follow: guild_id of the target');
    const f2 = r.body;
    assert.equal((await follow(zed, news.id, inbox2.id)).status, 201, 'several targets per source');
    const rowF = app.store.db.prepare('SELECT * FROM channel_follows WHERE id = ?').get(f1.id);
    assert.equal(rowF.source_channel_id, news.id); assert.equal(rowF.target_channel_id, feed.id); assert.equal(rowF.creator_id, alice.id);

    // ---- follows: list and delete ----
    r = await call('GET', `/api/channels/${news.id}/followers`, { token: bob.token });
    assert.equal(r.status, 200); assert.equal(r.body.length, 3, 'all follows of the source are listed'); assert.ok(r.body.some((f) => f.id === f1.id && f.target_channel_id === feed.id));
    assert.equal((await call('GET', `/api/channels/${news.id}/followers`, { token: carol.token })).status, 403, 'listing needs manage_webhooks in the source guild');
    assert.equal((await call('GET', `/api/channels/${news.id}/followers`, { token: zed.token })).status, 403, 'a target-side manager cannot list');
    assert.equal((await call('GET', `/api/channels/${news.id}/followers`, { token: eve.token })).status, 404);
    assert.equal((await call('DELETE', `/api/follows/${f1.id}`, { token: carol.token })).status, 403, 'neither side: forbidden');
    assert.equal((await call('DELETE', `/api/follows/${f2.id}`, { token: alice.token })).status, 204, 'a source guild manager can remove a follow');
    assert.equal((await call('DELETE', `/api/follows/${f2.id}`, { token: alice.token })).status, 404, 'gone');
    assert.equal((await follow(zed, news.id, inbox.id)).status, 201, 're-following works');
    const f2b = (await call('GET', `/api/channels/${news.id}/followers`, { token: alice.token })).body.find((f) => f.target_channel_id === inbox.id);
    assert.equal((await call('DELETE', `/api/follows/${f2b.id}`, { token: zed.token })).status, 204, 'a target guild manager can remove it');
    assert.equal((await follow(zed, news.id, inbox.id)).status, 201);
    assert.equal(count('SELECT COUNT(*) AS n FROM channel_follows WHERE source_channel_id = ?', news.id), 3);

    // ---- crosspost: validation ----
    const post1 = await w.msg(alice, news.id, 'Big announcement');
    const post2 = await w.msg(bob, news.id, 'Second announcement');
    r = await publish(alice, feed.id, plain.id); assert.equal(r.status, 400); assert.equal(r.body.error, 'not_announcement');
    assert.equal((await publish(carol, news.id, post1.id)).status, 403, 'neither author nor manage_messages');
    assert.equal((await publish(eve, news.id, post1.id)).status, 404);
    assert.equal((await publish(alice, news.id, '999999')).status, 404, 'unknown message');

    // ---- crosspost: effects ----
    w.bus.clear();
    r = await publish(alice, news.id, post1.id);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.id, post1.id); assert.strictEqual(r.body.published, true); assert.strictEqual(r.body.crosspost_from, null);
    const upd = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === post1.id)[0];
    assert.ok(upd && upd.guild_id === g1.id && upd.d.published === true, 'MESSAGE_UPDATE with published:true to the source guild');
    await A.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === post1.id && f.d.published === true);
    assert.equal((await publish(alice, news.id, post1.id)).body.error, 'already_published', 'cannot publish twice');
    assert.equal((await publish(alice, news.id, post1.id)).status, 400);
    const inFeed = (await msgs(alice, feed.id)).find((m) => m.content === 'Big announcement');
    const inInbox = (await msgs(zed, inbox.id)).find((m) => m.content === 'Big announcement');
    const inInbox2 = (await msgs(zed, inbox2.id)).find((m) => m.content === 'Big announcement');
    assert.ok(inFeed && inInbox && inInbox2, 'a copy lands in every follower target, even where sending is restricted');
    assert.equal(inFeed.author.id, alice.id, 'copies keep the original author as user'); assert.equal(inInbox.author.id, alice.id, 'even in a guild the author is not in');
    assert.deepEqual(inFeed.crosspost_from, { guild_id: g1.id, guild_name: 'Newsroom', channel_id: news.id, channel_name: 'news', message_id: post1.id }, 'crosspost_from decoration');
    assert.equal(inInbox.crosspost_from.guild_id, g1.id); assert.strictEqual(inInbox.published, false, 'copies are not themselves published');
    const created = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.content === 'Big announcement');
    assert.equal(created.length, 3, 'one MESSAGE_CREATE per follower target'); assert.ok(created.every((p) => p.d.crosspost_from && p.d.crosspost_from.message_id === post1.id), 'dispatched copies are decorated');
    await Z.next((f) => f.t === 'MESSAGE_CREATE' && f.d.channel_id === inbox.id && f.d.crosspost_from);
    await C.next((f) => f.t === 'MESSAGE_CREATE' && f.d.channel_id === feed.id && f.d.crosspost_from);
    assert.equal((await msgs(alice, news.id)).find((m) => m.id === post1.id).published, true, 'listing shows published');
    assert.equal((await msgs(alice, feed.id)).filter((m) => m.content === 'Big announcement').length, 1, 'exactly one copy');
    const rowC = app.store.db.prepare('SELECT * FROM crossposts WHERE message_id = ?').get(inFeed.id);
    assert.equal(rowC.source_message_id, post1.id); assert.equal(rowC.source_channel_id, news.id); assert.equal(rowC.source_guild_id, g1.id);
    assert.equal(count('SELECT COUNT(*) AS n FROM published WHERE message_id = ?', post1.id), 1);
    r = await publish(bob, news.id, post2.id);
    assert.equal(r.status, 200, 'a manage_messages holder may publish someone else\'s message'); assert.equal(r.body.published, true);
    assert.equal((await call('DELETE', `/api/follows/${f1.id}`, { token: alice.token })).status, 204);
    const post3 = await w.msg(alice, news.id, 'No longer followed in feed');
    assert.equal((await publish(alice, news.id, post3.id)).status, 200);
    assert.ok(!(await msgs(alice, feed.id)).some((m) => m.content === 'No longer followed in feed'), 'an unfollowed target gets no copy');
    assert.ok((await msgs(zed, inbox.id)).some((m) => m.content === 'No longer followed in feed'), 'remaining followers do');
    const post4 = await w.msg(alice, news.id, 'Edited later');
    assert.equal((await publish(alice, news.id, post4.id)).status, 200);

    // ---- cascades ----
    assert.equal(count('SELECT COUNT(*) AS n FROM crossposts'), 10, 'one crosspost row per copy (3 + 3 + 2 + 2)');
    assert.equal((await call('DELETE', `/api/channels/${inbox2.id}`, { token: zed.token })).status, 204);
    assert.equal(count('SELECT COUNT(*) AS n FROM channel_follows WHERE target_channel_id = ?', inbox2.id), 0, 'deleting a target channel removes its follow');
    assert.equal((await call('DELETE', `/api/channels/${news.id}/messages/${post2.id}`, { token: alice.token })).status, 204);
    assert.equal(count('SELECT COUNT(*) AS n FROM published WHERE message_id = ?', post2.id), 0, 'deleting a message removes its published row');
    assert.equal((await call('DELETE', `/api/channels/${news.id}`, { token: alice.token })).status, 204);
    assert.equal(count('SELECT COUNT(*) AS n FROM channel_follows WHERE source_channel_id = ?', news.id), 0, 'deleting the source removes follows');


  } finally {
    await w.closeStreams(); app.close(); rmDir(dir);
  }
});

test('client helpers', () => {
  assert.equal(composerReason({ type: 'announcement' }, false), LOCK_REASON);
  assert.equal(composerReason({ type: 'announcement' }, true), null);
  assert.equal(composerReason({ type: 'text' }, false), null);
  assert.equal(composerReason(undefined, false), null);
  assert.equal(crosspostLabel({ guild_name: 'Newsroom', channel_name: 'news' }), 'From Newsroom · #news');
  assert.equal(crosspostLabel(null), null);
  const ch = { type: 'announcement' };
  assert.ok(canPublish({ author: { id: 'u' }, published: false, crosspost_from: null }, ch, 'u', false));
  assert.ok(canPublish({ author: { id: 'x' }, published: false, crosspost_from: null }, ch, 'u', true));
  assert.ok(!canPublish({ author: { id: 'x' }, published: false, crosspost_from: null }, ch, 'u', false));
  assert.ok(!canPublish({ author: { id: 'u' }, published: true, crosspost_from: null }, ch, 'u', true));
  assert.ok(!canPublish({ author: { id: 'u' }, published: false }, { type: 'text' }, 'u', true));
  const guilds = new Map([['1', { id: '1', name: 'Zeta' }], ['2', { id: '2', name: 'Alpha' }], ['3', { id: '3', name: 'No' }]]);
  assert.deepEqual(followGuilds(guilds, (p, g) => g.id !== '3'), [{ value: '2', label: 'Alpha' }, { value: '1', label: 'Zeta' }]);
  const chans = new Map([['a', { id: 'a', guild_id: '1', type: 'text', name: 'b', position: 1 }], ['b', { id: 'b', guild_id: '1', type: 'text', name: 'a', position: 0 }],
    ['c', { id: 'c', guild_id: '1', type: 'voice', name: 'v' }], ['d', { id: 'd', guild_id: '2', type: 'text', name: 'x' }]]);
  assert.deepEqual(followChannels(chans, '1'), [{ value: 'b', label: '#a' }, { value: 'a', label: '#b' }]);
});

test('announcements: edge cases', async () => {
  const dir = tmpDir('ann-edge');
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'announcements'] });
  const w = await world(app);
  try {
    const { call } = w;
    const alice = await w.reg('alice'); const eve = await w.reg('eve');
    const g = await w.guild(alice, 'Src');
    const g2 = await w.guild(eve, 'Dst');
    const news = await w.channel(alice, g.id, 'news', 'announcement');
    const dst = await w.channel(eve, g2.id, 'in');
    const f = (u, src, body) => call('POST', `/api/channels/${src}/followers`, { token: u.token, body });
    assert.equal((await f(alice, news.id, {})).body.error, 'invalid_channel');
    assert.equal((await f(alice, news.id, { channel_id: 5 })).status, 400);
    assert.equal((await f(alice, g.general.id, { channel_id: g.general.id })).body.error, 'not_announcement');
    assert.equal((await call('GET', `/api/channels/${g.general.id}/followers`, { token: alice.token })).body.error, 'not_announcement');
    const ok = await f(alice, news.id, { channel_id: g.general.id });
    assert.equal(ok.status, 201);
    assert.equal((await call('DELETE', `/api/follows/${ok.body.id}`, { token: eve.token })).status, 404, 'strangers learn nothing');
    assert.equal((await call('DELETE', '/api/follows/nope', { token: alice.token })).status, 404);
    assert.equal((await f(eve, news.id, { channel_id: dst.id })).status, 404, 'source invisible to outsiders');
    // crosspost with followers whose copies survive source deletion keep the source names
    const m = await w.msg(alice, news.id, 'hello');
    assert.equal((await call('POST', `/api/channels/${news.id}/messages/${m.id}/crosspost`, { token: alice.token })).status, 200);
    assert.equal((await call('DELETE', `/api/channels/${news.id}`, { token: alice.token })).status, 204);
    const copy = (await call('GET', `/api/channels/${g.general.id}/messages`, { token: alice.token })).body.find((x) => x.content === 'hello');
    assert.equal(copy.crosspost_from.channel_name, 'news');
    assert.equal(copy.crosspost_from.guild_name, 'Src');
  } finally {
    await w.closeStreams(); app.close(); rmDir(dir);
  }
});
