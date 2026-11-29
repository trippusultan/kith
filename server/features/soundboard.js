// Guild soundboard (FEATURES.md 3.16.7, 3.16.13): short audio clips members play into the voice or stage channel they are in.
// Voice presence is tracked only from the bus 'voice-state' events the voice feature emits.
import fs from 'node:fs';
import path from 'node:path';
import { readMultipart, rmQuiet, commitFiles } from './uploads.js';
import { validEmoji } from './reactions.js';

const MAX_BYTES = 512 * 1024;
const MAX_PER_GUILD = 24;
const COOLDOWN_MS = 3000;
const MEDIA_ID = /^[0-9a-f]{32}$/;

/** 'audio/mpeg' | 'audio/ogg' | 'audio/wav' from the first bytes of a file, or null. */
export function sniffSound(b) {
  if (!b || b.length < 4) return null;
  if (b.toString('latin1', 0, 3) === 'ID3') return 'audio/mpeg';
  // MPEG frame sync: 11 set bits, a valid version (not 01) and layer (not 00)
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && ((b[1] >> 3) & 3) !== 1 && ((b[1] >> 1) & 3) !== 0) return 'audio/mpeg';
  if (b.toString('latin1', 0, 4) === 'OggS') return 'audio/ogg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') return 'audio/wav';
  return null;
}

/** Name trimmed to 2-32 characters, else null. */
export const cleanName = (v) => { const s = typeof v === 'string' ? v.trim() : ''; return s.length >= 2 && s.length <= 32 ? s : null; };
/** Volume 0-1 from a number or numeric string, else null. */
export function cleanVolume(v) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
}

