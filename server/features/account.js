// Account settings and sessions (FEATURES.md 3.15.9): rename, change password, list and revoke sessions.
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';

const scryptAsync = promisify(scrypt);
const KEYLEN = 64;
const USERNAME_RE = /^[A-Za-z0-9_.]{2,32}$/;
const SEEN_EVERY_MS = 60 * 1000;
const tokenHash = (t) => createHash('sha256').update(String(t)).digest('hex');
const bearer = (req) => (/^Bearer\s+(\S+)$/i.exec(req?.headers?.authorization || '') || [])[1] || null;

// Same stored form as server/auth.js: "<salt hex>:<scrypt hex>" (16 byte salt, 64 byte key, default cost).
export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, KEYLEN)).toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  const expected = Buffer.from(hashHex ?? '', 'hex');
  if (!saltHex || expected.length !== KEYLEN) return false;
  return timingSafeEqual(await scryptAsync(password, Buffer.from(saltHex, 'hex'), KEYLEN), expected);
}

export function setup(api) {
  const { db, hooks, store, bus, auth, helpers, HttpError } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS session_meta (
    token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
    created_at TEXT NOT NULL, last_seen TEXT NOT NULL, user_agent TEXT, ip TEXT)`);

  const q = {
    touch: db.prepare(`INSERT INTO session_meta (token_hash, created_at, last_seen, user_agent, ip)
      SELECT token_hash, created_at, ?, ?, ? FROM sessions WHERE token_hash = ?
      ON CONFLICT(token_hash) DO UPDATE SET last_seen = excluded.last_seen,
        user_agent = COALESCE(session_meta.user_agent, excluded.user_agent), ip = COALESCE(session_meta.ip, excluded.ip)`),
    born: db.prepare(`INSERT OR IGNORE INTO session_meta (token_hash, created_at, last_seen, user_agent, ip)
      SELECT token_hash, created_at, created_at, ?, ? FROM sessions WHERE token_hash = ?`),
    list: db.prepare(`SELECT s.token_hash, s.created_at, m.last_seen, m.user_agent FROM sessions s
      LEFT JOIN session_meta m ON m.token_hash = s.token_hash WHERE s.user_id = ? ORDER BY s.created_at DESC, s.token_hash`),
    others: db.prepare('SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ?'),
    byPrefix: db.prepare('SELECT token_hash FROM sessions WHERE user_id = ? AND substr(token_hash, 1, 16) = ?'),
    del: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    pw: db.prepare('SELECT password_hash FROM users WHERE id = ?'),
    update: db.prepare('UPDATE users SET username = COALESCE(?, username), password_hash = COALESCE(?, password_hash) WHERE id = ?'),
    guildPeers: db.prepare('SELECT DISTINCT b.user_id AS id FROM members a JOIN members b ON b.guild_id = a.guild_id WHERE a.user_id = ?'),
  };
  const clip = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  // ---- last_seen is written at most once a minute per session ----
  const seen = new Map(); // token hash -> ms of the last write
  const forget = (hash) => seen.delete(hash);
  const revoke = (hash) => {
    q.del.run(hash);
    forget(hash);
    bus.emit('logout', { token_hash: hash }); // the gateway ends every stream opened with that token
  };

  // login and register are public, so the token only exists once the handler returns: carry the request along.
  const origin = new AsyncLocalStorage();
  for (const name of ['login', 'register']) {
    const original = auth[name].bind(auth);
    auth[name] = async (...args) => {
      const out = await original(...args);
      try {
        const ctx = origin.getStore();
        if (ctx && out?.token) q.born.run(ctx.ua, ctx.ip, tokenHash(out.token));
      } catch { /* bookkeeping never fails a login */ }
      return out;
    };
  }
  hooks.beforeRoute.push(({ req, user, route, ip }) => {
    try {
      if (!user) {
        if (route.pattern === '/api/auth/login' || route.pattern === '/api/auth/register') {
          origin.enterWith({ ua: clip(req.headers['user-agent'], 300), ip: clip(ip, 64) });
        }
        return;
      }
      const token = bearer(req);
      if (!token) return;
      const hash = tokenHash(token);
      const now = Date.now();
      if (now - (seen.get(hash) ?? 0) < SEEN_EVERY_MS) return;
      if (seen.size > 5000) seen.clear();
      seen.set(hash, now);
      q.touch.run(new Date(now).toISOString(), clip(req.headers['user-agent'], 300), clip(ip, 64), hash);
    } catch { /* never break the request being observed */ }
  });

  // ---- who hears about a rename ----
  const peers = (userId) => {
    const ids = new Set([userId]);
    for (const r of q.guildPeers.all(userId)) ids.add(r.id);
    if (hasTable('dm_members')) {
      for (const r of db.prepare('SELECT DISTINCT b.user_id AS id FROM dm_members a JOIN dm_members b ON b.channel_id = a.channel_id WHERE a.user_id = ?').all(userId)) ids.add(r.id);
    }
    return [...ids];
  };
  // The profile shape when profiles is loaded (asked of its own route so the shapes cannot drift), else { user }.
  const payloadFor = (user) => {
    const route = hooks.routes.find((r) => r.method === 'GET' && r.pattern === '/api/users/:id/profile');
    if (route) {
      try {
        const out = route.handler({ user, params: { id: user.id }, body: {}, query: new URLSearchParams() });
        if (out?.[0] === 200 && out[1]?.user) return out[1];
      } catch { /* fall back */ }
    }
    return { user };
  };

  hooks.routes.push({
    method: 'PATCH', pattern: '/api/users/@me', opts: {},
    async handler({ req, user, body }) {
      const wantName = body.username !== undefined;
      const wantPass = body.password !== undefined;
      if (!wantName && !wantPass) throw new HttpError(400, 'invalid_request', 'Send a username or a password to change.');
      if (wantName && (typeof body.username !== 'string' || !USERNAME_RE.test(body.username))) {
        throw new HttpError(400, 'invalid_username', 'Username must be 2 to 32 characters: letters, digits, "_" or ".".');
      }
      if (wantPass && (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 128)) {
        throw new HttpError(400, 'invalid_password', 'Password must be 8 to 128 characters.');
      }
      const current = body.current_password;
      const row = q.pw.get(user.id);
      if (!row || typeof current !== 'string' || current.length > 128 || !(await verifyPassword(current, row.password_hash))) {
        throw new HttpError(401, 'invalid_credentials', 'Your current password is wrong.');
      }
      const hash = wantPass ? await hashPassword(body.password) : null;
      try {
        q.update.run(wantName ? body.username : null, hash, user.id);
      } catch (err) {
        if (/UNIQUE/i.test(String(err?.message))) throw new HttpError(409, 'username_taken', 'That username is already taken.');
        throw err;
      }
      const next = store.getUser(user.id);
      if (wantPass) {
        const keep = tokenHash(bearer(req));
        for (const r of q.others.all(user.id, keep)) revoke(r.token_hash);
      }
      if (next && next.username !== user.username) {
        helpers.dispatch('USER_UPDATE', payloadFor(next), { user_ids: peers(user.id) });
      }
      return [200, next];
    },
  });

  hooks.routes.push({
    method: 'GET', pattern: '/api/users/@me/sessions', opts: {},
    handler({ req, user }) {
      const mine = bearer(req) ? tokenHash(bearer(req)) : null;
      return [200, q.list.all(user.id).map((r) => ({
        id: r.token_hash.slice(0, 16), created_at: r.created_at, last_seen: r.last_seen ?? r.created_at,
        user_agent: r.user_agent ?? null, current: r.token_hash === mine,
      }))];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/users/@me/sessions/:id', opts: { noBody: true },
    handler({ user, params }) {
      const hit = /^[0-9a-f]{16}$/.test(params.id) ? q.byPrefix.get(user.id, params.id) : null;
      if (!hit) throw new HttpError(404, 'not_found', 'No such session.');
      revoke(hit.token_hash);
      return [204];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/users/@me/sessions', opts: { noBody: true },
    handler({ req, user }) {
      const keep = bearer(req) ? tokenHash(bearer(req)) : '';
      for (const r of q.others.all(user.id, keep)) revoke(r.token_hash);
      return [204];
    },
  });
}
