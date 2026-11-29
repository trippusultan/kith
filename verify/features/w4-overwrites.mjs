// Acceptance check for FEATURES.md 3.16.1 (overwrites: private channels).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('w4-overwrites');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'threads', 'overwrites'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Vault', bob, carol, dave);
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const E = await w.stream(eve);
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const role = async (name, ...members) => {
    const r = await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name, permissions: [] } });
    assert.equal(r.status, 201, 'role ' + name);
    for (const m of members) assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${m.id}/roles/${r.body.id}`, { token: alice.token })).status, 204);
    return r.body;
  };
  const put = (u, cid, target, body) => call('PUT', `/api/channels/${cid}/overwrites/${target}`, { token: u.token, body });
  const list = (u, cid) => call('GET', `/api/channels/${cid}/overwrites`, { token: u.token });
  const see = async (u, cid) => (await call('GET', `/api/channels/${cid}/messages`, { token: u.token })).status;
  const listed = async (u) => (await call('GET', `/api/guilds/${g.id}/channels`, { token: u.token })).body.map((c) => c.id);

  // ---- validation and permissions ----
  const secret = await w.channel(alice, g.id, 'secret');
  assert.equal((await put(bob, secret.id, g.id, { type: 'everyone', allow: [], deny: ['view_channel'] })).status, 403, 'needs manage_channels');
  assert.equal((await put(eve, secret.id, g.id, { type: 'everyone', allow: [], deny: [] })).status, 404, 'outsiders get 404');
  assert.equal((await call('PUT', `/api/channels/${secret.id}/overwrites/${g.id}`, { body: { type: 'everyone', allow: [], deny: [] } })).status, 401, 'needs a token');
  assert.equal((await put(alice, '999999999', g.id, { type: 'everyone', allow: [], deny: [] })).status, 404, 'unknown channel');
  let r = await put(alice, secret.id, bob.id, { type: 'member', allow: ['view_channel'], deny: ['view_channel'] });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_overwrite', 'a perm in both lists');
  r = await put(alice, secret.id, bob.id, { type: 'member', allow: ['fly'], deny: [] });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_overwrite', 'unknown perm');
  assert.equal((await put(alice, secret.id, bob.id, { type: 'member', allow: [], deny: ['manage_channels'] })).body.error, 'invalid_overwrite', 'only view_channel and send_messages are channel permissions');
  assert.equal((await put(alice, secret.id, bob.id, { type: 'member', allow: 'view_channel', deny: [] })).status, 400, 'lists must be arrays');
  assert.equal((await put(alice, secret.id, bob.id, { type: 'user', allow: [], deny: [] })).status, 400, 'unknown type');
  assert.equal((await put(alice, secret.id, '12345', { type: 'role', allow: [], deny: [] })).status, 400, 'role must exist');
  assert.equal((await put(alice, secret.id, eve.id, { type: 'member', allow: ['view_channel'], deny: [] })).status, 400, 'member must belong to the guild');
  assert.equal((await put(alice, secret.id, bob.id, { type: 'everyone', allow: [], deny: [] })).status, 400, 'everyone uses the guild id as target');
  assert.equal(count('SELECT COUNT(*) AS n FROM channel_overwrites WHERE channel_id = ?', secret.id), 0, 'rejected writes leave no rows');

  // ---- everyone deny view_channel: event fan-out ----
  w.bus.clear();
  r = await put(alice, secret.id, g.id, { type: 'everyone', allow: [], deny: ['view_channel'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { channel_id: secret.id, target_id: g.id, type: 'everyone', allow: [], deny: ['view_channel'] }, 'overwrite shape');
  const upd = w.seen((p) => p.t === 'CHANNEL_OVERWRITES_UPDATE')[0];
  assert.ok(upd && upd.guild_id === g.id && upd.d.guild_id === g.id && upd.d.channel_id === secret.id, 'CHANNEL_OVERWRITES_UPDATE goes to the guild');
  assert.deepEqual(upd.d.overwrites, [r.body], 'and carries the channel overwrites');
  const del = w.seen((p) => p.t === 'CHANNEL_DELETE')[0];
  assert.ok(del && sameIds(del.user_ids, [bob.id, carol.id, dave.id]) && del.d.id === secret.id && del.d.guild_id === g.id, 'CHANNEL_DELETE { id, guild_id } to user_ids who lost view_channel (not the owner)');
  await B.next((f) => f.t === 'CHANNEL_DELETE' && f.d.id === secret.id);
  await A.next((f) => f.t === 'CHANNEL_OVERWRITES_UPDATE' && f.d.channel_id === secret.id);
  await B.none((f) => f.t === 'CHANNEL_OVERWRITES_UPDATE' && f.d.channel_id === secret.id, 300);
  await A.none((f) => f.t === 'CHANNEL_DELETE' && f.d.id === secret.id, 10);
  assert.equal(await see(bob, secret.id), 404, 'hidden channel is a 404 for members');
  assert.equal(await see(alice, secret.id), 200, 'owner always sees');
  assert.ok(!(await listed(bob)).includes(secret.id) && (await listed(alice)).includes(secret.id), 'channel lists follow visibility');
  assert.ok(!(await w.stream(bob)).ready.d.guilds[0].channels.some((c) => c.id === secret.id), 'READY follows visibility');
  r = await list(alice, secret.id); assert.equal(r.status, 200); assert.equal(r.body.length, 1);
  assert.equal((await list(bob, secret.id)).status, 404, 'overwrites of a channel you cannot see are a 404');
  const row = app.store.db.prepare('SELECT * FROM channel_overwrites WHERE channel_id = ?').get(secret.id);
  assert.equal(row.target_id, g.id); assert.equal(row.type, 'everyone'); assert.deepEqual(JSON.parse(row.deny), ['view_channel']); assert.deepEqual(JSON.parse(row.allow), []);

  // ---- member allow brings it back for one person; replace semantics ----
  w.bus.clear();
  for (const f of C.frames) f.used = true; // only frames caused by the next change count below
  r = await put(alice, secret.id, bob.id, { type: 'member', allow: ['view_channel'], deny: [] });
  assert.equal(r.status, 200); assert.equal(r.body.type, 'member'); assert.equal(r.body.target_id, bob.id);
  const crt = w.seen((p) => p.t === 'CHANNEL_CREATE')[0];
  assert.ok(crt && sameIds(crt.user_ids, [bob.id]) && crt.d.id === secret.id && crt.d.name === 'secret', 'CHANNEL_CREATE (the channel) to those who just gained it');
  assert.equal(w.seen((p) => p.t === 'CHANNEL_DELETE').length, 0, 'nobody lost anything');
  await B.next((f) => f.t === 'CHANNEL_CREATE' && f.d.id === secret.id);
  await B.next((f) => f.t === 'CHANNEL_OVERWRITES_UPDATE' && f.d.channel_id === secret.id);
  await C.none((f) => f.t === 'CHANNEL_CREATE' || (f.t === 'CHANNEL_OVERWRITES_UPDATE' && f.d.channel_id === secret.id), 300);
  assert.equal(await see(bob, secret.id), 200); assert.equal(await see(carol, secret.id), 404);
  assert.deepEqual((await list(bob, secret.id)).body.map((o) => o.target_id).sort(), [bob.id, g.id].sort(), 'GET lists every overwrite to anyone who can see the channel');
  r = await put(alice, secret.id, bob.id, { type: 'member', allow: [], deny: [] });
  assert.equal(r.status, 200, 'omitted-or-empty lists replace the overwrite');
  assert.equal((await list(alice, secret.id)).body.filter((o) => o.target_id === bob.id).length, 1, 'one row per target');
  assert.equal(await see(bob, secret.id), 404, 'an empty member overwrite falls back to everyone: hidden again');
  assert.equal((await put(alice, secret.id, bob.id, { type: 'member', deny: [] })).status, 200, 'allow may be omitted');

  // ---- roles: order of resolution ----
  const staff = await role('Staff', carol); const crew = await role('Crew', dave); const both = await role('Both', dave); void both;
  assert.equal((await put(alice, secret.id, staff.id, { type: 'role', allow: ['view_channel'], deny: [] })).status, 200);
  assert.equal(await see(carol, secret.id), 200, 'a role allow beats everyone deny');
  assert.equal(await see(dave, secret.id), 404, 'other roles do not');
  const crt2 = w.seen((p) => p.t === 'CHANNEL_CREATE' && p.d.id === secret.id).pop();
  assert.ok(crt2 && sameIds(crt2.user_ids, [carol.id]), 'only carol gained');
  assert.equal((await put(alice, secret.id, carol.id, { type: 'member', allow: [], deny: ['view_channel'] })).status, 200);
  assert.equal(await see(carol, secret.id), 404, 'a member deny beats a role allow');
  assert.ok(w.seen((p) => p.t === 'CHANNEL_DELETE' && p.d.id === secret.id && sameIds(p.user_ids, [carol.id])).length >= 1, 'carol lost it again');
  assert.equal((await put(alice, secret.id, carol.id, { type: 'member', allow: ['view_channel'], deny: [] })).status, 200);
  assert.equal(await see(carol, secret.id), 200, 'member allow wins last');

  const lab = await w.channel(alice, g.id, 'lab');
  const denyRole = await role('Mute', carol, dave); const allowRole = await role('Speak', dave);
  await put(alice, lab.id, denyRole.id, { type: 'role', allow: [], deny: ['send_messages'] });
  await put(alice, lab.id, allowRole.id, { type: 'role', allow: ['send_messages'], deny: [] });
  r = await w.send(carol, lab.id, 'denied by role');
  assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'send_messages denied');
  assert.equal((await w.send(dave, lab.id, 'role allow after role deny')).status, 201, 'role denies are applied before role allows');
  assert.equal((await w.send(bob, lab.id, 'untouched')).status, 201, 'members without matching overwrites are unaffected');
  assert.equal(await see(carol, lab.id), 200, 'send_messages denial does not hide the channel');
  assert.equal((await put(alice, lab.id, dave.id, { type: 'member', allow: [], deny: ['send_messages'] })).status, 200);
  assert.equal((await w.send(dave, lab.id, 'member deny')).status, 403, 'a member deny beats role allows');
  assert.equal((await put(alice, lab.id, carol.id, { type: 'member', allow: ['send_messages'], deny: [] })).status, 200);
  assert.equal((await w.send(carol, lab.id, 'member allow')).status, 201, 'a member allow beats a role deny');
  w.bus.clear();
  await put(alice, lab.id, g.id, { type: 'everyone', allow: [], deny: ['send_messages'] });
  assert.equal(w.seen((p) => p.t === 'CHANNEL_DELETE' || p.t === 'CHANNEL_CREATE').length, 0, 'send-only changes move nobody in or out of the channel list');
  assert.equal((await w.send(bob, lab.id, 'now denied')).status, 403, 'everyone deny of send_messages');
  assert.equal((await w.send(alice, lab.id, 'owner is exempt')).status, 201, 'the owner is always allowed');
  assert.equal((await call('GET', `/api/channels/${lab.id}/messages`, { token: bob.token })).status, 200, 'reading still works');
  assert.equal((await w.send(bob, ch0(g), 'general still open')).status, 201, 'other channels untouched');

  // ---- voice channels and threads ----
  const vc = await w.channel(alice, g.id, 'quiet-voice', 'voice');
  assert.equal((await put(alice, vc.id, g.id, { type: 'everyone', allow: [], deny: ['view_channel'] })).status, 200, 'voice channels take overwrites');
  assert.ok(!(await listed(bob)).includes(vc.id));
  const priv = await w.channel(alice, g.id, 'priv');
  const root = await w.msg(alice, priv.id, 'thread root');
  const th = await call('POST', `/api/channels/${priv.id}/messages/${root.id}/threads`, { token: alice.token, body: { name: 'inside' } });
  assert.equal(th.status, 201, JSON.stringify(th.body));
  await put(alice, priv.id, g.id, { type: 'everyone', allow: [], deny: ['view_channel'] });
  await put(alice, priv.id, carol.id, { type: 'member', allow: ['view_channel'], deny: ['send_messages'] });
  assert.equal(await see(bob, th.body.id), 404, 'a thread is as visible as its parent: hidden');
  assert.equal(await see(carol, th.body.id), 200, 'and visible to those who see the parent');
  r = await w.send(carol, th.body.id, 'in the thread');
  assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'threads use the parent send_messages result');
  assert.equal((await w.send(alice, th.body.id, 'owner in thread')).status, 201);
  assert.equal((await put(alice, th.body.id, bob.id, { type: 'member', allow: [], deny: [] })).status, 400, 'a thread cannot take overwrites');
  w.bus.clear();
  for (const f of B.frames) f.used = true; // only frames caused by the next change count below
  const th2 = await call('POST', `/api/channels/${priv.id}/messages/${(await w.msg(alice, priv.id, 'again')).id}/threads`, { token: alice.token, body: { name: 'second' } });
  assert.equal(th2.status, 201);
  await B.none((f) => f.t === 'THREAD_CREATE' || (f.t === 'MESSAGE_CREATE' && f.d.channel_id === priv.id), 400);
  await C.next((f) => f.t === 'THREAD_CREATE' && f.d.id === th2.body.id);

  // ---- guildExtras ----
  const gx = (await w.stream(alice)).ready.d.guilds.find((x) => x.id === g.id);
  assert.ok(gx.overwrites && Array.isArray(gx.overwrites[secret.id]), 'READY guild entries carry overwrites keyed by channel id');
  assert.ok(gx.overwrites[secret.id].some((o) => o.target_id === g.id && o.type === 'everyone' && o.deny.includes('view_channel') && o.channel_id === secret.id));
  const gxe = (await w.stream(eve)).ready.d.guilds.length; assert.equal(gxe, 0, 'outsiders get nothing');
  void E;

  // ---- delete overwrites ----
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/channels/${secret.id}/overwrites/${g.id}`, { token: bob.token })).status, 403, 'delete needs manage_channels');
  assert.equal((await call('DELETE', `/api/channels/${secret.id}/overwrites/${g.id}`, { token: alice.token })).status, 204);
  const upd2 = w.seen((p) => p.t === 'CHANNEL_OVERWRITES_UPDATE')[0];
  assert.ok(upd2 && upd2.d.channel_id === secret.id && !upd2.d.overwrites.some((o) => o.target_id === g.id), 'delete dispatches the remaining overwrites');
  const crt3 = w.seen((p) => p.t === 'CHANNEL_CREATE' && p.d.id === secret.id)[0];
  assert.ok(crt3 && sameIds(crt3.user_ids, [bob.id, dave.id]), 'members who regained the channel get CHANNEL_CREATE (carol already had it)');
  assert.equal(await see(dave, secret.id), 200, 'public again');
  assert.equal(count('SELECT COUNT(*) AS n FROM channel_overwrites WHERE channel_id = ? AND target_id = ?', secret.id, g.id), 0);

  // ---- removing a channel's last overwrite gives it back too ----
  const nook = await w.channel(alice, g.id, 'nook');
  assert.equal((await put(alice, nook.id, dave.id, { type: 'member', allow: [], deny: ['view_channel'] })).status, 200);
  assert.ok(w.seen((p) => p.t === 'CHANNEL_DELETE' && p.d.id === nook.id).some((p) => sameIds(p.user_ids || [], [dave.id])), 'dave loses the nook');
  assert.equal((await call('DELETE', `/api/channels/${nook.id}/overwrites/${dave.id}`, { token: alice.token })).status, 204);
  const back = w.seen((p) => p.t === 'CHANNEL_CREATE' && p.d.id === nook.id).pop();
  assert.ok(back && sameIds(back.user_ids || [], [dave.id]), 'with no overwrite left, dave gets CHANNEL_CREATE for it');
  assert.equal(await see(dave, nook.id), 200);
  assert.equal((await put(alice, nook.id, dave.id, { type: 'member', allow: [], deny: ['view_channel'] })).status, 200);
  assert.ok(w.seen((p) => p.t === 'CHANNEL_DELETE' && p.d.id === nook.id).filter((p) => sameIds(p.user_ids || [], [dave.id])).length === 2, 'and loses it again on a new deny');

  // ---- losing sight of a channel is not its deletion: later role changes still move people in and out ----
  const den = await w.channel(alice, g.id, 'den');
  const hid = await role('Hid', bob);
  const roleOf = (method) => call(method, `/api/guilds/${g.id}/members/${bob.id}/roles/${hid.id}`, { token: alice.token });
  const moved = (t) => w.seen((p) => p.t === t && p.d.id === den.id && sameIds(p.user_ids || [], [bob.id]));
  w.bus.clear();
  assert.equal((await put(alice, den.id, hid.id, { type: 'role', allow: [], deny: ['view_channel'] })).status, 200);
  assert.equal(moved('CHANNEL_DELETE').length, 1, 'bob loses the den through his role');
  w.bus.clear();
  assert.equal((await roleOf('DELETE')).status, 204);
  assert.equal(moved('CHANNEL_CREATE').length, 1, 'taken off the role, bob gets CHANNEL_CREATE for the den');
  assert.equal(await see(bob, den.id), 200);
  w.bus.clear();
  assert.equal((await roleOf('PUT')).status, 204);
  assert.equal(moved('CHANNEL_DELETE').length, 1, 'given the role back, bob gets CHANNEL_DELETE for the den');
  assert.equal(await see(bob, den.id), 404);

  // ---- cascade ----
  assert.ok(count('SELECT COUNT(*) AS n FROM channel_overwrites WHERE channel_id = ?', lab.id) > 0);
  assert.equal((await call('DELETE', `/api/channels/${lab.id}`, { token: alice.token })).status, 204);
  assert.equal(count('SELECT COUNT(*) AS n FROM channel_overwrites WHERE channel_id = ?', lab.id), 0, 'deleting a channel removes its overwrites');
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM channel_overwrites'), 0, 'deleting the guild removes them all');

  console.log('w4-overwrites check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}

function ch0(g) { return g.general.id; }
