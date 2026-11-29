// Announcement channels (FEATURES.md 3.16.2, 3.16.13): a channel type only moderators post in, follows from text
// channels (possibly in other guilds), and crossposting a message into every follower. Decorations: published, crosspost_from.
const MAX_INT64 = (1n << 63n) - 1n;
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
const TYPE = 'announcement';

export function setup({ db, store, hooks, helpers, newId, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS channel_follows (
      id TEXT PRIMARY KEY,
      source_channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      target_channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      UNIQUE (source_channel_id, target_channel_id));
    CREATE INDEX IF NOT EXISTS channel_follows_target ON channel_follows(target_channel_id);
    CREATE TABLE IF NOT EXISTS published (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS crossposts (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      source_message_id TEXT NOT NULL, source_channel_id TEXT NOT NULL, source_guild_id TEXT NOT NULL,
      source_guild_name TEXT NOT NULL DEFAULT '', source_channel_name TEXT NOT NULL DEFAULT '');`);

  hooks.channelTypes[TYPE] = { text: true };

  const q = {
    follow: db.prepare('SELECT * FROM channel_follows WHERE id = ?'),
    bySource: db.prepare('SELECT * FROM channel_follows WHERE source_channel_id = ? ORDER BY rowid'),
    dup: db.prepare('SELECT 1 AS x FROM channel_follows WHERE source_channel_id = ? AND target_channel_id = ?'),
    insFollow: db.prepare('INSERT INTO channel_follows (id, source_channel_id, target_channel_id, guild_id, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    delFollow: db.prepare('DELETE FROM channel_follows WHERE id = ?'),
    insPublished: db.prepare('INSERT OR IGNORE INTO published (message_id) VALUES (?)'),
    insCross: db.prepare(`INSERT OR REPLACE INTO crossposts (message_id, source_message_id, source_channel_id, source_guild_id, source_guild_name, source_channel_name)
      VALUES (?, ?, ?, ?, ?, ?)`),
  };
  const followOut = (r) => ({ id: r.id, source_channel_id: r.source_channel_id, target_channel_id: r.target_channel_id, guild_id: r.guild_id });
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');
  const forbidden = (perm) => new HttpError(403, 'forbidden', `Missing permission ${perm}.`);
  const notAnnouncement = () => new HttpError(400, 'not_announcement', 'This is not an announcement channel.');

  // Source channel of a follow route: visible to the caller (404 otherwise) and an announcement channel.
  const announcementFor = (user, id) => {
    const found = helpers.channelFor(user, id);
    if (found.channel.type !== TYPE) throw notAnnouncement();
    return found;
  };

  // The copy being posted right now: postMessage runs afterMessageCreate synchronously, before it decorates and dispatches.
  let copying = null;

  hooks.validateMessage.push(({ user, channel, guild }) => {
    if (channel?.type !== TYPE || !guild) return;
    if (!helpers.can(user.id, guild, 'manage_messages')) {
      throw new HttpError(403, 'forbidden', 'Only moderators can post in announcement channels.');
    }
  });

  hooks.afterMessageCreate.push(({ message }) => {
    const c = copying;
    if (!c) return;
    copying = null;
    const id = key(message.id);
    if (id !== null) q.insCross.run(id, c.message_id, c.channel_id, c.guild_id, c.guild_name, c.channel_name);
  });

  hooks.decorateMessages.push((messages) => {
    const ids = messages.map((m) => key(m.id)).filter((k) => k !== null);
    const published = new Set();
    const crossed = new Map();
    for (let i = 0; i < ids.length; i += 400) {
      const slice = ids.slice(i, i + 400);
      const marks = slice.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT CAST(message_id AS TEXT) AS id FROM published WHERE message_id IN (${marks})`).all(...slice)) published.add(r.id);
      for (const r of db.prepare(`SELECT CAST(message_id AS TEXT) AS id, source_message_id, source_channel_id, source_guild_id, source_guild_name, source_channel_name
        FROM crossposts WHERE message_id IN (${marks})`).all(...slice)) crossed.set(r.id, r);
    }
    for (const m of messages) {
      const id = String(m.id);
      m.published = published.has(id);
      const r = crossed.get(id);
      if (!r) { m.crosspost_from = null; continue; }
      // names follow renames while the source exists; the stored ones cover a deleted source
      const guild = store.getGuild(r.source_guild_id);
      const channel = store.getChannel(r.source_channel_id);
      m.crosspost_from = {
        guild_id: r.source_guild_id, guild_name: guild ? guild.name : r.source_guild_name,
        channel_id: r.source_channel_id, channel_name: channel ? channel.name : r.source_channel_name,
        message_id: r.source_message_id,
      };
    }
  });

  hooks.routes.push(
    {
      method: 'POST', pattern: '/api/channels/:id/followers', opts: {},
      handler({ user, params, body }) {
        const source = announcementFor(user, params.id).channel;
        const targetId = body?.channel_id;
        if (typeof targetId !== 'string' || !targetId) throw new HttpError(400, 'invalid_channel', 'channel_id must be a text channel.');
        const { channel: target, guild } = helpers.channelFor(user, targetId); // 404 when unknown, hidden or in a guild the caller is not in
        if (target.type !== 'text' || !guild) throw new HttpError(400, 'invalid_channel', 'The target must be a text channel.');
        helpers.requirePerm(user.id, guild, 'manage_webhooks');
        if (q.dup.get(source.id, target.id)) throw new HttpError(409, 'already_following', 'That channel already follows this announcement channel.');
        const row = { id: newId(), source: source.id, target: target.id, guild: guild.id };
        q.insFollow.run(row.id, row.source, row.target, row.guild, user.id, new Date().toISOString());
        return [201, followOut(q.follow.get(row.id))];
      },
    },
    {
      method: 'GET', pattern: '/api/channels/:id/followers', opts: {},
      handler({ user, params }) {
        const { channel, guild } = announcementFor(user, params.id);
        helpers.requirePerm(user.id, guild, 'manage_webhooks');
        return [200, q.bySource.all(channel.id).map((r) => ({ ...followOut(r), creator_id: r.creator_id, created_at: r.created_at }))];
      },
    },
    {
      method: 'DELETE', pattern: '/api/follows/:id', opts: { noBody: true },
      handler({ user, params }) {
        const row = q.follow.get(params.id);
        const source = row && store.getChannel(row.source_channel_id);
        const sourceGuild = source && store.getGuild(source.guild_id);
        const targetGuild = row && store.getGuild(row.guild_id);
        const sides = [sourceGuild, targetGuild].filter((g) => g && store.isMember(g.id, user.id));
        if (!row || !sides.length) throw notFound(); // strangers learn nothing about follow ids
        if (!sides.some((g) => helpers.can(user.id, g, 'manage_webhooks'))) throw forbidden('manage_webhooks');
        q.delFollow.run(row.id);
        return [204];
      },
    },
    {
      method: 'POST', pattern: '/api/channels/:cid/messages/:mid/crosspost', opts: { noBody: true },
      handler({ user, params }) {
        const { channel, guild } = announcementFor(user, params.cid);
        const message = helpers.messageIn(channel, params.mid);
        if (message.author.id !== user.id && !helpers.can(user.id, guild, 'manage_messages')) {
          throw new HttpError(403, 'forbidden', 'Only the author or a moderator can publish a message.');
        }
        const id = key(message.id);
        if (id === null || q.insPublished.run(id).changes === 0) throw new HttpError(400, 'already_published', 'This message is already published.');
        const info = { message_id: String(message.id), channel_id: channel.id, guild_id: guild.id, guild_name: guild.name, channel_name: channel.name };
        // One bad target must not stop the rest; no followers still counts as published.
        for (const f of q.bySource.all(channel.id)) {
          const target = store.getChannel(f.target_channel_id);
          const targetGuild = target && store.getGuild(target.guild_id);
          if (!target || target.type !== 'text' || !targetGuild) continue;
          copying = info;
          try {
            helpers.postMessage({ channel: target, guild: targetGuild, user: message.author, content: message.content, validate: false, allowEmpty: true });
          } catch (err) {
            console.error('parley announcements: crosspost failed:', err && err.message);
          } finally { copying = null; }
        }
        helpers.dispatchMessageUpdate(message.id);
        return [200, helpers.getMessage(message.id)];
      },
    },
  );
}
