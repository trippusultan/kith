// Guild stickers (FEATURES.md 3.16.6 and 3.16.13). Images live in <dataDir>/stickers and are served like profile media;
// a message names 1 to 3 stickers in `sticker_ids` and may then carry no text.
import fs from 'node:fs';
import path from 'node:path';
import { readMultipart, sniff, EXT, rmQuiet } from './uploads.js';

export const MAX_BYTES = 512 * 1024;
export const MAX_PER_GUILD = 30;
const MEDIA_ID = /^[0-9a-f]{32}$/;
const mediaUrl = (id) => `/api/sticker-media/${id}`;

/** Trimmed name when it is 2 to 30 characters, else null. */
export const cleanName = (v) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length >= 2 && s.length <= 30 ? s : null;
};
/** Trimmed tags when at most 50 characters, else null. */
export const cleanTags = (v) => {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length <= 50 ? s : null;
};

export function setup(api) {
  const { db, hooks, helpers, HttpError, bus } = api;
  db.exec(`
    CREATE TABLE IF NOT EXISTS stickers (
      id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', file_id TEXT NOT NULL, format TEXT NOT NULL,
      creator_id TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS stickers_guild ON stickers(guild_id);
    CREATE TABLE IF NOT EXISTS message_stickers (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      sticker_id TEXT NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, PRIMARY KEY (message_id, position));
    CREATE INDEX IF NOT EXISTS message_stickers_sticker ON message_stickers(sticker_id);`);

  const dir = path.join(api.dataDir, 'stickers');
  fs.mkdirSync(dir, { recursive: true });
  // Removes every file without a row. Files are renamed into place in the same tick as their insert, so none is ever half-made.
  const sweep = () => {
    try {
      const keep = new Set(db.prepare('SELECT file_id FROM stickers').all().map((r) => r.file_id));
      for (const name of fs.readdirSync(dir)) if (!keep.has(name)) rmQuiet(path.join(dir, name));
    } catch (err) {
      if (!/not open|closed|no such file/i.test(String(err && err.message))) console.error('parley stickers sweep:', err && err.message);
    }
  };
  sweep();
  let pending = null;
  bus.on('dispatch', (e) => { // a deleted guild takes its rows with it; its files go shortly after
    if (e && e.t === 'GUILD_DELETE' && !pending) { pending = setTimeout(() => { pending = null; sweep(); }, 50); pending.unref(); }
  });

  const q = {
    list: db.prepare('SELECT id, guild_id, name, tags, file_id, format FROM stickers WHERE guild_id = ? ORDER BY rowid'),
    get: db.prepare('SELECT id, guild_id, name, tags, file_id, format FROM stickers WHERE id = ? AND guild_id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM stickers WHERE guild_id = ?'),
    insert: db.prepare('INSERT INTO stickers (id, guild_id, name, tags, file_id, format, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE stickers SET name = ?, tags = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM stickers WHERE id = ?'),
    byId: db.prepare('SELECT id, guild_id FROM stickers WHERE id = ?'),
    member: db.prepare('SELECT 1 FROM members WHERE guild_id = ? AND user_id = ?'),
    link: db.prepare('INSERT OR IGNORE INTO message_stickers (message_id, sticker_id, position) VALUES (?, ?, ?)'),
  };
  const present = (r) => ({ id: r.id, guild_id: r.guild_id, name: r.name, tags: r.tags, format: r.format, url: mediaUrl(r.file_id) });
  const list = (guildId) => q.list.all(guildId).map(present);
  const changed = (guildId) => helpers.dispatch('GUILD_STICKERS_UPDATE', { guild_id: guildId, stickers: list(guildId) }, { guild_id: guildId });
  const notFound = () => new HttpError(404, 'not_found', 'Not found.');

  hooks.guildExtras.push((guild) => ({ stickers: list(guild.id) }));
  hooks.routes.push({
    method: 'GET', pattern: '/api/guilds/:id/stickers', opts: {},
    handler: ({ user, params }) => [200, list(helpers.guildFor(user, params.id).id)],
  });

  // ---- upload ----
  const tooBig = () => new HttpError(413, 'payload_too_large', 'Stickers can be at most 512 KiB.', { connection: 'close' });
  hooks.routes.push({
    method: 'POST', pattern: '/api/guilds/:id/stickers', opts: { raw: true },
    async handler({ req, user, params }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      fs.mkdirSync(dir, { recursive: true });
      const { fields, files } = await readMultipart(req, { HttpError, dir, maxFile: MAX_BYTES, maxTotal: MAX_BYTES + 16 * 1024, maxFiles: 1, tooBig });
      try {
        const name = cleanName(fields.name);
        if (name === null) throw new HttpError(400, 'invalid_name', 'The name must be 2 to 30 characters.');
        const tags = fields.tags === undefined ? '' : cleanTags(fields.tags);
        if (tags === null) throw new HttpError(400, 'invalid_tags', 'Tags can be at most 50 characters.');
        const file = files[0];
        const type = file && file.size > 0 ? sniff(file.head) : null;
        if (!EXT[type]) throw new HttpError(400, 'invalid_image', 'The sticker must be a png, gif, webp or jpeg image.');
        if (q.count.get(guild.id).n >= MAX_PER_GUILD) throw new HttpError(400, 'limit_reached', `A space can have at most ${MAX_PER_GUILD} stickers.`);
        const id = api.newId();
        const format = type.slice(6); // image/jpeg -> jpeg
        fs.renameSync(file.tmp, path.join(dir, file.id));
        try { q.insert.run(id, guild.id, name, tags, file.id, format, user.id, new Date().toISOString()); } catch (err) {
          rmQuiet(path.join(dir, file.id));
          throw err;
        }
        changed(guild.id);
        return [201, present({ id, guild_id: guild.id, name, tags, file_id: file.id, format })];
      } finally {
        for (const f of files) rmQuiet(f.tmp); // a no-op once renamed
      }
    },
  });

  hooks.routes.push({
    method: 'PATCH', pattern: '/api/guilds/:id/stickers/:sid', opts: {},
    handler({ user, params, body }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      const row = q.get.get(String(params.sid), guild.id);
      if (!row) throw notFound();
      const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      let { name, tags } = row;
      if (input.name !== undefined && (name = cleanName(input.name)) === null) throw new HttpError(400, 'invalid_name', 'The name must be 2 to 30 characters.');
      if (input.tags !== undefined && (tags = cleanTags(input.tags)) === null) throw new HttpError(400, 'invalid_tags', 'Tags can be at most 50 characters.');
      q.update.run(name, tags, row.id);
      changed(guild.id);
      return [200, present({ ...row, name, tags })];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/guilds/:id/stickers/:sid', opts: { noBody: true },
    handler({ user, params }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      const row = q.get.get(String(params.sid), guild.id);
      if (!row) throw notFound();
      q.del.run(row.id); // cascades to message_stickers
      rmQuiet(path.join(dir, row.file_id));
      changed(guild.id);
      return [204];
    },
  });

  hooks.routes.push({
    method: 'GET', pattern: '/api/sticker-media/:id', opts: { public: true, raw: true },
    async handler({ res, params }) {
      if (!MEDIA_ID.test(params.id)) throw notFound();
      let bytes;
      try { bytes = await fs.promises.readFile(path.join(dir, params.id)); } catch { throw notFound(); }
      const type = sniff(bytes);
      if (!EXT[type]) throw notFound();
      res.writeHead(200, {
        'content-type': type, 'content-length': bytes.length, 'content-disposition': 'inline',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(bytes);
    },
  });

  // ---- messages ----
  const invalid = () => new HttpError(400, 'invalid_stickers', 'sticker_ids must list 1 to 3 stickers from spaces you belong to.');
  /** Sticker ids of a message body, or [] when it names none; throws invalid_stickers on anything off. */
  const resolve = (userId, body) => {
    const v = body && body.sticker_ids;
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length < 1 || v.length > 3) throw invalid();
    for (const id of v) {
      const row = typeof id === 'string' ? q.byId.get(id) : null;
      if (!row || !q.member.get(row.guild_id, userId)) throw invalid();
    }
    return v;
  };
  hooks.validateMessage.push(({ user, body, draft }) => {
    if (resolve(user.id, body).length) draft.allowEmpty = true;
  });
  hooks.afterMessageCreate.push(({ message, user, body }) => {
    let ids = [];
    try { ids = resolve(user.id, body); } catch { /* a caller that skipped validation gets no stickers */ }
    ids.forEach((id, i) => q.link.run(message.id, id, i));
  });

  hooks.decorateMessages.push((messages) => {
    const by = new Map();
    for (const m of messages) { m.stickers = []; by.set(m.id, m.stickers); }
    const ids = [...by.keys()];
    for (let i = 0; i < ids.length; i += 400) {
      const slice = ids.slice(i, i + 400);
      const rows = db.prepare(`SELECT ms.message_id, s.id, s.name, s.file_id, s.format FROM message_stickers ms
        JOIN stickers s ON s.id = ms.sticker_id WHERE ms.message_id IN (${slice.map(() => '?').join(',')}) ORDER BY ms.position`).all(...slice);
      for (const r of rows) by.get(r.message_id)?.push({ id: r.id, name: r.name, url: mediaUrl(r.file_id), format: r.format });
    }
  });
}
