// Message replies (FEATURES.md 3.7, 3.12). Decoration: reply_to: null | { id, author: { id, username }, content } | { id, deleted: true }.
const MAX_INT64 = (1n << 63n) - 1n;
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

export function setup({ db, store, hooks, HttpError }) {
  // reply_to_id is deliberately not a foreign key: a reply outlives its target and shows "deleted".
  db.exec(`CREATE TABLE IF NOT EXISTS message_replies (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    reply_to_id INTEGER NOT NULL)`);
  const insert = db.prepare('INSERT OR REPLACE INTO message_replies (message_id, reply_to_id) VALUES (?, ?)');

  // null = no reply asked for, undefined = malformed, bigint = the target id.
  const targetOf = (body) => {
    const raw = body?.reply_to_id;
    if (raw === undefined || raw === null) return null;
    const k = typeof raw === 'string' ? key(raw) : null;
    return k === null ? undefined : k;
  };

  hooks.validateMessage.push(({ channel, body }) => {
    const k = targetOf(body);
    if (k === null) return;
    const target = k === undefined ? null : store.getMessage(String(k));
    if (!target || target.channel_id !== channel.id) throw new HttpError(400, 'invalid_reply', 'reply_to_id must be a message in this channel.');
  });

  hooks.afterMessageCreate.push(({ message, body }) => {
    const k = targetOf(body);
    if (typeof k === 'bigint') insert.run(key(message.id), k);
  });

  hooks.decorateMessages.push((messages) => {
    const keys = messages.map((m) => key(m.id)).filter((k) => k !== null);
    const by = new Map();
    if (keys.length) {
      const rows = db.prepare(`SELECT CAST(message_id AS TEXT) AS id, CAST(reply_to_id AS TEXT) AS target
        FROM message_replies WHERE message_id IN (${keys.map(() => '?').join(',')})`).all(...keys);
      for (const r of rows) by.set(r.id, r.target);
    }
    for (const m of messages) {
      const id = by.get(String(m.id));
      if (id === undefined) { m.reply_to = null; continue; }
      const t = store.getMessage(id);
      m.reply_to = t
        ? { id: t.id, author: { id: t.author.id, username: t.author.username }, content: [...t.content].slice(0, 200).join('') }
        : { id, deleted: true };
    }
  });
}
