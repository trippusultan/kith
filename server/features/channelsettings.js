// Channel topics, slowmode, categories and channel order (FEATURES.md 3.15.7).
export const SLOWMODES = [0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600];
const MAX_ORDER_BODY = 64 * 1024;

export function setup(api) {
  const { db, store, hooks, helpers, HttpError, newId } = api;
  const { dispatch, text, guildFor, channelFor, requirePerm, can } = helpers;
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');
  const invalid = (msg = 'Invalid settings.') => new HttpError(400, 'invalid_settings', msg);

  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS categories_guild ON categories(guild_id, position);
    CREATE TABLE IF NOT EXISTS channel_meta (
      channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
      topic TEXT NOT NULL DEFAULT '', slowmode INTEGER NOT NULL DEFAULT 0,
      category_id TEXT REFERENCES categories(id) ON DELETE SET NULL);`);

  const q = {
    cats: db.prepare('SELECT id, name, position FROM categories WHERE guild_id = ? ORDER BY position, id'),
    cat: db.prepare('SELECT id, guild_id, name, position FROM categories WHERE id = ?'),
    catCount: db.prepare('SELECT COUNT(*) AS n FROM categories WHERE guild_id = ?'),
    insCat: db.prepare('INSERT INTO categories (id, guild_id, name, position) VALUES (?, ?, ?, ?)'),
    updCat: db.prepare('UPDATE categories SET name = ?, position = ? WHERE id = ?'),
    delCat: db.prepare('DELETE FROM categories WHERE id = ?'),
    clearCat: db.prepare('UPDATE channel_meta SET category_id = NULL WHERE category_id = ?'),
    metaOf: db.prepare('SELECT m.channel_id, m.topic, m.slowmode, m.category_id FROM channel_meta m JOIN channels c ON c.id = m.channel_id WHERE c.guild_id = ?'),
    meta: db.prepare('SELECT topic, slowmode, category_id FROM channel_meta WHERE channel_id = ?'),
    upsert: db.prepare(`INSERT INTO channel_meta (channel_id, topic, slowmode, category_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET topic = excluded.topic, slowmode = excluded.slowmode, category_id = excluded.category_id`),
    setPos: db.prepare("UPDATE channels SET position = ? WHERE id = ? AND guild_id = ? AND type IN ('text', 'voice')"),
  };
  const BLANK = { topic: '', slowmode: 0, category_id: null };
  const metaFor = (channelId) => { const r = q.meta.get(channelId); return r ? { topic: r.topic, slowmode: r.slowmode, category_id: r.category_id } : { ...BLANK }; };
  const categoriesOf = (guildId) => q.cats.all(guildId).map((c) => ({ id: c.id, name: c.name, position: c.position }));
  const metaMap = (guildId) => {
    const out = {};
    for (const c of store.listChannels(guildId)) out[c.id] = { ...BLANK };
    for (const r of q.metaOf.all(guildId)) if (out[r.channel_id]) out[r.channel_id] = { topic: r.topic, slowmode: r.slowmode, category_id: r.category_id };
    return out;
  };
  // `positions` lets clients re-sort the core channel list after an order change.
  const snapshot = (guildId) => ({
    guild_id: guildId, categories: categoriesOf(guildId), channel_meta: metaMap(guildId),
    positions: Object.fromEntries(store.listChannels(guildId).map((c) => [c.id, c.position])),
  });
  const announce = (guildId) => dispatch('GUILD_CHANNEL_META_UPDATE', snapshot(guildId), { guild_id: guildId });

  hooks.guildExtras.push((guild) => { const s = snapshot(guild.id); return { categories: s.categories, channel_meta: s.channel_meta }; });

  // Only listed (text/voice) channels of a guild carry settings.
  const settingsChannel = (user, id) => {
    const { channel, guild } = channelFor(user, id);
    if (!guild || (channel.type !== 'text' && channel.type !== 'voice')) throw notFound();
    return { channel, guild };
  };
  const categoryOf = (guildId, id) => { const c = typeof id === 'string' ? q.cat.get(id) : null; return c && c.guild_id === guildId ? c : null; };

  hooks.routes.push(
    {
      method: 'PATCH', pattern: '/api/channels/:id/settings', opts: {},
      handler: ({ user, params, body }) => {
        const { channel, guild } = settingsChannel(user, params.id);
        requirePerm(user.id, guild, 'manage_channels');
        const cur = metaFor(channel.id);
        let { topic, slowmode, category_id: cat } = cur;
        if (body.topic !== undefined) {
          if (typeof body.topic !== 'string' || body.topic.trim().length > 1024) throw invalid('Topic must be at most 1024 characters.');
          topic = body.topic.trim();
        }
        if (body.slowmode !== undefined) {
          if (!SLOWMODES.includes(body.slowmode)) throw invalid('Unsupported slowmode.');
          slowmode = body.slowmode;
        }
        if (body.category_id !== undefined) {
          if (body.category_id !== null && !categoryOf(guild.id, body.category_id)) throw invalid('Unknown category.');
          cat = body.category_id;
        }
        q.upsert.run(channel.id, topic, slowmode, cat);
        announce(guild.id);
        return [200, { channel_id: channel.id, topic, slowmode, category_id: cat }];
      },
    },
    {
      method: 'POST', pattern: '/api/guilds/:id/categories', opts: {},
      handler: ({ user, params, body }) => {
        const guild = guildFor(user, params.id);
        requirePerm(user.id, guild, 'manage_channels');
        const name = text(body.name, 100);
        if (!name) throw invalid('Name must be 1 to 100 characters.');
        const cat = { id: newId(), name, position: q.catCount.get(guild.id).n };
        q.insCat.run(cat.id, guild.id, cat.name, cat.position);
        announce(guild.id);
        return [201, cat];
      },
    },
    {
      method: 'PATCH', pattern: '/api/categories/:id', opts: {},
      handler: ({ user, params, body }) => {
        const cat = q.cat.get(params.id);
        if (!cat) throw notFound();
        const guild = guildFor(user, cat.guild_id);
        requirePerm(user.id, guild, 'manage_channels');
        let { name, position } = cat;
        if (body.name !== undefined) { name = text(body.name, 100); if (!name) throw invalid('Name must be 1 to 100 characters.'); }
        if (body.position !== undefined) {
          if (!Number.isInteger(body.position) || body.position < 0 || body.position > 10000) throw invalid('Position must be a whole number.');
          position = body.position;
        }
        q.updCat.run(name, position, cat.id);
        announce(guild.id);
        return [200, { id: cat.id, name, position }];
      },
    },
    {
      method: 'DELETE', pattern: '/api/categories/:id', opts: { noBody: true },
      handler: ({ user, params }) => {
        const cat = q.cat.get(params.id);
        if (!cat) throw notFound();
        const guild = guildFor(user, cat.guild_id);
        requirePerm(user.id, guild, 'manage_channels');
        db.exec('BEGIN');
        try { q.clearCat.run(cat.id); q.delCat.run(cat.id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
        announce(guild.id);
        return [204];
      },
    },
    {
      // The body is a JSON array, which the core JSON reader rejects, so this route reads it itself.
      method: 'PUT', pattern: '/api/guilds/:id/channel-order', opts: { raw: true },
      handler: async ({ req, user, params }) => {
        const guild = guildFor(user, params.id);
        requirePerm(user.id, guild, 'manage_channels');
        const list = await readArray(req);
        const channels = store.listChannels(guild.id);
        const known = new Map(channels.map((c) => [c.id, c]));
        const seen = new Set();
        for (const e of list) {
          const okShape = e && typeof e === 'object' && typeof e.id === 'string' && Number.isInteger(e.position) && e.position >= 0 && e.position <= 100000;
          if (!okShape || !known.has(e.id) || seen.has(e.id)) throw new HttpError(400, 'invalid_order', 'Each entry needs the id of a channel in this space once, and a position.');
          if (e.category_id !== undefined && e.category_id !== null && !categoryOf(guild.id, e.category_id)) throw new HttpError(400, 'invalid_order', 'Unknown category.');
          seen.add(e.id);
        }
        // Unlisted channels keep their relative order; listed ones are placed at their requested index, lowest first.
        const result = channels.filter((c) => !seen.has(c.id)).map((c) => c.id);
        list.map((e, i) => ({ e, i })).sort((a, b) => a.e.position - b.e.position || a.i - b.i)
          .forEach(({ e }) => result.splice(Math.min(e.position, result.length), 0, e.id));
        db.exec('BEGIN');
        try {
          result.forEach((id, i) => q.setPos.run(i, id, guild.id));
          for (const e of list) {
            if (e.category_id === undefined) continue;
            const m = metaFor(e.id);
            q.upsert.run(e.id, m.topic, m.slowmode, e.category_id);
          }
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        announce(guild.id);
        return [200, { channels: result }];
      },
    },
  );

  async function readArray(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_ORDER_BODY) throw new HttpError(413, 'payload_too_large', 'Request body is too large.');
      chunks.push(chunk);
    }
    let parsed;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid_json', 'Body is not valid JSON.'); }
    if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.channels)) parsed = parsed.channels;
    if (!Array.isArray(parsed) || parsed.length > 500) throw new HttpError(400, 'invalid_order', 'Body must be an array of { id, position, category_id }.');
    return parsed;
  }

  // ---- slowmode ----
  // last-send times live in memory (a restart forgets them, which only lets one extra message through).
  const lastSent = new Map(); // `${channelId}:${userId}` -> ms
  const exempt = (user, guild) => can(user.id, guild, 'manage_channels') || can(user.id, guild, 'manage_messages');
  hooks.validateMessage.push(({ user, channel, guild }) => {
    if (!guild || channel.type !== 'text') return;
    const { slowmode } = metaFor(channel.id);
    if (!slowmode || exempt(user, guild)) return;
    const last = lastSent.get(`${channel.id}:${user.id}`);
    const left = last === undefined ? 0 : slowmode * 1000 - (Date.now() - last);
    if (left > 0) {
      const secs = Math.ceil(left / 1000);
      throw new HttpError(429, 'slowmode', `Slowmode is on. Try again in ${secs} second${secs === 1 ? '' : 's'}.`, { 'retry-after': String(secs) });
    }
  });
  hooks.afterMessageCreate.push(({ user, channel, guild }) => {
    if (!guild || channel.type !== 'text' || !metaFor(channel.id).slowmode) return;
    lastSent.set(`${channel.id}:${user.id}`, Date.now());
    if (lastSent.size > 5000) { // drop entries older than the longest slowmode
      const cutoff = Date.now() - 21600 * 1000;
      for (const [k, t] of lastSent) if (t < cutoff) lastSent.delete(k);
    }
  });
}
