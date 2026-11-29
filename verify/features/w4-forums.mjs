// Acceptance check for FEATURES.md 3.16.3 (forums).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep, ISO } from './_kit.mjs';

const dir = tmpDir('w4-forums');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'threads', 'overwrites', 'forums'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Help Desk', bob, carol, dave);
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const mod = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Janitor', permissions: ['manage_threads'] } })).body;
  assert.equal(mod.permissions.includes('manage_threads'), true, 'manage_threads is a known permission');
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${mod.id}`, { token: alice.token })).status, 204);
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol);
  const forum = await w.channel(alice, g.id, 'help', 'forum');
  assert.equal(forum.type, 'forum', 'forum channel type is registered');
  const settings = (u, cid = forum.id) => call('GET', `/api/channels/${cid}/forum`, { token: u.token });
  const saveSettings = (u, body, cid = forum.id) => call('PUT', `/api/channels/${cid}/forum`, { token: u.token, body });
  const newPost = (u, body, cid = forum.id) => call('POST', `/api/channels/${cid}/posts`, { token: u.token, body });
  const posts = (u, q = '', cid = forum.id) => call('GET', `/api/channels/${cid}/posts${q}`, { token: u.token });
  const ids = (r) => r.body.posts.map((p) => p.id);
  const tid = () => count("SELECT COUNT(*) AS n FROM channels WHERE type = 'thread'");

  // ---- forum channels carry no messages of their own ----
  let r = await call('GET', `/api/channels/${forum.id}/messages`, { token: alice.token }); assert.equal(r.status, 400); assert.equal(r.body.error, 'not_text_channel');
  assert.equal((await w.send(alice, forum.id, 'hello')).body.error, 'not_text_channel');

  // ---- settings: defaults, validation, permissions ----
  r = await settings(carol);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.forum_id, forum.id); assert.equal(r.body.guidelines, ''); assert.equal(r.body.default_sort, 'activity'); assert.strictEqual(r.body.require_tag, false); assert.deepEqual(r.body.tags, []);
  assert.equal((await settings(eve)).status, 404, 'outsiders get 404');
  assert.equal((await saveSettings(carol, { guidelines: 'x', default_sort: 'activity', require_tag: false, tags: [] })).status, 403, 'PUT needs manage_channels');
  const base = { guidelines: 'Be kind', default_sort: 'created', require_tag: false, tags: [{ name: 'bug', emoji: '🐛' }, { name: 'idea', emoji: null }] };
  for (const [label, patch] of [['guidelines over 1000', { guidelines: 'g'.repeat(1001) }], ['bad sort', { default_sort: 'newest' }], ['tag name empty', { tags: [{ name: '  ', emoji: null }] }],
    ['tag name over 20', { tags: [{ name: 'n'.repeat(21), emoji: null }] }], ['emoji not an emoji', { tags: [{ name: 'a', emoji: 'abc' }] }], ['two emoji', { tags: [{ name: 'a', emoji: '🐛🐛' }] }],
    ['over 20 tags', { tags: Array.from({ length: 21 }, (_, i) => ({ name: 't' + i, emoji: null })) }], ['tags not a list', { tags: 'bug' }], ['require_tag not boolean', { require_tag: 'yes' }]]) {
    r = await saveSettings(alice, { ...base, ...patch });
    assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_settings', label);
  }
  assert.equal((await settings(alice)).body.tags.length, 0, 'rejected saves change nothing');
  assert.equal((await saveSettings(alice, { ...base, guidelines: 'g'.repeat(1000), tags: Array.from({ length: 20 }, (_, i) => ({ name: 'tag' + i, emoji: null })) })).status, 200, 'limits are inclusive');
  w.bus.clear();
  r = await saveSettings(alice, base);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.guidelines, 'Be kind'); assert.equal(r.body.default_sort, 'created'); assert.equal(r.body.tags.length, 2);
  assert.deepEqual(r.body.tags.map((t) => [t.name, t.emoji]), [['bug', '🐛'], ['idea', null]], 'tags keep their order');
  assert.ok(r.body.tags.every((t) => typeof t.id === 'string' && t.id), 'tags created without id get one');
  const [tBug, tIdea] = r.body.tags;
  const su = w.seen((p) => p.t === 'FORUM_SETTINGS_UPDATE')[0];
  assert.ok(su && su.guild_id === g.id && su.d.guild_id === g.id && su.d.forum_id === forum.id && su.d.default_sort === 'created' && su.d.tags.length === 2, 'FORUM_SETTINGS_UPDATE { guild_id, ...settings } to the guild');
  await C.next((f) => f.t === 'FORUM_SETTINGS_UPDATE' && f.d.forum_id === forum.id);
  // tags with an id are kept, tags without are created, missing ones are deleted
  r = await saveSettings(alice, { ...base, tags: [{ id: tBug.id, name: 'bug!', emoji: '🐞' }, { name: 'docs', emoji: null }] });
  assert.equal(r.status, 200); assert.equal(r.body.tags[0].id, tBug.id, 'known tag id is kept'); assert.equal(r.body.tags[0].name, 'bug!'); assert.notEqual(r.body.tags[1].id, tIdea.id);
  const tDocs = r.body.tags[1];
  assert.equal(count('SELECT COUNT(*) AS n FROM forum_tags WHERE forum_id = ?', forum.id), 2, 'the missing tag is deleted');
  assert.equal(count('SELECT COUNT(*) AS n FROM forum_tags WHERE id = ?', tIdea.id), 0);
  const readyForum = (await w.stream(carol)).ready.d.guilds.find((x) => x.id === g.id);
  assert.equal(readyForum.forum_settings[forum.id].default_sort, 'created', 'guildExtras: forum_settings by forum id');
  assert.equal(readyForum.forum_settings[forum.id].tags.length, 2);
  assert.ok(app.store.getChannel(forum.id), 'forum still exists');
  const textCh = await w.channel(alice, g.id, 'plain');
  assert.ok((await saveSettings(alice, base, textCh.id)).status >= 400, 'a text channel has no forum settings');
  assert.ok((await newPost(alice, { name: 'x', content: 'y', tag_ids: [] }, textCh.id)).status >= 400, 'and no posts');

  // ---- creating posts ----
  const before = tid();
  const bad = async (label, body, code = 'invalid_post') => {
    const x = await newPost(dave, body); assert.equal(x.status, 400, label); assert.equal(x.body.error, code, label);
  };
  await bad('empty name', { name: ' ', content: 'c', tag_ids: [] }); await bad('name over 100', { name: 'n'.repeat(101), content: 'c', tag_ids: [] });
  await bad('empty content', { name: 'n', content: '', tag_ids: [] }); await bad('content over 2000', { name: 'n', content: 'c'.repeat(2001), tag_ids: [] });
  await bad('foreign tag', { name: 'n', content: 'c', tag_ids: ['424242'] }); await bad('tag_ids not a list', { name: 'n', content: 'c', tag_ids: 'x' });
  assert.equal(tid(), before, 'failed posts leave no thread behind');
  const other = await w.channel(alice, g.id, 'other-forum', 'forum');
  const otherTag = (await saveSettings(alice, { guidelines: '', default_sort: 'activity', require_tag: false, tags: [{ name: 'alien', emoji: null }] }, other.id)).body.tags[0];
  await bad('a tag of another forum', { name: 'n', content: 'c', tag_ids: [otherTag.id] });
  const six = (await saveSettings(alice, { ...base, tags: Array.from({ length: 6 }, (_, i) => ({ name: 'six' + i, emoji: null })) })).body.tags;
  await bad('over 5 tags', { name: 'n', content: 'c', tag_ids: six.map((t) => t.id) });
  const keep = (await saveSettings(alice, { ...base, tags: [{ id: tBug.id, name: 'bug', emoji: '🐛' }, { id: tDocs.id, name: 'docs', emoji: null }, { name: 'help', emoji: null }] })).body.tags;
  const [kBug, kDocs, kHelp] = keep;
  assert.equal(kBug.id, tBug.id);
  assert.equal(await (async () => { r = await saveSettings(alice, { ...base, require_tag: true, tags: keep }); return r.status; })(), 200);
  await bad('no tag while require_tag', { name: 'n', content: 'c', tag_ids: [] }, 'tag_required');
  assert.equal((await saveSettings(alice, { ...base, require_tag: false, tags: keep })).status, 200);

  w.bus.clear();
  const long = 'L'.repeat(500);
  r = await newPost(dave, { name: '  First question  ', content: long, tag_ids: [kBug.id, kHelp.id] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const p1 = r.body;
  assert.deepEqual(Object.keys(p1).sort(), ['created_at', 'creator', 'first_message', 'forum_id', 'guild_id', 'id', 'last_message_at', 'message_count', 'name', 'pinned', 'tag_ids']);
  assert.equal(p1.name, 'First question', 'names are trimmed'); assert.equal(p1.forum_id, forum.id); assert.equal(p1.guild_id, g.id);
  assert.deepEqual(p1.creator, { id: dave.id, username: 'dave' }); assert.match(p1.created_at, ISO); assert.match(p1.last_message_at, ISO);
  assert.strictEqual(p1.pinned, false); assert.deepEqual([...p1.tag_ids].sort(), [kBug.id, kHelp.id].sort());
  assert.ok(p1.message_count === 0 || p1.message_count === 1, 'the opening message may or may not be counted: ' + p1.message_count);
  assert.equal(p1.first_message.content, long.slice(0, 300), 'first_message.content is the first 300 chars'); assert.ok(p1.first_message.id);
  const thread = app.store.getChannel(p1.id);
  assert.equal(thread.type, 'thread'); assert.equal(thread.parent_id, forum.id); assert.equal(thread.guild_id, g.id, 'a post is a thread channel under the forum');
  const cc = w.seen((p) => p.t === 'CHANNEL_CREATE' && p.d.id === p1.id)[0];
  assert.ok(cc && cc.guild_id === g.id && cc.d.type === 'thread', 'CHANNEL_CREATE for the thread');
  const fc = w.seen((p) => p.t === 'FORUM_POST_CREATE')[0];
  assert.ok(fc && fc.guild_id === g.id && fc.d.post.id === p1.id, 'FORUM_POST_CREATE { post } to the guild');
  await C.next((f) => f.t === 'FORUM_POST_CREATE' && f.d.post.id === p1.id); await C.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === p1.id);
  const inside = (await call('GET', `/api/channels/${p1.id}/messages`, { token: carol.token })).body;
  assert.equal(inside.length, 1, 'the body is the first message of the thread'); assert.equal(inside[0].content, long); assert.equal(inside[0].author.id, dave.id); assert.equal(inside[0].id, p1.first_message.id);
  assert.ok(!(await call('GET', `/api/guilds/${g.id}/channels`, { token: carol.token })).body.some((c) => c.id === p1.id), 'posts are threads, not listed channels');

  // ---- posts go through every validateMessage rule ----
  assert.equal((await call('PUT', `/api/channels/${forum.id}/overwrites/${carol.id}`, { token: alice.token, body: { type: 'member', allow: [], deny: ['send_messages'] } })).status, 200);
  const t0 = tid();
  r = await newPost(carol, { name: 'Muted', content: 'I cannot send', tag_ids: [] });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'send_messages denied on the forum blocks posting');
  assert.equal(tid(), t0, 'and no orphan thread remains');
  assert.equal((await call('DELETE', `/api/channels/${forum.id}/overwrites/${carol.id}`, { token: alice.token })).status, 204);

  // ---- bumping, ordering, filtering ----
  await sleep(25);
  const p2 = (await newPost(carol, { name: 'Second', content: 'two', tag_ids: [kDocs.id] })).body;
  await sleep(25);
  const p3 = (await newPost(bob, { name: 'Third', content: 'three', tag_ids: [] })).body;
  await sleep(25);
  w.bus.clear();
  const base1 = p1.message_count;
  assert.equal((await w.send(carol, p1.id, 'a reply')).status, 201);
  const fu = w.seen((p) => p.t === 'FORUM_POST_UPDATE' && p.d.post.id === p1.id)[0];
  assert.ok(fu && fu.guild_id === g.id, 'FORUM_POST_UPDATE to the guild after a reply');
  assert.equal(fu.d.post.message_count, base1 + 1, 'message_count bumps by one'); assert.ok(Date.parse(fu.d.post.last_message_at) > Date.parse(p1.last_message_at), 'last_message_at moves');
  await B.next((f) => f.t === 'FORUM_POST_UPDATE' && f.d.post.id === p1.id);
  r = await posts(carol, '?sort=activity'); assert.equal(r.status, 200);
  assert.deepEqual(ids(r), [p1.id, p3.id, p2.id], 'activity sort: most recently active first');
  assert.deepEqual(ids(await posts(carol, '?sort=created')), [p3.id, p2.id, p1.id], 'created sort: newest first');
  assert.deepEqual(ids(await posts(carol)), [p3.id, p2.id, p1.id], 'default sort comes from the settings (created)');
  assert.equal((await saveSettings(alice, { ...base, default_sort: 'activity', tags: keep })).status, 200);
  assert.deepEqual(ids(await posts(carol)), [p1.id, p3.id, p2.id], 'and follows a change of the setting');
  assert.deepEqual(ids(await posts(carol, `?tag_id=${kDocs.id}`)), [p2.id], 'tag filter');
  assert.deepEqual(ids(await posts(carol, '?limit=2')), [p1.id, p3.id], 'limit');
  r = await posts(carol, '?limit=500'); assert.equal(r.status, 200); assert.ok(r.body.posts.length <= 50);
  assert.equal((await posts(eve)).status, 404, 'outsiders get 404');
  const listed = (await posts(carol)).body.posts.find((p) => p.id === p1.id);
  assert.equal(listed.message_count, base1 + 1); assert.equal(listed.name, 'First question');

  // ---- patching: name/tags (creator or manage_threads), pinned (manage_threads) ----
  const patch = (u, id, body) => call('PATCH', `/api/posts/${id}`, { token: u.token, body });
  assert.equal((await patch(carol, p1.id, { name: 'hijack' })).status, 403, 'neither creator nor manager');
  assert.equal((await patch(eve, p1.id, { name: 'hijack' })).status, 404);
  assert.equal((await patch(dave, '99999999', { name: 'x' })).status, 404, 'unknown post');
  w.bus.clear();
  r = await patch(dave, p1.id, { name: 'Renamed', tag_ids: [kDocs.id] });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.name, 'Renamed'); assert.deepEqual(r.body.tag_ids, [kDocs.id]);
  assert.ok(w.seen((p) => p.t === 'FORUM_POST_UPDATE' && p.d.post.id === p1.id && p.d.post.name === 'Renamed').length >= 1, 'FORUM_POST_UPDATE after a patch');
  assert.deepEqual(ids(await posts(carol, `?tag_id=${kDocs.id}`)).sort(), [p1.id, p2.id].sort(), 'tag edits move the post between filters');
  assert.equal((await patch(dave, p1.id, { name: '' })).body.error, 'invalid_post'); assert.equal((await patch(dave, p1.id, { tag_ids: six.map((t) => t.id) })).status, 400);
  assert.equal((await patch(bob, p1.id, { name: 'Moderated' })).status, 200, 'manage_threads can edit any post');
  r = await patch(dave, p1.id, { pinned: true }); assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'even the creator cannot pin');
  r = await patch(bob, p3.id, { pinned: true }); assert.equal(r.status, 200); assert.strictEqual(r.body.pinned, true);
  assert.deepEqual(ids(await posts(carol)), [p3.id, p1.id, p2.id], 'pinned posts come first');
  assert.equal((await patch(bob, p3.id, { pinned: false })).body.pinned, false);

  // ---- tag removal reaches posts ----
  assert.equal((await saveSettings(alice, { ...base, default_sort: 'activity', tags: [{ id: kBug.id, name: 'bug', emoji: '🐛' }, { id: kHelp.id, name: 'help', emoji: null }] })).status, 200);
  assert.ok(!(await posts(carol)).body.posts.some((p) => p.tag_ids.includes(kDocs.id)), 'a deleted tag disappears from posts');
  assert.equal(count('SELECT COUNT(*) AS n FROM forum_post_tags WHERE tag_id = ?', kDocs.id), 0);

  // ---- private forum ----
  assert.equal((await call('PUT', `/api/channels/${other.id}/overwrites/${g.id}`, { token: alice.token, body: { type: 'everyone', allow: [], deny: ['view_channel'] } })).status, 200);
  assert.equal((await newPost(carol, { name: 'n', content: 'c', tag_ids: [] }, other.id)).status, 404, 'a hidden forum cannot be posted to');
  assert.equal((await posts(carol, '', other.id)).status, 404, 'listed'); assert.equal((await settings(carol, other.id)).status, 404, 'or configured');
  const secretPost = (await newPost(alice, { name: 'staff only', content: 'psst', tag_ids: [] }, other.id)).body;
  assert.equal((await call('GET', `/api/channels/${secretPost.id}/messages`, { token: carol.token })).status, 404, 'its posts are hidden too');

  // ---- threads still work next to forums ----
  const okMsg = await w.msg(alice, g.general.id, 'thread root');
  r = await call('POST', `/api/channels/${g.general.id}/messages/${okMsg.id}/threads`, { token: alice.token, body: { name: 'regular thread' } });
  assert.equal(r.status, 201, 'the threads feature is unaffected'); assert.equal((await call('GET', `/api/channels/${g.general.id}/threads`, { token: alice.token })).body.length, 1, 'and only lists its own threads');

  // ---- delete ----
  assert.equal((await call('DELETE', `/api/posts/${p2.id}`, { token: dave.token })).status, 403, 'not the creator, no manage_threads');
  assert.equal((await call('DELETE', `/api/posts/${p2.id}`, { token: eve.token })).status, 404);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/posts/${p1.id}`, { token: dave.token })).status, 204, 'the creator deletes');
  const cd = w.seen((p) => p.t === 'CHANNEL_DELETE' && p.d.id === p1.id)[0];
  assert.ok(cd && cd.guild_id === g.id, 'CHANNEL_DELETE for the thread');
  const fd = w.seen((p) => p.t === 'FORUM_POST_DELETE')[0];
  assert.deepEqual(fd && fd.d, { id: p1.id, forum_id: forum.id, guild_id: g.id }, 'FORUM_POST_DELETE { id, forum_id, guild_id }');
  await A.next((f) => f.t === 'FORUM_POST_DELETE' && f.d.id === p1.id);
  assert.equal(app.store.getChannel(p1.id), null, 'the thread channel is gone'); assert.equal(count('SELECT COUNT(*) AS n FROM forum_posts WHERE thread_id = ?', p1.id), 0);
  assert.ok(!ids(await posts(carol)).includes(p1.id));
  assert.equal((await call('DELETE', `/api/posts/${p3.id}`, { token: bob.token })).status, 204, 'manage_threads deletes any post');

  // ---- cascade ----
  assert.ok(count('SELECT COUNT(*) AS n FROM forum_posts WHERE forum_id = ?', forum.id) >= 1);
  assert.equal((await call('DELETE', `/api/channels/${forum.id}`, { token: alice.token })).status, 204);
  for (const t of ['forum_posts', 'forum_tags', 'forum_settings']) assert.equal(count(`SELECT COUNT(*) AS n FROM ${t} WHERE forum_id = ?`, forum.id), 0, 'deleting the forum removes ' + t);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM forum_posts'), 0); assert.equal(count('SELECT COUNT(*) AS n FROM forum_tags'), 0); assert.equal(count('SELECT COUNT(*) AS n FROM forum_post_tags'), 0);

  console.log('w4-forums check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
