// Acceptance check for FEATURES.md 3.15.5 (bans, timeouts, audit log).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds, sleep, uid } from './_kit.mjs';

const dir = tmpDir('w3-bans');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'bans', 'audit', 'invites2', 'reactions', 'threads'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const erin = await w.reg('erin'); const frank = await w.reg('frank'); const gus = await w.reg('gus'); const hank = await w.reg('hank'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Court', bob, carol, dave, erin, frank, gus, hank);
  const ch = g.general.id;
  const g2 = await w.guild(alice, 'Annex', carol);
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave); const E = await w.stream(eve);
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const mkRole = (body) => call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body });
  const ban = (u, target, body) => call('PUT', `/api/guilds/${g.id}/bans/${target.id}`, { token: u.token, body: body ?? {} });
  const unban = (u, target) => call('DELETE', `/api/guilds/${g.id}/bans/${target.id}`, { token: u.token });
  const tmo = (u, target, seconds) => call('PUT', `/api/guilds/${g.id}/members/${target.id}/timeout`, { token: u.token, body: { seconds } });
  const untmo = (u, target) => call('DELETE', `/api/guilds/${g.id}/members/${target.id}/timeout`, { token: u.token });
  const inviteCode = async () => (await call('POST', `/api/guilds/${g.id}/invites`, { token: alice.token })).body.code;
  const rejoin = (u, code) => call('POST', `/api/invites/${code}`, { token: u.token });
  const msgs = async (u, cid = ch) => (await call('GET', `/api/channels/${cid}/messages?limit=100`, { token: u.token })).body;
  const log = async (u, q = '') => call('GET', `/api/guilds/${g.id}/audit-log${q}`, { token: u.token });

  // ---- the new permissions exist ----
  let r = await mkRole({ name: 'Mods', permissions: ['ban_members', 'moderate_members', 'view_audit_log', 'manage_messages'] });
  assert.equal(r.status, 201, 'the three new permissions are known: ' + JSON.stringify(r.body));
  const mods = r.body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${mods.id}`, { token: alice.token })).status, 204);

  // ---- ban validation and permissions ----
  assert.equal((await ban(carol, dave)).status, 403, 'plain members cannot ban');
  assert.equal((await ban(eve, dave)).status, 404, 'outsiders get 404');
  r = await ban(bob, alice); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_target', 'the owner cannot be banned');
  assert.equal((await ban(bob, bob)).body.error, 'invalid_target', 'nor yourself');
  assert.equal((await ban(bob, carol, { reason: 'r'.repeat(201) })).status, 400, 'reason over 200');
  assert.equal((await ban(bob, carol, { delete_message_seconds: 604801 })).status, 400, 'window over 7 days');
  assert.equal((await ban(bob, carol, { delete_message_seconds: -1 })).status, 400, 'negative window');
  assert.equal(count('SELECT COUNT(*) AS n FROM bans WHERE guild_id = ?', g.id), 0, 'rejected bans leave no rows');

  // ---- ban with message cleanup ----
  const second = await w.channel(alice, g.id, 'second');
  const c1 = await w.msg(carol, ch, 'carol one'); const c2 = await w.msg(carol, second.id, 'carol two');
  const d1 = await w.msg(dave, ch, 'dave one'); const b1 = await w.msg(bob, ch, 'bob one');
  const annex = await w.msg(carol, g2.general.id, 'carol elsewhere'); const e1 = await w.msg(erin, ch, 'erin one');
  w.bus.clear();
  assert.equal((await ban(bob, carol, { reason: 'spam', delete_message_seconds: 3600 })).status, 204);
  const rem = w.seen((p) => p.t === 'GUILD_MEMBER_REMOVE')[0];
  assert.ok(rem && rem.guild_id === g.id && rem.d.user.id === carol.id, 'GUILD_MEMBER_REMOVE to the guild, as for a kick');
  const gd = w.seen((p) => p.t === 'GUILD_DELETE')[0];
  assert.ok(gd && sameIds(gd.user_ids, [carol.id]) && gd.d.id === g.id, 'GUILD_DELETE to the banned user');
  await C.next((f) => f.t === 'GUILD_DELETE' && f.d.id === g.id);
  await A.next((f) => f.t === 'GUILD_MEMBER_REMOVE' && f.d.user.id === carol.id);
  assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: carol.token })).status, 404, 'carol is out');
  const left = (await msgs(alice)).map((m) => m.id);
  assert.ok(!left.includes(c1.id), 'her messages in the window are gone'); assert.ok(left.includes(d1.id) && left.includes(b1.id), 'other people keep theirs');
  assert.equal((await msgs(alice, second.id)).some((m) => m.id === c2.id), false, 'in every channel of the guild');
  assert.equal((await msgs(alice, g2.general.id)).some((m) => m.id === annex.id), true, 'but not in other guilds');
  assert.equal((await ban(bob, erin, { reason: 'rude' })).status, 204);
  assert.ok((await msgs(alice)).some((m) => m.id === e1.id), 'no delete window means nothing is removed');
  assert.equal((await ban(bob, frank, { delete_message_seconds: 0 })).status, 204, 'window 0 is valid');
  assert.equal(count('SELECT COUNT(*) AS n FROM bans WHERE guild_id = ?', g.id), 3);

  // ---- ban list ----
  r = await call('GET', `/api/guilds/${g.id}/bans`, { token: bob.token });
  assert.equal(r.status, 200); assert.equal(r.body.length, 3);
  const entry = r.body.find((x) => x.user.id === carol.id);
  assert.equal(entry.user.username, 'carol'); assert.equal(entry.reason, 'spam'); assert.equal(entry.moderator_id, bob.id); assert.ok(entry.created_at != null);
  assert.equal((await call('GET', `/api/guilds/${g.id}/bans`, { token: dave.token })).status, 403, 'needs ban_members');
  assert.equal((await call('GET', `/api/guilds/${g.id}/bans`, { token: carol.token })).status, 404, 'the banned are no longer members');

  // ---- joining while banned, and unbanning ----
  const code = await inviteCode();
  r = await rejoin(carol, code); assert.equal(r.status, 403); assert.equal(r.body.error, 'banned');
  assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: carol.token })).status, 404, 'still outside');
  assert.equal((await unban(dave, carol)).status, 403, 'unbanning needs ban_members');
  assert.equal((await unban(bob, carol)).status, 204);
  assert.equal((await call('GET', `/api/guilds/${g.id}/bans`, { token: bob.token })).body.length, 2);
  assert.equal((await rejoin(carol, code)).status, 200, 'after the unban the invite works again');
  assert.equal((await rejoin(erin, code)).status, 403, 'erin is still banned');

  // ---- timeouts: validation ----
  assert.equal((await tmo(carol, dave, 60)).status, 403, 'needs moderate_members');
  assert.equal((await tmo(bob, alice, 60)).status, 400, 'the owner cannot be timed out');
  assert.equal((await tmo(bob, dave, 0)).status, 400); assert.equal((await tmo(bob, dave, 2419201)).status, 400); assert.equal((await tmo(bob, dave, 'soon')).status, 400);
  assert.equal((await untmo(carol, dave)).status, 403);

  // ---- timeouts: effect, event, extras ----
  const d2 = await w.msg(bob, ch, 'react to this');
  w.bus.clear();
  assert.equal((await tmo(bob, dave, 600)).status, 204);
  const mu = w.seen((p) => p.t === 'GUILD_MEMBER_UPDATE')[0];
  assert.ok(mu && mu.guild_id === g.id && mu.d.guild_id === g.id && mu.d.user_id === dave.id && mu.d.timeout_until, 'GUILD_MEMBER_UPDATE to the guild');
  await C.next((f) => f.t === 'GUILD_MEMBER_UPDATE' && f.d.user_id === dave.id && f.d.timeout_until);
  await E.none((f) => f.t === 'GUILD_MEMBER_UPDATE', 300);
  r = await w.send(dave, ch, 'muted words');
  assert.equal(r.status, 403); assert.equal(r.body.error, 'timed_out'); assert.ok(typeof r.body.retry_after === 'number' && r.body.retry_after > 0 && r.body.retry_after <= 600, 'retry_after is the remaining seconds');
  r = await call('PUT', `/api/channels/${ch}/messages/${d2.id}/reactions/${encodeURIComponent('👍')}`, { token: dave.token });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'timed_out', 'reacting is blocked');
  r = await call('POST', `/api/channels/${ch}/messages/${d2.id}/threads`, { token: dave.token, body: { name: 'sneaky' } });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'timed_out', 'starting threads is blocked');
  assert.equal((await call('GET', `/api/channels/${ch}/messages`, { token: dave.token })).status, 200, 'reading still works');
  assert.equal((await w.send(bob, ch, 'others can talk')).status, 201);
  const D2 = await w.stream(dave);
  const gx = D2.ready.d.guilds.find((x) => x.id === g.id);
  assert.ok(gx.timeouts && gx.timeouts[dave.id], 'READY guild entries carry timeouts'); assert.deepEqual(Object.keys(gx.timeouts), [dave.id]);

  w.bus.clear();
  assert.equal((await untmo(bob, dave)).status, 204);
  const mu2 = w.seen((p) => p.t === 'GUILD_MEMBER_UPDATE')[0];
  assert.ok(mu2 && mu2.d.user_id === dave.id && mu2.d.timeout_until === null, 'timeout_until null when lifted');
  assert.equal((await w.send(dave, ch, 'free again')).status, 201);
  assert.equal(Object.keys((await w.stream(dave)).ready.d.guilds.find((x) => x.id === g.id).timeouts || {}).length, 0, 'extras drop lifted timeouts');

  // ---- a timeout runs out by itself ----
  assert.equal((await tmo(bob, gus, 1)).status, 204);
  assert.equal((await w.send(gus, ch, 'too soon')).body.error, 'timed_out');
  await sleep(2500);
  assert.equal((await w.send(gus, ch, 'after the wait')).status, 201, 'one second later the member may talk');

  // ---- audit log: generate one of everything ----
  const own = await w.msg(dave, ch, 'my own words');
  const rt = (await mkRole({ name: 'Tmp', permissions: [] })).body;
  const nc = await w.channel(alice, g.id, 'audited');
  assert.equal((await call('PATCH', `/api/channels/${nc.id}`, { token: alice.token, body: { name: 'audited-2' } })).status, 200);
  assert.equal((await call('DELETE', `/api/channels/${nc.id}`, { token: alice.token })).status, 204);
  assert.equal((await call('PATCH', `/api/guilds/${g.id}/roles/${rt.id}`, { token: alice.token, body: { name: 'Tmp2', color: null, permissions: [] } })).status, 200);
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${gus.id}/roles/${rt.id}`, { token: alice.token })).status, 204);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${gus.id}/roles/${rt.id}`, { token: alice.token })).status, 204);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/roles/${rt.id}`, { token: alice.token })).status, 204);
  assert.equal((await call('PATCH', `/api/guilds/${g.id}`, { token: alice.token, body: { name: 'Court II' } })).status, 200);
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: bob.token })).body;
  assert.equal((await call('DELETE', `/api/invites/${inv.code}`, { token: alice.token })).status, 204);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/@me`, { token: hank.token })).status, 204, 'hank leaves');
  const hankKick = await call('DELETE', `/api/guilds/${g.id}/members/${dave.id}`, { token: alice.token });
  assert.equal(hankKick.status, 204, 'dave is kicked');
  const victim = await w.msg(gus, ch, 'moderated line');
  const preDel = (await log(alice)).body.filter((e) => /message/i.test(e.action) && /delete/i.test(e.action)).length;
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${victim.id}`, { token: bob.token })).status, 204, 'bob deletes gus message');
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${(await w.msg(gus, ch, 'self delete')).id}`, { token: gus.token })).status, 204, 'author deletes own');
  assert.ok(own.id);

  // ---- audit log: read ----
  assert.equal((await log(gus)).status, 403, 'needs view_audit_log'); assert.equal((await log(eve)).status, 404);
  r = await log(bob); assert.equal(r.status, 200);
  const all = r.body;
  for (const e of all) assert.deepEqual(Object.keys(e).sort(), ['action', 'actor', 'created_at', 'details', 'id', 'target_id']);
  const ids = all.map((e) => BigInt(e.id));
  assert.ok(ids.every((x, i) => i === 0 || ids[i - 1] > x), 'newest first');
  const is = (re, extra) => (e) => re.test(e.action) && (!extra || extra.test(e.action));
  const hit = (name, pred, actor, target) => {
    const e = all.find((x) => pred(x) && (!target || String(x.target_id) === String(target)));
    assert.ok(e, 'audit entry for ' + name + ' in ' + all.map((x) => x.action).join(','));
    if (actor) assert.equal(uid(e.actor), actor.id, 'actor of ' + name);
    return e;
  };
  const banEntry = hit('ban', is(/(^|[^a-z])ban/i), bob, carol.id);
  assert.ok(JSON.stringify(banEntry.details).includes('spam'), 'details carry the reason'); assert.ok(banEntry.created_at != null);
  hit('unban', is(/unban/i), bob, carol.id); hit('timeout', is(/(^|[^a-z])timeout/i), bob, dave.id); hit('untimeout', is(/untimeout/i), bob, dave.id);
  hit('kick', is(/kick/i), alice, dave.id); hit('member leave', is(/leave/i), hank);
  hit('channel create', is(/channel/i, /create/i), alice, nc.id); hit('channel update', is(/channel/i, /update/i), alice, nc.id); hit('channel delete', is(/channel/i, /delete/i), alice, nc.id);
  hit('role create', is(/role/i, /create/i), alice, rt.id); hit('role update', is(/role/i, /update/i), alice, rt.id); hit('role delete', is(/role/i, /delete/i), alice, rt.id);
  hit('role assign', is(/^member_role_add$/), alice); hit('role unassign', is(/^member_role_remove$/), alice);
  hit('guild update', is(/guild/i, /update/i), alice); hit('invite create', is(/invite/i, /create/i), bob); hit('invite delete', is(/invite/i, /delete/i), alice);
  const md = hit('message delete by a moderator', is(/message/i, /delete/i), bob);
  assert.equal(all.filter((e) => /message/i.test(e.action) && /delete/i.test(e.action)).length, preDel + 1, 'an author deleting their own message is not logged');
  assert.ok(md);

  // ---- audit log: paging and filtering ----
  r = await log(alice, '?limit=2'); assert.equal(r.body.length, 2); assert.deepEqual(r.body.map((e) => e.id), all.slice(0, 2).map((e) => e.id));
  r = await log(alice, `?before=${all[2].id}&limit=2`); assert.deepEqual(r.body.map((e) => e.id), all.slice(3, 5).map((e) => e.id), 'before pages older entries');
  r = await log(alice, '?limit=500'); assert.equal(r.status, 200); assert.ok(r.body.length <= 100, 'limit is capped at 100');
  r = await log(alice, '?action=' + encodeURIComponent(banEntry.action));
  assert.ok(r.body.length >= 1 && r.body.length < all.length && r.body.every((e) => e.action === banEntry.action), 'action filter');

  // ---- cleanup ----
  assert.ok(count('SELECT COUNT(*) AS n FROM audit_log WHERE guild_id = ?', g.id) > 5);
  assert.equal(app.store.deleteGuild(g.id), true);
  for (const t of ['bans', 'timeouts', 'audit_log']) assert.equal(count(`SELECT COUNT(*) AS n FROM ${t} WHERE guild_id = ?`, g.id), 0, 'deleting the guild removes ' + t);

  console.log('w3-bans check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
