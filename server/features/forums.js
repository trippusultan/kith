// Forums (FEATURES.md 3.16.3 and 3.16.13): a forum channel holds posts; a post is a thread channel under it.
const SORTS = ['activity', 'created'];
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

// null/undefined are fine; otherwise exactly one emoji grapheme.
function validEmoji(v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > 32) return false;
  const parts = [...segmenter.segment(v)];
  if (parts.length !== 1) return false;
  return /\p{Extended_Pictographic}/u.test(v) || /^\p{Regional_Indicator}{2}$/u.test(v) || /^[0-9#*]️?⃣$/u.test(v);
}

export function setup(api) {
  const { db, store, bus, hooks, helpers, HttpError, newId } = api;
  const { dispatch, text, channelFor, requirePerm, can, postMessage } = helpers;
  const invalidPost = (m = 'Invalid post.') => new HttpError(400, 'invalid_post', m);
  const invalidSettings = (m = 'Invalid forum settings.') => new HttpError(400, 'invalid_settings', m);
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');
  const forbidden = () => new HttpError(403, 'forbidden', 'You cannot do that.');

  hooks.channelTypes.forum = { text: false };

  db.exec(`
    CREATE TABLE IF NOT EXISTS forum_settings (
      forum_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      guidelines TEXT NOT NULL DEFAULT '', default_sort TEXT NOT NULL DEFAULT 'activity', require_tag INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS forum_tags (
      id TEXT PRIMARY KEY, forum_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      name TEXT NOT NULL, emoji TEXT, position INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS forum_tags_forum ON forum_tags(forum_id, position);
    CREATE TABLE IF NOT EXISTS forum_posts (
      thread_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      forum_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      creator_id TEXT NOT NULL, created_at TEXT NOT NULL, last_message_at TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, first_message_id TEXT);
    CREATE INDEX IF NOT EXISTS forum_posts_forum ON forum_posts(forum_id, last_message_at);
    CREATE TABLE IF NOT EXISTS forum_post_tags (
      thread_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES forum_tags(id) ON DELETE CASCADE,
      PRIMARY KEY (thread_id, tag_id));`);

  const q = {
    settings: db.prepare('SELECT guidelines, default_sort, require_tag FROM forum_settings WHERE forum_id = ?'),
    upsertSettings: db.prepare(`INSERT INTO forum_settings (forum_id, guidelines, default_sort, require_tag) VALUES (?, ?, ?, ?)
      ON CONFLICT(forum_id) DO UPDATE SET guidelines = excluded.guidelines, default_sort = excluded.default_sort, require_tag = excluded.require_tag`),
    tags: db.prepare('SELECT id, name, emoji FROM forum_tags WHERE forum_id = ? ORDER BY position, CAST(id AS INTEGER)'),
    tag: db.prepare('SELECT id FROM forum_tags WHERE id = ? AND forum_id = ?'),
    tagAny: db.prepare('SELECT forum_id FROM forum_tags WHERE id = ?'),
    insTag: db.prepare('INSERT INTO forum_tags (id, forum_id, name, emoji, position) VALUES (?, ?, ?, ?, ?)'),
    updTag: db.prepare('UPDATE forum_tags SET name = ?, emoji = ?, position = ? WHERE id = ?'),
    delTag: db.prepare('DELETE FROM forum_tags WHERE id = ?'),
    tagPosts: db.prepare('SELECT thread_id FROM forum_post_tags WHERE tag_id = ?'),
    post: db.prepare(`SELECT p.*, c.name, c.guild_id FROM forum_posts p JOIN channels c ON c.id = p.thread_id WHERE p.thread_id = ?`),
    insPost: db.prepare('INSERT INTO forum_posts (thread_id, forum_id, creator_id, created_at, last_message_at, message_count, pinned, first_message_id) VALUES (?, ?, ?, ?, ?, 0, 0, ?)'),
    insPostTag: db.prepare('INSERT OR IGNORE INTO forum_post_tags (thread_id, tag_id) VALUES (?, ?)'),
    clearPostTags: db.prepare('DELETE FROM forum_post_tags WHERE thread_id = ?'),
    postTags: db.prepare('SELECT pt.tag_id FROM forum_post_tags pt JOIN forum_tags t ON t.id = pt.tag_id WHERE pt.thread_id = ? ORDER BY t.position, CAST(t.id AS INTEGER)'),
    bump: db.prepare('UPDATE forum_posts SET message_count = message_count + 1, last_message_at = ? WHERE thread_id = ?'),
    drop: db.prepare('UPDATE forum_posts SET message_count = MAX(message_count - 1, 0) WHERE thread_id = ?'),
    pin: db.prepare('UPDATE forum_posts SET pinned = ? WHERE thread_id = ?'),
    rename: db.prepare('UPDATE channels SET name = ? WHERE id = ?'),
    forumsIn: db.prepare("SELECT id FROM channels WHERE guild_id = ? AND type = 'forum'"),
  };
  const sortSql = {
    activity: 'p.pinned DESC, p.last_message_at DESC, CAST(p.thread_id AS INTEGER) DESC',
    created: 'p.pinned DESC, p.created_at DESC, CAST(p.thread_id AS INTEGER) DESC',
  };

  const settingsOf = (forumId) => {
    const r = q.settings.get(forumId);
    return {
      forum_id: forumId, guidelines: r ? r.guidelines : '', default_sort: r ? r.default_sort : 'activity',
      require_tag: r ? !!r.require_tag : false, tags: q.tags.all(forumId).map((t) => ({ id: t.id, name: t.name, emoji: t.emoji })),
    };
  };
  const toPost = (row) => {
    if (!row) return null;
    const first = row.first_message_id ? store.getMessage(row.first_message_id) : null;
    const u = store.getUser(row.creator_id);
    return {
      id: row.thread_id, forum_id: row.forum_id, guild_id: row.guild_id, name: row.name,
      creator: u ? { id: u.id, username: u.username } : { id: row.creator_id, username: 'deleted user' },
      created_at: row.created_at, last_message_at: row.last_message_at, message_count: row.message_count, pinned: !!row.pinned,
      tag_ids: q.postTags.all(row.thread_id).map((t) => t.tag_id),
      first_message: first ? { id: first.id, content: first.content.slice(0, 300) } : null,
    };
  };
  const postOf = (id) => toPost(q.post.get(String(id)));
  // Guild dispatch limited (by the core) to members who can see the forum.
  const toGuild = (forumId, guildId) => ({ guild_id: guildId, channel_id: forumId });
  const announce = (t, post) => dispatch(t, { post }, toGuild(post.forum_id, post.guild_id));

  // The channel as a forum the caller can see (404 hidden, 400 not a forum).
  const forumFor = (user, id) => {
    const found = channelFor(user, id);
    if (found.channel.type !== 'forum') throw new HttpError(400, 'not_forum', 'This channel is not a forum.');
    return found;
  };
  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (err) { try { db.exec('ROLLBACK'); } catch { /* none open */ } throw err; }
  };

  // tag_ids: omitted = []; list of at most 5 distinct ids of this forum.
  const checkTagIds = (forumId, raw) => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > 5) throw invalidPost('tag_ids must be a list of at most 5 tags.');
    const out = [];
    for (const t of raw) {
      if (typeof t !== 'string' || !q.tag.get(t, forumId)) throw invalidPost('Unknown tag.');
      if (!out.includes(t)) out.push(t);
    }
    return out;
  };

  // ---- settings ----
  hooks.guildExtras.push((guild) => {
    const out = {};
    for (const c of q.forumsIn.all(guild.id)) out[c.id] = settingsOf(c.id);
    return { forum_settings: out };
  });

  function validateSettings(body, forumId) {
    if (!body || typeof body !== 'object') throw invalidSettings();
    const { guidelines, default_sort: sort, require_tag: req, tags } = body;
    if (typeof guidelines !== 'string' || guidelines.length > 1000) throw invalidSettings('Guidelines must be at most 1000 characters.');
    if (!SORTS.includes(sort)) throw invalidSettings('default_sort must be activity or created.');
    if (typeof req !== 'boolean') throw invalidSettings('require_tag must be true or false.');
    if (!Array.isArray(tags) || tags.length > 20) throw invalidSettings('At most 20 tags.');
    const seen = new Set();
    const list = tags.map((t) => {
      if (!t || typeof t !== 'object') throw invalidSettings('Bad tag.');
      const name = text(t.name, 20);
      if (name === null) throw invalidSettings('Tag names are 1 to 20 characters.');
      const emoji = t.emoji ?? null;
      if (emoji !== null && !validEmoji(emoji)) throw invalidSettings('A tag emoji is a single emoji or null.');
      let id = null;
      if (t.id !== undefined && t.id !== null) {
        // A known id is kept; an id this forum no longer has is recreated under the same id; another forum's id is refused.
        if (typeof t.id !== 'string' || !/^[0-9A-Za-z_-]{1,40}$/.test(t.id) || seen.has(t.id)) throw invalidSettings('Bad tag id.');
        const owner = q.tagAny.get(t.id);
        if (owner && owner.forum_id !== forumId) throw invalidSettings('Bad tag id.');
        id = t.id; seen.add(id);
      }
      return { id, name, emoji };
    });
    return { guidelines, sort, req, list };
  }

  hooks.routes.push({
    method: 'GET', pattern: '/api/channels/:id/forum',
    handler({ user, params }) {
      const { channel } = forumFor(user, params.id);
      return [200, settingsOf(channel.id)];
    },
  }, {
    method: 'PUT', pattern: '/api/channels/:id/forum',
    handler({ user, params, body }) {
      const { channel, guild } = forumFor(user, params.id);
      requirePerm(user.id, guild, 'manage_channels');
      const s = validateSettings(body, channel.id);
      const affected = new Set();
      tx(() => {
        q.upsertSettings.run(channel.id, s.guidelines, s.sort, s.req ? 1 : 0);
        const keep = new Set(s.list.filter((t) => t.id).map((t) => t.id));
        for (const old of q.tags.all(channel.id)) {
          if (keep.has(old.id)) continue;
          for (const r of q.tagPosts.all(old.id)) affected.add(r.thread_id);
          q.delTag.run(old.id); // cascades to forum_post_tags
        }
        s.list.forEach((t, i) => {
          if (t.id && q.tag.get(t.id, channel.id)) q.updTag.run(t.name, t.emoji, i, t.id);
          else if (t.id) q.insTag.run(t.id, channel.id, t.name, t.emoji, i);
          else q.insTag.run(newId(), channel.id, t.name, t.emoji, i);
        });
      });
      const out = settingsOf(channel.id);
      dispatch('FORUM_SETTINGS_UPDATE', { guild_id: guild.id, ...out }, toGuild(channel.id, guild.id));
      for (const id of affected) { const p = postOf(id); if (p) announce('FORUM_POST_UPDATE', p); }
      return [200, out];
    },
  });

  // ---- posts ----
  hooks.routes.push({
    method: 'POST', pattern: '/api/channels/:id/posts',
    handler({ user, params, body }) {
      const { channel, guild } = forumFor(user, params.id);
      const b = body && typeof body === 'object' ? body : {};
      const name = text(b.name, 100);
      if (name === null) throw invalidPost('Title must be 1 to 100 characters.');
      if (typeof b.content !== 'string' || b.content.trim() === '' || b.content.length > 2000) throw invalidPost('Content must be 1 to 2000 characters.');
      const tagIds = checkTagIds(channel.id, b.tag_ids);
      if (settingsOf(channel.id).require_tag && tagIds.length === 0) throw new HttpError(400, 'tag_required', 'Pick at least one tag.');
      const thread = store.createChannel({ guildId: guild.id, name, type: 'thread', parentId: channel.id });
      let message;
      try {
        // The thread has no forum_posts row yet, so the opening message is not counted as a reply.
        message = postMessage({ channel: thread, guild, user, body: { content: b.content }, content: b.content });
      } catch (err) {
        store.deleteChannel(thread.id); // no orphan thread
        throw err;
      }
      const at = new Date().toISOString();
      tx(() => {
        q.insPost.run(thread.id, channel.id, user.id, at, message.created_at || at, message.id);
        for (const t of tagIds) q.insPostTag.run(thread.id, t);
      });
      const post = postOf(thread.id);
      dispatch('CHANNEL_CREATE', store.getChannel(thread.id), { guild_id: guild.id });
      announce('FORUM_POST_CREATE', post);
      return [201, post];
    },
  }, {
    method: 'GET', pattern: '/api/channels/:id/posts',
    handler({ user, params, query }) {
      const { channel } = forumFor(user, params.id);
      const q0 = { sort: query.get('sort'), limit: query.get('limit'), tag_id: query.get('tag_id') };
      const sort = SORTS.includes(q0.sort) ? q0.sort : settingsOf(channel.id).default_sort;
      let limit = Number.parseInt(q0.limit, 10);
      limit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 50) : 25;
      const tag = typeof q0.tag_id === 'string' && q0.tag_id ? q0.tag_id : null;
      const rows = db.prepare(`SELECT p.*, c.name, c.guild_id FROM forum_posts p JOIN channels c ON c.id = p.thread_id
        WHERE p.forum_id = ? ${tag ? 'AND EXISTS (SELECT 1 FROM forum_post_tags pt WHERE pt.thread_id = p.thread_id AND pt.tag_id = ?)' : ''}
        ORDER BY ${sortSql[sort]} LIMIT ?`).all(...(tag ? [channel.id, tag, limit] : [channel.id, limit]));
      return [200, { posts: rows.map(toPost) }];
    },
  });

  // Resolve a post for the caller; its forum must be visible (404 otherwise).
  function postFor(user, id) {
    const row = q.post.get(String(id));
    if (!row) throw notFound();
    const { guild } = channelFor(user, row.forum_id);
    return { row, guild };
  }
  const manages = (user, guild) => can(user.id, guild, 'manage_threads');

  let renaming = false;
  hooks.routes.push({
    method: 'PATCH', pattern: '/api/posts/:id',
    handler({ user, params, body }) {
      const { row, guild } = postFor(user, params.id);
      const b = body && typeof body === 'object' ? body : {};
      const mod = manages(user, guild);
      const own = row.creator_id === user.id;
      const wantsPin = b.pinned !== undefined;
      const wantsEdit = b.name !== undefined || b.tag_ids !== undefined;
      if (wantsPin && !mod) throw forbidden();
      if (wantsEdit && !mod && !own) throw forbidden();
      let name = null; let tagIds = null;
      if (b.name !== undefined) { name = text(b.name, 100); if (name === null) throw invalidPost('Title must be 1 to 100 characters.'); }
      if (b.tag_ids !== undefined) tagIds = checkTagIds(row.forum_id, b.tag_ids);
      if (wantsPin && typeof b.pinned !== 'boolean') throw invalidPost('pinned must be true or false.');
      tx(() => {
        if (name !== null) q.rename.run(name, row.thread_id);
        if (tagIds) { q.clearPostTags.run(row.thread_id); for (const t of tagIds) q.insPostTag.run(row.thread_id, t); }
        if (wantsPin) q.pin.run(b.pinned ? 1 : 0, row.thread_id);
      });
      if (name !== null && name !== row.name) {
        renaming = true;
        try { dispatch('CHANNEL_UPDATE', store.getChannel(row.thread_id), { guild_id: guild.id }); } finally { renaming = false; }
      }
      const post = postOf(row.thread_id);
      announce('FORUM_POST_UPDATE', post);
      return [200, post];
    },
  }, {
    method: 'DELETE', pattern: '/api/posts/:id',
    handler({ user, params }) {
      const { row, guild } = postFor(user, params.id);
      if (row.creator_id !== user.id && !manages(user, guild)) throw forbidden();
      store.deleteChannel(row.thread_id); // cascades to forum_posts, forum_post_tags and messages
      dispatch('CHANNEL_DELETE', { id: row.thread_id, guild_id: guild.id }, { guild_id: guild.id, channel_id: row.forum_id });
      dispatch('FORUM_POST_DELETE', { id: row.thread_id, forum_id: row.forum_id, guild_id: guild.id }, toGuild(row.forum_id, guild.id));
      return [204];
    },
  });

  // ---- keeping posts current ----
  const touch = (threadId) => { const p = postOf(threadId); if (p) announce('FORUM_POST_UPDATE', p); };

  hooks.afterMessageCreate.push(({ message, channel }) => {
    if (channel.type !== 'thread' || !q.post.get(channel.id)) return;
    q.bump.run(message.created_at || new Date().toISOString(), channel.id);
    touch(channel.id);
  });
  hooks.afterMessageUpdate.push(({ message, channel }) => {
    const row = channel.type === 'thread' ? q.post.get(channel.id) : null;
    if (row && row.first_message_id === message.id) touch(channel.id);
  });

  bus.on('dispatch', (p) => {
    if (!p || !p.d) return;
    try {
      if (p.t === 'MESSAGE_DELETE') {
        const row = q.post.get(String(p.d.channel_id));
        if (!row) return;
        if (row.first_message_id !== String(p.d.id)) q.drop.run(row.thread_id);
        touch(row.thread_id);
      } else if (p.t === 'CHANNEL_UPDATE' && !renaming && p.d.type === 'thread') {
        if (q.post.get(String(p.d.id))) touch(String(p.d.id)); // renamed elsewhere (moderation)
      }
    } catch (err) { console.error('parley forums error:', err && err.message); }
  });
}
