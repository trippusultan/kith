// Acceptance check for FEATURES.md 3.16.12 (welcome screen and join messages).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world } from './_kit.mjs';

const dir = tmpDir('w4-welcome');
let app; let w;
try {
  // Stand-ins for the announcements and forums features, so those channel types exist without those features.
  const stubs = { name: 'type-stubs', setup(api) { api.hooks.channelTypes.announcement ??= { text: true }; api.hooks.channelTypes.forum ??= { text: false }; } };
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'welcome', stubs] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const dave = await w.reg('dave'); const erin = await w.reg('erin'); const frank = await w.reg('frank'); const gus = await w.reg('gus'); const hank = await w.reg('hank'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Greeting Hall', bob, carol);
  const g2 = await w.guild(alice, 'Untouched');
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const gen = g.general;
  const vc = await w.channel(alice, g.id, 'lounge', 'voice');
  const second = await w.channel(alice, g.id, 'second');
  const third = await w.channel(alice, g.id, 'third');
  const news = await w.channel(alice, g.id, 'news', 'announcement');
  const forum = await w.channel(alice, g.id, 'ideas', 'forum');
  const stewards = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Stewards', permissions: ['manage_guild'] } })).body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${carol.id}/roles/${stewards.id}`, { token: alice.token })).status, 204);
  const A = await w.stream(alice); const B = await w.stream(bob); const E = await w.stream(eve);

  const url = `/api/guilds/${g.id}/welcome`;
  const get = (u, gid = g.id) => call('GET', `/api/guilds/${gid}/welcome`, { token: u && u.token });
  const put = (u, welcome_screen) => call('PUT', url, { token: u && u.token, body: { welcome_screen } });
  const sys = (u, body, gid = g.id) => call('PATCH', `/api/guilds/${gid}/system`, { token: u && u.token, body });
  const history = async (cid, u = alice) => (await call('GET', `/api/channels/${cid}/messages?limit=100`, { token: u.token })).body;
  const screen = { enabled: true, description: 'Welcome, friend!', channels: [{ channel_id: gen.id, description: 'Say hello', emoji: '👋' }, { channel_id: news.id, description: 'Read the news', emoji: null }] };
  // joins `user` through an invite and returns the join message dispatched on the bus (or null)
  const joinAs = async (user) => {
    w.bus.clear();
    await w.join(g.id, alice, user);
    return w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.system && p.d.system.type === 'member_join' && p.d.system.user.id === user.id)[0] || null;
  };

  // ---- defaults ----
  const DEFAULT = { guild_id: g.id, welcome_screen: { enabled: false, description: '', channels: [] }, system_channel_id: null, join_messages: true };
  let r = await get(bob); assert.equal(r.status, 200); assert.deepEqual(r.body, DEFAULT, 'a guild nobody configured has the documented defaults');
  assert.deepEqual((await get(alice, g2.id)).body, { ...DEFAULT, guild_id: g2.id }, 'also for the second guild');
  assert.equal((await get(eve)).status, 404, 'outsiders get 404'); assert.equal((await get(null)).status, 401, 'needs auth');
  const gx = A.ready.d.guilds.find((x) => x.id === g.id);
  assert.deepEqual(gx.welcome_screen, DEFAULT.welcome_screen); assert.equal(gx.system_channel_id, null); assert.equal(gx.join_messages, true, 'READY carries the guildExtras keys');

  // ---- PUT: permissions and validation ----
  assert.equal((await put(bob, screen)).status, 403, 'plain members cannot edit'); assert.equal((await put(eve, screen)).status, 404); assert.equal((await put(null, screen)).status, 401);
  const badScreens = {
    'missing screen': undefined, 'screen is a string': 'welcome', 'enabled not boolean': { ...screen, enabled: 'yes' }, 'description over 140': { ...screen, description: 'd'.repeat(141) },
    'description not a string': { ...screen, description: 5 }, 'channels not an array': { ...screen, channels: 'general' },
    'six channels': { ...screen, channels: Array.from({ length: 6 }, (_, i) => ({ channel_id: i % 2 ? gen.id : second.id, description: 'c' + i, emoji: null })) },
    'entry without channel': { ...screen, channels: [{ description: 'x', emoji: null }] }, 'empty entry description': { ...screen, channels: [{ channel_id: gen.id, description: '', emoji: null }] },
    'entry description over 50': { ...screen, channels: [{ channel_id: gen.id, description: 'e'.repeat(51), emoji: null }] }, 'emoji is not one emoji': { ...screen, channels: [{ channel_id: gen.id, description: 'x', emoji: 'abc' }] },
    'voice channel': { ...screen, channels: [{ channel_id: vc.id, description: 'x', emoji: null }] }, 'unknown channel': { ...screen, channels: [{ channel_id: 'nonexistent', description: 'x', emoji: null }] },
    'channel of another guild': { ...screen, channels: [{ channel_id: g2.general.id, description: 'x', emoji: null }] },
  };
  for (const [label, body] of Object.entries(badScreens)) { r = await put(alice, body); assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_welcome', label); }
  assert.deepEqual((await get(alice)).body, DEFAULT, 'rejected edits change nothing');

  // ---- PUT: success, event, extras ----
  w.bus.clear();
  r = await put(carol, screen);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['guild_id', 'join_messages', 'system_channel_id', 'welcome_screen']);
  assert.equal(r.body.guild_id, g.id); assert.equal(r.body.welcome_screen.enabled, true); assert.equal(r.body.welcome_screen.description, 'Welcome, friend!');
  assert.deepEqual(r.body.welcome_screen.channels, screen.channels, 'channels keep their order, and emoji is null when absent');
  assert.equal(r.body.system_channel_id, null); assert.equal(r.body.join_messages, true, 'system settings are untouched by the PUT');
  const ev = w.seen((p) => p.t === 'GUILD_WELCOME_UPDATE')[0];
  assert.ok(ev && ev.guild_id === g.id, 'GUILD_WELCOME_UPDATE goes to the guild'); assert.deepEqual(ev.d, r.body, 'with the same payload');
  await B.next((f) => f.t === 'GUILD_WELCOME_UPDATE' && f.d.welcome_screen.enabled === true); await E.none((f) => f.t === 'GUILD_WELCOME_UPDATE', 300);
  assert.deepEqual((await get(bob)).body, r.body, 'GET shows it');
  r = await put(alice, { enabled: true, description: '', channels: [{ channel_id: forum.id, description: 'f'.repeat(50), emoji: '🧪' }, ...[gen, second, third, news].map((c) => ({ channel_id: c.id, description: 'x', emoji: null }))] });
  assert.equal(r.status, 200, 'exactly five channels (text, announcement and forum) and a 50 character description are fine: ' + JSON.stringify(r.body));
  assert.equal(r.body.welcome_screen.channels.length, 5);
  r = await put(alice, { enabled: false, description: 'd'.repeat(140), channels: [] });
  assert.equal(r.status, 200); assert.equal(r.body.welcome_screen.description.length, 140, '140 characters are fine'); assert.deepEqual(r.body.welcome_screen.channels, [], 'PUT replaces the channel list');
  assert.equal(r.body.welcome_screen.enabled, false);
  assert.equal((await put(alice, screen)).status, 200);
  const A2 = await w.stream(alice);
  assert.deepEqual(A2.ready.d.guilds.find((x) => x.id === g.id).welcome_screen, screen, 'a new READY carries the screen');

  // ---- PATCH system: permissions and validation ----
  assert.equal((await sys(bob, { join_messages: false })).status, 403, 'plain members cannot'); assert.equal((await sys(eve, { join_messages: false })).status, 404); assert.equal((await sys(null, { join_messages: false })).status, 401);
  const badSys = {
    'join_messages not boolean': { join_messages: 'no' }, 'join_messages number': { join_messages: 0 }, 'voice system channel': { system_channel_id: vc.id },
    'forum system channel': { system_channel_id: forum.id }, 'unknown system channel': { system_channel_id: 'nonexistent' }, 'other guild channel': { system_channel_id: g2.general.id }, 'number as channel': { system_channel_id: 5 },
  };
  for (const [label, body] of Object.entries(badSys)) { r = await sys(alice, body); assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_settings', label); }
  assert.equal((await get(alice)).body.system_channel_id, null, 'rejected patches change nothing');

  // ---- join message in the first text channel by position (default) ----
  let jm = await joinAs(dave);
  assert.ok(jm, 'a join message is dispatched'); assert.equal(jm.d.channel_id, gen.id, 'in the first text channel by position'); assert.equal(jm.d.guild_id, g.id);
  assert.equal(jm.guild_id, g.id, 'to the guild'); assert.equal(jm.d.content, '', 'with empty content');
  assert.equal(jm.d.author.id, dave.id, 'authored by the new member'); assert.equal(jm.d.author.username, 'dave');
  assert.deepEqual(jm.d.system, { type: 'member_join', user: { id: dave.id, username: 'dave' } });
  const row = app.store.db.prepare('SELECT * FROM system_messages WHERE message_id = ?').get(jm.d.id);
  assert.ok(row && row.type === 'member_join' && String(row.user_id) === dave.id, 'system_messages records it');
  const stored = (await history(gen.id)).find((m) => m.id === jm.d.id);
  assert.ok(stored && stored.system.type === 'member_join' && stored.system.user.id === dave.id, 'history is decorated');
  const human = await w.msg(bob, gen.id, 'hello dave');
  assert.equal(human.system, null, 'system is null on ordinary messages'); assert.equal((await history(gen.id)).find((m) => m.id === human.id).system, null);
  await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === jm.d.id); await E.none((f) => f.t === 'MESSAGE_CREATE', 300);
  const dgc = w.seen((p) => p.t === 'GUILD_CREATE' && p.d.guild.id === g.id && p.user_ids && p.user_ids.includes(dave.id))[0];
  assert.ok(dgc && dgc.d.welcome_screen.enabled === true && dgc.d.welcome_screen.channels.length === 2, 'the newcomer\'s GUILD_CREATE carries the welcome screen');
  assert.equal(dgc.d.system_channel_id, null); assert.equal(dgc.d.join_messages, true);

  // ---- repeat joins make no new message ----
  w.bus.clear();
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: alice.token })).body.code;
  assert.equal((await call('POST', `/api/invites/${inv}`, { token: dave.token })).status, 200);
  assert.equal(w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.system).length, 0, 'joining again is not a join');

  // ---- configured system channel ----
  w.bus.clear();
  r = await sys(carol, { system_channel_id: third.id });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.system_channel_id, third.id); assert.equal(r.body.join_messages, true, 'partial patch keeps join_messages');
  assert.deepEqual(r.body.welcome_screen, screen, 'and the screen'); assert.deepEqual(Object.keys(r.body).sort(), ['guild_id', 'join_messages', 'system_channel_id', 'welcome_screen']);
  const upd = w.seen((p) => p.t === 'GUILD_WELCOME_UPDATE')[0]; assert.ok(upd && upd.guild_id === g.id && upd.d.system_channel_id === third.id, 'GUILD_WELCOME_UPDATE on PATCH too');
  assert.deepEqual(upd.d, r.body); await B.next((f) => f.t === 'GUILD_WELCOME_UPDATE' && f.d.system_channel_id === third.id);
  jm = await joinAs(erin); assert.ok(jm && jm.d.channel_id === third.id, 'join messages follow the system channel'); assert.equal(jm.d.system.user.id, erin.id);
  assert.equal((await get(bob)).body.system_channel_id, third.id);
  assert.equal((await w.stream(alice)).ready.d.guilds.find((x) => x.id === g.id).system_channel_id, third.id, 'READY carries system_channel_id');

  // ---- switching join messages off ----
  r = await sys(alice, { join_messages: false });
  assert.equal(r.status, 200); assert.equal(r.body.join_messages, false); assert.equal(r.body.system_channel_id, third.id, 'the channel is kept');
  const sysBefore = count('SELECT COUNT(*) AS n FROM system_messages'); const thirdBefore = (await history(third.id)).length;
  jm = await joinAs(frank);
  assert.equal(jm, null, 'no join message when join_messages is false');
  assert.equal(count('SELECT COUNT(*) AS n FROM system_messages'), sysBefore, 'and no record'); assert.equal((await history(third.id)).length, thirdBefore);
  assert.ok((await call('GET', `/api/guilds/${g.id}/members`, { token: alice.token })).body.some((m) => m.user.id === frank.id), 'frank did join');

  // ---- back to the default channel, which skips voice channels ----
  r = await sys(alice, { system_channel_id: null, join_messages: true });
  assert.equal(r.status, 200); assert.equal(r.body.system_channel_id, null, 'null restores the default'); assert.equal(r.body.join_messages, true);
  assert.equal((await call('DELETE', `/api/channels/${gen.id}`, { token: alice.token })).status, 204);
  jm = await joinAs(gus);
  assert.ok(jm, 'a join message after the first channel is gone'); assert.equal(jm.d.channel_id, second.id, 'the first remaining text channel by position (voice channels do not count)');
  assert.equal(jm.d.author.id, gus.id);

  // ---- the system channel is reachable by its members only ----
  const hist = await history(second.id, bob); assert.ok(hist.some((m) => m.id === jm.d.id), 'members read join messages');
  assert.equal((await call('GET', `/api/channels/${second.id}/messages`, { token: eve.token })).status, 404);

  // ---- independence and cleanup ----
  assert.deepEqual((await get(alice, g2.id)).body, { ...DEFAULT, guild_id: g2.id }, 'other guilds are untouched');
  assert.equal((await sys(alice, { join_messages: false }, g2.id)).status, 200); assert.equal((await get(alice)).body.join_messages, true);
  void hank;
  assert.ok(count('SELECT COUNT(*) AS n FROM system_messages') >= 4);
  assert.equal(count('SELECT COUNT(*) AS n FROM guild_welcome WHERE guild_id = ?', g.id), 1);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM guild_welcome WHERE guild_id = ?', g.id), 0, 'deleting the guild removes its welcome settings');
  assert.equal(count('SELECT COUNT(*) AS n FROM system_messages'), 0, 'and the system messages');

  console.log('w4-welcome check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
