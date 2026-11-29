import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../server/store.js';

const REV2 = `
CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE guilds (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE members (guild_id TEXT NOT NULL REFERENCES guilds(id), user_id TEXT NOT NULL REFERENCES users(id), joined_at TEXT NOT NULL, PRIMARY KEY (guild_id, user_id));
CREATE INDEX members_user ON members(user_id);
CREATE TABLE channels (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id), name TEXT NOT NULL, position INTEGER NOT NULL);
CREATE INDEX channels_guild ON channels(guild_id, position);
CREATE TABLE invites (code TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id), creator_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id), guild_id TEXT NOT NULL, author_id TEXT NOT NULL REFERENCES users(id), content TEXT NOT NULL, created_at TEXT NOT NULL, edited_at TEXT);
INSERT INTO users VALUES ('1', 'ann', 'x:y', '2026-01-01T00:00:00.000Z'), ('2', 'ben', 'x:y', '2026-01-01T00:00:00.000Z');
INSERT INTO sessions VALUES ('hash1', '1', '2026-01-01T00:00:00.000Z');
INSERT INTO guilds VALUES ('10', 'G', '1', '2026-01-01T00:00:00.000Z');
INSERT INTO members VALUES ('10', '1', '2026-01-01T00:00:00.000Z'), ('10', '2', '2026-01-02T00:00:00.000Z');
INSERT INTO channels VALUES ('20', '10', 'general', 0), ('21', '10', 'random', 1);
INSERT INTO invites VALUES ('inviteCode1', '10', '1', '2026-01-01T00:00:00.000Z');
INSERT INTO messages VALUES (900000000000000001, '20', '10', '1', 'big id survives', '2026-01-01T00:00:00.000Z', NULL), (5, '21', '10', '2', 'second', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');`;

