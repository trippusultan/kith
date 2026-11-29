// Cross-feature story: the full app with every server feature loaded at once.
// Touches dms, voice, uploads, emoji, embeds, moderation, reactions, replies, pins, mentions, search, profiles and threads.
import http from 'node:http';
import { createApp } from '../server/index.js';
import { assert, tmpDir, rmDir, world, upload, PNG, sameIds } from './features/_kit.mjs';

const dir = tmpDir('e2e-features');
const origin = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><title>Fallback</title><meta property="og:title" content="Story Page"><meta property="og:description" content="Told in order"><meta property="og:site_name" content="Local Tales"></head><body>x</body></html>');
});
await new Promise((r) => origin.listen(0, '127.0.0.1', r));
const O = `http://127.0.0.1:${origin.address().port}`;
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, config: { ratelimit: { enabled: false }, embeds: { allowPrivateNetworks: true } } });
  w = await world(app);
  const { call, base } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Story', bob, carol);
  const ch = g.general.id;
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol);
  for (const k of ['dms', 'profiles']) assert.ok(Array.isArray(A.ready.d[k]), `READY carries ${k} from the feature`);
  assert.ok(Array.isArray(A.ready.d.voice_states), 'READY carries voice_states');
  assert.ok(Array.isArray(A.ready.d.guilds[0].emojis) && Array.isArray(A.ready.d.guilds[0].roles), 'guild entries carry emojis and roles');
  const feats = await (await fetch(base + '/features.json')).json();
  assert.ok(Array.isArray(feats), 'features.json is a JSON array');

  // ---- direct message ----
  let r = await call('POST', '/api/dms', { token: alice.token, body: { user_id: bob.id } });
  assert.equal(r.status, 201); const dm = r.body;
  assert.equal((await B.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === dm.id)).d.type, 'dm');
  const dmMsg = await w.msg(alice, dm.id, 'just between us');
  assert.equal((await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === dmMsg.id)).d.guild_id, null);
  await C.none((f) => f.t === 'MESSAGE_CREATE' && f.d.id === dmMsg.id);

  // ---- voice ----
  const voice = await w.channel(alice, g.id, 'Lounge', 'voice');
  assert.equal((await w.op(alice, 4, { channel_id: voice.id, muted: false, deafened: false })).status, 204);
  assert.equal((await w.op(bob, 4, { channel_id: voice.id, muted: false, deafened: false })).status, 204);
  assert.equal((await B.next((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === alice.id)).d.channel_id, voice.id);
  const offer = { type: 'offer', sdp: 'v=0' };
  assert.equal((await w.op(alice, 5, { to_user_id: bob.id, channel_id: voice.id, signal: offer })).status, 204);
  assert.deepEqual((await B.next((f) => f.t === 'VOICE_SIGNAL')).d.signal, offer);

  // ---- upload + attachment message, custom emoji ----
  const up = await upload(base, alice.token, ch, [{ name: 'pic.png', data: PNG, type: 'image/png' }]);
  assert.equal(up.status, 201);
  const att = up.body[0];
  const withFile = await w.msg(alice, ch, '', { attachment_ids: [att.id] });
  assert.deepEqual(withFile.attachments, [att]);
  assert.deepEqual((await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === withFile.id)).d.attachments, [att], 'attachments arrive on the stream');
  const dl = await fetch(base + att.url);
  assert.equal(dl.status, 200); assert.deepEqual(Buffer.from(await dl.arrayBuffer()), PNG);
  const fd = new FormData(); fd.append('name', 'wave'); fd.append('file', new Blob([PNG]), 'wave.png');
  const em = await fetch(`${base}/api/guilds/${g.id}/emojis`, { method: 'POST', headers: { authorization: 'Bearer ' + alice.token }, body: fd });
  assert.equal(em.status, 201); const emoji = await em.json();
  assert.deepEqual((await B.next((f) => f.t === 'GUILD_EMOJIS_UPDATE')).d.emojis, [emoji], 'custom emoji reach the guild');

  // ---- embed ----
  const linked = await w.msg(bob, ch, `a tale at ${O}/story`);
  const eu = await B.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === linked.id && f.d.embeds.length === 1, 8000);
  assert.equal(eu.d.embeds[0].title, 'Story Page'); assert.equal(eu.d.embeds[0].site_name, 'Local Tales');

  // ---- mention + search ----
  const hello = await w.msg(alice, ch, 'hello @bob zebracrossing');
  assert.deepEqual(hello.mentions, [bob.id], 'mentions decoration');
  assert.deepEqual(hello.reactions, []); assert.equal(hello.pinned, false); assert.equal(hello.reply_to, null); assert.deepEqual(hello.attachments, []); assert.deepEqual(hello.embeds, []); assert.equal(hello.thread, null);
  const found = (await call('GET', `/api/guilds/${g.id}/messages/search?q=zebracrossing`, { token: carol.token })).body;
  assert.equal(found.total, 1); assert.equal(found.messages[0].id, hello.id, 'search finds the message');
  assert.deepEqual(found.messages[0].mentions, [bob.id], 'search results are decorated by every feature');

  // ---- a role grants manage_messages, then a pin by that member ----
  assert.equal((await call('PUT', `/api/channels/${ch}/pins/${hello.id}`, { token: bob.token })).status, 403, 'plain members cannot pin');
  r = await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Mods', color: '#336699', permissions: ['manage_messages'] } });
  assert.equal(r.status, 201); const mods = r.body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${mods.id}`, { token: alice.token })).status, 204);
  const ru = await C.next((f) => f.t === 'GUILD_ROLES_UPDATE' && (f.d.member_roles[bob.id] || []).includes(mods.id));
  assert.equal(ru.d.guild_id, g.id);
  assert.equal((await call('PUT', `/api/channels/${ch}/pins/${hello.id}`, { token: bob.token })).status, 204, 'the role makes bob a pinner');
  assert.deepEqual((await C.next((f) => f.t === 'CHANNEL_PINS_UPDATE')).d, { channel_id: ch, guild_id: g.id });
  assert.equal((await C.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === hello.id && f.d.pinned === true)).d.pinned, true);
  assert.deepEqual((await call('GET', `/api/channels/${ch}/pins`, { token: carol.token })).body.map((m) => m.id), [hello.id]);

  // ---- reaction and reply ----
  assert.equal((await call('PUT', `/api/channels/${ch}/messages/${hello.id}/reactions/${encodeURIComponent('🎉')}`, { token: carol.token })).status, 204);
  const rx = await A.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === hello.id && f.d.reactions.length === 1);
  assert.deepEqual(rx.d.reactions, [{ emoji: '🎉', count: 1, user_ids: [carol.id] }]);
  assert.equal(rx.d.pinned, true, 'decorations from different features coexist');
  const reply = await w.msg(carol, ch, 'replying to hello', { reply_to_id: hello.id });
  assert.equal(reply.reply_to.id, hello.id);

  // ---- profile update arrives as USER_UPDATE ----
  r = await call('PATCH', '/api/users/@me/profile', { token: bob.token, body: { display_name: 'Bobby B', bio: 'story teller', accent_color: '#ff8800' } });
  assert.equal(r.status, 200);
  const uu = await A.next((f) => f.t === 'USER_UPDATE' && f.d.user.id === bob.id);
  assert.equal(uu.d.display_name, 'Bobby B'); assert.equal(uu.d.accent_color, '#ff8800');

  // ---- thread: creation, then a reply bumps the starter ----
  r = await call('POST', `/api/channels/${ch}/messages/${hello.id}/threads`, { token: alice.token, body: { name: 'Zebra talk' } });
  assert.equal(r.status, 201); const thread = r.body;
  assert.equal((await B.next((f) => f.t === 'THREAD_CREATE')).d.id, thread.id);
  const inside = await w.msg(bob, thread.id, 'inside the thread');
  assert.equal(inside.guild_id, g.id);
  const tu = await A.next((f) => f.t === 'THREAD_UPDATE' && f.d.id === thread.id);
  assert.equal(tu.d.message_count, 1);
  const bumped = await A.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === hello.id && f.d.thread && f.d.thread.message_count === 1);
  assert.equal(bumped.d.pinned, true); assert.deepEqual(bumped.d.reactions.map((x) => x.emoji), ['🎉'], 'the starter keeps every other decoration');

  // ---- kick removes a member ----
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${carol.id}`, { token: alice.token })).status, 204);
  assert.equal((await C.next((f) => f.t === 'GUILD_DELETE')).d.id, g.id, 'the kicked member loses the guild');
  assert.equal((await A.next((f) => f.t === 'GUILD_MEMBER_REMOVE')).d.user.id, carol.id);
  assert.ok(sameIds((await call('GET', `/api/guilds/${g.id}/members`, { token: alice.token })).body.map((m) => m.user.id), [alice.id, bob.id]));
  assert.equal((await call('GET', `/api/channels/${ch}/messages`, { token: carol.token })).status, 404, 'and its channels');

  console.log('e2e features passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  origin.closeAllConnections(); await new Promise((r) => origin.close(r));
  rmDir(dir);
}
