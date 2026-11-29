// Read states (FEATURES.md 3.15.1): per user and channel, the last message read and a count of mentions since.
// Ids are decimal strings in every payload (3.15.14). Mentions come from the `mentions` decoration when that
// feature is loaded; every message in a DM counts for the other participants.
export function setup({ db, bus, store, hooks, helpers, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS read_states (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      last_read_id INTEGER NOT NULL DEFAULT 0,
      mention_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, channel_id));
    CREATE INDEX IF NOT EXISTS read_states_channel ON read_states(channel_id);`);

  const q = {
    mark: db.prepare(`INSERT INTO read_states (user_id, channel_id, last_read_id, mention_count) VALUES (?, ?, ?, 0)
      ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id), mention_count = 0`),
    one: db.prepare('SELECT CAST(last_read_id AS TEXT) AS last_read_id, mention_count FROM read_states WHERE user_id = ? AND channel_id = ?'),
    bump: db.prepare(`INSERT INTO read_states (user_id, channel_id, last_read_id, mention_count) VALUES (?, ?, 0, 1)
      ON CONFLICT(user_id, channel_id) DO UPDATE SET mention_count = mention_count + 1`),
    mine: db.prepare('SELECT channel_id, CAST(last_read_id AS TEXT) AS last_read_id, mention_count FROM read_states WHERE user_id = ?'),
    guildHeads: db.prepare(`SELECT c.id AS channel_id, CAST((SELECT MAX(m.id) FROM messages m WHERE m.channel_id = c.id) AS TEXT) AS head
      FROM channels c JOIN members mb ON mb.guild_id = c.guild_id WHERE mb.user_id = ? AND c.type IN ('text', 'thread')`),
  };
  let dmHeads = null; // the dms feature may be absent; prepare once its table exists
  const dmStmt = () => {
    if (dmHeads) return dmHeads;
    try {
      dmHeads = db.prepare(`SELECT d.channel_id AS channel_id, CAST((SELECT MAX(m.id) FROM messages m WHERE m.channel_id = d.channel_id) AS TEXT) AS head
        FROM dm_members d WHERE d.user_id = ?`);
    } catch { /* no dm_members table */ }
    return dmHeads;
  };

  hooks.routes.push({
    method: 'PUT', pattern: '/api/channels/:id/read', opts: {},
    handler: ({ user, params, body }) => {
      const { channel } = helpers.channelFor(user, params.id);
      const raw = body && body.message_id;
      const id = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : raw;
      const message = typeof id === 'string' && /^\d{1,19}$/.test(id) ? store.getMessage(id) : null;
      if (!message || message.channel_id !== channel.id) throw new HttpError(400, 'invalid_message', 'message_id must be a message in this channel.');
      q.mark.run(user.id, channel.id, BigInt(message.id));
      const row = q.one.get(user.id, channel.id);
      helpers.dispatch('READ_STATE_UPDATE', { channel_id: channel.id, last_read_id: row.last_read_id, mention_count: row.mention_count }, { user_ids: [user.id] });
      return [204];
    },
  });

  // After the message is decorated and dispatched (sync), so `mentions` is final whatever the feature load order is.
  bus.on('dispatch', (ev) => {
    if (!ev || ev.t !== 'MESSAGE_CREATE' || !ev.d) return;
    try {
      const m = ev.d;
      const who = new Set(Array.isArray(m.mentions) ? m.mentions.map(String) : []);
      const channel = store.getChannel(m.channel_id);
      if (channel && channel.type === 'dm' && Array.isArray(ev.user_ids)) for (const u of ev.user_ids) who.add(String(u));
      if (m.author) who.delete(String(m.author.id));
      for (const u of who) {
        try { q.bump.run(u, m.channel_id); } catch { /* user or channel vanished */ }
      }
    } catch { /* never break a dispatch over a counter */ }
  });

  hooks.ready.push((user) => {
    const heads = {};
    for (const r of q.guildHeads.all(user.id)) if (r.head) heads[r.channel_id] = r.head;
    const dm = dmStmt();
    if (dm) for (const r of dm.all(user.id)) if (r.head) heads[r.channel_id] = r.head;
    return { read_states: q.mine.all(user.id), channel_heads: heads };
  });
}