const count = (db, t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const onDelete = (db, table) => db.prepare(`PRAGMA foreign_key_list(${table})`).all().map((r) => `${r.from}>${r.table}:${r.on_delete}`).sort();
const version = (db) => db.prepare('PRAGMA user_version').get().user_version;

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-store-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('fresh database is created at schema version 3 with cascading keys', () => {
  const s = openStore(':memory:');
  try {
    assert.equal(version(s.db), 3);
    assert.equal(s.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.deepEqual(onDelete(s.db, 'messages').filter((x) => x.startsWith('channel_id')), ['channel_id>channels:CASCADE']);
    assert.deepEqual(onDelete(s.db, 'sessions'), ['user_id>users:CASCADE']);
    assert.deepEqual(onDelete(s.db, 'channels'), ['guild_id>guilds:CASCADE', 'parent_id>channels:CASCADE']);
    assert.equal(s.db.prepare('PRAGMA table_info(messages)').all().find((c) => c.name === 'guild_id').notnull, 0, 'messages.guild_id is nullable');
  } finally { s.close(); }
});

test('migration keeps every row, rebuilds keys, and is idempotent', () => withDir((dir) => {
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(REV2);
  old.close();
  let s = openStore(file);
  try {
    assert.equal(version(s.db), 3);
    assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(s.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.deepEqual(['users', 'sessions', 'guilds', 'members', 'channels', 'invites', 'messages'].map((t) => count(s.db, t)), [2, 1, 1, 2, 2, 1, 2]);
    assert.deepEqual(s.getChannel('21'), { id: '21', guild_id: '10', name: 'random', position: 1, type: 'text', parent_id: null });
    assert.equal(s.getMessage('900000000000000001').content, 'big id survives');
    assert.ok(s.getMessage('5').edited_at);
    assert.deepEqual(s.listMembers('10').map((m) => m.user.username), ['ann', 'ben']);
    assert.ok(!s.db.prepare('SELECT group_concat(sql) AS s FROM sqlite_master').get().s.includes('_new'), 'no temporary names left in the schema');
    assert.deepEqual(onDelete(s.db, 'members').filter((x) => x.startsWith('guild_id')), ['guild_id>guilds:CASCADE']);
    assert.deepEqual(onDelete(s.db, 'invites').filter((x) => x.startsWith('guild_id')), ['guild_id>guilds:CASCADE']);
    assert.equal(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('members_user','channels_guild')").all().length, 2, 'indexes recreated');
    assert.equal(s.deleteGuild('10'), true);
    assert.deepEqual(['members', 'channels', 'invites', 'messages'].map((t) => count(s.db, t)), [0, 0, 0, 0]);
    assert.equal(count(s.db, 'users'), 2);
  } finally { s.close(); }
  s = openStore(file); // a second open must not touch anything
  try { assert.equal(count(s.db, 'users'), 2); assert.equal(version(s.db), 3); } finally { s.close(); }
}));

test('a migration that would break a foreign key rolls back and loses nothing', () => withDir((dir) => {
  const file = path.join(dir, 'bad.db');
  const old = new DatabaseSync(file);
  old.exec(REV2);
  old.exec("PRAGMA foreign_keys = OFF; INSERT INTO messages VALUES (6, 'ghost-channel', '10', '1', 'orphan', '2026-01-01T00:00:00.000Z', NULL);");
  old.close();
  assert.throws(() => openStore(file), /foreign key/);
  const check = new DatabaseSync(file);
  try {
    assert.equal(version(check), 0);
    assert.equal(count(check, 'messages'), 3);
    assert.equal(check.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE '%_new'").get(), undefined, 'no half-built tables');
  } finally { check.close(); }
}));

test('a database from a newer server is refused', () => withDir((dir) => {
  const file = path.join(dir, 'new.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 9');
  db.close();
  assert.throws(() => openStore(file), /newer/);
}));

test('channels: types, positions, listing, deletes cascade', () => {
  const s = openStore(':memory:');
  try {
    const a = s.createUser({ username: 'a1', passwordHash: 'h' });
    const b = s.createUser({ username: 'b1', passwordHash: 'h' });
    const g = s.createGuild({ name: 'G', ownerId: a.id });
    const general = s.listChannels(g.id)[0];
    const voice = s.createChannel({ guildId: g.id, name: 'v', type: 'voice' });
    const thread = s.createChannel({ guildId: g.id, name: 't', type: 'thread', parentId: general.id });
    const next = s.createChannel({ guildId: g.id, name: 'n' });
    assert.deepEqual([voice.position, thread.position, next.position], [1, 0, 2]);
    assert.deepEqual([thread.type, thread.parent_id, voice.parent_id], ['thread', general.id, null]);
    assert.deepEqual(s.listChannels(g.id).map((c) => c.name), ['general', 'v', 'n']);
    const dm = s.createChannel({ guildId: null, name: '', type: 'dm' });
    assert.deepEqual({ ...dm }, { id: dm.id, guild_id: null, name: '', position: 0, type: 'dm', parent_id: null });
    assert.throws(() => s.createChannel({ guildId: g.id, name: 'x', type: 'Bad type' }), /invalid channel type/);
    const m = s.createMessage({ channelId: dm.id, authorId: a.id, content: 'hi' });
    assert.equal(m.guild_id, null);
    const tm = s.createMessage({ channelId: thread.id, authorId: a.id, content: 'in thread' });
    assert.equal(s.deleteChannel(general.id), true); // takes the thread (parent_id) and its messages along
    assert.equal(s.getChannel(thread.id), null);
    assert.equal(s.getMessage(tm.id), null);
    assert.equal(s.deleteChannel(general.id), false);
    assert.equal(s.getMessage(m.id).content, 'hi');
    assert.equal(s.addMember(g.id, b.id), true);
    assert.equal(s.removeMember(g.id, b.id), true);
    assert.equal(s.removeMember(g.id, b.id), false);
    assert.equal(s.isMember(g.id, b.id), false);
    assert.equal(s.deleteGuild(g.id), true);
    assert.equal(s.deleteGuild(g.id), false);
    assert.equal(s.getChannel(voice.id), null);
  } finally { s.close(); }
});

test('sessions can be revoked', () => {
  const s = openStore(':memory:');
  try {
    const u = s.createUser({ username: 'u1', passwordHash: 'h' });
    const t1 = s.createSession(u.id); const t2 = s.createSession(u.id);
    assert.equal(s.deleteSession(t1), true);
    assert.equal(s.deleteSession(t1), false);
    assert.equal(s.getSessionUser(t1), null);
    assert.equal(s.getSessionUser(t2).id, u.id);
    for (const bad of [undefined, null, '', 5]) assert.equal(s.deleteSession(bad), false);
  } finally { s.close(); }
});

test('listMessages: before, after and around', () => {
  const s = openStore(':memory:');
  try {
    const a = s.createUser({ username: 'a1', passwordHash: 'h' });
    const g = s.createGuild({ name: 'G', ownerId: a.id });
    const ch = s.listChannels(g.id)[0];
    const other = s.createChannel({ guildId: g.id, name: 'other' });
    s.createMessage({ channelId: other.id, authorId: a.id, content: 'elsewhere' });
    const ms = Array.from({ length: 10 }, (_, i) => s.createMessage({ channelId: ch.id, authorId: a.id, content: `m${i}` }));
    const names = (list) => list.map((m) => m.content);
    assert.deepEqual(names(s.listMessages(ch.id, { after: ms[7].id })), ['m9', 'm8']);
    assert.deepEqual(names(s.listMessages(ch.id, { after: ms[2].id, limit: 3 })), ['m5', 'm4', 'm3'], 'after pages forward without a gap');
    assert.deepEqual(names(s.listMessages(ch.id, { after: ms[9].id })), []);
    assert.deepEqual(names(s.listMessages(ch.id, { around: ms[5].id, limit: 3 })), ['m6', 'm5', 'm4']);
    assert.deepEqual(names(s.listMessages(ch.id, { around: ms[5].id, limit: 4 })), ['m7', 'm6', 'm5', 'm4']);
    assert.deepEqual(names(s.listMessages(ch.id, { around: ms[5].id, limit: 1 })), ['m5']);
    assert.deepEqual(names(s.listMessages(ch.id, { around: ms[0].id, limit: 4 })), ['m2', 'm1', 'm0']);
    assert.deepEqual(names(s.listMessages(ch.id, { around: ms[9].id, limit: 4 })), ['m9', 'm8']);
    s.deleteMessage(ms[5].id);
    assert.deepEqual(names(s.listMessages(ch.id, { around: ms[5].id, limit: 3 })), ['m6', 'm4', 'm3'], 'a deleted id still centres the window');
    assert.deepEqual(s.listMessages(ch.id, { around: 'abc' }), []);
    assert.deepEqual(s.listMessages(ch.id, { after: '99999999999999999999' }), []);
    assert.equal(s.listMessages(ch.id, { after: '0', limit: 1000 }).length, 9);
  } finally { s.close(); }
});
