// User profiles (FEATURES.md 3.10, 3.12, 3.14): names, bio, colour, pronouns, status, links, avatar and banner.
import fs from 'node:fs';
import path from 'node:path';
import { readMultipart, sniff, newFileId, EXT, rmQuiet } from './uploads.js';
import { validEmoji } from './reactions.js';

const HEX = /^#[0-9a-fA-F]{6}$/;
const MEDIA_ID = /^[0-9a-f]{32}$/;
const MiB = 1024 * 1024;
export const LIMITS = { avatar: 2 * MiB, banner: 4 * MiB, pronouns: 40, status: 80, label: 30, url: 300, links: 3 };

// New columns added to the original (display_name, bio, accent_color) table by migration.
const COLUMNS = { pronouns: 'TEXT', status_text: 'TEXT', status_emoji: 'TEXT', links: 'TEXT', avatar_id: 'TEXT', banner_id: 'TEXT' };

/** An absolute http(s) URL of at most 300 characters without whitespace or control characters, or null. */
export function cleanUrl(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > LIMITS.url || /[\u0000- \u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : null;
  } catch { return null; }
}

/** Pure validation of a partial PATCH body against the current values; returns the merged values or throws via `fail`. */
export function mergeProfile(current, body, fail) {
  const out = { ...current };
  if (body.display_name !== undefined) {
    const v = body.display_name;
    const s = typeof v === 'string' ? v.trim() : v;
    if (s !== null && (typeof s !== 'string' || s.length < 1 || s.length > 32)) throw fail('invalid_display_name', 'Display name must be 1 to 32 characters or null.');
    out.display_name = s;
  }
  if (body.bio !== undefined) {
    const v = body.bio;
    const s = typeof v === 'string' ? v.trim() : v;
    if (s !== null && (typeof s !== 'string' || s.length > 190)) throw fail('invalid_bio', 'Bio must be at most 190 characters or null.');
    out.bio = s;
  }
  if (body.accent_color !== undefined) {
    const v = body.accent_color;
    if (v !== null && (typeof v !== 'string' || !HEX.test(v))) throw fail('invalid_accent_color', 'Accent colour must be #rrggbb or null.');
    out.accent_color = v === null ? null : v.toLowerCase();
  }
  if (body.pronouns !== undefined) {
    const v = body.pronouns;
    const s = typeof v === 'string' ? v.trim() : v;
    if (s !== null && (typeof s !== 'string' || s.length > LIMITS.pronouns)) throw fail('invalid_pronouns', 'Pronouns must be at most 40 characters or null.');
    out.pronouns = s || null;
  }
  if (body.status !== undefined) {
    const v = body.status;
    if (v === null) out.status = null;
    else {
      if (typeof v !== 'object' || Array.isArray(v)) throw fail('invalid_status', 'Status must be null or { text, emoji }.');
      const text = v.text === undefined || v.text === null ? '' : v.text;
      if (typeof text !== 'string' || text.trim().length > LIMITS.status) throw fail('invalid_status', 'Status text must be at most 80 characters.');
      const emoji = v.emoji === undefined ? null : v.emoji;
      if (emoji !== null && !validEmoji(emoji)) throw fail('invalid_status', 'Status emoji must be exactly one emoji or null.');
      out.status = text.trim() || emoji ? { text: text.trim() || null, emoji } : null;
    }
  }
  if (body.links !== undefined) {
    const v = body.links;
    if (!Array.isArray(v) || v.length > LIMITS.links) throw fail('invalid_links', 'Links must be a list of at most 3 { label, url }.');
    out.links = v.map((l) => {
      const label = l && typeof l === 'object' && typeof l.label === 'string' ? l.label.trim() : '';
      const url = l && typeof l === 'object' ? cleanUrl(l.url) : null;
      if (label.length < 1 || label.length > LIMITS.label || !url) throw fail('invalid_links', 'Each link needs a label of 1 to 30 characters and an http(s) URL of at most 300 characters.');
      return { label, url };
    });
  }
  return out;
}

