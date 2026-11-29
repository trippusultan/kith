// Threads (FEATURES.md 3.11): a thread is a channel of type 'thread' hanging off a starter message.
const COLUMNS = `t.channel_id AS id, c.guild_id, c.name, c.position, c.type, c.parent_id,
  t.starter_message_id, t.message_count, t.last_message_at`;
const BASE = `SELECT ${COLUMNS} FROM threads t JOIN channels c ON c.id = t.channel_id`;

export function setup(api) {
  const { db, store, bus, hooks, helpers, HttpError } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS threads (
    channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    parent_channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    starter_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
    creator_id TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    last_message_at TEXT NOT NULL,
    created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS threads_parent ON threads(parent_channel_id, last_message_at);`);

  const byChannel = db.prepare(`${BASE} WHERE t.channel_id = ?`);
  const byParent = db.prepare(`${BASE} WHERE t.parent_channel_id = ? ORDER BY t.last_message_at DESC, CAST(t.channel_id AS INTEGER) DESC`);
  const byStarter = db.prepare('SELECT channel_id FROM threads WHERE starter_message_id = ?');
  const insert = db.prepare('INSERT INTO threads (channel_id, parent_channel_id, starter_message_id, creator_id, message_count, last_message_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)');
  const bump = db.prepare('UPDATE threads SET message_count = message_count + 1, last_message_at = ? WHERE channel_id = ?');
  const drop = db.prepare('UPDATE threads SET message_count = MAX(message_count - 1, 0) WHERE channel_id = ?');
  const orphans = db.prepare("SELECT id, guild_id FROM channels WHERE type = 'thread' AND parent_id = ? AND id NOT IN (SELECT channel_id FROM threads)");

  const toThread = (row) => row && { ...row };
  const dispatchChange = (row) => {
    helpers.dispatch('THREAD_UPDATE', toThread(row), { guild_id: row.guild_id });
    helpers.dispatchMessageUpdate(row.starter_message_id);
  };

  // Decoration: batch lookup of the threads whose starter is in `messages`.
  hooks.decorateMessages.push((messages) => {
    if (!messages.length) return;
    const ids = messages.map((m) => String(m.id));
    const found = new Map();
    // chunked IN lists keep us under SQLite's variable limit; pages are small anyway.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = db.prepare(`${BASE} WHERE t.starter_message_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const r of rows) found.set(r.starter_message_id, { id: r.id, name: r.name, message_count: r.message_count, last_message_at: r.last_message_at });
    }
    for (const m of messages) m.thread = found.get(String(m.id)) ?? null;
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/channels/:cid/messages/:mid/threads',
    handler({ user, params, body }) {
      const { channel, guild } = helpers.channelFor(user, params.cid);
      if (!guild || channel.type !== 'text') throw new HttpError(400, 'invalid_parent', 'Threads can only start in text channels of a space.');
      const starter = helpers.messageIn(channel, params.mid);
      const name = helpers.text(body.name, 100);
      if (name === null) throw new HttpError(400, 'invalid_name', 'Name must be 1 to 100 characters.');
      if (byStarter.get(starter.id)) throw new HttpError(409, 'thread_exists', 'This message already has a thread.');
      const at = new Date().toISOString();
      let created;
      try {
        db.exec('BEGIN');
        created = store.createChannel({ guildId: guild.id, name, type: 'thread', parentId: channel.id });
        insert.run(created.id, channel.id, starter.id, user.id, at, at);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* no open transaction */ }
        if (/UNIQUE/i.test(err.message)) throw new HttpError(409, 'thread_exists', 'This message already has a thread.');
        throw err;
      }
      const thread = toThread(byChannel.get(created.id));
      helpers.dispatch('THREAD_CREATE', thread, { guild_id: guild.id });
      helpers.dispatchMessageUpdate(starter.id);
      return [201, thread];
    },
  }, {
    method: 'GET', pattern: '/api/channels/:cid/threads',
    handler({ user, params }) {
      const { channel } = helpers.channelFor(user, params.cid);
      return [200, byParent.all(channel.id).map(toThread)];
    },
  });

  hooks.afterMessageCreate.push(({ message, channel }) => {
    if (channel.type !== 'thread') return;
    bump.run(message.created_at || new Date().toISOString(), channel.id);
    const row = byChannel.get(channel.id);
    if (row) dispatchChange(row);
  });

  // Renaming/deleting a thread channel must refresh its starter's chip. The row cascades away on
  // delete, so keep thread channel id -> starter id in memory (seeded from the table, kept by create).
  const starters = new Map(db.prepare('SELECT channel_id, starter_message_id FROM threads').all().map((r) => [r.channel_id, r.starter_message_id]));
  bus.on('dispatch', (p) => {
    if (!p || !p.d) return;
    try {
      if (p.t === 'THREAD_CREATE') starters.set(String(p.d.id), p.d.starter_message_id);
      else if (p.t === 'CHANNEL_UPDATE' || p.t === 'CHANNEL_DELETE') {
        const starter = starters.get(String(p.d.id));
        if (!starter) return;
        if (p.t === 'CHANNEL_DELETE') starters.delete(String(p.d.id));
        helpers.dispatchMessageUpdate(starter);
      }
    } catch (err) { console.error('parley threads error:', err && err.message); }
  });

  // A deleted thread message lowers the count; a deleted starter takes its thread row along (cascade),
  // so the now parentless thread channel is removed too.
  bus.on('dispatch', (p) => {
    if (!p || p.t !== 'MESSAGE_DELETE' || !p.d) return;
    try {
      const row = byChannel.get(String(p.d.channel_id));
      if (row) { drop.run(row.id); dispatchChange(byChannel.get(row.id)); return; }
      for (const o of orphans.all(String(p.d.channel_id))) {
        store.deleteChannel(o.id);
        helpers.dispatch('CHANNEL_DELETE', { id: o.id, guild_id: o.guild_id }, { guild_id: o.guild_id });
      }
    } catch (err) { console.error('parley threads error:', err && err.message); }
  });
}
