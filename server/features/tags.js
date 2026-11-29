// Message tags (FEATURES.md 3.21): your own labels on any message you can see, several per message. Only the tagger ever
// learns of a tag, and only messages they can still see are counted or shown.
export const MAX_TAGS = 10; // per message
export const MAX_USES = 1000; // tag uses stored per person
export const MAX_TAG_LENGTH = 32;
const TAG = /^[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}_-]*$/u; // Nd: decimal digits in any script, not ² or ½
// A tag as stored: lower case and NFC, one leading # dropped, 1 to 32 letters, marks, digits, - or _ starting with a
// letter or digit; null when it is not one.
export const cleanTag = (raw) => {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().replace(/^#/, '').toLowerCase().normalize('NFC');
  return TAG.test(t) && [...t].length <= MAX_TAG_LENGTH ? t : null;
};
const MAX_INT64 = (1n << 63n) - 1n;
const messageKey = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function setup({ db, hooks, helpers, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_tags (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    tagged_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, message_id, tag));
    CREATE INDEX IF NOT EXISTS message_tags_by_tag ON message_tags (user_id, tag);`);
  const ROW = 'CAST(message_id AS TEXT) AS message_id, channel_id, tag';
  const q = {
    mine: db.prepare(`SELECT ${ROW} FROM message_tags WHERE user_id = ? ORDER BY tagged_at DESC, message_id DESC, tag`),
    onMessage: db.prepare('SELECT tag FROM message_tags WHERE user_id = ? AND message_id = ?'),
    withTag: db.prepare(`SELECT ${ROW} FROM message_tags WHERE user_id = ? AND tag = ? ORDER BY tagged_at DESC, message_id DESC`),
    count: db.prepare('SELECT COUNT(*) AS n FROM message_tags WHERE user_id = ?'),
    add: db.prepare('INSERT OR IGNORE INTO message_tags (user_id, message_id, channel_id, tag, tagged_at) VALUES (?, ?, ?, ?, ?)'),
    drop: db.prepare('DELETE FROM message_tags WHERE user_id = ? AND message_id = ? AND tag = ?'),
    // a rename merges: where a message has both names, the old one just goes
    merge: db.prepare('DELETE FROM message_tags WHERE user_id = ? AND tag = ? AND message_id IN (SELECT message_id FROM message_tags WHERE user_id = ? AND tag = ?)'),
    rename: db.prepare('UPDATE message_tags SET tag = ? WHERE user_id = ? AND tag = ?'),
    dropTag: db.prepare('DELETE FROM message_tags WHERE user_id = ? AND tag = ?'),
  };
  const tell = (user, t, d) => helpers.dispatch(t, d, { user_ids: [user.id] }); // the tagger's own sessions only
  const inTransaction = (run) => {
    db.exec('BEGIN');
    try { run(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  // The message of a row as the user may see it now, or null; each channel is looked up once.
  const reacher = (user) => {
    const channels = new Map();
    return (r) => {
      if (!channels.has(r.channel_id)) {
        let channel = null;
        try { channel = helpers.channelFor(user, r.channel_id).channel; } catch { /* out of reach */ }
        channels.set(r.channel_id, channel);
      }
      const channel = channels.get(r.channel_id);
      if (!channel) return null;
      try { return helpers.messageIn(channel, r.message_id); } catch { return null; }
    };
  };
  const visibleRows = (user) => { const reach = reacher(user); return q.mine.all(user.id).filter((r) => reach(r)); };
  const tagsOf = (user) => {
    const counts = new Map();
    for (const r of visibleRows(user)) counts.set(r.tag, (counts.get(r.tag) || 0) + 1);
    return [...counts].sort(([a], [b]) => byName(a, b)).map(([name, count]) => ({ name, count }));
  };
  const taggedOf = (user) => {
    const out = new Map();
    for (const r of visibleRows(user)) {
      if (!out.has(r.message_id)) out.set(r.message_id, { message_id: r.message_id, channel_id: r.channel_id, tags: [] });
      out.get(r.message_id).tags.push(r.tag);
    }
    return [...out.values()].map((e) => ({ ...e, tags: e.tags.sort(byName) }));
  };
  // a tag as listed: one on at least one message the user can still see
  const tagParam = (user, raw) => {
    const t = cleanTag(raw);
    const reach = reacher(user);
    if (!t || !q.withTag.all(user.id, t).some((r) => reach(r))) throw new HttpError(404, 'not_found', 'No such tag.');
    return t;
  };
  const notATag = (raw) => new HttpError(400, 'invalid_tag', `"${String(raw).slice(0, 40)}" is not a tag: use 1 to ${MAX_TAG_LENGTH} letters, digits, - or _.`);

  hooks.routes.push(
    { method: 'GET', pattern: '/api/users/@me/tags', opts: {}, handler: ({ user }) => [200, tagsOf(user)] },
    { method: 'GET', pattern: '/api/users/@me/tagged', opts: {}, handler: ({ user }) => [200, taggedOf(user)] }, // as in READY
    {
      method: 'GET', pattern: '/api/users/@me/tags/:name', opts: {},
      handler: ({ user, params }) => {
        const name = cleanTag(params.name);
        const reach = reacher(user);
        const messages = name ? q.withTag.all(user.id, name).map(reach).filter(Boolean) : [];
        if (!messages.length) throw new HttpError(404, 'not_found', 'No such tag.');
        return [200, { name, messages: helpers.decorate(messages) }];
      },
    },
    {
      method: 'PUT', pattern: '/api/users/@me/tags/:cid/:mid', opts: {},
      handler: ({ user, params, body }) => {
        const { channel } = helpers.channelFor(user, params.cid);
        const message = helpers.messageIn(channel, params.mid);
        if (!Array.isArray(body?.tags)) throw new HttpError(400, 'invalid_tag', 'Give the tags as a list.');
        const want = [];
        for (const raw of body.tags) {
          const t = cleanTag(raw);
          if (!t) throw notATag(raw);
          if (!want.includes(t)) want.push(t);
        }
        if (want.length > MAX_TAGS) throw new HttpError(400, 'too_many_tags', `A message can have at most ${MAX_TAGS} tags.`);
        const k = messageKey(message.id);
        const had = q.onMessage.all(user.id, k).map((r) => r.tag);
        const added = want.filter((t) => !had.includes(t));
        const removed = had.filter((t) => !want.includes(t));
        const wouldStore = () => q.count.get(user.id).n - removed.length + added.length;
        const now = Date.now();
        inTransaction(() => { // a refusal rolls the clean-up back too
          if (added.length && wouldStore() > MAX_USES) { // uses out of reach are kept, but never past the ceiling
            const reach = reacher(user);
            for (const r of q.mine.all(user.id)) if (!reach(r)) q.drop.run(user.id, BigInt(r.message_id), r.tag);
          }
          if (added.length && wouldStore() > MAX_USES) throw new HttpError(400, 'limit_reached', `You can use tags at most ${MAX_USES} times.`);
          for (const t of removed) q.drop.run(user.id, k, t);
          for (const t of added) q.add.run(user.id, k, channel.id, t, now);
        });
        const out = { message_id: String(message.id), channel_id: channel.id, tags: want.sort(byName) };
        tell(user, 'MESSAGE_TAGS_UPDATE', out);
        return [200, out];
      },
    },
    {
      method: 'PATCH', pattern: '/api/users/@me/tags/:name', opts: {},
      handler: ({ user, params, body }) => {
        const from = tagParam(user, params.name);
        const to = cleanTag(body?.name);
        if (!to) throw notATag(body?.name);
        if (to !== from) {
          inTransaction(() => { q.merge.run(user.id, from, user.id, to); q.rename.run(to, user.id, from); });
          tell(user, 'TAG_RENAME', { from, to });
        }
        return [200, tagsOf(user).find((t) => t.name === to) || { name: to, count: 0 }];
      },
    },
    {
      method: 'DELETE', pattern: '/api/users/@me/tags/:name', opts: { noBody: true },
      handler: ({ user, params }) => {
        const name = tagParam(user, params.name);
        q.dropTag.run(user.id, name);
        tell(user, 'TAG_DELETE', { name });
        return [204];
      },
    },
  );

  hooks.ready.push((user) => ({ message_tags: taggedOf(user) }));
}
