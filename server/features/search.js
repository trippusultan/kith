// Message search (FEATURES.md 3.9): FTS5 external-content index when SQLite has it, else a LIKE scan.
// Either way every word of q must appear in the message.

const MAX_Q = 200;

// Pure: the words of a query (whitespace separated, at most 20 so a query cannot build a huge statement).
export function words(q) {
  return String(q).split(/\s+/).filter(Boolean).slice(0, 20);
}

// Pure: FTS5 MATCH expression from user words. Each word becomes a quoted FTS5 string (quotes doubled),
// so user syntax (AND, NEAR, *, ", :) is never interpreted. Words with no letter or digit tokenise to
// nothing and are dropped; null means nothing searchable is left.
export function ftsQuery(q) {
  const ws = words(q).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return ws.length ? ws.map((w) => `"${w.replace(/"/g, '""')}"`).join(' ') : null;
}

// Pure: LIKE pattern for one word with % _ and the escape character escaped.
export const likePattern = (w) => `%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`;

export function setup(api) {
  const { db, store, hooks, helpers, HttpError } = api;

  let fts = false;
  try {
    const had = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'messages_fts'").get();
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, content='messages', content_rowid='id')");
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;`);
    if (!had) db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')"); // index rows that already exist
    fts = true;
  } catch { fts = false; }

  const SELECT = `SELECT CAST(m.id AS TEXT) AS id, m.channel_id, m.guild_id, m.author_id, u.username,
    m.content, m.created_at, m.edited_at FROM messages m JOIN users u ON u.id = m.author_id JOIN channels c ON c.id = m.channel_id`;
  const COUNT = 'SELECT COUNT(*) AS n FROM messages m JOIN channels c ON c.id = m.channel_id';
  const toMessage = (r) => ({
    id: r.id, channel_id: r.channel_id, guild_id: r.guild_id,
    author: { id: r.author_id, username: r.username },
    content: r.content, created_at: r.created_at, edited_at: r.edited_at,
  });

  // `scope` = { where, args } restricting channels/authors; returns { total, rows }.
  function run(q, scope, limit, offset) {
    const ws = words(q);
    const match = fts ? ftsQuery(q) : null;
    const attempt = (useFts) => {
      const where = [scope.where];
      const args = [...scope.args];
      if (useFts) { where.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)'); args.push(match); }
      else for (const w of ws) { where.push("m.content LIKE ? ESCAPE '\\'"); args.push(likePattern(w)); }
      const tail = ' WHERE ' + where.join(' AND ');
      return {
        total: db.prepare(COUNT + tail).get(...args).n,
        rows: db.prepare(`${SELECT}${tail} ORDER BY m.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset),
      };
    };
    if (match) { try { return attempt(true); } catch { /* fall back to the scan */ } }
    return attempt(false);
  }

  function parse(query) {
    const q = (query.get('q') ?? '').trim();
    if (!q || q.length > MAX_Q) throw new HttpError(400, 'invalid_query', `"q" must be 1 to ${MAX_Q} characters.`);
    const num = (key, def, min, max) => {
      const v = query.get(key);
      if (v === null || v === '') return def;
      if (!/^\d{1,9}$/.test(v) || Number(v) < min) throw new HttpError(400, 'invalid_query', `"${key}" must be an integer from ${min}.`);
      return Math.min(Number(v), max);
    };
    return { q, limit: num('limit', 25, 1, 50), offset: num('offset', 0, 0, 1e9) };
  }

  const reply = (q, scope, limit, offset) => {
    const { total, rows } = run(q, scope, limit, offset);
    return [200, { total, messages: helpers.decorate(rows.map(toMessage)) }];
  };

  hooks.routes.push({
    method: 'GET', pattern: '/api/guilds/:id/messages/search', opts: {},
    handler: ({ user, params, query }) => {
      const guild = helpers.guildFor(user, params.id);
      const { q, limit, offset } = parse(query);
      const where = ["c.guild_id = ? AND c.type NOT IN ('voice', 'dm')"];
      const args = [guild.id];
      // Private channels (FEATURES.md 3.16.0): leave out every channel of this guild the caller cannot see.
      const hidden = db.prepare('SELECT id FROM channels WHERE guild_id = ?').all(guild.id)
        .map((r) => store.getChannel(r.id)).filter((c) => c && !helpers.canView(user.id, c)).map((c) => c.id);
      if (hidden.length) { where.push(`m.channel_id NOT IN (${hidden.map(() => '?').join(', ')})`); args.push(...hidden); }
      const channelId = query.get('channel_id');
      if (channelId) { where.push('m.channel_id = ?'); args.push(channelId); }
      const authorId = query.get('author_id');
      if (authorId) { where.push('m.author_id = ?'); args.push(authorId); }
      return reply(q, { where: where.join(' AND '), args }, limit, offset);
    },
  });

  hooks.routes.push({
    method: 'GET', pattern: '/api/channels/:id/messages/search', opts: {},
    handler: ({ user, params, query }) => {
      const { channel } = helpers.channelFor(user, params.id);
      const { q, limit, offset } = parse(query);
      return reply(q, { where: 'm.channel_id = ?', args: [channel.id] }, limit, offset);
    },
  });
}