export function setup(api) {
  const { db, hooks, store, helpers, HttpError } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS profiles (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    display_name TEXT, bio TEXT, accent_color TEXT, updated_at TEXT NOT NULL)`);
  // Older databases lack the v2 columns: add them in place, keeping every row.
  const have = new Set(db.prepare('PRAGMA table_info(profiles)').all().map((c) => c.name));
  for (const [name, type] of Object.entries(COLUMNS)) if (!have.has(name)) db.exec(`ALTER TABLE profiles ADD COLUMN ${name} ${type}`);

  const dir = path.join(api.dataDir, 'profile-media');
  fs.mkdirSync(dir, { recursive: true });
  const sweep = () => {
    const keep = new Set();
    for (const r of db.prepare('SELECT avatar_id, banner_id FROM profiles').all()) { keep.add(r.avatar_id); keep.add(r.banner_id); }
    for (const name of fs.readdirSync(dir)) if (!keep.has(name)) rmQuiet(path.join(dir, name));
  };
  sweep();

  const q = {
    get: db.prepare('SELECT display_name, bio, accent_color, pronouns, status_text, status_emoji, links, avatar_id, banner_id FROM profiles WHERE user_id = ?'),
    put: db.prepare(`INSERT INTO profiles (user_id, display_name, bio, accent_color, pronouns, status_text, status_emoji, links, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name, bio = excluded.bio, accent_color = excluded.accent_color,
      pronouns = excluded.pronouns, status_text = excluded.status_text, status_emoji = excluded.status_emoji, links = excluded.links,
      updated_at = excluded.updated_at`),
    touch: db.prepare('INSERT OR IGNORE INTO profiles (user_id, updated_at) VALUES (?, ?)'),
    guildPeers: db.prepare('SELECT DISTINCT b.user_id AS id FROM members a JOIN members b ON b.guild_id = a.guild_id WHERE a.user_id = ?'),
    guildShared: db.prepare('SELECT 1 FROM members a JOIN members b ON b.guild_id = a.guild_id WHERE a.user_id = ? AND b.user_id = ? LIMIT 1'),
  };
  // dm_members belongs to the dms feature and may be absent, so check for it on every use and prepare lazily.
  const hasDm = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dm_members'").get();
  const peers = (userId) => {
    const ids = new Set([userId]);
    for (const r of q.guildPeers.all(userId)) ids.add(r.id);
    if (hasDm()) {
      for (const r of db.prepare('SELECT DISTINCT b.user_id AS id FROM dm_members a JOIN dm_members b ON b.channel_id = a.channel_id WHERE a.user_id = ?').all(userId)) ids.add(r.id);
    }
    return [...ids];
  };
  const shares = (a, b) => a === b || !!q.guildShared.get(a, b)
    || (hasDm() && !!db.prepare('SELECT 1 FROM dm_members a JOIN dm_members b ON b.channel_id = a.channel_id WHERE a.user_id = ? AND b.user_id = ? LIMIT 1').get(a, b));

  const parseLinks = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };
  // The row as the values mergeProfile works on (status and links already structured).
  const valuesOf = (r) => ({
    display_name: r?.display_name ?? null, bio: r?.bio ?? null, accent_color: r?.accent_color ?? null, pronouns: r?.pronouns ?? null,
    status: r && (r.status_text || r.status_emoji) ? { text: r.status_text ?? null, emoji: r.status_emoji ?? null } : null,
    links: r?.links ? parseLinks(r.links) : [],
  });
  const mediaUrl = (id) => (id ? `/api/profile-media/${id}` : null);
  const profileOf = (user) => {
    const r = q.get.get(user.id);
    const v = valuesOf(r);
    return { user, ...v, avatar_url: mediaUrl(r?.avatar_id), banner_url: mediaUrl(r?.banner_id) };
  };
  const announce = (user) => {
    const profile = profileOf(user);
    helpers.dispatch('USER_UPDATE', profile, { user_ids: peers(user.id) });
    return profile;
  };
  const notFound = () => new HttpError(404, 'not_found', 'No such user.');
  const fail = (code, message) => new HttpError(400, code, message);

  hooks.routes.push({
    method: 'GET', pattern: '/api/users/:id/profile', opts: {},
    handler({ user, params }) {
      const id = params.id === '@me' ? user.id : String(params.id);
      const target = store.getUser(id);
      if (!target || !shares(user.id, target.id)) throw notFound();
      return [200, profileOf(target)];
    },
  });
  hooks.routes.push({
    method: 'PATCH', pattern: '/api/users/@me/profile', opts: {},
    handler({ user, body }) {
      const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      const was = q.get.get(user.id);
      const next = mergeProfile(valuesOf(was), input, fail);
      q.put.run(user.id, next.display_name, next.bio, next.accent_color, next.pronouns,
        next.status?.text ?? null, next.status?.emoji ?? null, JSON.stringify(next.links), new Date().toISOString());
      return [200, announce(user)];
    },
  });

  // ---- pictures ----
  const setMedia = (userId, kind, id) => {
    const col = kind === 'avatar' ? 'avatar_id' : 'banner_id';
    q.touch.run(userId, new Date().toISOString());
    const old = q.get.get(userId)[col];
    db.prepare(`UPDATE profiles SET ${col} = ?, links = COALESCE(links, '[]'), updated_at = ? WHERE user_id = ?`).run(id, new Date().toISOString(), userId);
    if (old && MEDIA_ID.test(old)) rmQuiet(path.join(dir, old));
  };
  const badImage = () => new HttpError(400, 'invalid_image', 'The picture must be a png, jpeg, gif or webp image.');
  for (const kind of ['avatar', 'banner']) {
    const max = LIMITS[kind];
    const tooBig = () => new HttpError(413, 'payload_too_large', `The ${kind} must be at most ${max / MiB} MiB.`, { connection: 'close' });
    hooks.routes.push({
      method: 'PUT', pattern: `/api/users/@me/${kind}`, opts: { raw: true },
      async handler({ req, user }) {
        fs.mkdirSync(dir, { recursive: true });
        const { files } = await readMultipart(req, { HttpError, dir, maxFile: max, maxTotal: max + 16 * 1024, maxFiles: 1, tooBig });
        try {
          const file = files[0];
          if (!file || file.size === 0 || !EXT[sniff(file.head)]) throw badImage();
          fs.renameSync(file.tmp, path.join(dir, file.id));
          try { setMedia(user.id, kind, file.id); } catch (err) { rmQuiet(path.join(dir, file.id)); throw err; }
          return [200, announce(user)];
        } finally {
          for (const f of files) rmQuiet(f.tmp); // a no-op once renamed
        }
      },
    });
    hooks.routes.push({
      method: 'DELETE', pattern: `/api/users/@me/${kind}`, opts: { noBody: true },
      handler({ user }) {
        setMedia(user.id, kind, null);
        return [200, announce(user)];
      },
    });
  }

  hooks.routes.push({
    method: 'GET', pattern: '/api/profile-media/:id', opts: { public: true, raw: true },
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

  hooks.ready.push((user) => ({ profiles: peers(user.id).map((id) => store.getUser(id)).filter(Boolean).map(profileOf) }));
}
