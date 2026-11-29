import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, newId } from '../../server/store.js';

test('newId is strictly increasing decimal strings', () => {
  const ids = Array.from({ length: 20000 }, () => newId());
  for (let i = 1; i < ids.length; i++) assert.ok(/^\d+$/.test(ids[i]) && BigInt(ids[i]) > BigInt(ids[i - 1]));
});

test('users: case-insensitive uniqueness and exact shapes', () => {
  const s = openStore(':memory:');
  try {
    const u = s.createUser({ username: 'Alice', passwordHash: 'h' });
    assert.deepEqual(Object.keys(u).sort(), ['id', 'username']);
    assert.throws(() => s.createUser({ username: 'ALICE', passwordHash: 'h' }), { code: 'USERNAME_TAKEN' });
    assert.equal(s.getUserByUsername('aLiCe').password_hash, 'h');
    assert.equal(s.getUserByUsername('nobody'), null);
    assert.deepEqual({ ...s.getUser(u.id) }, u);
    assert.equal(s.getUser('0'), null);
  } finally { s.close(); }
});

test('sessions: random tokens, lookup, unknown', () => {
  const s = openStore(':memory:');
  try {
    const u = s.createUser({ username: 'bob', passwordHash: 'h' });
    const a = s.createSession(u.id); const b = s.createSession(u.id);
    assert.notEqual(a, b); assert.ok(a.length >= 43);
    assert.equal(s.getSessionUser(a).id, u.id);
    assert.equal(s.getSessionUser('x'), null);
    assert.equal(s.getSessionUser(undefined), null);
    assert.equal(s.getSessionUser(''), null);
  } finally { s.close(); }
});

test('guilds, members, channels, invites', () => {
  const s = openStore(':memory:');
  try {
    const a = s.createUser({ username: 'a1', passwordHash: 'h' });
    const b = s.createUser({ username: 'b1', passwordHash: 'h' });
    const g = s.createGuild({ name: 'G', ownerId: a.id });
    assert.deepEqual({ ...g }, { id: g.id, name: 'G', owner_id: a.id });
    assert.deepEqual(s.listChannels(g.id).map((c) => [c.name, c.position]), [['general', 0]]);
    assert.equal(s.createChannel({ guildId: g.id, name: 'x' }).position, 1);
    assert.equal(s.isMember(g.id, b.id), false);
    assert.equal(s.addMember(g.id, b.id), true);
    assert.equal(s.addMember(g.id, b.id), false);
    assert.deepEqual(s.listMembers(g.id).map((m) => m.user.username), ['a1', 'b1']);
    assert.match(s.listMembers(g.id)[0].joined_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    assert.deepEqual(s.listGuildsForUser(b.id).map((x) => x.id), [g.id]);
    const inv = s.createInvite({ guildId: g.id, creatorId: a.id });
    assert.match(inv.code, /^[A-Za-z0-9]{8,12}$/);
    assert.deepEqual({ ...s.getInvite(inv.code) }, inv);
    assert.equal(s.getInvite('nope'), null);
    assert.throws(() => s.createGuild({ name: 'bad', ownerId: 'missing' }));
    assert.equal(s.listGuildsForUser(a.id).length, 1, 'failed createGuild rolled back');
  } finally { s.close(); }
});

test('messages: order, before, limit clamp, edit, delete', () => {
  const s = openStore(':memory:');
  try {
    const a = s.createUser({ username: 'a1', passwordHash: 'h' });
    const g = s.createGuild({ name: 'G', ownerId: a.id });
    const ch = s.listChannels(g.id)[0];
    const ms = Array.from({ length: 120 }, (_, i) => s.createMessage({ channelId: ch.id, authorId: a.id, content: `m${i}` }));
    assert.equal(ms[0].edited_at, null); assert.equal(ms[0].guild_id, g.id);
    assert.deepEqual({ ...ms[0].author }, a);
    assert.equal(s.listMessages(ch.id).length, 50);
    assert.equal(s.listMessages(ch.id, { limit: 1000 }).length, 100);
    assert.equal(s.listMessages(ch.id, { limit: 0 }).length, 1);
    assert.equal(s.listMessages(ch.id)[0].content, 'm119');
    assert.deepEqual(s.listMessages(ch.id, { before: ms[2].id, limit: 10 }).map((m) => m.content), ['m1', 'm0']);
    const up = s.updateMessage(ms[0].id, 'edited');
    assert.equal(up.content, 'edited'); assert.ok(up.edited_at);
    assert.equal(s.updateMessage('1', 'x'), null);
    assert.equal(s.deleteMessage(ms[0].id), true);
    assert.equal(s.deleteMessage(ms[0].id), false);
    assert.equal(s.getMessage(ms[0].id), null);
    assert.equal(s.getMessage('abc'), null);
    assert.equal(s.createMessage({ channelId: 'nochannel', authorId: a.id, content: 'x' }), null);
  } finally { s.close(); }
});
