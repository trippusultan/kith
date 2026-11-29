// Guild settings (FEATURES.md 3.15.8): server icon, banner and description.
// Pictures are stored and served exactly like profile pictures (3.14), under <dataDir>/guild-media/.
import fs from 'node:fs';
import path from 'node:path';
import { readMultipart, sniff, EXT, rmQuiet } from './uploads.js';

const MEDIA_ID = /^[0-9a-f]{32}$/;
const MiB = 1024 * 1024;
export const LIMITS = { icon: 1 * MiB, banner: 4 * MiB, description: 300 };
const COL = { icon: 'icon_id', banner: 'banner_id' };

/** Pure validation of the PATCH body: the new description (string or null) or `undefined` when the key is absent; throws via `fail`. */
export function parseDescription(body, fail) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (input.description === undefined) return undefined;
  const v = input.description;
  const s = typeof v === 'string' ? v.trim() : v;
  if (s !== null && (typeof s !== 'string' || s.length > LIMITS.description)) throw fail('invalid_settings', 'Description must be at most 300 characters.');
  return s || null;
}

export function setup(api) {
  const { db, hooks, bus, helpers, HttpError } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS guild_meta (
    guild_id TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
    icon_id TEXT, banner_id TEXT, description TEXT)`);

  const dir = path.join(api.dataDir, 'guild-media');
  fs.mkdirSync(dir, { recursive: true });
  // Removes media files no row refers to (never an in-flight `.part` upload, which is not a 32 hex id).
  const sweep = () => {
    const keep = new Set();
    for (const r of db.prepare('SELECT icon_id, banner_id FROM guild_meta').all()) { keep.add(r.icon_id); keep.add(r.banner_id); }
    for (const name of fs.readdirSync(dir)) if (MEDIA_ID.test(name) && !keep.has(name)) rmQuiet(path.join(dir, name));
  };
  sweep();
  // A deleted guild takes its meta row with it (cascade); drop its files too.
  bus.on('dispatch', (e) => { if (e?.t === 'GUILD_DELETE') { try { sweep(); } catch { /* directory gone: nothing to do */ } } });

  const q = {
    get: db.prepare('SELECT icon_id, banner_id, description FROM guild_meta WHERE guild_id = ?'),
    touch: db.prepare('INSERT OR IGNORE INTO guild_meta (guild_id) VALUES (?)'),
    setDesc: db.prepare('UPDATE guild_meta SET description = ? WHERE guild_id = ?'),
  };
  const mediaUrl = (id) => (id ? `/api/guild-media/${id}` : null);
  const settingsOf = (guildId) => {
    const r = q.get.get(guildId);
    return { guild_id: guildId, icon_url: mediaUrl(r?.icon_id), banner_url: mediaUrl(r?.banner_id), description: r?.description ?? null };
  };
  const announce = (guildId) => {
    const s = settingsOf(guildId);
    helpers.dispatch('GUILD_SETTINGS_UPDATE', s, { guild_id: guildId });
    return s;
  };
  const fail = (code, message) => new HttpError(400, code, message);

  hooks.guildExtras.push((guild) => { const { guild_id, ...extras } = settingsOf(guild.id); return extras; });

  hooks.routes.push({
    method: 'PATCH', pattern: '/api/guilds/:id/settings', opts: {},
    handler({ user, params, body }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_guild');
      const description = parseDescription(body, fail);
      if (description !== undefined) { q.touch.run(guild.id); q.setDesc.run(description, guild.id); }
      return [200, announce(guild.id)];
    },
  });

  // Swaps the stored id for a picture (null removes it) and deletes the file it replaces.
  const setMedia = (guildId, kind, id) => {
    const col = COL[kind];
    q.touch.run(guildId);
    const old = q.get.get(guildId)[col];
    db.prepare(`UPDATE guild_meta SET ${col} = ? WHERE guild_id = ?`).run(id, guildId);
    if (old && MEDIA_ID.test(old)) rmQuiet(path.join(dir, old));
  };
  const badImage = () => new HttpError(400, 'invalid_image', 'The picture must be a png, jpeg, gif or webp image.');
  for (const kind of ['icon', 'banner']) {
    const max = LIMITS[kind];
    const tooBig = () => new HttpError(413, 'payload_too_large', `The ${kind} must be at most ${max / MiB} MiB.`, { connection: 'close' });
    hooks.routes.push({
      method: 'PUT', pattern: `/api/guilds/:id/${kind}`, opts: { raw: true },
      async handler({ req, user, params }) {
        // Check access before reading the body, so an outsider cannot make the server store a file.
        const guild = helpers.guildFor(user, params.id);
        helpers.requirePerm(user.id, guild, 'manage_guild');
        fs.mkdirSync(dir, { recursive: true });
        const { files } = await readMultipart(req, { HttpError, dir, maxFile: max, maxTotal: max + 16 * 1024, maxFiles: 1, tooBig });
        try {
          const file = files[0];
          if (!file || file.size === 0 || !EXT[sniff(file.head)]) throw badImage();
          fs.renameSync(file.tmp, path.join(dir, file.id));
          try { setMedia(guild.id, kind, file.id); } catch (err) { rmQuiet(path.join(dir, file.id)); throw err; }
          return [200, announce(guild.id)];
        } finally {
          for (const f of files) rmQuiet(f.tmp); // a no-op once renamed
        }
      },
    });
    hooks.routes.push({
      method: 'DELETE', pattern: `/api/guilds/:id/${kind}`, opts: { noBody: true },
      handler({ user, params }) {
        const guild = helpers.guildFor(user, params.id);
        helpers.requirePerm(user.id, guild, 'manage_guild');
        setMedia(guild.id, kind, null);
        return [200, announce(guild.id)];
      },
    });
  }

  hooks.routes.push({
    method: 'GET', pattern: '/api/guild-media/:id', opts: { public: true, raw: true },
    async handler({ res, params }) {
      const miss = () => new HttpError(404, 'not_found', 'Not found.');
      if (!MEDIA_ID.test(params.id)) throw miss();
      let bytes;
      try { bytes = await fs.promises.readFile(path.join(dir, params.id)); } catch { throw miss(); }
      const type = sniff(bytes);
      if (!EXT[type]) throw miss();
      res.writeHead(200, {
        'content-type': type, 'content-length': bytes.length, 'content-disposition': 'inline',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(bytes);
    },
  });
}