export function setup(api) {
  const { db, hooks, helpers, HttpError, bus } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS sounds (
    id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
    name TEXT NOT NULL, emoji TEXT, volume REAL NOT NULL DEFAULT 1, file_id TEXT NOT NULL, content_type TEXT NOT NULL,
    creator_id TEXT, created_at TEXT NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS sounds_guild ON sounds(guild_id)');

  const dir = path.join(api.dataDir, 'sounds');
  fs.mkdirSync(dir, { recursive: true });
  const sweep = () => {
    try {
      const keep = new Set(db.prepare('SELECT file_id FROM sounds').all().map((r) => r.file_id));
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (keep.has(name)) continue;
        if (name.endsWith('.part')) { try { if (Date.now() - fs.statSync(file).mtimeMs < 600000) continue; } catch { continue; } }
        rmQuiet(file);
      }
    } catch { /* directory or database closing */ }
  };
  sweep();

  const q = {
    list: db.prepare('SELECT * FROM sounds WHERE guild_id = ? ORDER BY created_at, id'),
    get: db.prepare('SELECT * FROM sounds WHERE id = ? AND guild_id = ?'),
    byFile: db.prepare('SELECT content_type FROM sounds WHERE file_id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM sounds WHERE guild_id = ?'),
    insert: db.prepare('INSERT INTO sounds (id, guild_id, name, emoji, volume, file_id, content_type, creator_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE sounds SET name = ?, emoji = ?, volume = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM sounds WHERE id = ?'),
  };
  const present = (r) => ({ id: r.id, guild_id: r.guild_id, name: r.name, emoji: r.emoji, volume: r.volume, url: `/api/sound-media/${r.file_id}` });
  const list = (guildId) => q.list.all(guildId).map(present);
  const changed = (guildId) => helpers.dispatch('GUILD_SOUNDBOARD_UPDATE', { guild_id: guildId, sounds: list(guildId) }, { guild_id: guildId });
  const bad = (msg = 'Sounds must be mp3, ogg or wav files of at most 512 KiB.') => new HttpError(400, 'invalid_sound', msg);
  const tooBig = () => new HttpError(413, 'payload_too_large', 'The sound is larger than 512 KiB.', { connection: 'close' });

  hooks.guildExtras.push((guild) => ({ sounds: list(guild.id) }));

  /* ---- voice presence, from the bus only ---- */
  const voice = new Map(); // user id -> { channel_id, deafened, suppress }
  bus.on('voice-state', (s) => {
    try {
      if (!s || s.user_id == null) return;
      const id = String(s.user_id);
      if (s.channel_id == null) voice.delete(id);
      else voice.set(id, { channel_id: String(s.channel_id), deafened: s.deafened === true, suppress: s.suppress === true });
    } catch { /* odd event */ }
  });
  const lastPlay = new Map(); // user id -> ms of the last successful play
  const prune = setInterval(() => { const now = Date.now(); for (const [k, t] of lastPlay) if (now - t >= COOLDOWN_MS) lastPlay.delete(k); }, 30000);
  prune.unref();

  /* ---- routes ---- */
  hooks.routes.push({
    method: 'GET', pattern: '/api/guilds/:id/sounds', opts: {},
    handler: ({ user, params }) => [200, list(helpers.guildFor(user, params.id).id)],
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/guilds/:id/sounds', opts: { raw: true },
    async handler({ req, user, params }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      const { fields, files } = await readMultipart(req, { HttpError, dir, maxFile: MAX_BYTES, maxTotal: MAX_BYTES + 16 * 1024, maxFiles: 1, tooBig });
      const discard = () => { for (const f of files) rmQuiet(f.tmp); };
      try {
        const name = cleanName(fields.name);
        if (!name) throw new HttpError(400, 'invalid_name', 'Name must be 2 to 32 characters.');
        const emoji = fields.emoji === undefined || fields.emoji === '' ? null : fields.emoji;
        if (emoji !== null && !validEmoji(emoji)) throw bad('Emoji must be a single emoji.');
        const volume = fields.volume === undefined ? 1 : cleanVolume(fields.volume);
        if (volume === null) throw bad('Volume must be a number from 0 to 1.');
        const file = files[0];
        const type = file && file.size > 0 ? sniffSound(file.head) : null;
        if (!type) throw bad();
        if (q.count.get(guild.id).n >= MAX_PER_GUILD) throw new HttpError(400, 'limit_reached', `A space can have at most ${MAX_PER_GUILD} sounds.`);
        const id = api.newId();
        commitFiles(dir, [file]);
        try { q.insert.run(id, guild.id, name, emoji, volume, file.id, type, user.id, new Date().toISOString()); } catch (err) { rmQuiet(path.join(dir, file.id)); throw err; }
        changed(guild.id);
        return [201, present(q.get.get(id, guild.id))];
      } catch (err) { discard(); throw err; }
    },
  });

  hooks.routes.push({
    method: 'PATCH', pattern: '/api/guilds/:id/sounds/:sid', opts: {},
    handler({ user, params, body }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      const row = q.get.get(String(params.sid), guild.id);
      if (!row) throw new HttpError(404, 'not_found', 'Not found.');
      const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      let { name, emoji, volume } = row;
      if (b.name !== undefined) { name = cleanName(b.name); if (!name) throw new HttpError(400, 'invalid_name', 'Name must be 2 to 32 characters.'); }
      if (b.emoji !== undefined) { if (b.emoji !== null && !validEmoji(b.emoji)) throw bad('Emoji must be a single emoji or null.'); emoji = b.emoji; }
      if (b.volume !== undefined) { volume = typeof b.volume === 'number' ? cleanVolume(b.volume) : null; if (volume === null) throw bad('Volume must be a number from 0 to 1.'); }
      q.update.run(name, emoji, volume, row.id);
      changed(guild.id);
      return [200, present(q.get.get(row.id, guild.id))];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/guilds/:id/sounds/:sid', opts: { noBody: true },
    handler({ user, params }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      const row = q.get.get(String(params.sid), guild.id);
      if (!row) throw new HttpError(404, 'not_found', 'Not found.');
      q.del.run(row.id);
      rmQuiet(path.join(dir, row.file_id));
      changed(guild.id);
      return [204];
    },
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/channels/:id/soundboard', opts: {},
    handler({ user, params, body }) {
      const { channel } = helpers.channelFor(user, params.id);
      const st = voice.get(String(user.id));
      if (!channel.guild_id || !st || st.channel_id !== String(channel.id) || st.deafened || st.suppress) {
        throw new HttpError(400, 'not_in_voice', 'Join this voice or stage channel, undeafened and unsuppressed, to play sounds.');
      }
      const sid = body && typeof body === 'object' ? body.sound_id : undefined;
      if (typeof sid !== 'string' || !sid) throw bad('sound_id is required.');
      const sound = q.get.get(sid, channel.guild_id);
      if (!sound) throw new HttpError(404, 'not_found', 'Not found.');
      const wait = COOLDOWN_MS - (Date.now() - (lastPlay.get(String(user.id)) ?? 0));
      if (wait > 0) {
        const secs = Math.max(1, Math.ceil(wait / 1000));
        throw new HttpError(429, 'rate_limited', `Slow down. Try again in ${secs} second${secs === 1 ? '' : 's'}.`, { 'retry-after': String(secs) });
      }
      lastPlay.set(String(user.id), Date.now());
      helpers.dispatch('SOUNDBOARD_PLAY', { guild_id: channel.guild_id, channel_id: channel.id, sound_id: sound.id, user_id: user.id }, helpers.audienceFor(channel));
      return [204];
    },
  });

  hooks.routes.push({
    method: 'GET', pattern: '/api/sound-media/:id', opts: { public: true, raw: true },
    async handler({ res, params }) {
      const miss = () => new HttpError(404, 'not_found', 'Not found.');
      if (!MEDIA_ID.test(params.id)) throw miss();
      const row = q.byFile.get(params.id);
      if (!row) throw miss();
      let bytes;
      try { bytes = await fs.promises.readFile(path.join(dir, params.id)); } catch { throw miss(); }
      res.writeHead(200, {
        'content-type': row.content_type, 'content-length': bytes.length, 'content-disposition': 'inline',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(bytes);
    },
  });
}
