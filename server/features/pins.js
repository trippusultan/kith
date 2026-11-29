// Pinned messages (FEATURES.md 3.7). Decoration: pinned: boolean.
const MAX_PINS = 50;
const MAX_INT64 = (1n << 63n) - 1n;
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

export function setup({ db, store, hooks, helpers, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS pins (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    pinned_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pinned_at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS pins_channel ON pins(channel_id, pinned_at)');
  const insert = db.prepare('INSERT OR IGNORE INTO pins (message_id, channel_id, pinned_by, pinned_at) VALUES (?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM pins WHERE message_id = ?');
  const count = db.prepare('SELECT COUNT(*) AS n FROM pins WHERE channel_id = ?');
  const isPinned = db.prepare('SELECT 1 AS x FROM pins WHERE message_id = ?');
  const list = db.prepare('SELECT CAST(message_id AS TEXT) AS id FROM pins WHERE channel_id = ? ORDER BY pinned_at DESC, rowid DESC');

  hooks.decorateMessages.push((messages) => {
    const keys = messages.map((m) => key(m.id)).filter((k) => k !== null);
    const pinned = new Set();
    if (keys.length) {
      const rows = db.prepare(`SELECT CAST(message_id AS TEXT) AS id FROM pins WHERE message_id IN (${keys.map(() => '?').join(',')})`).all(...keys);
      for (const r of rows) pinned.add(r.id);
    }
    for (const m of messages) m.pinned = pinned.has(String(m.id));
  });

  // Guilds need manage_messages; in DMs channelFor already limited the caller to the two participants.
  const access = (user, cid) => {
    const found = helpers.channelFor(user, cid);
    if (found.guild) helpers.requirePerm(user.id, found.guild, 'manage_messages');
    return found.channel;
  };

  const handler = (add) => ({ user, params }) => {
    const channel = access(user, params.cid);
    const message = helpers.messageIn(channel, params.mid);
    const id = key(message.id);
    let changed;
    if (add) {
      if (!isPinned.get(id) && count.get(channel.id).n >= MAX_PINS) {
        throw new HttpError(400, 'limit_reached', `A channel can have at most ${MAX_PINS} pinned messages.`);
      }
      changed = insert.run(id, channel.id, user.id, Date.now()).changes > 0;
    } else changed = remove.run(id).changes > 0;
    if (changed) {
      helpers.dispatchMessageUpdate(message.id);
      helpers.dispatch('CHANNEL_PINS_UPDATE', { channel_id: channel.id, guild_id: channel.guild_id }, helpers.audienceFor(channel));
    }
    return [204];
  };
  const one = '/api/channels/:cid/pins/:mid';
  hooks.routes.push(
    { method: 'PUT', pattern: one, opts: { noBody: true }, handler: handler(true) },
    { method: 'DELETE', pattern: one, opts: { noBody: true }, handler: handler(false) },
    {
      method: 'GET', pattern: '/api/channels/:cid/pins', opts: {},
      handler: ({ user, params }) => {
        const { channel } = helpers.channelFor(user, params.cid);
        const messages = list.all(channel.id).map((r) => store.getMessage(r.id)).filter(Boolean);
        return [200, helpers.decorate(messages)];
      },
    },
  );
}
