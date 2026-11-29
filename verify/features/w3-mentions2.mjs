// Acceptance check for FEATURES.md 3.15.12, server part (@everyone, @here, role mentions).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('w3-mentions2');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['mentions', 'moderation', 'dms'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Hall', bob, carol, dave);
  const g2 = await w.guild(alice, 'Annex');
  const ch = g.general.id;
  const mkRole = (body, gid = g.id) => call('POST', `/api/guilds/${gid}/roles`, { token: alice.token, body });
  const give = (u, rid) => call('PUT', `/api/guilds/${g.id}/members/${u.id}/roles/${rid}`, { token: alice.token });
  const take = (u, rid) => call('DELETE', `/api/guilds/${g.id}/members/${u.id}/roles/${rid}`, { token: alice.token });
  const mods = (await mkRole({ name: 'Mods', permissions: ['manage_messages'] })).body;
  const raiders = (await mkRole({ name: 'Raiders', permissions: [] })).body;
  const empty = (await mkRole({ name: 'Nobody', permissions: [] })).body;
  const foreign = (await mkRole({ name: 'Foreign', permissions: [] }, g2.id)).body;
  await give(bob, mods.id); await give(dave, raiders.id);
  const D = await w.stream(dave); const E = await w.stream(eve);
  const role = (id) => `<@&${id}>`;

  // ---- decoration defaults ----
  const plain = await w.msg(carol, ch, 'just talking');
  assert.strictEqual(plain.mention_everyone, false); assert.deepEqual(plain.mention_roles, []); assert.deepEqual(plain.mentions, []);

  // ---- @everyone and @here need manage_messages (or ownership) ----
  let m = await w.msg(alice, ch, '@everyone dinner is ready');
  assert.strictEqual(m.mention_everyone, true, 'the owner may'); assert.deepEqual(m.mentions, [], 'mentions lists only direct mentions');
  m = await w.msg(bob, ch, 'heads up @here');
  assert.strictEqual(m.mention_everyone, true, '@here through a role with manage_messages');
  m = await w.msg(bob, ch, 'hey @everyone!');
  assert.strictEqual(m.mention_everyone, true, 'punctuation after the word');
  m = await w.msg(carol, ch, '@everyone look at me');
  assert.strictEqual(m.mention_everyone, false, 'a plain member cannot'); assert.equal(m.content, '@everyone look at me', 'the text stays as written');
  assert.strictEqual((await w.msg(carol, ch, 'also @here')).mention_everyone, false);
  assert.strictEqual((await w.msg(dave, ch, '@everyone')).mention_everyone, false, 'roles without the permission do not count');
  const carolRole = (await mkRole({ name: 'Trusted', permissions: ['manage_messages'] })).body;
  await give(carol, carolRole.id);
  assert.strictEqual((await w.msg(carol, ch, '@everyone now allowed')).mention_everyone, true, 'permission gained');
  await take(carol, carolRole.id);
  assert.strictEqual((await w.msg(carol, ch, '@everyone again')).mention_everyone, false, 'and lost');

  // ---- role mentions ----
  m = await w.msg(carol, ch, `calling ${role(raiders.id)} to arms`);
  assert.deepEqual(m.mention_roles, [raiders.id]); assert.strictEqual(m.mention_everyone, false); assert.deepEqual(m.mentions, [], 'roles are not user mentions');
  m = await w.msg(carol, ch, `${role(raiders.id)} ${role(mods.id)} ${role(raiders.id)}`);
  assert.ok(sameIds(m.mention_roles, [raiders.id, mods.id]) && m.mention_roles.length === 2, 'several roles, no duplicates');
  assert.ok(sameIds((await w.msg(carol, ch, role(empty.id))).mention_roles, [empty.id]), 'a role without members is still a mention');
  assert.deepEqual((await w.msg(carol, ch, role('123456789'))).mention_roles, [], 'unknown role ids are ignored');
  assert.deepEqual((await w.msg(carol, ch, role(foreign.id))).mention_roles, [], 'roles of other guilds are ignored');
  const doomed = (await mkRole({ name: 'Doomed', permissions: [] })).body;
  assert.deepEqual((await w.msg(carol, ch, role(doomed.id))).mention_roles, [doomed.id]);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/roles/${doomed.id}`, { token: alice.token })).status, 204);
  assert.deepEqual((await w.msg(carol, ch, role(doomed.id))).mention_roles, [], 'deleted roles are ignored');

  // ---- combined with direct mentions ----
  m = await w.msg(alice, ch, `@dave ${role(raiders.id)} @everyone`);
  assert.deepEqual(m.mentions, [dave.id]); assert.deepEqual(m.mention_roles, [raiders.id]); assert.strictEqual(m.mention_everyone, true);

  // ---- delivery, listing, edits ----
  w.bus.clear();
  const sent = await w.msg(alice, ch, `@everyone ${role(raiders.id)}`);
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === sent.id)[0];
  assert.ok(mc && mc.guild_id === g.id && mc.d.mention_everyone === true && sameIds(mc.d.mention_roles, [raiders.id]), 'MESSAGE_CREATE carries the fields to the guild');
  const got = await D.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === sent.id);
  assert.strictEqual(got.d.mention_everyone, true);
  await E.none((f) => f.t === 'MESSAGE_CREATE', 300);
  const listed = (await call('GET', `/api/channels/${ch}/messages?limit=100`, { token: bob.token })).body.find((x) => x.id === sent.id);
  assert.strictEqual(listed.mention_everyone, true); assert.deepEqual(listed.mention_roles, [raiders.id]);
  {
    let r = await call('PATCH', `/api/channels/${ch}/messages/${plain.id}`, { token: carol.token, body: { content: '@everyone edited in' } });
    assert.equal(r.status, 200); assert.strictEqual(r.body.mention_everyone, false, 'an edit by a plain member does not gain @everyone');
    r = await call('PATCH', `/api/channels/${ch}/messages/${plain.id}`, { token: carol.token, body: { content: `edited ${role(mods.id)}` } });
    assert.deepEqual(r.body.mention_roles, [mods.id], 'edits recompute role mentions');
    r = await call('PATCH', `/api/channels/${ch}/messages/${sent.id}`, { token: alice.token, body: { content: 'no pings any more' } });
    assert.strictEqual(r.body.mention_everyone, false); assert.deepEqual(r.body.mention_roles, [], 'removing the text removes the mention');
    r = await call('PATCH', `/api/channels/${ch}/messages/${sent.id}`, { token: alice.token, body: { content: 'ping @here' } });
    assert.strictEqual(r.body.mention_everyone, true, 'edits recompute @here for an allowed author');
    const up = await D.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === sent.id && f.d.mention_everyone === true);
    assert.ok(up);
  }

  // ---- direct messages have no guild-wide mentions ----
  const dm = (await call('POST', '/api/dms', { token: bob.token, body: { user_id: alice.id } })).body;
  m = await w.msg(bob, dm.id, `@everyone @here ${role(raiders.id)} @alice`);
  assert.strictEqual(m.mention_everyone, false); assert.deepEqual(m.mention_roles, []); assert.deepEqual(m.mentions, [alice.id], 'DM participants can still be mentioned directly');

  console.log('w3-mentions2 check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
