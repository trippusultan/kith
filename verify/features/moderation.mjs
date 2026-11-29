// Acceptance check for FEATURES.md 3.5 (moderation).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('moderation');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const eve = await w.reg('eve'); const frank = await w.reg('frank'); const gus = await w.reg('gus');
  const g = await w.guild(alice, 'Court', bob, carol, dave, frank, gus);
  const ch = g.general.id;
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave); const F = await w.stream(frank);
  const mkRole = (user, body, gid = g.id) => call('POST', `/api/guilds/${gid}/roles`, { token: user.token, body });
  const give = (user, target, rid, gid = g.id) => call('PUT', `/api/guilds/${gid}/members/${target.id}/roles/${rid}`, { token: user.token });
  const take = (user, target, rid, gid = g.id) => call('DELETE', `/api/guilds/${gid}/members/${target.id}/roles/${rid}`, { token: user.token });
  const del = (user, mid) => call('DELETE', `/api/channels/${ch}/messages/${mid}`, { token: user.token });
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;

  // ---- roles: read, create, validate ----
  let r = await call('GET', `/api/guilds/${g.id}/roles`, { token: bob.token });
  assert.equal(r.status, 200); assert.ok(Array.isArray(r.body), 'members can list roles');
  assert.equal((await call('GET', `/api/guilds/${g.id}/roles`, { token: eve.token })).status, 404, 'non-members get 404');
  assert.equal((await mkRole(bob, { name: 'Sneaky', permissions: [] })).status, 403, 'a member without manage_roles cannot create roles');
  w.bus.clear();
  r = await mkRole(alice, { name: 'Mods', color: '#ff0000', permissions: ['manage_messages', 'kick_members'] });
  assert.equal(r.status, 201);
  const mods = r.body;
  assert.deepEqual(Object.keys(mods).sort(), ['color', 'guild_id', 'id', 'name', 'permissions', 'position']);
  assert.equal(mods.guild_id, g.id); assert.equal(mods.name, 'Mods'); assert.equal(mods.color, '#ff0000');
  assert.deepEqual([...mods.permissions].sort(), ['kick_members', 'manage_messages']); assert.equal(typeof mods.position, 'number');
  const ru = w.seen((p) => p.t === 'GUILD_ROLES_UPDATE')[0];
  assert.ok(ru && ru.guild_id === g.id && ru.d.guild_id === g.id && ru.d.roles.some((x) => x.id === mods.id) && typeof ru.d.member_roles === 'object', 'GUILD_ROLES_UPDATE goes to the guild');
  assert.ok((await B.next((f) => f.t === 'GUILD_ROLES_UPDATE' && f.d.roles.some((x) => x.id === mods.id))).d.roles.length >= 1);
  assert.equal((await mkRole(alice, { name: 'Bad', permissions: ['fly'] })).body.error, 'invalid_permission');
  assert.equal((await mkRole(alice, { name: '', permissions: [] })).status, 400, 'empty name');
  assert.equal((await mkRole(alice, { name: 'n'.repeat(33), permissions: [] })).status, 400, 'name over 32');
  assert.equal((await mkRole(alice, { name: 'Odd', color: 'red', permissions: [] })).status, 400, 'bad colour');
  assert.equal((await mkRole(alice, { name: 'Plain', color: null, permissions: [] })).body.color, null, 'colour may be null');

  // ---- assignment drives permissions (message deletion) ----
  const m1 = await w.msg(bob, ch, 'first words');
  assert.equal((await del(carol, m1.id)).status, 403, 'a member without manage_messages cannot delete others');
  assert.equal((await give(bob, carol, mods.id)).status, 403, 'assigning needs manage_roles');
  w.bus.clear();
  assert.equal((await give(alice, carol, mods.id)).status, 204);
  const given = w.seen((p) => p.t === 'GUILD_ROLES_UPDATE')[0];
  assert.deepEqual(given.d.member_roles[carol.id], [mods.id], 'member_roles maps user ids to role ids');
  assert.deepEqual((await C.next((f) => f.t === 'GUILD_ROLES_UPDATE' && (f.d.member_roles[carol.id] || []).includes(mods.id))).d.guild_id, g.id);
  assert.equal((await del(carol, m1.id)).status, 204, 'manage_messages through a role');
  assert.equal((await del(dave, (await w.msg(bob, ch, 'second')).id)).status, 403, 'other members are still plain members');
  w.bus.clear();
  assert.equal((await take(alice, carol, mods.id)).status, 204);
  assert.ok((w.seen((p) => p.t === 'GUILD_ROLES_UPDATE')[0].d.member_roles[carol.id] || []).length === 0, 'unassigned');
  assert.equal((await del(carol, (await w.msg(bob, ch, 'third')).id)).status, 403, 'permission gone with the role');

  // ---- only the owner grants manage_roles ----
  const admins = (await mkRole(alice, { name: 'Admins', permissions: ['manage_roles'] })).body;
  assert.equal((await give(alice, bob, admins.id)).status, 204);
  r = await mkRole(bob, { name: 'Greedy', permissions: ['manage_roles'] });
  assert.equal(r.status, 403, 'a non-owner cannot create a role holding manage_roles');
  r = await mkRole(bob, { name: 'Helpers', permissions: ['manage_messages'] });
  assert.equal(r.status, 201, 'but may create other roles'); const helpers = r.body;
  assert.equal((await call('PATCH', `/api/guilds/${g.id}/roles/${helpers.id}`, { token: bob.token, body: { name: 'Helpers', color: null, permissions: ['manage_messages', 'manage_roles'] } })).status, 403, 'nor add manage_roles');
  assert.equal((await give(bob, dave, helpers.id)).status, 204, 'manage_roles holders assign roles');
  assert.equal((await del(dave, (await w.msg(bob, ch, 'fourth')).id)).status, 204, 'dave moderates through Helpers');

  // ---- role edits, union of roles ----
  r = await call('PATCH', `/api/guilds/${g.id}/roles/${mods.id}`, { token: alice.token, body: { name: 'Moderators', color: null, permissions: ['manage_messages'] } });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'Moderators'); assert.equal(r.body.color, null); assert.deepEqual(r.body.permissions, ['manage_messages']);
  const builders = (await mkRole(alice, { name: 'Builders', color: '#00ff00', permissions: ['manage_channels'] })).body;
  await give(alice, carol, mods.id); await give(alice, carol, builders.id);
  assert.equal((await call('POST', `/api/guilds/${g.id}/channels`, { token: carol.token, body: { name: 'Built' } })).status, 201, 'manage_channels through a role');
  assert.equal((await del(carol, (await w.msg(bob, ch, 'fifth')).id)).status, 204, 'permissions of several roles add up');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${dave.id}`, { token: carol.token })).status, 403, 'kick_members was removed from Moderators');
  assert.equal((await call('POST', `/api/guilds/${g.id}/channels`, { token: dave.token, body: { name: 'nope' } })).status, 403);

  // ---- READY extras ----
  const B2 = await w.stream(bob);
  const ge = B2.ready.d.guilds.find((x) => x.id === g.id);
  assert.ok(ge.roles.some((x) => x.id === builders.id) && ge.member_roles[carol.id].length === 2, 'READY guild entries carry roles and member_roles');

  // ---- rename the guild ----
  assert.equal((await call('PATCH', `/api/guilds/${g.id}`, { token: bob.token, body: { name: 'Renamed' } })).status, 403);
  w.bus.clear();
  r = await call('PATCH', `/api/guilds/${g.id}`, { token: alice.token, body: { name: 'Renamed' } });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'Renamed'); assert.equal(r.body.id, g.id); assert.equal(r.body.owner_id, alice.id);
  const gu = w.seen((p) => p.t === 'GUILD_UPDATE')[0];
  assert.ok(gu && gu.guild_id === g.id && gu.d.name === 'Renamed', 'GUILD_UPDATE goes to the guild');
  assert.equal((await C.next((f) => f.t === 'GUILD_UPDATE')).d.name, 'Renamed');
  await call('PATCH', `/api/guilds/${g.id}/roles/${admins.id}`, { token: alice.token, body: { name: 'Admins', color: null, permissions: ['manage_roles', 'manage_guild'] } });
  assert.equal((await call('PATCH', `/api/guilds/${g.id}`, { token: bob.token, body: { name: 'By Bob' } })).status, 200, 'manage_guild through a role');
  assert.equal((await call('PATCH', `/api/guilds/${g.id}`, { token: alice.token, body: { name: '' } })).status, 400);

  // ---- channels: rename, delete, last text channel ----
  const extra = await w.channel(alice, g.id, 'extra'); const lounge = await w.channel(alice, g.id, 'lounge', 'voice');
  assert.equal((await call('PATCH', `/api/channels/${extra.id}`, { token: bob.token, body: { name: 'x' } })).status, 403);
  w.bus.clear();
  r = await call('PATCH', `/api/channels/${extra.id}`, { token: carol.token, body: { name: 'Renamed Channel' } });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'renamed-channel', 'same name rule as create');
  const cu = w.seen((p) => p.t === 'CHANNEL_UPDATE')[0];
  assert.ok(cu && cu.guild_id === g.id && cu.d.id === extra.id && cu.d.name === 'renamed-channel');
  assert.equal((await call('PATCH', `/api/channels/${lounge.id}`, { token: alice.token, body: { name: 'Booth' } })).body.name, 'booth', 'voice channels rename too');
  assert.equal((await call('PATCH', `/api/channels/${extra.id}`, { token: alice.token, body: { name: '' } })).status, 400);
  await w.msg(alice, extra.id, 'doomed words');
  assert.equal((await call('DELETE', `/api/channels/${extra.id}`, { token: bob.token })).status, 403);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/channels/${extra.id}`, { token: carol.token })).status, 204);
  const cd = w.seen((p) => p.t === 'CHANNEL_DELETE')[0];
  assert.ok(cd && cd.guild_id === g.id && cd.d.id === extra.id && cd.d.guild_id === g.id, 'CHANNEL_DELETE d = { id, guild_id }');
  assert.equal((await call('GET', `/api/channels/${extra.id}/messages`, { token: alice.token })).status, 404, 'the channel is gone');
  const built = (await call('GET', `/api/guilds/${g.id}/channels`, { token: alice.token })).body.find((c) => c.name === 'built');
  assert.equal((await call('DELETE', `/api/channels/${built.id}`, { token: alice.token })).status, 204);
  r = await call('DELETE', `/api/channels/${ch}`, { token: alice.token });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'last_channel', 'a voice channel does not count as a text channel');

  // ---- leave and kick ----
  r = await call('DELETE', `/api/guilds/${g.id}/members/@me`, { token: alice.token });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'owner_cannot_leave');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/@me`, { token: dave.token })).status, 204);
  const rem = w.seen((p) => p.t === 'GUILD_MEMBER_REMOVE')[0];
  assert.ok(rem && rem.guild_id === g.id && rem.d.guild_id === g.id && rem.d.user.id === dave.id && rem.d.user.username === 'dave');
  const gd = w.seen((p) => p.t === 'GUILD_DELETE')[0];
  assert.ok(gd && gd.guild_id === undefined && sameIds(gd.user_ids, [dave.id]) && gd.d.id === g.id, 'the leaver alone gets GUILD_DELETE');
  assert.equal((await D.next((f) => f.t === 'GUILD_DELETE')).d.id, g.id);
  assert.equal((await A.next((f) => f.t === 'GUILD_MEMBER_REMOVE' && f.d.user.id === dave.id)).d.guild_id, g.id);
  assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: dave.token })).status, 404);
  assert.ok(!(await call('GET', `/api/guilds/${g.id}/members`, { token: alice.token })).body.some((m) => m.user.id === dave.id));

  const kickers = (await mkRole(alice, { name: 'Kickers', permissions: ['kick_members'] })).body;
  await give(alice, carol, kickers.id);
  r = await call('DELETE', `/api/guilds/${g.id}/members/${alice.id}`, { token: carol.token });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_target', 'the owner cannot be kicked');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${carol.id}`, { token: carol.token })).body.error, 'invalid_target', 'nor yourself');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${frank.id}`, { token: bob.token })).status, 403, 'bob lacks kick_members');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${frank.id}`, { token: carol.token })).status, 204, 'kick_members through a role');
  const kr = w.seen((p) => p.t === 'GUILD_MEMBER_REMOVE')[0];
  assert.ok(kr && kr.d.user.id === frank.id && kr.guild_id === g.id);
  const kd = w.seen((p) => p.t === 'GUILD_DELETE')[0];
  assert.ok(kd && sameIds(kd.user_ids, [frank.id]) && kd.d.id === g.id, 'the kicked user gets GUILD_DELETE');
  assert.equal((await F.next((f) => f.t === 'GUILD_DELETE')).d.id, g.id);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${gus.id}`, { token: alice.token })).status, 204, 'the owner may kick');

  // ---- deleting a role ----
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/roles/${builders.id}`, { token: alice.token })).status, 204);
  const rd = w.seen((p) => p.t === 'GUILD_ROLES_UPDATE')[0];
  assert.ok(!rd.d.roles.some((x) => x.id === builders.id) && !(rd.d.member_roles[carol.id] || []).includes(builders.id), 'role and its assignments are gone');
  assert.equal((await call('POST', `/api/guilds/${g.id}/channels`, { token: carol.token, body: { name: 'again' } })).status, 403, 'permission left with the role');
  assert.equal(count('SELECT COUNT(*) AS n FROM member_roles WHERE role_id = ?', builders.id), 0, 'member_roles cascade with the role');

  // ---- deleting a guild: owner only ----
  const g2 = await w.guild(alice, 'Doomed', bob, carol);
  const all = (await mkRole(alice, { name: 'Almost', permissions: ['manage_guild', 'manage_channels', 'manage_messages', 'manage_emojis', 'kick_members'] }, g2.id)).body;
  await give(alice, bob, all.id, g2.id);
  r = await call('DELETE', `/api/guilds/${g2.id}`, { token: bob.token });
  assert.equal(r.status, 403, 'even with every grantable permission only the owner deletes'); assert.equal(r.body.error, 'forbidden');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/guilds/${g2.id}`, { token: alice.token })).status, 204);
  const gdel = w.seen((p) => p.t === 'GUILD_DELETE' && p.d.id === g2.id);
  assert.equal(gdel.length, 1); assert.ok(sameIds(gdel[0].user_ids, [alice.id, bob.id, carol.id]) && !gdel[0].guild_id, 'GUILD_DELETE goes to every former member');
  await Promise.all([A, B, C].map((s) => s.next((f) => f.t === 'GUILD_DELETE' && f.d.id === g2.id)));
  assert.equal((await call('GET', `/api/guilds/${g2.id}`, { token: bob.token })).status, 404);
  assert.equal(count('SELECT COUNT(*) AS n FROM roles WHERE guild_id = ?', g2.id), 0, 'roles cascade with the guild');
  assert.equal(count('SELECT COUNT(*) AS n FROM member_roles WHERE guild_id = ?', g2.id), 0, 'member_roles cascade with the guild');

  // ---- feature rows vanish with a core guild delete ----
  const g3 = await w.guild(alice, 'Quiet', bob);
  const q = (await mkRole(alice, { name: 'Q', permissions: ['manage_messages'] }, g3.id)).body;
  await give(alice, bob, q.id, g3.id);
  assert.equal(count('SELECT COUNT(*) AS n FROM roles WHERE guild_id = ?', g3.id), 1);
  assert.equal(app.store.deleteGuild(g3.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM roles WHERE guild_id = ?', g3.id), 0, 'store.deleteGuild leaves no roles');
  assert.equal(count('SELECT COUNT(*) AS n FROM member_roles WHERE guild_id = ?', g3.id), 0, 'store.deleteGuild leaves no member_roles');

  console.log('moderation check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
