import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomInt } from 'node:crypto';

// Time-ordered decimal ids: (ms since epoch << 12), bumped by one when the clock has not moved on.
let lastId = 0n;
export function newId() {
  const t = BigInt(Date.now()) << 12n;
  lastId = t > lastId ? t : lastId + 1n;
  return lastId.toString();
}

const MAX_INT64 = 9223372036854775807n;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const now = () => new Date().toISOString();
const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
const toUser = (r) => ({ id: r.id, username: r.username });
const toGuild = (r) => ({ id: r.id, name: r.name, owner_id: r.owner_id });
const toChannel = (r) => ({ id: r.id, guild_id: r.guild_id, name: r.name, position: r.position, type: r.type, parent_id: r.parent_id });
const toMember = (r) => ({ user: { id: r.id, username: r.username }, joined_at: r.joined_at });
const toMessage = (r) => ({
  id: r.id, channel_id: r.channel_id, guild_id: r.guild_id,
  author: { id: r.author_id, username: r.username },
  content: r.content, created_at: r.created_at, edited_at: r.edited_at,
});
// Message ids are int64 in SQLite (so range scans use the index) and decimal strings outside.
const msgId = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

const SCHEMA_VERSION = 3;
// Feature channel types (announcement, forum, stage, …) are listed like text and voice; dm and thread never are.
const CHANNEL_TYPE_RE = /^[a-z_]{1,20}$/;

