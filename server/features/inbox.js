// Inbox (FEATURES.md 3.18.2): saved messages and recent mentions. Both are worked out for the reader at read time,
// so a message they can no longer see (left the space, a channel made private, the message deleted) drops out.
export const MAX_SAVED = 500;
const SCAN = 500; // candidate messages looked at per mentions page
const MAX_INT64 = (1n << 63n) - 1n;
// A message id as a number (so '0123' and '123' are one message), or null when it is not one.
export const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);
// Text matched literally inside a LIKE pattern with ESCAPE '\'.
export const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

export function setup({ db, store, hooks, helpers, HttpError }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS saved_messages (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      saved_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, message_id));
    CREATE TABLE IF NOT EXISTS inbox_dismissed (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, message_id));`);
  const q = {
    save: db.prepare('INSERT OR IGNORE INTO saved_messages (user_id, message_id, saved_at) VALUES (?, ?, ?)'),
    unsave: db.prepare('DELETE FROM saved_messages WHERE user_id = ? AND message_id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM saved_messages WHERE user_id = ?'),
    saved: db.prepare('SELECT CAST(message_id AS TEXT) AS id FROM saved_messages WHERE user_id = ? ORDER BY saved_at DESC, rowid DESC'),
    dismiss: db.prepare('INSERT OR IGNORE INTO inbox_dismissed (user_id, message_id) VALUES (?, ?)'),
    candidates: db.prepare(`SELECT CAST(m.id AS TEXT) AS id FROM messages m
      WHERE m.guild_id IN (SELECT guild_id FROM members WHERE user_id = ?) AND m.author_id <> ? AND m.id < ?
        AND (m.content LIKE ? ESCAPE '\\' OR m.content LIKE '%@everyone%' OR m.content LIKE '%@here%' OR m.content LIKE '%<@&%')
        AND NOT EXISTS (SELECT 1 FROM inbox_dismissed d WHERE d.user_id = ? AND d.message_id = m.id)
      ORDER BY m.id DESC LIMIT ?`),
  };
  let rolesQ; // member_roles exists only with the moderation feature
  const myRoles = (guildId, userId) => {
    try { rolesQ ??= db.prepare('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?'); } catch { return new Set(); }
    return new Set(rolesQ.all(guildId, userId).map((r) => r.role_id));
  };
  const visible = (user, message) => {
    try { helpers.channelFor(user, message.channel_id); return true; } catch { return false; }
  };
  const idParam = (raw) => {
    const k = key(raw);
    if (k === null) throw new HttpError(404, 'not_found', 'No such message.');
    return k;
  };

  // ---- saved messages ----
  hooks.routes.push(
    {
      method: 'GET', pattern: '/api/users/@me/saved', opts: {},
      handler: ({ user }) => {
        const list = q.saved.all(user.id).map((r) => store.getMessage(r.id)).filter((m) => m && visible(user, m));
        return [200, helpers.decorate(list)];
      },
    },
    {
      method: 'PUT', pattern: '/api/users/@me/saved/:cid/:mid', opts: { noBody: true },
      handler: ({ user, params }) => {
        const { channel } = helpers.channelFor(user, params.cid);
        const message = helpers.messageIn(channel, params.mid);
        const id = key(message.id);
        if (q.count.get(user.id).n >= MAX_SAVED) throw new HttpError(400, 'limit_reached', `You can save at most ${MAX_SAVED} messages.`);
        if (q.save.run(user.id, id, Date.now()).changes) helpers.dispatch('SAVED_UPDATE', { message_id: message.id, saved: true }, { user_ids: [user.id] });
        return [204];
      },
    },
    {
      method: 'DELETE', pattern: '/api/users/@me/saved/:mid', opts: { noBody: true },
      handler: ({ user, params }) => {
        if (q.unsave.run(user.id, idParam(params.mid)).changes) helpers.dispatch('SAVED_UPDATE', { message_id: String(idParam(params.mid)), saved: false }, { user_ids: [user.id] });
        return [204];
      },
    },
  );

  // ---- mentions ----
  // Mentions of you, your roles, @everyone or @here, newest first, in channels you can still see. `before` pages back;
  // `next` is where the following page starts (null when there is nothing older).
  hooks.routes.push(
    {
      method: 'GET', pattern: '/api/users/@me/mentions', opts: {},
      handler: ({ user, query: sp }) => {
        const limit = Math.min(50, Math.max(1, Number(sp?.get('limit')) || 25));
        const before = key(sp?.get('before') ?? '') ?? MAX_INT64;
        const rows = q.candidates.all(user.id, user.id, before, `%@${likeEscape(user.username)}%`, user.id, SCAN);
        const found = [];
        let last = null;
        for (const r of rows) {
          last = r.id;
          const m = store.getMessage(r.id);
          if (!m || !visible(user, m)) continue;
          const [d] = helpers.decorate([m]);
          const roles = d.mention_roles?.length ? myRoles(d.guild_id, user.id) : null;
          if ((d.mentions || []).map(String).includes(user.id) || d.mention_everyone || d.mention_roles?.some((id) => roles.has(id))) found.push(d);
          if (found.length === limit) break;
        }
        const more = found.length === limit ? found.at(-1).id : rows.length === SCAN ? last : null;
        return [200, { messages: found, next: more }];
      },
    },
    {
      method: 'DELETE', pattern: '/api/users/@me/mentions/:mid', opts: { noBody: true },
      handler: ({ user, params }) => {
        const id = idParam(params.mid);
        const m = store.getMessage(String(id));
        if (!m || !visible(user, m)) throw new HttpError(404, 'not_found', 'No such message.');
        q.dismiss.run(user.id, id);
        return [204];
      },
    },
  );

  hooks.ready.push((user) => ({ saved_ids: q.saved.all(user.id).filter((r) => { const m = store.getMessage(r.id); return m && visible(user, m); }).map((r) => r.id) }));
}
