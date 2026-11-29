// Message reactions (FEATURES.md 3.7). Decoration: reactions: [{ emoji, count, user_ids }] in order of first use.
const MAX_DISTINCT = 20;
const MAX_INT64 = (1n << 63n) - 1n;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** True when `value` is exactly one emoji: one grapheme, pictographic or a regional-indicator pair, at most 32 bytes. */
export function validEmoji(value) {
  if (typeof value !== 'string' || value === '' || Buffer.byteLength(value) > 32) return false;
  if ([...segmenter.segment(value)].length !== 1) return false;
  return /\p{Extended_Pictographic}/u.test(value) || /^\p{Regional_Indicator}{2}$/u.test(value);
}

const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

export function setup({ db, hooks, helpers, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji))`);
  const insert = db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?');
  const has = db.prepare('SELECT 1 AS x FROM reactions WHERE message_id = ? AND emoji = ? LIMIT 1');
  const distinct = db.prepare('SELECT COUNT(DISTINCT emoji) AS n FROM reactions WHERE message_id = ?');

  hooks.decorateMessages.push((messages) => {
    const keys = messages.map((m) => key(m.id)).filter((k) => k !== null);
    const by = new Map();
    if (keys.length) {
      const rows = db.prepare(`SELECT CAST(message_id AS TEXT) AS id, emoji, user_id FROM reactions
        WHERE message_id IN (${keys.map(() => '?').join(',')}) ORDER BY rowid`).all(...keys);
      for (const r of rows) {
        let list = by.get(r.id);
        if (!list) by.set(r.id, (list = new Map()));
        let entry = list.get(r.emoji);
        if (!entry) list.set(r.emoji, (entry = { emoji: r.emoji, count: 0, user_ids: [] }));
        entry.count++;
        entry.user_ids.push(r.user_id);
      }
    }
    for (const m of messages) m.reactions = by.has(String(m.id)) ? [...by.get(String(m.id)).values()] : [];
  });

  const handler = (add) => ({ user, params }) => {
    const { channel } = helpers.channelFor(user, params.cid);
    const message = helpers.messageIn(channel, params.mid);
    if (!validEmoji(params.emoji)) throw new HttpError(400, 'invalid_emoji', 'Reaction must be a single emoji.');
    const id = key(message.id);
    let changed;
    if (add) {
      if (!has.get(id, params.emoji) && distinct.get(id).n >= MAX_DISTINCT) {
        throw new HttpError(400, 'limit_reached', `A message can have at most ${MAX_DISTINCT} different reactions.`);
      }
      changed = insert.run(id, user.id, params.emoji, Date.now()).changes > 0;
    } else changed = remove.run(id, user.id, params.emoji).changes > 0;
    if (changed) helpers.dispatchMessageUpdate(message.id);
    return [204];
  };
  const pattern = '/api/channels/:cid/messages/:mid/reactions/:emoji';
  hooks.routes.push(
    { method: 'PUT', pattern, opts: { noBody: true }, handler: handler(true) },
    { method: 'DELETE', pattern, opts: { noBody: true }, handler: handler(false) },
  );
}