// Table bodies, shared by fresh databases and the revision-2 -> 3 rebuild. Order matters for the rebuild.
const TABLES = {
  sessions: `token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL`,
  members: `guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id),
    joined_at TEXT NOT NULL, PRIMARY KEY (guild_id, user_id)`,
  channels: `id TEXT PRIMARY KEY, guild_id TEXT REFERENCES guilds(id) ON DELETE CASCADE, name TEXT NOT NULL, position INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'text', parent_id TEXT REFERENCES channels(id) ON DELETE CASCADE`,
  invites: `code TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
    creator_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL`,
  messages: `id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, guild_id TEXT,
    author_id TEXT NOT NULL REFERENCES users(id), content TEXT NOT NULL, created_at TEXT NOT NULL, edited_at TEXT`,
};
// Columns that exist in a revision-2 table (the new columns take their defaults).
const OLD_COLUMNS = {
  sessions: 'token_hash, user_id, created_at', members: 'guild_id, user_id, joined_at',
  channels: 'id, guild_id, name, position', invites: 'code, guild_id, creator_id, created_at',
  messages: 'id, channel_id, guild_id, author_id, content, created_at, edited_at',
};
const BASE_TABLES = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS guilds (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);`;
const INDEXES = `
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
CREATE INDEX IF NOT EXISTS channels_guild ON channels(guild_id, position);
CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel_id, id);`;

const userVersion = (db) => db.prepare('PRAGMA user_version').get().user_version;

// Brings any older database to SCHEMA_VERSION in one transaction. A failure (including a
// foreign_key_check violation) rolls everything back, so no row is ever lost.
function migrate(db) {
  if (userVersion(db) === SCHEMA_VERSION) return;
  db.exec('PRAGMA foreign_keys = OFF'); // must be set outside the transaction
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const v = userVersion(db); // re-read: another process may have migrated while we waited for the lock
      if (v > SCHEMA_VERSION) throw new Error(`database schema ${v} is newer than this server (${SCHEMA_VERSION})`);
      if (v < SCHEMA_VERSION) {
        db.exec(BASE_TABLES);
        const old = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'channels'").get();
        for (const [name, body] of Object.entries(TABLES)) {
          if (!old) { db.exec(`CREATE TABLE IF NOT EXISTS ${name} (${body})`); continue; }
          db.exec(`CREATE TABLE ${name}_new (${body})`);
          db.exec(`INSERT INTO ${name}_new (${OLD_COLUMNS[name]}) SELECT ${OLD_COLUMNS[name]} FROM ${name}`);
          db.exec(`DROP TABLE ${name}`);
          db.exec(`ALTER TABLE ${name}_new RENAME TO ${name}`);
        }
        db.exec(INDEXES);
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new Error(`migration aborted: ${bad.length} foreign key violation(s), first in table ${bad[0].table}`);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  } finally { db.exec('PRAGMA foreign_keys = ON'); }
}

const CHANNEL_COLS = 'id, guild_id, name, position, type, parent_id';

const MSG_SELECT = `SELECT CAST(m.id AS TEXT) AS id, m.channel_id, m.guild_id, m.author_id, u.username,
  m.content, m.created_at, m.edited_at FROM messages m JOIN users u ON u.id = m.author_id`;

export function openStore(file = ':memory:') {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (file !== ':memory:' && file !== '') db.exec('PRAGMA journal_mode = WAL;');
    migrate(db); // leaves foreign_keys ON
  } catch (err) { db.close(); throw err; }

  const q = {
    insUser: db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)'),
    userByName: db.prepare('SELECT id, username, password_hash FROM users WHERE username = ?'),
    userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
    insSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)'),
    sessionUser: db.prepare('SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'),
    insGuild: db.prepare('INSERT INTO guilds (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)'),
    guild: db.prepare('SELECT id, name, owner_id FROM guilds WHERE id = ?'),
    guildsForUser: db.prepare(`SELECT g.id, g.name, g.owner_id FROM members m JOIN guilds g ON g.id = m.guild_id
      WHERE m.user_id = ? ORDER BY m.rowid`),
    isMember: db.prepare('SELECT 1 AS ok FROM members WHERE guild_id = ? AND user_id = ?'),
    insMember: db.prepare('INSERT OR IGNORE INTO members (guild_id, user_id, joined_at) VALUES (?, ?, ?)'),
    member: db.prepare(`SELECT u.id, u.username, m.joined_at FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.guild_id = ? AND m.user_id = ?`),
    members: db.prepare(`SELECT u.id, u.username, m.joined_at FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.guild_id = ? ORDER BY m.rowid`),
    insChannel: db.prepare('INSERT INTO channels (id, guild_id, name, position, type, parent_id) VALUES (?, ?, ?, ?, ?, ?)'),
    channelCount: db.prepare("SELECT COUNT(*) AS n FROM channels WHERE guild_id = ? AND type NOT IN ('dm', 'thread')"),
    channel: db.prepare(`SELECT ${CHANNEL_COLS} FROM channels WHERE id = ?`),
    channels: db.prepare(`SELECT ${CHANNEL_COLS} FROM channels WHERE guild_id = ? AND type NOT IN ('dm', 'thread') ORDER BY position, id`),
    delChannel: db.prepare('DELETE FROM channels WHERE id = ?'),
    delGuild: db.prepare('DELETE FROM guilds WHERE id = ?'),
    delMember: db.prepare('DELETE FROM members WHERE guild_id = ? AND user_id = ?'),
    delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    insInvite: db.prepare('INSERT INTO invites (code, guild_id, creator_id, created_at) VALUES (?, ?, ?, ?)'),
    invite: db.prepare('SELECT code, guild_id FROM invites WHERE code = ?'),
    insMessage: db.prepare(`INSERT INTO messages (id, channel_id, guild_id, author_id, content, created_at)
      SELECT ?, c.id, c.guild_id, ?, ?, ? FROM channels c WHERE c.id = ?`),
    message: db.prepare(`${MSG_SELECT} WHERE m.id = ?`),
    messages: db.prepare(`${MSG_SELECT} WHERE m.channel_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),
    messagesAfter: db.prepare(`${MSG_SELECT} WHERE m.channel_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`),
    messagesUpTo: db.prepare(`${MSG_SELECT} WHERE m.channel_id = ? AND m.id <= ? ORDER BY m.id DESC LIMIT ?`),
    updMessage: db.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?'),
    delMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  };

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (err) { db.exec('ROLLBACK'); throw err; }
  };
  const one = (row, map) => (row ? map(row) : null);

  const store = {
    createUser({ username, passwordHash }) {
      const id = newId();
      try {
        q.insUser.run(id, username, passwordHash, now());
      } catch (err) {
        if (/UNIQUE/i.test(err.message)) {
          const e = new Error('username already taken');
          e.code = 'USERNAME_TAKEN';
          throw e;
        }
        throw err;
      }
      return { id, username };
    },
    getUserByUsername(username) {
      const r = q.userByName.get(String(username));
      return r ? { id: r.id, username: r.username, password_hash: r.password_hash } : null;
    },
    getUser: (id) => one(q.userById.get(String(id)), toUser),
    createSession(userId) {
      const token = randomBytes(32).toString('base64url');
      q.insSession.run(hashToken(token), userId, now());
      return token;
    },
    getSessionUser: (token) => (typeof token === 'string' && token ? one(q.sessionUser.get(hashToken(token)), toUser) : null),

    createGuild({ name, ownerId }) {
      const id = newId();
      tx(() => {
        const at = now();
        q.insGuild.run(id, name, ownerId, at);
        q.insMember.run(id, ownerId, at);
        q.insChannel.run(newId(), id, 'general', 0, 'text', null);
      });
      return { id, name, owner_id: ownerId };
    },
    getGuild: (id) => one(q.guild.get(String(id)), toGuild),
    listGuildsForUser: (userId) => q.guildsForUser.all(userId).map(toGuild),
    isMember: (guildId, userId) => q.isMember.get(String(guildId), String(userId)) !== undefined,
    addMember: (guildId, userId) => q.insMember.run(guildId, userId, now()).changes > 0,
    getMember: (guildId, userId) => one(q.member.get(String(guildId), String(userId)), toMember),
    listMembers: (guildId) => q.members.all(String(guildId)).map(toMember),

    createChannel({ guildId, name, type = 'text', parentId = null }) {
      if (!CHANNEL_TYPE_RE.test(type)) throw new Error(`invalid channel type ${type}`);
      const id = newId();
      // Every type but dm and thread is listed and positioned; dm and thread channels sit at 0.
      const position = type !== 'dm' && type !== 'thread' ? q.channelCount.get(guildId ?? null).n : 0;
      q.insChannel.run(id, guildId ?? null, name, position, type, parentId);
      return store.getChannel(id);
    },
    deleteChannel: (id) => q.delChannel.run(String(id)).changes > 0, // cascades to messages and feature rows
    deleteGuild: (id) => q.delGuild.run(String(id)).changes > 0, // cascades to channels, messages, members, invites
    removeMember: (guildId, userId) => q.delMember.run(String(guildId), String(userId)).changes > 0,
    deleteSession: (token) => typeof token === 'string' && token !== '' && q.delSession.run(hashToken(token)).changes > 0,
    getChannel: (id) => one(q.channel.get(String(id)), toChannel),
    listChannels: (guildId) => q.channels.all(String(guildId)).map(toChannel),

    createInvite({ guildId, creatorId }) {
      for (;;) {
        let code = '';
        const len = 8 + randomInt(5); // 8..12
        for (let i = 0; i < len; i++) code += ALPHABET[randomInt(ALPHABET.length)];
        try {
          q.insInvite.run(code, guildId, creatorId, now());
          return { code, guild_id: guildId };
        } catch (err) {
          if (!/UNIQUE/i.test(err.message)) throw err;
        }
      }
    },
    getInvite: (code) => {
      const r = q.invite.get(String(code));
      return r ? { code: r.code, guild_id: r.guild_id } : null;
    },

    createMessage({ channelId, authorId, content }) {
      const id = newId();
      q.insMessage.run(BigInt(id), authorId, content, now(), channelId);
      return store.getMessage(id);
    },
    getMessage(id) {
      const n = msgId(id);
      return n === null ? null : one(q.message.get(n), toMessage);
    },
    // Newest first. `around` wins over `after`, which wins over `before`.
    // `after` returns the `limit` messages just above the id (not the newest ones), so paging forward leaves no gap.
    // `around` returns up to limit/2 newer messages plus the id itself and older ones (no backfill near the ends).
    listMessages(channelId, { before, after, around, limit } = {}) {
      let lim = Math.trunc(Number(limit ?? 50));
      lim = Number.isFinite(lim) ? Math.min(100, Math.max(1, lim)) : 50;
      const given = (v) => v !== undefined && v !== null && v !== '';
      const cid = String(channelId);
      if (given(around)) {
        const n = msgId(around);
        if (n === null) return [];
        const newer = Math.floor(lim / 2);
        const up = newer ? q.messagesAfter.all(cid, n, newer).reverse() : [];
        return [...up, ...q.messagesUpTo.all(cid, n, lim - newer)].map(toMessage);
      }
      if (given(after)) {
        const n = msgId(after);
        return n === null ? [] : q.messagesAfter.all(cid, n, lim).reverse().map(toMessage);
      }
      let bound = MAX_INT64;
      if (given(before)) {
        bound = msgId(before);
        if (bound === null) return [];
      }
      return q.messages.all(cid, bound, lim).map(toMessage);
    },
    updateMessage(id, content) {
      const n = msgId(id);
      if (n === null || q.updMessage.run(content, now(), n).changes === 0) return null;
      return store.getMessage(id);
    },
    deleteMessage(id) {
      const n = msgId(id);
      return n !== null && q.delMessage.run(n).changes > 0;
    },
    db,
    close() { db.close(); },
  };
  return store;
}
